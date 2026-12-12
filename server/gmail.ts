// Google sign-in from a private chat and read-only Gmail ingestion.
//
// Flow:
//   1. A private text contains a short-lived, opaque invitation. /preview
//      displays the destination phone without spending the invitation.
//   2. /connect consumes the invitation and binds the chat to OAuth state,
//      PKCE and a dedicated HttpOnly SameSite=Lax browser cookie.
//   3. The callback rechecks the original chat, encrypts the refresh token,
//      links the account and queues one private receipt in one transaction.
//   4. Gmail grants get one bounded recent-mail review and a separate poll
//      for new mail. Both read only subjects and snippets, excluding promos
//      and social mail. Only new mail may produce 'gmail-message' jobs.
//      gmail-revoke jobs revalidate the grant and perform asynchronous
//      revocation after disconnect. Calendar/Tasks access is exposed to the
//      orchestrator via googleAccount()/googleToken() only.
//
// Mount this router at /api/google; the sole redirect URI is
// https://aurelia.amber.systems/api/google/callback.
//
// Raw Gmail data never appears in public responses, URLs or telemetry.
// All network IO happens outside store transactions.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { Router, json, type Request } from 'express'
import { z } from 'zod'
import { ServiceError } from './inference.ts'
import type { Job, Store, Tx } from './store.ts'
import { enqueueOut } from './outbox.ts'

// ---------------------------------------------------------------------------
// config, encryption, fetch
// ---------------------------------------------------------------------------

type Config = {
  clientId: string
  clientSecret: string
  key: Buffer // 32-byte AES-256-GCM key
  publicBase: string
  redirectUri: string
}

function config(): Config | null {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GMAIL_ENCRYPTION_KEY, PUBLIC_BASE_URL } = process.env
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return null
  if (!GMAIL_ENCRYPTION_KEY || !/^[0-9a-fA-F]{64}$/.test(GMAIL_ENCRYPTION_KEY)) return null
  if (!PUBLIC_BASE_URL || !/^https:\/\//.test(PUBLIC_BASE_URL)) return null
  const publicBase = PUBLIC_BASE_URL.replace(/\/+$/, '')
  if (URL.parse(publicBase)?.origin !== publicBase) return null
  return {
    clientId: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    key: Buffer.from(GMAIL_ENCRYPTION_KEY, 'hex'),
    publicBase,
    redirectUri: `${publicBase}/api/google/callback`,
  }
}

export const googleConfigured = () => config() !== null

// Least-privilege scopes per service; userinfo.email is the baseline identity
// scope. Granular consent means the user may grant any subset: the granted
// set comes back on the token response's `scope` field.
const SCOPES = {
  gmail: 'https://www.googleapis.com/auth/gmail.readonly',
  calendar: 'https://www.googleapis.com/auth/calendar.events.owned',
  tasks: 'https://www.googleapis.com/auth/tasks',
  email: 'https://www.googleapis.com/auth/userinfo.email',
} as const

export type GoogleService = 'gmail' | 'calendar' | 'tasks'

const REQUESTED_SCOPES = [SCOPES.gmail, SCOPES.calendar, SCOPES.tasks, SCOPES.email].join(' ')

/** Map a granted scope list to service names. */
function grantedServices(scope: string | undefined): GoogleService[] {
  // no scope field (pre-granular behaviour) means everything requested granted
  const granted = scope === undefined ? new Set(Object.values(SCOPES)) : new Set(scope.split(/\s+/))
  const services: GoogleService[] = []
  if (granted.has(SCOPES.gmail)) services.push('gmail')
  if (granted.has(SCOPES.calendar)) services.push('calendar')
  if (granted.has(SCOPES.tasks)) services.push('tasks')
  return services
}

const emailScopeGranted = (scope: string | undefined): boolean =>
  scope === undefined || scope.split(/\s+/).includes(SCOPES.email)

