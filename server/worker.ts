// Durable live-job orchestration for aurelia.
//
// Connects the pure state machine in live.ts to the transactional store and
// the provider IO (send/extract). Owns:
//   - plan persistence with bounded retention (rolling, max 7 days)
//   - contact->plan, chat->phone, alias->plan and code->plan indexes
//   - inbound routing (texts, delivery receipts, forwarded email)
//   - the durable outbox: every send is an 'out' job with a deterministic
//     provider idempotency key, gated again at dispatch time
//   - scheduled task jobs (nudge/checkin/reminder) with a key->active-job
//     mapping so reschedules cancel exactly the superseded job
//   - dedup of inbound processing, the STOP gate, sanitized telemetry
//
// All network IO happens outside store transactions. A job that throws is
// retried by the caller (max 4 attempts); terminal send failures are folded
// back into the plan so the owner is told.
//
// Job kinds:
//   'linq'  payload LinqInput (see adapters.ts) — inbound text or receipt
//   'email' payload EmailInput — forwarded booking mail, alias is local part
//   'task'  payload TaskPayload — a scheduled nudge/checkin/reminder firing
//   'out'   payload OutPayload — one outbound send, idempotent by key

import { createHash } from 'node:crypto'
import type { Job, Store, Tx } from './store.ts'
import type { Extract as ExtractFn, Extraction, Turn } from '../shared/contract.ts'
import type { LinqInput } from './adapters.ts'
import { trackEnrollment } from './telemetry.ts'
import {
  applyOwner, declinesGoogle, googleReply, introduceOwner, nextAudible, offlineThink, ownerTurn, privateGoogleText,
  rememberConversation, reminderText, reminderValid,
  type OwnerTurn, type Personal, type Think,
} from './assistant.ts'
import type { BrowserSession } from './browser-session.ts'
import { browserTick, issueHandoff, prepareBrowser, validHandoff } from './handoff.ts'
import { followupCommand } from './followup.ts'
import { reviewMail } from './mail-review.ts'
import { modelConfig } from './model.ts'
import { finishReview, recentInbox, reviewAccount, disconnectGmail, googleAccount, isGmailActive, issueGoogleLink, processGmailJob, validGoogleInvite } from './gmail.ts'
import { clearPreview, GOOGLE_UNAVAILABLE, validPreview } from './google-consent.ts'
import { enqueueOut, type OutPayload, type OwnerGate, type SendEffect } from './outbox.ts'
import {
  canSend,
  createPlan,
  needsFacts,
  newId,
  reduce,
  type Effect,
  type LiveInput,
  type Plan,
} from './live.ts'

export type TaskPayload = { planId: string; key: string }

export type { OutPayload } from './outbox.ts'

export type IO = {
  browser?: BrowserSession
  send: (chatId: string, text: string, key: string) => Promise<string>
  read: ExtractFn
  think?: Think
  timezone: string
  domain?: string
}

// ---------------------------------------------------------------------------
// keys, retention, small helpers
// ---------------------------------------------------------------------------

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000 // bounded retention: max 7 days
const expiry = () => Date.now() + RETENTION_MS

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex')

type Contact = { planId: string; chatId: string }
export type PlanState = Personal & {
  plan: Plan; lastEventAt: number; tasks: Record<string, string>
  gmailRevision?: { id: string; revision: number }
}

// ---------------------------------------------------------------------------
// pending-read barrier
// ---------------------------------------------------------------------------
// Persist each unread event before provider I/O. A crash or overlapping
// retry must not allow YES or a queued correction to race a newer change.
type ReadBarrier = { at: number; event: string; until: number }
const BARRIER_TTL_MS = 15 * 60_000
const barrierKey = (planId: string) => `barrier:${planId}`
async function unread(tx: Tx, planId: string, now: number) {
  const entries = await tx.get<ReadBarrier[]>(barrierKey(planId))
  return (entries ?? []).filter(b => b.until > now)
}
async function beginRead(tx: Tx, planId: string, event: string, at: number, now: number) {
  const entries = await unread(tx, planId, now)
  if (!entries.some(b => b.event === event)) {
    entries.push({ event, at, until: now + BARRIER_TTL_MS })
    await tx.put(barrierKey(planId), entries, expiry())
  }
}

const planKey = (id: string) => `plan:${id}`
// phones are hashed in key names; raw numbers live only inside bounded docs
const contactKey = (phone: string) => `contact:${sha256hex(phone)}`
const chatKey = (chatId: string) => `chat:${chatId}`
const codeKey = (code: string) => `code:${code.toUpperCase()}`
const aliasKey = (local: string) => `alias:${local.toLowerCase()}`
const stopKey = (phone: string) => `stop:${sha256hex(phone)}`
const resumedKey = (phone: string) => `resumed:${sha256hex(phone)}`
const aliasLocal = (alias: string) => alias.split('@')[0]

const JOIN_RE = /^join\s+([A-Za-z0-9-]+)(?:\s+(.+))?$/i
const START_RE = /^start$/i
const STOP_RE = /^(stop|delete)\b/i
const YES_RE = /^yes\b/i

