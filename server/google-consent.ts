// Owner approval binding for Google Calendar/Tasks mutations.
//
// googleRequest() resolves an intent to an exact preview (via
// prepareGoogleAction — read-only) and stores ONE short-lived, single-use
// preview doc per plan under google-preview:<planId>. The owner confirms by
// texting YES GXXXXXX / NO GXXXXXX with the exact 6-hex-digit code; the
// caller passes the full code to googleDecision(), which re-verifies every
// gate inside a transaction, consumes the preview atomically, re-gates
// immediately before the mutation, then executes exactly once — never
// retried, even after a crash.
//
// Guarantees:
//   - approval is bound to owner, plan, revision, exact action, connection,
//     granted service and a <=10-minute expiry
//   - dispatch revalidation (validPreview) rechecks plan, owner, revision,
//     connection, granted service and STOP — not just the code and clock
//   - the approval event must not predate the preview (input.at >= createdAt)
//   - expiry and any event start are rechecked immediately before the mutation
//   - no network IO inside store transactions; the access token is minted
//     per call, never persisted, never logged, never placed in the preview doc
//   - a mutation that may or may not have landed (timeout/network/HTTP 5xx) is
//     reported as uncertain rather than silently retried
//
// Owner identity, plan revision and STOP markers follow worker.ts storage:
// plan state at plan:<id>, STOP marker at stop:<sha256(phone)>.

import { createHash, randomBytes } from 'node:crypto'
import type { Store, Tx } from './store.ts'
import { googleAccount, googleConfigured, googleToken } from './gmail.ts'
import {
  executeGoogleAction,
  prepareGoogleAction,
  GoogleActionError,
  type GoogleAction,
  type GoogleIntent,
} from './google-actions.ts'

const PREVIEW_TTL_MS = 10 * 60_000 // short-lived: 10 minutes, hard cap
const CODE_RE = /^G[0-9A-F]{6}$/

// A request that may or may not have landed must never be reported as "nothing
// changed" and must never be retried. Matches google-actions.ts generic 5xx;
// the header message is user-safe and carries no Google payload.
const HTTP_5XX_RE = /^Google request failed \(HTTP 5\d{2}\)\.$/
const UNCERTAIN_TEXT =
  'I’m not sure whether that went through — the request to Google didn’t complete and I won’t retry it, so it can’t happen twice. Please check your calendar or tasks; if nothing changed, send the request again.'

const previewKey = (planId: string) => `google-preview:${planId}`
const planKey = (id: string) => `plan:${id}`
const stopKey = (phone: string) =>
  `stop:${createHash('sha256').update(phone).digest('hex')}`

export const CONNECT_TEXT = 'Connect your Google account and choose Gmail, Calendar or Tasks. I’ll ask before making changes.'
const RECONNECT = 'Text “disconnect Google”, then “connect Google” to choose permissions again.'
export const GOOGLE_UNAVAILABLE = 'Google setup isn’t available yet. I can still keep track of reminders and plans by text.'

type PlanDoc = {
  plan?: {
    owner?: string
    revision?: number
    timezone?: string
    pausedAt?: number | null
  }
}

/** The exact action an owner may approve. Credential-free and serializable. */
export type GooglePreview = {
  previewId: string // same as code: G + 6 uppercase hex
  code: string
  planId: string
  owner: string
  revision: number // plan revision captured at preview time
  connectionId: string // Google connection captured at preview time
  service: 'calendar' | 'tasks'
  action: GoogleAction
  requestedAt: number // arrival time of the request that caused this preview
  createdAt: number // worker time the preview was stored
  expiresAt: number // single-use approval deadline
}

const serviceFor = (kind: GoogleIntent['kind']): 'calendar' | 'tasks' =>
  kind === 'event_create' || kind === 'event_move' ? 'calendar' : 'tasks'

// Every invariant that must hold both when the preview is written and again
// immediately before the mutation. Pure tx reads — no IO.
async function gates(
  tx: Tx,
  planId: string,
  owner: string,
): Promise<
  | { ok: true; revision: number; timezone: string }
  | { ok: false; reason: 'noplan' | 'notowner' | 'paused' | 'stopped' }