// Encrypt/decrypt refresh tokens at rest. Format: base64(iv | tag | cipher).
function encrypt(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

function decrypt(key: Buffer, blob: string): string {
  const raw = Buffer.from(blob, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
  decipher.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
}

// Indirection so tests can substitute a synthetic Google endpoint.
let fetchImpl: typeof fetch = globalThis.fetch
export function setGmailFetch(f: typeof fetch | null): void {
  fetchImpl = f ?? globalThis.fetch
}

class GoogleError extends Error {
  constructor(public readonly auth: boolean) {
    super(auth ? 'google authorization failed' : 'google request failed')
  }
}

async function postForm(url: string, params: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetchImpl(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(10_000),
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { status: res.status, body }
}

async function getJson(url: string, accessToken: string, signal = AbortSignal.timeout(10_000)): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetchImpl(url, {
    headers: { authorization: `Bearer ${accessToken}` },
    redirect: 'error', signal,
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { status: res.status, body }
}

const isAuthFailure = (status: number, body: Record<string, unknown>): boolean =>
  status === 401 ||
  status === 403 ||
  (status === 400 && (body.error === 'invalid_grant' || body.error === 'invalid_token'))

// Mint a fresh access token from the encrypted refresh token.
async function refreshAccess(cfg: Config, refreshToken: string): Promise<string> {
  const { status, body } = await postForm('https://oauth2.googleapis.com/token', {
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  })
  if (status === 200 && typeof body.access_token === 'string') return body.access_token
  throw new GoogleError(isAuthFailure(status, body))
}

// ---------------------------------------------------------------------------
// durable document model (all docs carry bounded 7-day retention, refreshed
// on activity — consistent with the rest of the store)
// ---------------------------------------------------------------------------

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const OAUTH_TTL_MS = 10 * 60_000 // timed-out callback window
const INVITE_TTL_MS = 15 * 60_000
const POLL_MS = 5 * 60_000
const REVOKE_MS = 6 * 60 * 60 * 1000 // periodic grant revalidation
const MAX_BATCH = 25
const MAX_TEXT = 800

const expiry = () => Date.now() + RETENTION_MS
const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex')

export type GmailAccount = {
  connectionId: string
  stage: 'connected' | 'expired'
  email: string // Google account email, obtained via Google userinfo
  services: GoogleService[] // granular consent: which services were granted
  refresh?: string // encrypted refresh token; absent once expired/dead
  consentAt: number // separates the one-time review from ongoing polling
  planId?: string
  phoneHash?: string
  ownerChatId?: string
  sessionHash?: string // owning browser session, for cross-session defense
  watermark?: number // newest internalDate already handled (ms epoch)
  lastPollAt?: number
  pollJobId?: string
  reviewJobId?: string
  revokeJobId?: string
}

type PlanDoc = { plan?: { id: string; owner: string; ownerChatId: string; pausedAt?: number | null } }
type ChatBinding = { planId: string; phoneHash: string; ownerChatId: string }
type Invitation = ChatBinding & { digest: string; expiresAt: number }
type Authorization = { invite: Invitation; verifier: string; session: string; createdAt: number }

const accountKey = (id: string) => `gmail:account:${id}`
export const inboxKey = (id: string) => `gmail:offers:${id}`
const sessionKey = (tokenHash: string) => `gmail:session:${tokenHash}`
const oauthKey = (state: string) => `gmail:oauth:${state}`
const inviteKey = (digest: string) => `gmail:invite:${digest}`
const latestKey = (planId: string) => `gmail:latest:${planId}`
const planLinkKey = (planId: string) => `gmail:plan:${planId}`
const planKey = (id: string) => `plan:${id}`
const pollJobId = (connId: string, at: number) => `gmail-poll:${connId}:${at}`
const revokeJobId = (connId: string, at: number) => `gmail-revoke:${connId}:${at}`
const jitter = (connId: string) => Number(BigInt(`0x${connId}`) % 30_000n) - 15_000

// ---------------------------------------------------------------------------
// Private invitations. Only hashes are indexed; the URL carries no identity.
// ---------------------------------------------------------------------------

async function chatOwner(tx: Tx, { planId, phoneHash, ownerChatId }: ChatBinding) {
  const { plan } = await tx.get<PlanDoc>(planKey(planId)) ?? {}
  if (!plan || plan.id !== planId || !ownerChatId || plan.ownerChatId !== ownerChatId ||
      !/^\+[1-9]\d{6,14}$/.test(plan.owner) || sha256hex(plan.owner) !== phoneHash ||
      await tx.get(`stop:${phoneHash}`) != null) return null
  const contact = await tx.get<{ planId: string; chatId: string }>(`contact:${phoneHash}`)
  if (contact?.planId !== planId || contact.chatId !== ownerChatId || await tx.get(`chat:${ownerChatId}`) !== plan.owner) return null
  return plan.owner
}

async function cancelInvitation(tx: Tx, planId: string) {
  const digest = await tx.get<string>(latestKey(planId))
  if (digest) {
    await tx.remove(inviteKey(digest))
    await tx.remove(latestKey(planId))
  }
}

export async function issueGoogleLink(tx: Tx, planId: string, owner: string, ownerChatId: string): Promise<string | null> {
  const cfg = config()
  const chat = { planId, phoneHash: sha256hex(owner), ownerChatId }
  if (!cfg || await chatOwner(tx, chat) !== owner || await tx.get(planLinkKey(planId))) return null
  await cancelInvitation(tx, planId)
  const token = randomBytes(32).toString('base64url')
  const digest = sha256hex(token)
  const expiresAt = Date.now() + INVITE_TTL_MS
  await tx.put(inviteKey(digest), { ...chat, digest, expiresAt }, expiresAt)
  // This pointer survives /connect so STOP, disconnect and a newer invitation
  // can invalidate an in-progress OAuth exchange as well as an unopened URL.
  await tx.put(latestKey(planId), digest, expiresAt)
  return `${cfg.publicBase}/google.html#${token}`
}

async function invitedOwner(tx: Tx, invite: Invitation) {
  if (invite.expiresAt <= Date.now() || await tx.get(latestKey(invite.planId)) !== invite.digest ||
      await tx.get(planLinkKey(invite.planId))) return null
  return chatOwner(tx, invite)
}

export async function validGoogleInvite(tx: Tx, planId: string, digest: string) {
  const invite = await tx.get<Invitation>(inviteKey(digest))
  return invite?.planId === planId && invite.digest === digest && !!await invitedOwner(tx, invite)
}

async function openInvitation(tx: Tx, token: string) {
  const digest = sha256hex(token)
  const invite = await tx.get<Invitation>(inviteKey(digest))
  const phone = invite?.digest === digest && await invitedOwner(tx, invite)
  if (!phone || !invite) throw new ServiceError(410, 'This link expired or was used. Text “connect Google” for a new one.')
  return { invite, phone }
}

async function stopSync(tx: Tx, acc: GmailAccount) {
  if (acc.planId) {
    const cur = await tx.get<string>(planLinkKey(acc.planId))
    if (cur === acc.connectionId) await tx.remove(planLinkKey(acc.planId))
  }
  if (acc.pollJobId) await tx.cancel(acc.pollJobId)
  if (acc.reviewJobId) await tx.cancel(acc.reviewJobId)
  if (acc.revokeJobId) await tx.cancel(acc.revokeJobId)
  await tx.remove(inboxKey(acc.connectionId))
  acc.stage = 'expired'
  delete acc.planId
  delete acc.phoneHash
  delete acc.ownerChatId
  delete acc.pollJobId
  delete acc.reviewJobId
  delete acc.revokeJobId
  delete acc.watermark
}

async function expireAccount(tx: Tx, acc: GmailAccount): Promise<void> {
  await stopSync(tx, acc)
  delete acc.refresh
  await tx.put(accountKey(acc.connectionId), acc, expiry())
}

/** User-initiated disconnect: stop sync now, revoke the grant asynchronously. */
async function disconnectAccount(tx: Tx, acc: GmailAccount, now: number): Promise<void> {
  await stopSync(tx, acc)
  if (acc.refresh) {
    // keep the encrypted grant solely so the durable revoke job can call
    // Google's revocation endpoint; the account doc is deleted once it runs
    const id = revokeJobId(acc.connectionId, now)
    await tx.enqueue({ id, kind: 'gmail-revoke', payload: { connectionId: acc.connectionId }, runAt: now })
    acc.revokeJobId = id
  } else {
    delete acc.revokeJobId
  }
  await tx.put(accountKey(acc.connectionId), acc, expiry())
}

/**
 * Text-side disconnect (STOP/DELETE or an explicit disconnect command).
 * Returns true when a connection existed and was torn down.
 */
export async function disconnectGmail(tx: Tx, planId: string): Promise<boolean> {
  await cancelInvitation(tx, planId)
  const connId = await tx.get<string>(planLinkKey(planId))
  if (!connId) return false
  const acc = await tx.get<GmailAccount>(accountKey(connId))
  if (!acc) {
    await tx.remove(planLinkKey(planId))
    return false
  }
  await disconnectAccount(tx, acc, Date.now())
  return true
}

// Scope-independent binding: a Tasks-only grant can still receive a receipt.
async function boundAccount(tx: Tx, planId: string, connectionId: string) {
  const acc = await tx.get<GmailAccount>(accountKey(connectionId))
  if (!acc || acc.connectionId !== connectionId || acc.stage !== 'connected' || acc.planId !== planId ||
      !acc.refresh || !acc.phoneHash || !acc.ownerChatId || await tx.get(planLinkKey(planId)) !== connectionId) return null
  const owner = await chatOwner(tx, { planId, phoneHash: acc.phoneHash, ownerChatId: acc.ownerChatId })
  return owner ? acc : null
}

export async function isGmailActive(tx: Tx, planId: string, connectionId: string): Promise<boolean> {
  const acc = await boundAccount(tx, planId, connectionId)
  if (!acc?.services.includes('gmail')) return false
  const state = await tx.get<PlanDoc>(planKey(planId))
  if (!state?.plan || state.plan.pausedAt != null) return false
  return true
}

/**
 * The connected Google account for a plan, for Calendar/Tasks integration.
 * Null when nothing is connected (or the plan link no longer matches).
 */
export async function googleAccount(
  tx: Tx,
  planId: string,
): Promise<{ connectionId: string; services: string[] } | null> {
  const connId = await tx.get<string>(planLinkKey(planId))
  if (!connId) return null
  const acc = await boundAccount(tx, planId, connId)
  if (!acc) return null
  return { connectionId: connId, services: [...acc.services] }
}

/**
 * Mint a fresh access token for a plan's Google connection. Validates the
 * active gate first, refreshes as needed, and clears the permission when the
 * grant turns out dead. Throws when the connection is not active or the
 * token cannot be obtained.
 */
export async function googleToken(store: Store, planId: string, connectionId: string): Promise<string> {
  const cfg = config()
  if (!cfg) throw new Error('google connection is not configured')
  const refresh = await store.transaction(async (tx): Promise<string | null> => {
    const state = await tx.get<PlanDoc>(planKey(planId))
    if (!state?.plan || state.plan.pausedAt != null) return null
    const acc = await boundAccount(tx, planId, connectionId)
    return acc?.refresh ?? null
  })
  if (!refresh) throw new Error('google connection is not active')
  try {
    return await refreshAccess(cfg, decrypt(cfg.key, refresh))
  } catch (err) {
    if (err instanceof GoogleError && err.auth) {
      await store.transaction(async (tx) => {
        const acc = await tx.get<GmailAccount>(accountKey(connectionId))
        if (acc && acc.stage === 'connected') await expireAccount(tx, acc)
      })
      throw new Error('google connection expired')
    }
    throw err
  }
}

// ---------------------------------------------------------------------------
// durable jobs: gmail-poll and gmail-revoke
// ---------------------------------------------------------------------------

type NewMessage = { id: string; at: number; subject: string; snippet: string }

const clean = (s: string) => s.replace(/\s+/g, ' ').trim()

function messageText(subject: string, snippet: string): string {
  const both = subject ? `${subject} — ${snippet}` : snippet
  return clean(both).slice(0, MAX_TEXT)
}

// Gmail search has second precision; recheck internalDate at millisecond
// precision before anything can reach inference, a job payload or a text.
async function fetchInbox(accessToken: string, sinceAt: number, through?: number): Promise<NewMessage[]> {
  const before = through === undefined ? '' : ` before:${Math.floor(through / 1000) + 1}`
  const q = `in:inbox after:${Math.floor(sinceAt / 1000)}${before} -category:promotions -category:social`
  const signal = AbortSignal.timeout(10_000)
  const list = await getJson(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${MAX_BATCH}&q=${encodeURIComponent(q)}`,
    accessToken, signal,
  )
  if (list.status !== 200) throw new GoogleError(isAuthFailure(list.status, list.body))
  const ids = Array.isArray(list.body.messages) ? list.body.messages as Array<{ id?: unknown }> : []
  const metadata = async (entry: { id?: unknown }): Promise<NewMessage | null> => {
    if (typeof entry?.id !== 'string' || !/^[\w-]{1,64}$/.test(entry.id)) return null
    const meta = await getJson(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${entry.id}?format=metadata&metadataHeaders=Subject&fields=internalDate,labelIds,snippet,payload(headers)`,
      accessToken, signal,
    )
    if (meta.status === 404) return null // deleted between list and get
    if (meta.status !== 200) throw new GoogleError(isAuthFailure(meta.status, meta.body))
    const labels = meta.body.labelIds
    if (Array.isArray(labels) && (!labels.includes('INBOX') || labels.some(l =>
      ['SPAM', 'TRASH', 'DRAFT', 'CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL'].includes(l)))) return null
    const at = Number(meta.body.internalDate)
    if (!Number.isSafeInteger(at) || at <= sinceAt || (through !== undefined && at > through)) return null
    const headers = (meta.body.payload as { headers?: Array<{ name?: string; value?: string }> } | undefined)?.headers ?? []
    const subject = clean(headers.find((h) => h.name?.toLowerCase() === 'subject')?.value ?? '').slice(0, 300)
    return { id: entry.id, at, subject, snippet: clean(String(meta.body.snippet ?? '')).slice(0, 600) }
  }
  const out: NewMessage[] = []
  const batch = ids.slice(0, MAX_BATCH)
  for (let i = 0; i < batch.length; i += 5) {
    const group = await Promise.all(batch.slice(i, i + 5).map(metadata))
    for (const message of group) if (message) out.push(message)
  }
  return out
}

type ReviewJob = { planId: string; connectionId: string }

export async function reviewAccount(tx: Tx, job: Job) {
  const { planId, connectionId } = job.payload as ReviewJob
  const acc = await boundAccount(tx, planId, connectionId)
  if (!acc?.services.includes('gmail') || acc.reviewJobId !== job.id) return null
  const state = await tx.get<PlanDoc>(planKey(planId))
  return state?.plan && state.plan.pausedAt == null ? acc : null
}

// The review never changes the polling cursor or stores a batch of private
// emails. On retry we query the same window, anchored to the original grant.
export async function recentInbox(store: Store, job: Job) {
  const acc = await store.transaction(tx => reviewAccount(tx, job))
  if (!acc?.planId || !config()) return null
  const token = await googleToken(store, acc.planId, acc.connectionId)
  if (!await store.transaction(tx => reviewAccount(tx, job))) return null
  const messages = await fetchInbox(token, acc.consentAt - RETENTION_MS, acc.consentAt)
  return messages.map(m => ({ at: m.at, text: messageText(m.subject, m.snippet) }))
}

export async function finishReview(tx: Tx, acc: GmailAccount) {
  delete acc.reviewJobId
  await tx.put(accountKey(acc.connectionId), acc, expiry())
}

async function reschedulePoll(tx: Tx, acc: GmailAccount, now: number): Promise<void> {
  if (acc.pollJobId) await tx.cancel(acc.pollJobId)
  const at = now + POLL_MS + jitter(acc.connectionId)
  const id = pollJobId(acc.connectionId, at)
  await tx.enqueue({ id, kind: 'gmail-poll', payload: { connectionId: acc.connectionId }, runAt: at })
  acc.pollJobId = id
  acc.lastPollAt = now
  await tx.put(accountKey(acc.connectionId), acc, expiry())
}

async function rescheduleRevoke(tx: Tx, acc: GmailAccount, now: number): Promise<void> {
  if (acc.revokeJobId) await tx.cancel(acc.revokeJobId)
  const at = now + REVOKE_MS
  const id = revokeJobId(acc.connectionId, at)
  await tx.enqueue({ id, kind: 'gmail-revoke', payload: { connectionId: acc.connectionId }, runAt: at })
  acc.revokeJobId = id
  await tx.put(accountKey(acc.connectionId), acc, expiry())
}

async function processPoll(store: Store, job: Job, now: number, cfg: Config, connectionId: string): Promise<void> {
  // Gate inside a transaction: only a confirmed connection on a live,
  // unpaused owner plan may sync.
  const gated = await store.transaction(async (tx): Promise<{ acc: GmailAccount; paused: boolean } | null> => {
    const acc = await tx.get<GmailAccount>(accountKey(connectionId))
    if (!acc || acc.stage !== 'connected' || !acc.planId || !acc.refresh) return null
    if (!acc.services.includes('gmail')) return null // gmail scope not granted: no inbox polling
    const state = await tx.get<PlanDoc>(planKey(acc.planId))
    if (!state?.plan || !await boundAccount(tx, acc.planId, connectionId)) return null
    return { acc, paused: state.plan.pausedAt != null }
  })
  if (!gated) return
  if (gated.paused) {
    // no syncing while paused — but keep the durable schedule alive so sync
    // resumes if the plan is reestablished; zero network traffic meanwhile
    await store.transaction(async (tx) => {
      const acc = await tx.get<GmailAccount>(accountKey(connectionId))
      if (acc && acc.stage === 'connected') await reschedulePoll(tx, acc, now)
    })
    return
  }
  const { acc: gatedAcc } = gated
  const planId = gatedAcc.planId!
  // Brief overlap for delayed Gmail indexing. Durable per-message IDs absorb
  // duplicates even when several messages share a millisecond.
  const sinceAt = Math.max(gatedAcc.consentAt, (gatedAcc.watermark ?? 0) - POLL_MS)

  let batch: NewMessage[]
  try {
    const accessToken = await refreshAccess(cfg, decrypt(cfg.key, gatedAcc.refresh!))
    if (!await store.transaction(tx => isGmailActive(tx, planId, connectionId))) return
    batch = await fetchInbox(accessToken, sinceAt)
  } catch (err) {
    if (err instanceof GoogleError && err.auth) {
      // expired/revoked authorization clears the permission for this plan
      await store.transaction(async (tx) => {
        const acc = await tx.get<GmailAccount>(accountKey(connectionId))
        if (acc && acc.stage === 'connected') await expireAccount(tx, acc)
      })
      return
    }
    if (job.attempts < 4) throw err // transient: caller retries the same job
    // terminal transient failure: skip this round, keep the schedule alive
    await store.transaction(async (tx) => {
      const acc = await tx.get<GmailAccount>(accountKey(connectionId))
      if (acc && acc.stage === 'connected') await reschedulePoll(tx, acc, now)
    })
    return
  }

  // Commit watermark advance, message fan-out and the next poll atomically.
  await store.transaction(async (tx) => {
    const acc = await tx.get<GmailAccount>(accountKey(connectionId))
    if (!acc || acc.stage !== 'connected' || acc.planId !== planId) return
    const state = await tx.get<PlanDoc>(planKey(planId))
    if (!state?.plan || state.plan.pausedAt != null || !await boundAccount(tx, planId, connectionId)) return
    const watermark = acc.watermark ?? sinceAt
    let maxSeen = watermark
    for (const m of batch) {
      if (m.at > maxSeen) maxSeen = m.at
      // deterministic job id: the store dedups redeliveries and retries
      await tx.enqueue({
        id: `gmail-msg:${connectionId}:${m.id}`,
        kind: 'gmail-message',
        payload: { planId, connectionId, id: m.id, at: m.at, text: messageText(m.subject, m.snippet) },
        runAt: now,
      })
    }
    acc.watermark = Math.max(watermark, maxSeen)
    await reschedulePoll(tx, acc, now)
  })
}

async function processRevoke(store: Store, job: Job, now: number, cfg: Config, connectionId: string): Promise<void> {
  const acc = await store.transaction(async (tx) => tx.get<GmailAccount>(accountKey(connectionId)))
  if (!acc) return

  if (acc.stage === 'expired') {
    // post-disconnect revocation: call Google, then delete the credentials doc
    if (!acc.refresh) {
      await store.transaction((tx) => tx.remove(accountKey(connectionId)))
      return
    }
    let dead = false
    try {
      const { status, body } = await postForm('https://oauth2.googleapis.com/revoke', {
        token: decrypt(cfg.key, acc.refresh),
      })
      dead = status === 200 || isAuthFailure(status, body) // revoked or already dead
    } catch (err) {
      if (job.attempts < 4) throw err // transient network failure: retry
      dead = true // unreachable after max attempts: creds die locally regardless
    }
    if (dead) {
      await store.transaction(async (tx) => {
        await tx.remove(accountKey(connectionId))
        // only unlink this browser when it still points at the dead account:
        // the same browser may already have started a fresh connection
        if (acc.sessionHash && (await tx.get<string>(sessionKey(acc.sessionHash))) === connectionId) {
          await tx.remove(sessionKey(acc.sessionHash))
        }
      })
    }
    return
  }

  if (acc.stage !== 'connected' || !acc.refresh) return
  // periodic grant revalidation with a fresh access token
  try {
    await refreshAccess(cfg, decrypt(cfg.key, acc.refresh))
  } catch (err) {
    if (err instanceof GoogleError && err.auth) {
      await store.transaction(async (tx) => {
        const cur = await tx.get<GmailAccount>(accountKey(connectionId))
        if (cur && cur.stage === 'connected') await expireAccount(tx, cur)
      })
      return
    }
    if (job.attempts < 4) throw err
  }
  await store.transaction(async (tx) => {
    const cur = await tx.get<GmailAccount>(accountKey(connectionId))
    if (cur && cur.stage === 'connected') await rescheduleRevoke(tx, cur, now)
  })
}

/**
 * Process a claimed gmail-poll or gmail-revoke job. Throws only for transient
 * failures the caller should retry (before the 4th attempt); everything else
 * returns normally so the caller finishes the job. Other kinds are ignored.
 */
export async function processGmailJob(store: Store, job: Job, now: number): Promise<void> {
  if (job.kind !== 'gmail-poll' && job.kind !== 'gmail-revoke') return
  const cfg = config()
  if (!cfg) return
  const payload = job.payload as { connectionId?: unknown } | null
  const connectionId = typeof payload?.connectionId === 'string' ? payload.connectionId : null
  if (!connectionId || !/^[0-9a-f]{16}$/.test(connectionId)) return
  if (job.kind === 'gmail-poll') return processPoll(store, job, now, cfg, connectionId)
  return processRevoke(store, job, now, cfg, connectionId)
}

// ---------------------------------------------------------------------------
// HTTP router, mounted at /api/google
// ---------------------------------------------------------------------------

const COOKIE = 'aurelia_gmail'
const COOKIE_AGE_MS = 12 * 60 * 60 * 1000
const cookieRe = /(?:^|;\s*)aurelia_gmail=([\w-]{43})(?:;|$)/
const emptyBody = z.strictObject({})
const inviteBody = z.strictObject({ token: z.string().regex(/^[\w-]{43}$/) })

function cookieToken(req: Request): string | null {
  return cookieRe.exec(req.headers.cookie ?? '')?.[1] ?? null
}

async function sessionConnection(store: Store, req: Request): Promise<string | null> {
  const token = cookieToken(req)
  if (!token) return null
  return store.transaction((tx) => tx.get<string>(sessionKey(sha256hex(token))))
}

export function gmailRouter(store: Store): Router {
  const router = Router()

  // POST endpoints are JSON-only and reject cross-site requests.
  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
    if (req.method === 'POST' && (!req.is('application/json') || req.get('sec-fetch-site') === 'cross-site')) {
      throw new ServiceError(403, 'Please open the Google link in your texts and try again.')
    }
    next()
  }, json({ limit: '4kb' }))

  router.get('/status', async (req, res) => {
    const available = googleConfigured()
    const connId = await sessionConnection(store, req)
    if (!connId) {
      res.json({ available, stage: 'idle' })
      return
    }
    const acc = await store.transaction((tx) => tx.get<GmailAccount>(accountKey(connId)))
    if (!acc) {
      res.json({ available, stage: 'idle' })
      return
    }
    if (acc.stage !== 'connected') return void res.json({ available, stage: 'expired' })
    res.json({ available, stage: acc.stage, email: acc.email, services: acc.services })
  })

  router.post('/preview', async (req, res) => {
    if (!googleConfigured()) throw new ServiceError(503, 'Google connection is not configured.')
    const { token } = inviteBody.parse(req.body)
    const { phone } = await store.transaction(tx => openInvitation(tx, token))
    res.json({ available: true, stage: 'ready', phone })
  })

  router.post('/connect', async (req, res) => {
    const cfg = config()
    if (!cfg) throw new ServiceError(503, 'Google connection is not configured.')
    const { token: invitationToken } = inviteBody.parse(req.body)
    const token = randomBytes(32).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const state = randomBytes(16).toString('base64url')
    await store.transaction(async tx => {
      const { invite } = await openInvitation(tx, invitationToken)
      await tx.remove(inviteKey(invite.digest))
      const pending: Authorization = { invite, verifier, session: sha256hex(token), createdAt: Date.now() }
      await tx.put(oauthKey(state), pending, Math.min(invite.expiresAt, pending.createdAt + OAUTH_TTL_MS))
    })
    res.cookie(COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: req.baseUrl,
      maxAge: COOKIE_AGE_MS,
      secure: req.secure || req.get('x-forwarded-proto') === 'https',
    })
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    url.search = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: cfg.redirectUri,
      response_type: 'code',
      scope: REQUESTED_SCOPES, // least privilege per service; granular consent
      access_type: 'offline',
      prompt: 'consent', // guarantees a refresh token on every connect
      include_granted_scopes: 'false',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }).toString()
    res.json({ url: url.toString() })
  })

  // Public callback. Single-use state, timed-out after 10 minutes, bound to
  // the initiating browser session. Never echoes error detail or tokens.
  router.get('/callback', async (req, res) => {
    const cfg = config()
    const page = `${cfg?.publicBase ?? ''}/google.html`
    const fail = () => res.redirect(`${page}#error`)
    if (!cfg) return fail()
    const state = typeof req.query.state === 'string' ? req.query.state : ''
    const code = typeof req.query.code === 'string' ? req.query.code : ''
    if (!/^[\w-]{10,80}$/.test(state)) return fail()

    const token = cookieToken(req)
    if (!token) return fail()
    const pending = await store.transaction(async tx => {
      const p = await tx.get<Authorization>(oauthKey(state))
      if (!p?.invite || !p.session) return null
      const a = Buffer.from(sha256hex(token))
      const b = Buffer.from(p.session)
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null
      // Only the initiating browser can spend this state, even on denial.
      await tx.remove(oauthKey(state))
      if (Date.now() >= p.createdAt + OAUTH_TTL_MS || !await invitedOwner(tx, p.invite)) return null
      return p
    })
    if (!pending) return fail()
    // Google codes are opaque and often start with "4/". The token request
    // form-encodes the decoded value; don't treat it as a base64url token.
    if (req.query.error !== undefined || !/^[\x21-\x7e]{10,2048}$/.test(code)) return fail()

    let tokens: Record<string, unknown>
    try {
      const exchanged = await postForm('https://oauth2.googleapis.com/token', {
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: cfg.redirectUri,
        code_verifier: pending.verifier,
      })
      if (exchanged.status !== 200) return fail()
      tokens = exchanged.body
    } catch {
      return fail()
    }
    if (typeof tokens.refresh_token !== 'string' || !tokens.refresh_token ||
        typeof tokens.access_token !== 'string' || !tokens.access_token) return fail()

    // granular consent: the granted scope subset governs everything below
    const grantedScope = typeof tokens.scope === 'string' ? tokens.scope : undefined
    const services = grantedServices(grantedScope)
    // identity scope plus at least one real service, or the connect is useless
    if (!emailScopeGranted(grantedScope) || services.length === 0) return fail()

    let email: string
    try {
      // account email via Google userinfo (works for every consent subset)
      const userinfo = await getJson('https://openidconnect.googleapis.com/v1/userinfo', tokens.access_token)
      if (userinfo.status !== 200 || typeof userinfo.body.email !== 'string' || !userinfo.body.email) return fail()
      email = userinfo.body.email.slice(0, 120)
    } catch {
      return fail()
    }

    const connectionId = randomBytes(8).toString('hex')
    const refresh = encrypt(cfg.key, tokens.refresh_token)
    const { planId, phoneHash, ownerChatId } = pending.invite
    const linked = await store.transaction(async tx => {
      // The chat, STOP status or latest invitation may have changed while
      // Google was responding. Never install a grant for a stale destination.
      const now = Date.now()
      const owner = await invitedOwner(tx, pending.invite)
      if (!owner || now >= pending.createdAt + OAUTH_TTL_MS ||
          !await tx.insert(planLinkKey(planId), connectionId, expiry())) return false
      await tx.remove(latestKey(planId))
      const acc: GmailAccount = {
        connectionId, stage: 'connected', email, services, refresh, consentAt: now,
        planId, phoneHash, ownerChatId, sessionHash: pending.session,
      }
      await tx.put(sessionKey(pending.session), connectionId, now + COOKIE_AGE_MS)
      if (services.includes('gmail')) {
        acc.watermark = now
        const pollAt = now + 2_000
        acc.pollJobId = pollJobId(connectionId, pollAt)
        await tx.enqueue({ id: acc.pollJobId, kind: 'gmail-poll', payload: { connectionId }, runAt: pollAt })
        acc.reviewJobId = `gmail-review:${connectionId}`
        await tx.enqueue({ id: acc.reviewJobId, kind: 'gmail-review', payload: { planId, connectionId }, runAt: now + 3_000 })
      }
      await rescheduleRevoke(tx, acc, now)
      const names = { gmail: 'Gmail', calendar: 'Calendar', tasks: 'Tasks' }
      const enabled = new Intl.ListFormat('en').format(services.map(s => names[s]))
      const review = services.includes('gmail') ? ' I’ll check up to 25 subjects and snippets from the last week for things worth flagging, then watch for new mail.' : ''
      await enqueueOut(tx, planId, ownerChatId, {
        type: 'send', to: owner,
        text: `Google connected. I can now use ${enabled}.${review} Text “disconnect Google” any time to unlink it.`,
      }, false, '', now, `google-connected:${connectionId}`, undefined, { googleConnectionId: connectionId })
      return true
    })
    if (!linked) return fail()
    res.redirect(`${page}#connected`)
  })

  router.post('/disconnect', async (req, res) => {
    emptyBody.parse(req.body ?? {})
    const token = cookieToken(req)
    const connId = await sessionConnection(store, req)
    if (!connId || !token) throw new ServiceError(401, 'No Gmail connection on this browser.')
    const now = Date.now()
    await store.transaction(async (tx) => {
      const acc = await tx.get<GmailAccount>(accountKey(connId))
      if (acc) await disconnectAccount(tx, acc, now)
      await tx.remove(sessionKey(sha256hex(token)))
    })
    res.clearCookie(COOKIE, { path: req.baseUrl })
    res.json({ ok: true })
  })

  return router
}