// Inbound dedup keys are namespaced per channel so a Linq event id, an RFC
// Message-ID and an internal job id can never collide. Email ids are
// additionally scoped to the receiving alias AND hashed: one forwarded
// message delivered to several plan aliases is one event PER plan (never a
// cross-plan collision), and raw message content/ids stay out of key names.
const linqDedupId = (id: string) => `linq:${id}`
const emailDedupId = (alias: string, id: string) => `email:${alias.toLowerCase()}:${sha256hex(id).slice(0, 48)}`
// A repeat forward often has a fresh Message-ID. Bind the normalized body to
// the first event before reading, so only that event's own retries can run.
async function firstCopy(tx: Tx, planId: string, text: string, event: string) {
  const body = text.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
    .replace(/^(?:fwd?:\s*)+/, '').replace(/[.!]+$/, '')
  const key = `mail-body:${planId}:${sha256hex(body)}`
  return await tx.insert(key, event, expiry()) || await tx.get(key) === event
}
const joinCode = (raw: string) => {
  const m = JOIN_RE.exec(raw)
  return m ? m[1].replace(/[^A-Za-z0-9]/g, '').toUpperCase() : null
}

// ---------------------------------------------------------------------------
// accepted-send receipt binding
// ---------------------------------------------------------------------------
// When the provider accepts an approved correction send we persist
// vendor message id -> (planId, target phone, chatId, approvalId) with the
// same 7-day bounded retention. A delivered/failed receipt is honoured only
// if its vendor messageId AND chatId match a record; receipts for unknown or
// expired message ids (or any other delivery in the chat) are skipped.
type SendRecord = { planId: string; target: string; chatId: string; approvalId: string }
const msgKey = (vendorMessageId: string) => `msg:${sha256hex(vendorMessageId).slice(0, 48)}`

/** Sanitized mirror vocabulary — never names, phones, codes or message text. */
export const MIRROR_SUMMARIES = new Set([
  'Plan created',
  'Plan deleted',
  'Plan updated',
  'Member joined',
  'Member left',
  'Correction proposed',
  'Correction approved',
  'Correction sent',
  'Correction delivered',
  'Correction failed',
  'Reminder set',
  'Reminder sent',
  'Check-in sent',
  'Email received',
])

const addMirror = async (tx: Tx, turns: Turn[]): Promise<void> => {
  if (turns.length === 0) return
  for (const t of turns) if (!MIRROR_SUMMARIES.has(t.summary)) throw new Error(`mirror summary not allowed: ${t.summary}`)
  const cur = (await tx.get<Turn[]>('mirror')) ?? []
  await tx.put('mirror', [...cur, ...turns].slice(-5), expiry()) // newest 5 only
}

// What the reduce() transition was, in sanitized terms.
const summarize = (
  input: LiveInput,
  before: Plan,
  after: Plan,
  effects: Effect[],
  now: number,
): Turn[] => {
  const turns: Turn[] = []
  const push = (direction: 'in' | 'out', summary: string) => turns.push({ direction, summary, at: now })
  if (input.kind === 'email') push('in', 'Email received')
  if (after.revision > before.revision) push('in', 'Plan updated')
  for (const [phone, m] of Object.entries(after.members)) {
    const was = before.members[phone]
    if (m.optedIn && !was?.optedIn) push('in', 'Member joined')
    else if (!m.optedIn && was?.optedIn) push('in', 'Member left')
  }
  for (const a of after.approvals) {
    const prev = before.approvals.find((b) => b.id === a.id)
    if (a.state === 'used' && prev && prev.state !== 'used')
      push('out', a.kind === 'correction' ? 'Correction approved' : 'Reminder set')
    if (a.kind === 'correction' && a.state === 'pending' && prev?.state === 'staged')
      push('out', 'Correction proposed')
  }
  if (input.kind === 'delivered' && effects.some((f) => f.type === 'send')) push('in', 'Correction delivered')
  if (input.kind === 'failed' && effects.some((f) => f.type === 'send')) push('in', 'Correction failed')
  return turns
}

// ---------------------------------------------------------------------------
// outbox + schedule plumbing (inside the applying transaction)
// ---------------------------------------------------------------------------

const removePlan = async (tx: Tx, plan: Plan, state: PlanState): Promise<void> => {
  await disconnectGmail(tx, plan.id)
  await clearPreview(tx, plan.id)
  await tx.remove(planKey(plan.id))
  await tx.remove(barrierKey(plan.id))
  await tx.remove(codeKey(plan.code))
  if (plan.alias) await tx.remove(aliasKey(aliasLocal(plan.alias)))
  // indexes are removed only while they still point at THIS plan: a member
  // (or owner) who re-enrolled into a newer plan keeps that routing
  const releasePhone = async (phone: string, chatId: string | undefined) => {
    const cur = await tx.get<Contact>(contactKey(phone))
    if (cur && cur.planId === plan.id) await tx.remove(contactKey(phone))
    if (chatId) {
      const curChat = await tx.get<string>(chatKey(chatId))
      if (curChat === phone) await tx.remove(chatKey(chatId))
    }
  }
  await releasePhone(plan.owner, plan.ownerChatId || undefined)
  for (const [phone, m] of Object.entries(plan.members)) await releasePhone(phone, m.chatId || undefined)
  for (const id of Object.values(state.tasks)) await tx.cancel(id)
}

// ---------------------------------------------------------------------------
// the applying transaction: dedup + reduce + persist + effects, atomically
// ---------------------------------------------------------------------------

type Route =
  | { action: 'plan'; planId: string; gmailId?: string; mailAlert?: string }
  | { action: 'help'; text: string }