> {
  const state = await tx.get<PlanDoc>(planKey(planId))
  if (!state?.plan) return { ok: false, reason: 'noplan' }
  if (state.plan.owner !== owner) return { ok: false, reason: 'notowner' }
  if (state.plan.pausedAt != null) return { ok: false, reason: 'paused' }
  if ((await tx.get<number>(stopKey(owner))) != null) return { ok: false, reason: 'stopped' }
  return {
    ok: true,
    revision: state.plan.revision ?? 0,
    timezone: state.plan.timezone ?? 'UTC',
  }
}

const gateText = (reason: string): string => {
  switch (reason) {
    case 'notowner':
      return 'Only the plan owner can approve Google changes.'
    case 'paused':
      return 'This plan is paused right now, so I can’t change Google for it.'
    case 'stopped':
      return 'You’ve stopped messages from me, so I can’t change Google for this plan.'
    default:
      return 'I can’t find a live plan for this conversation.'
  }
}

/**
 * Resolve an owner intent to an exact preview and store it single-use.
 * Performs read-only Google lookups; never mutates. Returns the exact text
 * the owner should see (preview + code + expiry), or a safe failure message.
 */
export async function googleRequest(
  store: Store,
  planId: string,
  owner: string,
  intent: GoogleIntent,
  now: number,
  at: number,
): Promise<{ text: string; previewId?: string; setup?: true }> {
  if (!Number.isFinite(now) || !Number.isFinite(at) || at > now + 60_000)
    return { text: 'Something went wrong with that request — please send it again.' }

  // Gate 1 (pre-network): owner, plan, pause and STOP inside one transaction,
  // plus the active Google connection and the granted service for this kind.
  type Gate =
    | { ok: true; revision: number; timezone: string; connectionId: string; service: 'calendar' | 'tasks' }
    | { ok: false; text: string; setup?: true }
  const gate = await store.transaction(async (tx): Promise<Gate> => {
    const g = await gates(tx, planId, owner)
    if (!g.ok) return { ok: false, text: gateText(g.reason) }
    if (!googleConfigured()) return { ok: false, text: GOOGLE_UNAVAILABLE }
    const account = await googleAccount(tx, planId)
    if (!account) return { ok: false, text: CONNECT_TEXT, setup: true }
    const service = serviceFor(intent.kind)
    if (!account.services.includes(service)) {
      return {
        ok: false,
        text: `Your Google connection doesn’t include ${service === 'calendar' ? 'Calendar' : 'Tasks'} access. ${RECONNECT}`,
      }
    }
    return { ok: true, revision: g.revision, timezone: g.timezone, connectionId: account.connectionId, service }
  })
  if (!gate.ok) return { text: gate.text, setup: gate.setup }

  // Token mint is network IO — outside the transaction, never persisted.
  let token: string
  try {
    token = await googleToken(store, planId, gate.connectionId)
  } catch {
    if (!await store.transaction(tx => googleAccount(tx, planId))) return { text: CONNECT_TEXT, setup: true }
    return { text: 'I couldn’t reach Google. Please try that request again in a moment.' }
  }

  // Read-only resolution. GoogleActionError messages are user-safe.
  let action: GoogleAction
  try {
    const actionId = createHash('sha256')
      .update(`google-preview:${planId}|${owner}|${now}|${intent.kind}|${intent.title ?? ''}`)
      .digest('hex')
      .slice(0, 24)
    action = await prepareGoogleAction(token, intent, gate.timezone, now, actionId)
  } catch (err) {
    if (err instanceof GoogleActionError) return { text: err.message }
    return { text: 'I couldn’t prepare that Google change — please try again in a moment.' }
  }

  // Store the single-use preview. Gate re-checked inside the write
  // transaction; a newer pending request is never overwritten by a stale one.
  const code = `G${randomBytes(3).toString('hex').toUpperCase()}`
  const preview: GooglePreview = {
    previewId: code,
    code,
    planId,
    owner,
    revision: gate.revision,
    connectionId: gate.connectionId,
    service: gate.service,
    action,
    requestedAt: at,
    createdAt: now,
    expiresAt: now + PREVIEW_TTL_MS,
  }
  const stored = await store.transaction(async (tx): Promise<boolean> => {
    const g = await gates(tx, planId, owner)
    if (!g.ok || g.revision !== gate.revision) return false
    const account = await googleAccount(tx, planId)
    if (!account || account.connectionId !== gate.connectionId) return false
    const existing = await tx.get<GooglePreview>(previewKey(planId))
    if (existing && existing.requestedAt > at) return false // newer request wins
    await tx.put(previewKey(planId), preview, preview.expiresAt)
    return true
  })
  if (!stored)
    return { text: 'A newer request is already waiting — please answer that one first, or send this again.' }

  const minutes = Math.round(PREVIEW_TTL_MS / 60_000)
  return {
    text: `I can do this in Google: ${action.summary} Reply YES ${code} within ${minutes} minutes to confirm, or NO ${code} to cancel.`,
    previewId: code,
  }
}