async function applyInput(
  store: Store,
  job: Job,
  io: IO,
  now: number,
  input: LiveInput,
  route: Route,
  facts: Extraction | undefined,
  readFailed = false,
  dedupId = job.id,
  personal?: OwnerTurn,
): Promise<void> {
  if (route.action === 'help') {
    // plan-less reply through the initiating chat; still durable + idempotent
    await store.transaction(async (tx) => {
      if (!(await tx.insert(`done:in:${dedupId}`, true, expiry()))) return
      await enqueueOut(tx, null, input.chatId, { type: 'send', to: input.from, text: route.text }, false, '', now, job.id)
    })
    return
  }

  await store.transaction(async (tx) => {
    // dedup this inbound event atomically with everything below: a repeat of
    // the same provider event (new job, same id) never processes twice
    if (!(await tx.insert(`done:in:${dedupId}`, true, expiry()))) return

    const state = await tx.get<PlanState>(planKey(route.planId))
    if (!state) return // plan vanished between routing and applying

    // lastEventAt is a PLAN-CHANGE watermark only. It is advanced solely by
    // inputs that can change the plan (an extraction judging the content a
    // change, an explicit cancellation that pauses it, or an uncertain state
    // that voids open approvals), and solely by the event's own arrival time
    // — never by worker `now` (a retried job would otherwise roll time
    // forward past legitimate in-between events), never by email Date headers
    // (SMTP arrival time is what counts), and never by acknowledgements,
    // YES/NO/EDIT, joins, jobs, receipts or unrelated chatter. STOP/DELETE,
    // YES/NO/EDIT, joins and acknowledgements always reach reduce()
    // regardless of ordering; only plan-changing content is suppressed as
    // stale.
    const barriers = await unread(tx, route.planId, now)
    if (input.kind === 'text' || input.kind === 'email') {
      const revoked = (route.gmailId && !await isGmailActive(tx, route.planId, route.gmailId)) ||
        (input.kind === 'text' && !STOP_RE.test(input.text.trim()) && input.at < (await tx.get<number>(resumedKey(input.from)) ?? 0))
      const isPlanChange = !revoked &&
        (facts?.kind === 'change' || facts?.kind === 'uncertain' || facts?.kind === 'cancelled')
      if (barriers.length && (facts || personal)) {
        const remaining = barriers.filter(b => b.event !== dedupId && (!isPlanChange || b.at >= input.at))
        if (remaining.length) await tx.put(barrierKey(state.plan.id), remaining, expiry())
        else await tx.remove(barrierKey(state.plan.id))
      }
      if (revoked) return
      // an affirmative owner decision taken while a message is unread cannot
      // stand: consume it (no double-processing) and ask the owner to repeat
      // it once the pending read resolves. STOP/NO/EDIT are unaffected.
      if (
        !facts && !personal && barriers.some(b => b.event !== dedupId) &&
        input.kind === 'text' &&
        input.from === state.plan.owner &&
        YES_RE.test(input.text.trim())
      ) {
        await enqueueOut(
          tx,
          state.plan.id,
          input.chatId,
          {
            type: 'send',
            to: state.plan.owner,
            text: `Hold on — I'm still reading a newer message about the plan, so I haven't approved that. I'll sort it in a moment; then reply YES again if it still looks right.`,
          },
          false,
          '',
          now,
          job.id,
        )
        return
      }
      if (isPlanChange && input.at < state.lastEventAt) return
      if (isPlanChange) state.lastEventAt = Math.max(state.lastEventAt, input.at)
    }

    // scheduled task firing: only the ACTIVE job for this key may act.
    // A superseded job that was already leased when it was cancelled can
    // still be claimed later — revalidate and clear the mapping on firing.
    if (input.kind === 'job' && input.key) {
      if (state.tasks[input.key] !== job.id) return
      delete state.tasks[input.key]
    }

    const before = state.plan
    const fullInput: LiveInput = facts ? { ...input, facts } : input
    let ownerGate: OwnerGate | undefined
    let setupRequested = false
    let after: Plan | null = before
    const effects: Effect[] = []
    if (personal && personal.kind !== 'trial') {
      if (input.from !== before.owner || input.chatId !== before.ownerChatId || await tx.get(stopKey(before.owner)) != null) return
      const reply = await applyOwner(tx, state, personal, input.text.trim(), input.at, now)
      if (reply.cancel) effects.push({ type: 'cancel', key: reply.cancel })
      if (reply.schedule) {
        effects.push({ type: 'schedule', key: reply.schedule.id, at: reply.schedule.fireAt, revision: before.revision })
        await addMirror(tx, [{ direction: 'out', summary: 'Reminder set', at: now }])
      }
      if (personal.kind === 'messages' && input.at >= (state.previousAt ?? 0)) {
        const link = await issueHandoff(tx, before, now)
        if (link) {
          ownerGate = { handoff: link.digest }
          if (link.rejoin) reply.text = 'I’ve paused in the same browser. Rejoin before the original session ends. Keep this link private.'
          reply.text += '\n' + link.url
        } else reply.text = 'Google Messages pairing isn’t available on this server.'
      }
      if (reply.previewId) ownerGate = { previewId: reply.previewId }
      setupRequested = !!reply.setup
      effects.push({ type: 'send', to: before.owner, text: reply.text })
    } else if (input.kind === 'job' && input.key?.startsWith('personal_')) {
      const r = state.reminders?.find(item => item.id === input.key)
      if (r && now >= r.fireAt && reminderValid(r, now) && nextAudible(before, now) === now) {
        ownerGate = { reminderId: r.id }
        effects.push({ type: 'send', to: before.owner, text: reminderText(before, r) })
      }
    } else {
      const result = reduce(before, personal?.kind === 'trial' ? { ...fullInput, text: 'TRIAL' } : fullInput, now)
      after = result.plan
      effects.push(...result.effects)
      if (input.kind === 'text' && input.from === before.owner && input.at >= (state.previousAt ?? 0)) {
        delete state.previous
        state.previousAt = input.at
      }
    }

    // inference failed terminally: the message is still processed (nothing
    // is dropped) and reduce() was fed a safe uncertain state — no model
    // text, no guessed facts — which already voided affected open approvals
    // and produced the owner-facing hint. If no owner-bound send came out of
    // that (e.g. the sender's opt-out raced in between), fall back to one
    // short retry hint so the change can be repeated by a human — never two.
    if (readFailed && input.kind === 'text' && !effects.some((f) => f.type === 'send' && f.to === before.owner)) {
      const name = before.members[input.from]?.name ?? 'one of your guests'
      effects.push({
        type: 'send',
        to: before.owner,
        text:
          input.from === before.owner
            ? `I couldn't read that properly — if it was a plan change, text me the new time again and I'll take it from there.`
            : `I couldn't read ${name}'s message properly. If it was about the plan, ask them to repeat it — or just text me the new time yourself.`,
      })
    }

    if (after === null) {
      await removePlan(tx, before, state)
      await addMirror(tx, [{ direction: 'in', summary: 'Plan deleted', at: now }])
      return
    }

    if (route.gmailId && after.revision !== before.revision) {
      state.gmailRevision = { id: route.gmailId, revision: after.revision }
    }
    if (route.gmailId && route.mailAlert && !effects.some(f => f.type === 'send' || (f.type === 'schedule' && f.key.startsWith('nudge:')))) {
      effects.push({ type: 'send', to: after.owner, text: route.mailAlert })
    }

    // A STOP marker is cleared only by a valid re-enrolment strictly newer
    // than the marker: a successful exact START as owner, or a JOIN whose
    // code actually matched THIS plan and left the sender an active member.
    // An invalid JOIN, a stale START/JOIN, or a bare command word that
    // changed nothing never clears the opt-out.
    const rawText = input.kind === 'text' ? input.text.trim() : ''
    const validEnrol =
      rawText !== '' &&
      ((START_RE.test(rawText) && input.from === after.owner) ||
        (joinCode(rawText) === after.code.toUpperCase() && after.members[input.from]?.optedIn === true))
    if (validEnrol) {
      const marker = await tx.get<number>(stopKey(input.from))
      if (marker != null && input.at > marker) {
        // Future deliveries may carry previously unseen texts from before
        // consent was restored. Keep a timestamp even after clearing STOP.
        await tx.put(resumedKey(input.from), input.at, expiry())
        await tx.remove(stopKey(input.from))
      }
      if (!before.members[input.from]?.optedIn && input.from !== after.owner &&
          (marker == null || input.at > marker)) await trackEnrollment(tx, input.from, now)
    }

    state.plan = after
    if (facts?.kind === 'uncertain') {
      // An approval already consumed by YES may still be queued for dispatch.
      for (const member of Object.values(after.members)) {
        if (member.sent !== after.time) member.lastSentApprovalId = null
      }
    }

    // schedule/cancel effects first: they mutate the key->active-job mapping
    // that is persisted with the plan state
    const sends: SendEffect[] = []
    for (const fx of effects) {
      if (fx.type === 'cancel') {
        const id = state.tasks[fx.key]
        if (id) {
          await tx.cancel(id)
          delete state.tasks[fx.key]
        }
      } else if (fx.type === 'schedule') {
        const prev = state.tasks[fx.key]
        if (prev) await tx.cancel(prev) // reschedule cancels the superseded job
        const id = newId('task') // unique per schedule
        const payload: TaskPayload = { planId: after.id, key: fx.key }
        await tx.enqueue({ id, kind: 'task', payload, runAt: fx.at })
        state.tasks[fx.key] = id
      } else {
        sends.push(fx)
      }
    }

    // Creation precedes inference. Consume the flag with the first private
    // outbox write, so retries and older conversations can't re-introduce us.
    const privateReply = input.kind === 'text' && input.from === after.owner && input.chatId === after.ownerChatId
      ? sends.find(s => s.to === after.owner) : undefined
    let inviteDigest: string | undefined
    if (privateReply) {
      const first = !!state.introPending
      delete state.introPending
      const ordinary = personal?.kind === 'remind' || personal?.kind === 'promise' ||
        (personal?.kind === 'reply' && personal.remember)
      if (first && personal?.kind !== 'disconnect' && !googleReply.test(rawText) && !privateGoogleText(rawText)) {
        privateReply.text = introduceOwner(privateReply.text)
        if (!declinesGoogle(rawText)) state.offerGoogle = true
      }
      // Never feed a private URL, approval or inbox excerpt back to the model.
      if (ordinary) rememberConversation(state, rawText, privateReply.text, input.at)
      const offer = !first && state.offerGoogle && ordinary && input.at >= (state.previousAt ?? 0) &&
        !(personal?.kind === 'reply' && personal.clarify)
      if (offer || setupRequested) {
        delete state.offerGoogle
        const url = await issueGoogleLink(tx, after.id, after.owner, after.ownerChatId)
        if (url) {
          inviteDigest = sha256hex(new URL(url).hash.slice(1))
          if (!setupRequested) privateReply.text += '\n\nwant a heads-up about deadlines or plans buried in your inbox? you can connect Google if you like.'
          privateReply.text += ` private link, good for 15 minutes:\n${url}`
        } else if (setupRequested) {
          privateReply.text = await googleAccount(tx, after.id)
            ? 'Google is already connected. To switch accounts, text “disconnect Google” first.' : GOOGLE_UNAVAILABLE
        }
      }
    }
    await tx.put(planKey(after.id), state, expiry())

    // indexes, rolling retention refreshed on activity. A phone must never be
    // indexed onto a plan it has stopped, and a late event from an older plan
    // must never overwrite routing that points at a newer plan — only a fresh
    // enrolment (JOIN/START) may claim a phone away from another live plan.
    const isEnrolEvent =
      input.kind === 'text' &&
      (START_RE.test(input.text.trim()) || JOIN_RE.test(input.text.trim()))
    const canIndexPhone = async (phone: string): Promise<boolean> => {
      if (isEnrolEvent) return true
      const cur = await tx.get<Contact>(contactKey(phone))
      return !cur || cur.planId === after.id || !(await tx.get<PlanState>(planKey(cur.planId)))
    }
    await tx.put(codeKey(after.code), after.id, expiry())
    if (after.alias) await tx.put(aliasKey(aliasLocal(after.alias)), after.id, expiry())
    if (await canIndexPhone(after.owner)) {
      await tx.put(contactKey(after.owner), { planId: after.id, chatId: after.ownerChatId }, expiry())
      if (after.ownerChatId) await tx.put(chatKey(after.ownerChatId), after.owner, expiry())
    }
    for (const [phone, m] of Object.entries(after.members)) {
      if (!m.optedIn) {
        // opted out: drop any index pointing at this plan — never overwrite
        // a newer plan's entry (their re-enrolment there wins)
        const cur = await tx.get<Contact>(contactKey(phone))
        if (cur && cur.planId === after.id) await tx.remove(contactKey(phone))
        if (m.chatId) {
          const curChat = await tx.get<string>(chatKey(m.chatId))
          if (curChat === phone) await tx.remove(chatKey(m.chatId))
        }
        continue
      }
      if (!m.chatId) continue
      if (await canIndexPhone(phone)) {
        await tx.put(contactKey(phone), { planId: after.id, chatId: m.chatId }, expiry())
        await tx.put(chatKey(m.chatId), phone, expiry())
      }
    }

    // outbound effects -> durable outbox jobs
    const isCheckin = input.kind === 'job' && (input.key ?? '').startsWith('checkin:')
    const isReminder = input.kind === 'job' && /^(?:(?:reminder|slides):|personal_)/.test(input.key ?? '')
    const fromJob = input.kind === 'job'
    for (const s of sends) {
      const chatId = s.to === after.owner ? after.ownerChatId : after.members[s.to]?.chatId
      if (!chatId) continue
      // every send caused by a scheduled task firing carries the revision it
      // was validated against, so dispatch rechecks it with canSend
      const eff: SendEffect =
        fromJob && !ownerGate && !s.followupId && s.revision === undefined ? { ...s, revision: after.revision } : s
      const counted =
        eff.approvalId != null || // approved correction send to a recipient
        ((isCheckin || isReminder) && eff.to === after.owner) // actual check-in/reminder dispatch
      const summary =
        eff.approvalId != null
          ? 'Correction sent'
          : isCheckin && eff.to === after.owner
            ? 'Check-in sent'
            : isReminder && eff.to === after.owner
              ? 'Reminder sent'
              : ''
      const notice = !personal && s.to === after.owner && after.approvals.find(a => a.state === 'pending' && s.text.includes(`YES ${a.code}`))
      const gmailId = route.gmailId ?? (notice && state.gmailRevision?.revision === after.revision ? state.gmailRevision.id : undefined)
      const runAt = gmailId ? nextAudible(after, now) : now
      if (!Number.isFinite(runAt)) continue
      const gate = gmailId ? { gmailId } : ownerGate
      await enqueueOut(tx, after.id, chatId, eff, counted, summary, runAt, job.id, notice ? notice.id : undefined,
        s === privateReply && inviteDigest ? { ...gate, googleInvite: inviteDigest } : gate)
    }

    await addMirror(tx, summarize(fullInput, before, after, effects, now))
  })
}

// ---------------------------------------------------------------------------
// kind-specific entry points
// ---------------------------------------------------------------------------

async function processLinq(store: Store, job: Job, io: IO, now: number): Promise<void> {
  const input = job.payload as LinqInput

  // delivery receipts: honoured only when the vendor messageId AND chat
  // match the record persisted when that send was accepted. Anything else —
  // an unknown id, an unrelated delivery in the same chat, an expired
  // record — is skipped. Identity never comes from the payload's handle.
  if (input.kind !== 'text') {
    type Binding = { planId: string; target: string; approvalId: string } | null
    const binding = await store.transaction(async (tx): Promise<Binding> => {
      const rec = await tx.get<SendRecord>(msgKey(input.messageId))
      if (!rec || rec.chatId !== input.chatId) return null
      return { planId: rec.planId, target: rec.target, approvalId: rec.approvalId }
    })
    if (!binding) return
    const live: LiveInput = {
      kind: input.kind,
      at: input.at,
      from: binding.target,
      chatId: input.chatId,
      text: '',
      approvalId: binding.approvalId,
    }
    await applyInput(store, job, io, now, live, { action: 'plan', planId: binding.planId }, undefined, false, linqDedupId(input.id))
    return
  }

  const raw = input.text.trim()
  const isStop = STOP_RE.test(raw)
  const join = JOIN_RE.exec(raw)
  const event = linqDedupId(input.id)
  const live: LiveInput = { kind: 'text', at: input.at, from: input.from, chatId: input.chatId, text: input.text }

  type Routing = { route: Route; read?: PlanState }
  const routed = await store.transaction(async (tx): Promise<Routing | null> => {
    if (!raw || await tx.get(`done:in:${event}`)) return null
    // STOP/DELETE is recorded BEFORE any processing of this event; monotonic
    if (isStop) {
      const cur = await tx.get<number>(stopKey(input.from))
      if (cur == null || input.at > cur) await tx.put(stopKey(input.from), input.at, expiry())
    }

    const contact = await tx.get<Contact>(contactKey(input.from))
    const stoppedAt = await tx.get<number>(stopKey(input.from))
    if (!isStop && stoppedAt != null && (input.at <= stoppedAt || (!join && !START_RE.test(raw)))) return null
    if (!isStop && input.at < (await tx.get<number>(resumedKey(input.from)) ?? 0)) return null
    // A leased guest message must never start its own conversation or land
    // in a different plan if the original membership vanished during backoff.
    const bindingKey = `read-plan:${event}`
    const binding = await tx.get<string>(bindingKey)
    if (binding && binding !== contact?.planId) return null
    let planId: string
    if (contact) {
      // strong identity binding: phone AND chat must both match
      if (contact.chatId !== input.chatId) return null
      planId = contact.planId
    } else if (join) {
      const code = join[1].replace(/[^A-Za-z0-9]/g, '').toUpperCase()
      const target = await tx.get<string>(codeKey(code))
      if (!target) return { route: { action: 'help', text: `I don't know that code — check it with whoever invited you.` } }
      planId = target
    } else {
      if (isStop) return null
      if (/^join\b/i.test(raw)) return { route: { action: 'help', text: 'What’s the invitation code? Text JOIN followed by the code and your name.' } }
      // Establish the private conversation before any slow read. A retry or a
      // follow-up then resolves to the same owner, including Google setup.
      const plan = createPlan(input.from, input.chatId, now, io.timezone, io.domain)
      planId = plan.id
      await tx.put(planKey(planId), { plan, lastEventAt: 0, tasks: {}, introPending: true }, expiry())
      await tx.put(contactKey(input.from), { planId, chatId: input.chatId }, expiry())
      await tx.put(chatKey(input.chatId), input.from, expiry())
      await trackEnrollment(tx, input.from, now)
      await addMirror(tx, [{ direction: 'in', summary: 'Plan created', at: now }])
    }

    const route: Route = { action: 'plan', planId }
    const state = await tx.get<PlanState>(planKey(planId))
    if (!state) return null
    const owner = input.from === state.plan.owner
    if (owner && state.plan.ownerChatId !== input.chatId) return null
    if (!owner && !isStop && (/https?:\/\//i.test(raw) || /^connect my google\b/i.test(raw))) return null
    if (!isStop && (googleReply.test(raw) || privateGoogleText(raw))) {
      if (!owner) return null
      if (YES_RE.test(raw) && (await unread(tx, planId, now)).length) return { route }
      return { route, read: state }
    }
    if (owner && (followupCommand(raw) === 'done' || declinesGoogle(raw))) return { route, read: state }
    // In a conversation, a simple yes or no can answer a question. Keep
    // approvals (including expired codes) exclusively on the deterministic path.
    const chatting = owner && /^(?:yes|no)\b/i.test(raw) && !/^(?:yes|no)\s+[a-z0-9]{4}\b/i.test(raw) &&
      !state.plan.approvals.some(a => a.state === 'pending') && !await tx.get(`google-preview:${planId}`)
    if (!chatting && !needsFacts(state.plan, live)) return { route }
    if (!binding) await tx.put(bindingKey, planId, expiry())
    await beginRead(tx, planId, event, input.at, now)
    return { route, read: state }
  })
  if (!routed) return

  // network outside the transaction
  let facts: Extraction | undefined
  let readFailed = false
  let personal: OwnerTurn | undefined
  if (routed.read) {
    const { plan } = routed.read
    try {
      if (plan.owner === input.from) {
        personal = await ownerTurn(store, io.think ?? offlineThink, routed.read, raw, now, input.at, event) ?? undefined
      }
      if (!personal) facts = await io.read(input.text, { venue: plan.venue, time: plan.time, source: 'text' })
    } catch (err) {
      if (job.attempts < 4) throw err
      // terminal: the message is still processed — never dropped. Feed a safe
      // uncertain state (no model text, no guessed facts) so affected open
      // approvals are invalidated and the owner gets exactly one retry hint.
      // This applies even before a plan exists: a first message is NEVER
      // silently created from scanTime after a failed read — the owner gets
      // the single safe hint and can repeat it.
      readFailed = true
      facts = { kind: 'uncertain', time: null, quote: '' }
    }
  }

  await applyInput(store, job, io, now, live, routed.route, facts, readFailed, event, personal)
}

// Drain previously accepted alias jobs. Gmail is the only live inbox source.
type EmailInput = { alias: string; id: string; at: number; text: string }
async function processEmail(store: Store, job: Job, io: IO, now: number): Promise<void> {
  const input = job.payload as EmailInput
  const dedupId = emailDedupId(input.alias, input.id)
  const routed = await store.transaction(async tx => {
    const planId = await tx.get<string>(aliasKey(input.alias))
    if (!planId || await tx.get<boolean>(`done:in:${dedupId}`)) return null
    const state = await tx.get<PlanState>(planKey(planId))
    if (!state || !await firstCopy(tx, planId, input.text, dedupId) || input.at < state.lastEventAt) return null
    await beginRead(tx, planId, dedupId, input.at, now)
    return { planId, ctx: { venue: state.plan.venue, time: state.plan.time } }
  })
  if (!routed) return
  let facts: Extraction
  try {
    facts = await io.read(input.text, { ...routed.ctx, source: 'email' })
  } catch (err) {
    if (job.attempts < 4) throw err
    facts = { kind: 'uncertain', time: null, quote: '' }
  }
  const live: LiveInput = { kind: 'email', at: input.at, from: 'inbound', chatId: 'email', text: input.text }
  await applyInput(store, job, io, now, live, { action: 'plan', planId: routed.planId }, facts, false, dedupId)
}

async function processFirstReview(store: Store, job: Job, now: number) {
  const messages = await recentInbox(store, job)
  if (!messages) return
  const { planId } = job.payload as { planId: string }
  const zone = await store.transaction(async tx => {
    if (!await reviewAccount(tx, job)) return
    return (await tx.get<PlanState>(planKey(planId)))?.plan.timezone
  })
  if (!zone) return
  const items = await reviewMail(messages, now, zone, modelConfig())
  const text = items.length
    ? 'From your recent mail:\n' + items.map(({ quote }, i) => `${i + 1}. “${quote}”`).join('\n')
    : 'I didn’t spot anything that needs your attention. I’ll keep an eye out and let you know if that changes.'

  await store.transaction(async tx => {
    const account = await reviewAccount(tx, job)
    if (!account) return
    const state = await tx.get<PlanState>(planKey(planId))
    if (!state) return
    const { plan } = state
    await enqueueOut(tx, planId, plan.ownerChatId, {
      type: 'send', to: plan.owner, text,
    }, false, '', nextAudible(plan, now), job.id, undefined, { gmailId: account.connectionId })
    await finishReview(tx, account)
  })
}

type GmailMessage = { planId: string; connectionId: string; id: string; at: number; text: string }

async function processInbox(store: Store, job: Job, io: IO, now: number) {
  const { planId, connectionId, id, at, text } = job.payload as GmailMessage
  const event = `gmail:${connectionId}:${sha256hex(id)}`
  const plan = await store.transaction(async tx => {
    if (await tx.get(`done:in:${event}`) || !await isGmailActive(tx, planId, connectionId)) return null
    const state = await tx.get<PlanState>(planKey(planId))
    if (!state || await tx.get(stopKey(state.plan.owner)) != null || !await firstCopy(tx, planId, text, event)) return null
    await beginRead(tx, planId, event, at, now)
    return state.plan
  })
  if (!plan) return

  // Inbox contents are evidence. Only a booking naming the current venue may
  // revise dinner; other deadlines stay private. Never route mail as a command.
  let facts: Extraction = { kind: 'unrelated', time: null, quote: '' }
  let mailAlert: string | undefined
  const booking = plan.time && plan.venue && plan.venue !== 'dinner' &&
    text.toLowerCase().includes(plan.venue.toLowerCase()) && /\b(?:table|dinner|booking|reservation)\b/i.test(text)
  try {
    const intent = await (io.think ?? offlineThink)(text, { now, zone: plan.timezone, source: 'gmail', reminders: [] })
    if (intent.kind === 'mail' && intent.title.trim() && text.includes(intent.title)) {
      const quote = intent.title.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 160)
      if (!/https?:|\b(?:yes|no)\s+[a-z0-9]{4,}|\b(?:instructions?|password|ignore|verification code|connect my google)\b/i.test(quote)) {
        mailAlert = `From your inbox: “${quote}”`
        if (booking) {
          facts = await io.read(text, { venue: plan.venue, time: plan.time, source: 'email' })
          if (facts.kind === 'cancelled') facts = { kind: 'uncertain', time: null, quote: '' }
        }
      }
    }
  } catch (err) {
    if (job.attempts < 4) throw err
    if (booking) facts = { kind: 'uncertain', time: null, quote: '' }
  }
  const input: LiveInput = { kind: 'email', at, from: 'inbox', chatId: 'email', text }
  await applyInput(store, job, io, now, input, { action: 'plan', planId, gmailId: connectionId, mailAlert }, facts, false, event)
}

async function processTask(store: Store, job: Job, io: IO, now: number): Promise<void> {
  const p = job.payload as TaskPayload
  const live: LiveInput = { kind: 'job', at: now, from: 'scheduler', chatId: '', text: '', key: p.key }
  await applyInput(store, job, io, now, live, { action: 'plan', planId: p.planId }, undefined)
}

async function processOut(store: Store, job: Job, io: IO, now: number): Promise<void> {
  const p = job.payload as OutPayload

  // recheck everything at dispatch time, before any network IO: this job has
  // not already completed its bookkeeping, the plan still exists, neither
  // recipient nor owner is stopped, approval/revision/quiet-hours still pass
  type Gate = { ok: boolean; chatId: string | null; held?: boolean }
  const gate = await store.transaction(async (tx): Promise<Gate> => {
    // pre-network completion gate: if the success bookkeeping for this exact
    // job already committed (a post-send retry/crash or a late duplicate
    // callback re-claimed the same job), never send or count a second time
    if ((await tx.get<boolean>(`done:${job.id}`)) != null) return { ok: false, chatId: null }
    const stopped = await tx.get<number>(stopKey(p.to))
    if (stopped != null) return { ok: false, chatId: null } // STOP gate
    if (!p.planId) return { ok: true, chatId: p.chatId } // plan-less help reply
    const state = await tx.get<PlanState>(planKey(p.planId))
    if (!state) return { ok: false, chatId: null }
    if (p.handoff || p.previewId || p.gmailId || p.reminderId || p.googleConnectionId || p.googleInvite) {
      if (p.to !== state.plan.owner || p.chatId !== state.plan.ownerChatId) return { ok: false, chatId: null }
      if (p.handoff && (await validHandoff(tx, p.planId, p.handoff, now))?.phase !== 'waiting') return { ok: false, chatId: null }
      if (p.googleInvite && !await validGoogleInvite(tx, p.planId, p.googleInvite)) return { ok: false, chatId: null }
      if (p.googleConnectionId && (await googleAccount(tx, p.planId))?.connectionId !== p.googleConnectionId) {
        return { ok: false, chatId: null }
      }
      if (p.previewId && !await validPreview(tx, p.planId, p.previewId, now)) return { ok: false, chatId: null }
      if (p.gmailId && (nextAudible(state.plan, now) !== now || !await isGmailActive(tx, p.planId, p.gmailId))) {
        return { ok: false, chatId: null }
      }
      if (p.reminderId) {
        const r = state.reminders?.find(item => item.id === p.reminderId)
        if (!r || r.fireAt > now || !reminderValid(r, now) || nextAudible(state.plan, now) !== now || p.text !== reminderText(state.plan, r)) {
          return { ok: false, chatId: null }
        }
      }
    }
    if (p.noticeId && !state.plan.approvals.some(a => a.id === p.noticeId && a.state === 'pending' && a.expiresAt > now)) {
      return { ok: false, chatId: null }
    }
    if (p.to !== state.plan.owner) {
      // the owner owns member dispatch: an owner STOP marker blocks any
      // member-bound send for this plan outright, whatever else still passes
      const ownerStopped = await tx.get<number>(stopKey(state.plan.owner))
      if (ownerStopped != null) return { ok: false, chatId: null }
    }
    if (!p.followupId && (p.approvalId || p.noticeId || p.previewId || p.counted) && (await unread(tx, p.planId, now)).length)
      return { ok: false, chatId: null, held: true }
    const effect: SendEffect = { type: 'send', to: p.to, text: p.text }
    if (p.revision !== undefined) effect.revision = p.revision
    if (p.approvalId !== undefined) effect.approvalId = p.approvalId
    if (p.followupId) effect.followupId = p.followupId
    if (!canSend(state.plan, effect, now)) return { ok: false, chatId: null }
    // identity binding: the chat on record wins over whatever the job carried
    const chatId = p.to === state.plan.owner ? state.plan.ownerChatId : state.plan.members[p.to]?.chatId
    if (!chatId) return { ok: false, chatId: null }
    return { ok: true, chatId }
  })
  if (gate.held) {
    if (job.attempts < 4) throw new Error('pending read unresolved for plan') // caller retries
    return // barrier never resolved within its bounded lifetime: silent skip
  }
  if (!gate.ok || !gate.chatId) return // revoked/superseded/stopped: silent skip
  const dispatchChatId = gate.chatId
  let outgoing = p.text
  if (p.handoff && p.planId) {
    const state = await prepareBrowser(store, p.planId, p.handoff, io.browser)
    if (state === 'skip') return
    if (state === 'failed') outgoing = 'I couldn’t open my browser. Please try again in a minute.'
  }

  let vendorMessageId: string | null = null
  try {
    vendorMessageId = await io.send(dispatchChatId, outgoing, p.key)
  } catch (err) {
    if (job.attempts < 4) throw err // caller retries with the same job
    // terminal failure: fold it back into the plan so the owner is informed
    if (p.planId && p.approvalId) {
      const live: LiveInput = { kind: 'failed', at: now, from: p.to, chatId: '', text: '', approvalId: p.approvalId }
      await applyInput(store, job, io, now, live, { action: 'plan', planId: p.planId }, undefined)
    }
    return
  }

  // success bookkeeping, deduped like everything else
  await store.transaction(async (tx) => {
    if (!(await tx.insert(`done:${job.id}`, true, expiry()))) return
    if (p.counted) await tx.count('live.completed', 1)
    if (p.planId && p.reminderId) {
      const state = await tx.get<PlanState>(planKey(p.planId))
      if (state?.reminders?.some(r => r.id === p.reminderId && r.kind === 'remind')) {
        state.reminders = state.reminders.filter(r => r.id !== p.reminderId)
        await tx.put(planKey(p.planId), state, expiry())
      }
    }
    if (p.planId && p.approvalId) {
      // the provider accepted the correction: only now may the plan mark it sent
      const state = await tx.get<PlanState>(planKey(p.planId))
      if (state) {
        const res = reduce(
          state.plan,
          { kind: 'accepted', at: now, from: p.to, chatId: '', text: '', approvalId: p.approvalId },
          now,
        )
        if (res.plan) {
          state.plan = res.plan
          await tx.put(planKey(p.planId), state, expiry())
        }
      }
      // persist vendor messageId -> (plan, target, chat, approvalId) with
      // bounded retention: delivered/failed receipts are verified against it
      if (vendorMessageId) {
        const rec: SendRecord = { planId: p.planId, target: p.to, chatId: dispatchChatId, approvalId: p.approvalId }
        await tx.put(msgKey(vendorMessageId), rec, expiry())
      }
    }
    if (p.summary) await addMirror(tx, [{ direction: 'out', summary: p.summary, at: now }])
  })
}

/**
 * Process one claimed job. Throws only for transient failures the caller
 * should retry (send/extract errors before the 4th attempt, or a member send
 * held by an unresolved pending-read barrier); everything else — dedup hits,
 * revoked sends, unknown routes, terminal failures — returns normally so the
 * caller finishes the job.
 */
export async function processJob(store: Store, job: Job, io: IO, now = Date.now()): Promise<void> {
  if (job.kind === 'browser') return browserTick(store, job, io.browser)
  if (job.kind === 'out') return processOut(store, job, io, now)
  if (job.kind === 'task') return processTask(store, job, io, now)
  if (job.kind === 'email') return processEmail(store, job, io, now)
  if (job.kind === 'gmail-review') return processFirstReview(store, job, now)
  if (job.kind === 'gmail-message') return processInbox(store, job, io, now)
  if (job.kind === 'gmail-poll' || job.kind === 'gmail-revoke') return processGmailJob(store, job, now)
  if (job.kind === 'linq') return processLinq(store, job, io, now)
  // unknown kinds are finished without effect
}