/**
 * Apply the owner's exact YES/NO decision. The preview is consumed atomically
 * on ANY accepted decision (single-use); every gate is verified in the
 * consuming transaction and re-verified immediately before the mutation. The
 * mutation runs at most once and is never retried. Returns the exact reply
 * text — including honest uncertainty when the outcome is unknown.
 */
export async function googleDecision(
  store: Store,
  planId: string,
  owner: string,
  code: string,
  accept: boolean,
  now: number,
  at: number,
): Promise<string> {
  // Wall-clock mark for the decision. `now` is the injected clock (it may be
  // simulated); only the real elapsed time is added so a slow token mint or
  // dispatch cannot slip past expiry while simulated clocks stay exact.
  const decisionWall = Date.now()

  const normalized = code.trim().toUpperCase()
  if (!CODE_RE.test(normalized))
    return 'That doesn’t look like a Google approval code — reply with YES or NO and the exact Gxxxxxx code from the preview.'

  // Consuming transaction: verify everything, then either cancel (NO) or
  // consume the preview so no other decision can ever use it again.
  type Outcome =
    | { kind: 'accept'; preview: GooglePreview }
    | { kind: 'reply'; text: string }
  const outcome = await store.transaction(async (tx): Promise<Outcome> => {
    const reply = (text: string): Outcome => ({ kind: 'reply', text })
    const preview = await tx.get<GooglePreview>(previewKey(planId))
    if (!preview)
      return reply('That preview has expired or was already used — send the request again and I’ll prepare a fresh one.')
    if (preview.planId !== planId || preview.code !== normalized)
      return reply('That code doesn’t match the pending Google preview — check the exact code in my last message.')
    if (preview.expiresAt <= now)
      return reply('That preview has expired — send the request again and I’ll prepare a fresh one.')
    if (preview.owner !== owner)
      return reply('Only the plan owner can approve Google changes.')
    // the approval event must not predate the preview it claims to answer
    if (at < preview.createdAt)
      return reply('That answer arrived before this preview existed — please answer the latest preview instead.')

    const g = await gates(tx, planId, owner)
    if (!g.ok) return reply(gateText(g.reason))
    if (g.revision !== preview.revision) {
      // the plan moved on: consume the stale preview so this code can never
      // approve an action the owner no longer expects
      await tx.remove(previewKey(planId))
      return reply('The plan changed since that preview, so I’ve discarded it — send the request again.')
    }
    if (!googleConfigured()) return reply(GOOGLE_UNAVAILABLE)
    const account = await googleAccount(tx, planId)
    if (!account || account.connectionId !== preview.connectionId) {
      await tx.remove(previewKey(planId))
      return reply(account ? 'Your Google account changed. Send the request again for a new preview.'
        : 'Text “connect Google” to connect your Google account, then send the request again.')
    }
    if (!account.services.includes(preview.service))
      return reply(`Your Google connection no longer includes ${preview.service} access. ${RECONNECT}`)

    // single-use: whatever happens next, this preview can never be reused
    await tx.remove(previewKey(planId))
    if (!accept) return reply('Cancelled — I haven’t changed anything in Google.')
    return { kind: 'accept', preview }
  })
  if (outcome.kind === 'reply') return outcome.text
  const preview = outcome.preview

  // Token mint — outside transactions, never persisted.
  let token: string
  try {
    token = await googleToken(store, planId, preview.connectionId)
  } catch {
    return 'I couldn’t reach your Google connection, so nothing was changed. Text “connect Google” to check it, then send the request again.'
  }

  // Gate 2: re-verify immediately before the mutation — the connection,
  // revision, pause or STOP state may have changed since the decision.
  const stillValid = await store.transaction(async (tx): Promise<boolean> => {
    const g = await gates(tx, planId, owner)
    if (!g.ok || g.revision !== preview.revision) return false
    const account = await googleAccount(tx, planId)
    if (!account || account.connectionId !== preview.connectionId) return false
    return account.services.includes(preview.service)
  })
  if (!stillValid)
    return 'Things changed since that approval, so I haven’t touched Google — send the request again if you still want it.'

  // Clock recheck immediately before the mutation: the preview must still be
  // unexpired and any event start must still be in the future when the write
  // actually happens, not just when the owner answered.
  const effectiveNow = now + Math.max(0, Date.now() - decisionWall)
  if (preview.expiresAt <= effectiveNow)
    return 'That preview expired before I could apply it — nothing was changed in Google. Send the request again if you still want it.'
  if (preview.action.at !== undefined && preview.action.at <= effectiveNow)
    return 'That time has already passed, so I haven’t changed anything in Google — send the request again with a future time.'

  // Exactly one mutation attempt. Never retried: a crash or timeout after
  // this point leaves an honestly-reported uncertain outcome, not a duplicate.
  try {
    await executeGoogleAction(token, preview.action)
    return `Done — ${preview.action.summary}`
  } catch (err) {
    if (err instanceof GoogleActionError) {
      // Timeout, network loss and 5xx are ambiguous: the write may have
      // landed. Report uncertainty and never retry.
      if (
        err.message === 'Google request timed out.' ||
        err.message === 'Could not reach Google.' ||
        HTTP_5XX_RE.test(err.message)
      )
        return UNCERTAIN_TEXT
      if (err.message === 'Google authorization failed.')
        return `Google refused the change and nothing was applied. ${RECONNECT}`
      return `That didn’t go through, so nothing was changed: ${err.message}`
    }
    return 'I’m not sure whether that went through — something failed mid-way and I won’t retry it, so it can’t happen twice. Please check your calendar or tasks; if nothing changed, send the request again.'
  }
}

/**
 * Dispatch-time revalidation for the caller: true only while this exact
 * preview is still pending, unexpired and unconsumed for this plan, AND the
 * world still matches what the owner approved: live plan, same owner,
 * unchanged revision, same connection, granted service, no pause/STOP.
 */
export async function validPreview(
  tx: Tx,
  planId: string,
  previewId: string,
  now: number,
): Promise<boolean> {
  const preview = await tx.get<GooglePreview>(previewKey(planId))
  if (!preview) return false
  if (preview.planId !== planId || preview.previewId !== previewId) return false
  if (!(preview.expiresAt > now)) return false
  // Re-bind to the owner, plan and revision captured at preview time.
  const g = await gates(tx, planId, preview.owner)
  if (!g.ok || g.revision !== preview.revision) return false
  // Re-bind to the exact connection and granted service. Preview docs cannot
  // outlive a disconnect or a lost grant.
  const account = await googleAccount(tx, planId)
  if (!account || account.connectionId !== preview.connectionId) return false
  return account.services.includes(preview.service)
}

/**
 * Drop any pending preview for a plan — STOP, explicit disconnect,
 * cancellation or supersession. Idempotent.
 */
export async function clearPreview(tx: Tx, planId: string): Promise<void> {
  await tx.remove(previewKey(planId))
}
