import { randomBytes } from 'node:crypto'
import { DateTime } from 'luxon'
import type { Extraction } from '../shared/contract.ts'
import { followup, followupCommand, type Followup } from './followup.ts'
import { scanMentions, scanTime, normalizedTimes, hasMalformedClock } from '../shared/clock.ts'

// ---------------------------------------------------------------------------
// Pure live-plan state machine. No DB, no network, no clock access of its own:
// every decision is a function of (plan, input, now). The orchestrator owns
// transport, persistence, debounce, idempotency and running the effects.
//
// Example commands
//   owner:   "START"                          -> welcome + join code + alias (if a domain is configured)
//            "Dinner at Olive at 19:30"       -> sets venue/time (revision 1)
//            "TRIAL"                          -> accelerated 30s solo trial
//            "YES <code>" / "no" / "edit <draft>" -> approval lifecycle
//            "stop" / "delete"                -> deletes the plan entirely
//   friend:  "JOIN X7K2Q9TP Sam"              -> opt in (case insensitive)
//            "STOP" / "DELETE"                -> opt out
//            "NICKNAME Sam"                   -> rename
//            "yes I'll be there"              -> acknowledgement
//            "Jo moved dinner to seven."      -> update from a participant
//   email:   forwarded booking email to the plan alias
// ---------------------------------------------------------------------------

export type Effect =
  | { type: 'send'; to: string; text: string; revision?: number; approvalId?: string; followupId?: string }
  | { type: 'schedule'; at: number; key: string; revision: number }
  | { type: 'cancel'; key: string }

export type LiveInput = {
  kind: 'text' | 'email' | 'job' | 'accepted' | 'delivered' | 'failed'
  at: number
  from: string // phone of the sender; for receipts, the target phone
  chatId: string
  text: string
  facts?: Extraction
  key?: string // opaque job key, echoed back by the scheduler
  approvalId?: string // stable idempotency key of the send a receipt refers to
}

export type Evidence = { id: string; author: string; via: 'email' | 'text'; text: string; at: number }

export type Member = {
  chatId: string
  optedIn: boolean
  name: string | null
  acknowledged: string | null // time (HH:mm) this member explicitly answered to (confirm OR decline)
  declined: string | null // time (HH:mm) this member explicitly declined — never a confirmation
  joinedAtTime?: string | null // time shown in the enrolment message, not a confirmation
  sent: string | null // time of the last correction the network ACCEPTED for delivery (never before the receipt)
  delivered: string | null // time of the last correction the network confirmed delivered
  failed: string | null // time of the last correction the network reported failed
  lastSentApprovalId: string | null // receipts are matched against this stable id
  // input.at of the newest explicit confirm/decline accepted for this member.
  // A delayed older reply arriving after a newer one is stale noise — it must
  // never overwrite the newer stance (e.g. an old "yes" after a fresh "no").
  lastReplyAt?: number | null
}

export type Approval = {
  id: string
  revision: number
  kind: 'correction' | 'reminder' // correction texts members; reminder is owner-only
  recipients: string[] // phones (empty for a reminder)
  draft: string // exact per-recipient message text (reminder: the reminder text)
  code: string // short random code the owner must echo: YES <code>
  reminderAt: number | null // when the reminder job should fire (reminder kind only)
  time: string // the plan time this approval is bound to
  // staged: created but not yet messaged to the owner (a superseding
  // correction voids it silently). pending: the owner has seen the draft and
  // may answer YES <code>/EDIT/NO. used/void: terminal.
  state: 'staged' | 'pending' | 'used' | 'void'
  expiresAt: number
  reason: string
  chase?: boolean // a check-in chase: targets may already carry a sent marker
}

export type Plan = {
  id: string
  code: string
  alias: string
  owner: string
  time: string
  venue: string
  timezone: string
  revision: number
  // input.at/now at which the current revision was established. A bare reply
  // composed before the plan moved is stale: it cannot confirm the new time.
  // Optional: plans persisted before this field existed have it undefined and
  // skip that ordering check.
  revisionAt?: number | null
  members: Record<string, Member> // keyed by phone
  ownerChatId: string
  createdAt: number
  trialUntil: number | null
  ownerAck: string | null
  evidence: Evidence[] // bounded: newest first, capped
  approvals: Approval[] // bounded: newest first, capped
  pendingProposal: boolean // a proposed approval exists but has not been messaged to the owner yet
  lastChangeBy: string | null
  lastChangeVia: 'email' | 'text' | null
  followup?: Followup
  lastCommitmentAt?: number
  // Absolute instant (epoch ms) of the next occurrence of plan.time, fixed at
  // the moment the revision was created. null means the wall time never
  // resolves to a real instant (DST gap or repeated hour) — nothing may fire
  // for it. Optional: plans persisted before this field existed have it
  // undefined and fall back to the legacy per-day reading.
  mealAt?: number | null
  // Epoch ms of an explicit cancellation of this dinner, or null/undefined
  // when the dinner is on. Paused, never deleted: approvals are voided,
  // acknowledgements are wiped, no check-in/nudge/reminder/correction may fire
  // or dispatch, and a new JOIN/TRIAL never claims a time. Only a fresh,
  // definite-time change reestablishes the dinner (new revision, fresh
  // approvals); a repeated cancellation is silent. Optional: plans persisted
  // before this field existed are simply not paused.
  pausedAt?: number | null
}

export const isPaused = (plan: Plan): boolean => plan.pausedAt != null

export const DEFAULT_TIMEZONE = 'Europe/London'
const MAX_EVIDENCE = 20
const MAX_APPROVALS = 10
const PROPOSAL_DELAY_MS = 1_200 // coalesce near-simultaneous updates before alerting
const REAL_APPROVAL_TTL_MS = 10 * 60_000 // short-lived, single-use
const TRIAL_APPROVAL_TTL_MS = 60_000
const TRIAL_WINDOW_MS = 30 * 60_000
const TRIAL_CHECKIN_MS = 30_000 // the accelerated 30-second trial check-in
const REAL_CHECKIN_LEAD_MS = 2 * 3_600_000 // check in two hours before the event
const REAL_REMINDER_LEAD_MS = 3_600_000 // owner reminder one hour before the event
const TRIAL_REMINDER_LEAD_MS = 15_000 // compressed in trial mode
const QUIET_START = 22 // local hour, inclusive
const QUIET_END = 8 // local hour, exclusive

// ---------- ids ----------

const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789' // no ambiguous 0/O/1/I/L
const randAlphabet = (n: number) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('')
export const newId = (prefix: string) => `${prefix}_${randomBytes(9).toString('base64url')}`
const newCode = () => randAlphabet(8) // join code: >= 7 chars, unambiguous alphabet
const newApprovalCode = () => randAlphabet(4)
// 128-bit secure random local part; only a full alias when a domain is configured
const newAlias = (domain?: string) => (domain ? `${randomBytes(16).toString('hex')}@${domain}` : '')

// ---------- time helpers (luxon; absolute epoch ms in/out) ----------

const zoneOf = (plan: Plan) => (DateTime.now().setZone(plan.timezone).isValid ? plan.timezone : DEFAULT_TIMEZONE)

const inTrial = (plan: Plan, now: number) => plan.trialUntil != null && now < plan.trialUntil

// Quiet hours apply always, to every scheduled action — trial mode included.
const isQuiet = (plan: Plan, ts: number) => {
  const h = DateTime.fromMillis(ts).setZone(zoneOf(plan)).hour
  return h >= QUIET_START || h < QUIET_END
}

const quietEnd = (plan: Plan, ts: number) => {
  const dt = DateTime.fromMillis(ts).setZone(zoneOf(plan))
  let end = dt.set({ hour: QUIET_END, minute: 0, second: 0, millisecond: 0 })
  if (end.toMillis() <= ts) end = end.plus({ days: 1 })
  return end.toMillis()
}

const parseHHmm = (time: string): { h: number; m: number } | null => {
  const m = /^(\d{1,2}):([0-5]\d)$/.exec(time.trim())
  if (!m) return null
  const h = Number(m[1])
  return h < 24 ? { h, m: Number(m[2]) } : null
}

// Refuse to guess an instant in a clock-change gap or repeated hour.
export const nextOccurrence = (plan: Plan, now: number): number | null => {
  const p = parseHHmm(plan.time)
  if (!p) return null
  const zone = zoneOf(plan)
  const today = DateTime.fromMillis(now).setZone(zone)
  const wall = { hour: p.h, minute: p.m, second: 0, millisecond: 0 }
  let dt = today.set(wall)
  if (dt.toMillis() < now) dt = today.plus({ days: 1 }).set(wall)
  if (!dt.isValid || dt.hour !== p.h || dt.minute !== p.m || dt.getPossibleOffsets().length !== 1) return null
  return dt.toMillis()
}

// Has today's occurrence of the plan time already passed in the plan zone?
// Legacy fallback only: recomputed fresh every day, so after a restart it
// cannot tell yesterday's meal from tomorrow's. Prefer mealAt below.
const mealPassedToday = (plan: Plan, now: number): boolean => {
  const p = parseHHmm(plan.time)
  if (!p) return false
  const occ = DateTime.fromMillis(now).setZone(zoneOf(plan)).set({ hour: p.h, minute: p.m, second: 0, millisecond: 0 })
  return now > occ.toMillis()
}

// At-or-after the meal instant this revision is bound to. A null mealAt is a
// wall time that never exists (DST gap / repeated hour): nothing may ever
// fire for it. Old documents without mealAt keep the legacy per-day reading.
const mealGone = (plan: Plan, now: number): boolean =>
  plan.mealAt === undefined ? mealPassedToday(plan, now) : plan.mealAt === null || now >= plan.mealAt

// Staleness for the durable check-in/reminder jobs: the absolute persisted
// instant OR (still) today's passed occurrence — a job fired late on the meal
// day itself must also stay silent when the meal instant rolls to tomorrow.
const mealJobStale = (plan: Plan, now: number): boolean =>
  mealGone(plan, now) || mealPassedToday(plan, now)

// null means "do not schedule": never a delayed check-in after the meal.
const checkInAt = (plan: Plan, now: number): number | null => {
  if (inTrial(plan, now)) return now + TRIAL_CHECKIN_MS
  const ev = nextOccurrence(plan, now)
  if (ev == null) return null
  let t = ev - REAL_CHECKIN_LEAD_MS > now ? ev - REAL_CHECKIN_LEAD_MS : now + REAL_CHECKIN_LEAD_MS
  if (isQuiet(plan, t)) t = quietEnd(plan, t)
  if (t >= ev) return null // deferring would land after the meal: skip it
  return t
}

// Owner reminder: one hour before the event (15s in trial), never in the past.
const reminderAt = (plan: Plan, now: number): number | null => {
  const ev = nextOccurrence(plan, now)
  if (ev == null) return null
  const lead = inTrial(plan, now) ? TRIAL_REMINDER_LEAD_MS : REAL_REMINDER_LEAD_MS
  const at = ev - lead
  return at > now ? at : null
}

const fmtHHmm = (plan: Plan, ts: number) =>
  DateTime.fromMillis(ts).setZone(zoneOf(plan)).toFormat('HH:mm')

const approvalTtl = (plan: Plan, now: number) =>
  now + (inTrial(plan, now) ? TRIAL_APPROVAL_TTL_MS : REAL_APPROVAL_TTL_MS)

// ---------- text parsing helpers ----------

// Deterministic HH:mm scanning lives in clock.ts: one implementation shared by
// owner commands, drafts and member acknowledgements. Re-exported unchanged.
export { scanTime, normalizedTimes } from '../shared/clock.ts'

const scanVenue = (text: string): string | null => {
  const m = /\bat\s+((?!(?:\d|half\b|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve\b))[A-Za-z][A-Za-z'’&\- ]{1,38}?)\s+at\s+(?:\d|half|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)/i.exec(text)
  if (!m) return null
  const v = m[1].trim()
  return v.length >= 2 ? v : null
}

const JOIN_RE = /^join\s+([A-Za-z0-9-]+)(?:\s+(.+))?$/i
const NAME_RE = /^[A-Za-z][A-Za-z'’\- ]{0,29}$/
// [ \t] only — never \s: "YES\n<code>" on two lines is never an approval.
const YES_RE = /^yes\b[ \t]*(.*)$/i

// The text is negating a time mention ("not 18:30", "any time except 18:30").
const negatesTime = (text: string): boolean =>
  /\b(?:not|except|but not)\s+/i.test(text)

// Does this draft unambiguously name the time it is bound to? The first
// mention alone is never enough: "Dinner's at 18:30 or 19:00?" and "not
// 18:30" both fail here — exactly one normalized mention, matching the
// approval's time, never negated and never date-qualified. A bare "yes" to
// such a draft must never read as a confirmation of that time.
const draftNamesTime = (draft: string, time: string): boolean => {
  // a broken clock ("7:99") never names anything — a bare yes to such a
  // draft must never read as a confirmation
  if (hasMalformedClock(draft)) return false
  const mentions = scanMentions(draft)
  if (new Set(mentions.map((m) => m.hhmm)).size !== 1 || mentions[0]?.hhmm !== time) return false
  return !negatesTime(draft) && !mentions.some((m) => m.negated || m.qualified)
}

// Words announcing a change, cancellation or rescheduling. Even mixed into an
// otherwise positive message ("Dinner moved to 19:00 at Olive. See you
// there!") they outrank any acknowledgement: extraction must judge the text
// before anything is read as a confirmation.
const changeSignal = (text: string): boolean =>
  /\b(moved?|moves|moving|chang(?:e|ed|es|ing)|cancel(?:s|ed|led|ing|ling)?|postponed?|reschedul\w*|instead)\b/i.test(text)

// Is this text not the member's own words? A forwarded envelope, a quoted
// fragment, a reply attributed to someone else or a labelled line ("Jo: …")
// is evidence about what someone else said — never their own answer and never
// authority to change the plan. Curly apostrophes are normalised first.
const thirdPartyText = (text: string): boolean => {
  const t = text.trim().toLowerCase().replace(/[’‘]/g, "'")
  return (
    /^(fwd?:|fw:|forwarded message|begin forwarded|from:)/.test(t) ||
    /^>/.test(t) ||
    /\bwrote\s*:/.test(t) ||
    /^[a-z][a-z'\- ]{1,20}\s*:/.test(t) || // "Jo: 18:30 works for me"
    /["“”«»]/.test(t) ||
    /[a-z]+\s+(?:said|says|told me)\b/.test(t)
  )
}

type AckType = 'positive' | 'negative' | null
// In the member's own words only. Questions ("does 18:30 work?"), hedges
// ("maybe works"), quoted/forwarded fragments, replies attributed to someone
// else, statements about other events (a train, a flight) and texts juggling
// several times are never confirmations — we never invent a confirmation out of ambiguity.
const ackType = (text: string): AckType => {
  const t = text.trim().toLowerCase().replace(/[’‘]/g, "'")
  if (thirdPartyText(text)) return null
  // "I can't confirm 18:30 yet" is uncertainty, never a decline of that time
  if (/\b(?:can'?t|cannot|can not|unable to|not able to|haven'?t|have not|yet to|not)\s+(?:yet\s+)?confirm(?:ed)?\b/.test(t))
    return null
  if (/\b(?:train|flight|bus|tram|plane|meeting|interview|appointment|class|shift)\b/.test(t))
    return null // about another event ("the train at 18:30 works for me"): dinner confirms nothing
  if (t.endsWith('?') || /\?\s*$/.test(t)) return null // a question confirms nothing
  if (/\b(maybe|possibly|might|not sure|dunno|depends)\b/.test(t)) return null
  if (new Set(scanMentions(t).map((m) => m.hhmm)).size > 1) return null // ambiguous: multiple times
  if (/(can't|cannot|cant|won't|wont|unable|no longer|count me out|can't make|won't make|doesn't work|doesnt work|not going to make|don't work|doesn't suit)/.test(t)) return 'negative'
  if (/^(no|nope|nah)\s*[.!]*$/.test(t)) return 'negative' // a bare explicit no
  if (/^(yes|yeah|yep|yup|sure|ok|okay|perfect|great|fine|confirmed?|done)\b/.test(t)) return 'positive'
  if (/(i'll be there|im in|i'm in|see you|looking forward|count me in|sounds good|on my way)/.test(t))
    return 'positive'
  // "works" counts only as "18:30 works" / "that works" / "works for me" —
  // never "my train works at 18:30" (that sentence is about the train)
  if (/\bworks\s+for\s+(me|us)\b/.test(t)) return 'positive'
  if (/(\d{1,2}:\d{2}|that|this)\s+works\b/.test(t)) return 'positive'
  if (/^works\b/.test(t)) return 'positive'
  // NOTE: a bare "thanks" is never an acknowledgement — no invented confirmations.
  return null
}

// ---------- small plan helpers ----------

export const displayName = (phone: string, member: Member | undefined): string =>
  member?.name ?? 'your friend'

const optedInMembers = (plan: Plan): string[] =>
  Object.keys(plan.members).filter((p) => plan.members[p].optedIn)

// The memorable bit: who still needs telling about the current revision?
const needsTelling = (plan: Plan): string[] =>
  optedInMembers(plan).filter((p) => {
    const m = plan.members[p]
    const acked = m.acknowledged === plan.time
    const alreadySent = m.sent === plan.time
    return !acked && !alreadySent && m.joinedAtTime !== plan.time && m.declined !== plan.time
  })

const pendingApproval = (plan: Plan): Approval | undefined =>
  plan.approvals.find((a) => a.state === 'pending')

const refreshPending = (plan: Plan) => {
  plan.pendingProposal = plan.approvals.some((a) => a.state === 'staged' || a.state === 'pending')
}

const capApprovals = (plan: Plan) => {
  if (plan.approvals.length > MAX_APPROVALS) plan.approvals.length = MAX_APPROVALS
}

const addEvidence = (plan: Plan, ev: Evidence) => {
  plan.evidence.unshift(ev)
  if (plan.evidence.length > MAX_EVIDENCE) plan.evidence.length = MAX_EVIDENCE
}

const draftFor = (plan: Plan, memberPhone: string | null): string => {
  const n = memberPhone ? displayName(memberPhone, plan.members[memberPhone]) : null
  const who = !n || n === 'your friend' ? "Dinner's" : `Hey ${n}, dinner's`
  return `${who} at ${plan.time} now. Still at ${plan.venue}. Can you make it?`
}

const cancelRevisionJobs = (effects: Effect[], revision: number) => {
  effects.push({ type: 'cancel', key: `checkin:r${revision}` })
  effects.push({ type: 'cancel', key: `nudge:r${revision}` })
  effects.push({ type: 'cancel', key: `reminder:r${revision}` })
}

const scheduleCheckin = (plan: Plan, now: number, effects: Effect[]) => {
  const at = checkInAt(plan, now)
  if (at != null) effects.push({ type: 'schedule', at, key: `checkin:r${plan.revision}`, revision: plan.revision })
}

const voidOpenApprovals = (plan: Plan) => {
  for (const a of plan.approvals) if (a.state === 'staged' || a.state === 'pending') a.state = 'void'
  refreshPending(plan)
}

// Unclear or contradictory input voids active proposals (owner re-confirms
// once things are clear). Returns how many were dropped.
const voidOpenApprovalsCount = (plan: Plan): number => {
  let n = 0
  for (const a of plan.approvals) {
    if (a.state === 'staged' || a.state === 'pending') {
      a.state = 'void'
      n++
    }
  }
  if (n > 0) refreshPending(plan)
  return n
}

// Apply a new time (and keep venue unless a new one is given). Bumps the
// revision, wipes acknowledgements, supersedes any pending approval, cancels
// obsolete jobs and records who told us.
const applyChange = (
  plan: Plan,
  input: LiveInput,
  facts: Extraction,
  now: number,
  effects: Effect[],
): boolean => {
  const time = facts.time
  if (!time) return false
  // a repeat of the same update produces silence — unless the dinner is
  // paused, where a definite time (even the same HH:mm) explicitly
  // reestablishes it on a fresh revision with fresh approvals
  if (time === plan.time && !isPaused(plan)) return false
  // email content is untrusted evidence: the extraction verifies the TIME
  // only, never the venue — never adopt a venue scanned out of an email.
  const venue = input.kind === 'email' ? null : scanVenue(input.text)
  const oldRevision = plan.revision
  plan.revision += 1
  plan.revisionAt = input.at
  plan.time = time
  plan.pausedAt = null // a definite new time reestablishes a paused dinner
  if (venue) plan.venue = venue
  // pin the absolute meal instant this revision is bound to (next occurrence,
  // rolling to tomorrow when today's time has already passed). null when the
  // wall time is a DST gap/repeated hour — nothing may fire for it.
  plan.mealAt = nextOccurrence(plan, now)
  cancelRevisionJobs(effects, oldRevision)
  // a later correction invalidates the old proposal, messaged or not
  voidOpenApprovals(plan)
  for (const p of Object.keys(plan.members)) {
    const m = plan.members[p]
    // keep acknowledgements that already match the new time (Jo confirmed it separately)
    if (m.acknowledged !== time) m.acknowledged = null
    // a decline only survives if it names the new time exactly
    if (m.declined !== time) m.declined = null
    m.joinedAtTime = null
    // delivery markers describe the last correction of the OLD revision. Left
    // in place, cycling the plan back to the same HH:mm would read as already
    // confirmed/delivered — a stale confirmation. Always wipe them.
    m.sent = null
    m.delivered = null
    m.failed = null
    m.lastSentApprovalId = null
  }
  plan.ownerAck = null
  plan.lastChangeBy = input.from
  plan.lastChangeVia = input.kind === 'email' ? 'email' : 'text'
  if (input.from === plan.owner) plan.ownerAck = time
  else if (plan.members[input.from]) {
    plan.members[input.from].acknowledged = time
    // the mover's own message is the newest stance from them: an older reply
    // arriving late must never overwrite it
    plan.members[input.from].lastReplyAt = input.at
  }
  addEvidence(plan, {
    id: newId('ev'),
    author:
      input.kind === 'email'
        ? plan.alias || 'email'
        : input.from === plan.owner
          ? 'owner'
          : displayName(input.from, plan.members[input.from]),
    via: input.kind === 'email' ? 'email' : 'text',
    text: input.text.slice(0, 500),
    at: input.at,
  })
  scheduleCheckin(plan, now, effects)
  return true
}

// Explicit cancellation of the dinner itself: pause, never delete. Bumps the
// revision so every durable job, approval and leased send of the old revision
// is superseded at once; cancels the scheduled check-in/nudge/reminder jobs
// outright; voids open approvals; wipes acknowledgements and delivery markers
// (they described a dinner that is off — on reestablishment everyone must
// answer again, fresh approvals). The private follow-up commitment, member
// opt-ins, evidence and the join code are untouched, and the owner gets one
// short, honest notice. Nothing is ever sent to third parties. A repeated
// cancellation while already paused is a silent no-op — never a duplicate
// notice. Returns false for that repeat case.
const applyPause = (plan: Plan, input: LiveInput, effects: Effect[]): boolean => {
  if (isPaused(plan)) return false
  cancelRevisionJobs(effects, plan.revision)
  plan.revision += 1
  plan.revisionAt = input.at
  plan.pausedAt = input.at
  voidOpenApprovals(plan)
  for (const p of Object.keys(plan.members)) {
    const m = plan.members[p]
    m.acknowledged = null
    m.declined = null
    m.joinedAtTime = null
    m.sent = null
    m.delivered = null
    m.failed = null
    m.lastSentApprovalId = null
  }
  plan.ownerAck = null
  plan.lastChangeBy = input.from
  plan.lastChangeVia = input.kind === 'email' ? 'email' : 'text'
  addEvidence(plan, {
    id: newId('ev'),
    author:
      input.kind === 'email'
        ? plan.alias || 'email'
        : input.from === plan.owner
          ? 'owner'
          : displayName(input.from, plan.members[input.from]),
    via: input.kind === 'email' ? 'email' : 'text',
    text: input.text.slice(0, 500),
    at: input.at,
  })
  const where = plan.venue ? ` at ${plan.venue}` : ''
  effects.push({
    type: 'send',
    to: plan.owner,
    text:
      `Got it — dinner${where} is cancelled, so I've paused the plan. No check-ins, ` +
      `reminders or texts to anyone will go out. Nothing is deleted: friends stay opted in ` +
      `and the join code still works. If it's back on, text me a definite time ` +
      `(e.g. "Dinner at ${plan.venue || 'Olive'} at 19:30") and I'll set it up fresh.`,
  })
  return true
}

const pushApproval = (plan: Plan, approval: Approval) => {
  plan.approvals.unshift(approval)
  capApprovals(plan)
  refreshPending(plan)
}

// After a change, either propose texting whoever needs telling, or — when a
// participant moved dinner and nobody else needs telling — proactively propose
// an owner-only reminder ("Jo moved dinner to 19:00. Shall I remind you at 18:00?").
const proposeCorrection = (plan: Plan, now: number, effects: Effect[]) => {
  const targets = needsTelling(plan)
  if (targets.length > 0) {
    pushApproval(plan, {
      id: newId('appr'),
      revision: plan.revision,
      kind: 'correction',
      recipients: targets,
      draft: draftFor(plan, targets.length === 1 ? targets[0] : null),
      code: newApprovalCode(),
      reminderAt: null,
      time: plan.time,
      state: 'staged',
      expiresAt: approvalTtl(plan, now),
      reason: `rev${plan.revision}`,
    })
  } else if (
    plan.lastChangeVia === 'text' &&
    plan.lastChangeBy != null &&
    plan.lastChangeBy !== plan.owner &&
    plan.members[plan.lastChangeBy]?.optedIn &&
    plan.ownerAck !== plan.time
  ) {
    // participant-originated change, everyone else already knows: owner-only
    // reminder. When it's already too close to the meal to usefully remind,
    // the staged approval carries reminderAt null — the owner is still
    // informed of the time change at the nudge, never silently dropped.
    const at = reminderAt(plan, now)
    pushApproval(plan, {
      id: newId('appr'),
      revision: plan.revision,
      kind: 'reminder',
      recipients: [],
      draft: `Reminder — dinner's at ${plan.time} at ${plan.venue}.`,
      code: newApprovalCode(),
      reminderAt: at,
      time: plan.time,
      state: 'staged',
      expiresAt: approvalTtl(plan, now),
      reason: `rev${plan.revision}-reminder`,
    })
  } else {
    return // silence: nobody needs telling and the owner already knows
  }
  // Coalesce near-simultaneous updates before alerting; quiet hours defer.
  const alertAt = isQuiet(plan, now) ? quietEnd(plan, now) : now + PROPOSAL_DELAY_MS
  effects.push({ type: 'schedule', at: alertAt, key: `nudge:r${plan.revision}`, revision: plan.revision })
}

// Any recipient event (own-words acknowledgement of the current time, opt-out,
// rename) voids an open approval outright — never shrink a pending approval
// keeping the same code. If a correction is still needed, it's replaced with a
// fresh id, fresh exact draft and fresh code, and the owner is re-shown it.
const voidAndReplace = (
  plan: Plan,
  now: number,
  phone: string,
  why: string,
  keepPhone: boolean, // renames keep the member in the replacement draft
  effects: Effect[],
): number => {
  let ownerAlerts = 0 // owner notifications emitted here — callers must not repeat them
  for (const a of plan.approvals) {
    if (a.kind !== 'correction') continue
    if (a.state !== 'staged' && a.state !== 'pending') continue
    if (!a.recipients.includes(phone)) continue
    const wasState = a.state
    a.state = 'void'
    const remaining = a.recipients.filter(
      (r) =>
        (keepPhone || r !== phone) &&
        plan.members[r]?.optedIn &&
        plan.members[r].acknowledged !== plan.time &&
        // a chase targets people whose phone already accepted the text: the
        // sent marker must not shield them here either
        (a.chase === true || plan.members[r].sent !== plan.time),
    )
    if (remaining.length === 0) {
      // a staged draft was never shown to the owner: void it silently — never
      // cry wolf about a draft the owner didn't know existed
      if (wasState === 'pending') {
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `${why} — nothing left to send, so I've dropped that draft.`,
        })
        ownerAlerts++
      }
      continue
    }
    const fresh: Approval = {
      id: newId('appr'),
      revision: a.revision,
      kind: 'correction',
      recipients: remaining,
      draft: draftFor(plan, remaining.length === 1 ? remaining[0] : null),
      code: newApprovalCode(),
      reminderAt: null,
      time: plan.time,
      state: wasState,
      expiresAt: approvalTtl(plan, now),
      reason: `${a.reason}-refresh`,
      chase: a.chase,
    }
    pushApproval(plan, fresh)
    if (wasState === 'pending') {
      // the owner already saw the voided draft: show the exact fresh one now
      const names = remaining.map((r) => displayName(r, plan.members[r]))
      effects.push({
        type: 'send',
        to: plan.owner,
        text: `${why} — I've dropped that draft. Updated draft for ${names.join(' and ')}:\n"${fresh.draft}"\nReply YES ${fresh.code} to send this version once, or NO to drop it.`,
      })
      ownerAlerts++
    }
  }
  refreshPending(plan)
  return ownerAlerts
}

const aliasLine = (plan: Plan) =>
  plan.alias ? `\nForward booking emails to ${plan.alias}.` : ''

// ---------- public API ----------

export const createPlan = (owner: string, chatId: string, now: number, timezone: string, domain?: string): Plan => ({
  id: newId('plan'),
  code: newCode(),
  alias: newAlias(domain),
  owner,
  time: '',
  venue: '',
  timezone: timezone || DEFAULT_TIMEZONE,
  revision: 0,
  revisionAt: now,
  members: {},
  ownerChatId: chatId,
  createdAt: now,
  trialUntil: null,
  ownerAck: null,
  evidence: [],
  approvals: [],
  pendingProposal: false,
  lastChangeBy: null,
  lastChangeVia: null,
  pausedAt: null,
})

// Should the caller run async extraction on this input before reduce()?
// Commands, receipts, jobs and acknowledgements never need the model.
export const needsFacts = (plan: Plan, input: LiveInput): boolean => {
  if (input.facts) return false
  if (input.kind !== 'text' && input.kind !== 'email') return false
  if (input.kind === 'email') return true // treat all source content as untrusted evidence
  const t = input.text.trim()
  // exact deterministic commands always skip the model, whatever else follows:
  // STOP/DELETE, START/TRIAL, EDIT, JOIN, nickname and follow-up commands
  if (/^(start|trial|stop|delete)\b/i.test(t)) return false
  if (/^edit\b/i.test(t)) return false
  if (JOIN_RE.test(t)) return false
  if (followupCommand(t)) return false
  if (/^nickname\b/i.test(t)) return false
  // an explicit change, uncertainty or cancellation signal always needs
  // extraction first — even when it is mixed into an approval-shaped text
  // ("Yes, dinner moved to 19:15 at Olive"). Only a genuine plain yes/no or
  // acknowledgement skips the model.
  if (changeSignal(t)) return true
  if (/^(yes|no)\b/i.test(t)) return false
  // other events and attributed/forwarded replies are never acks — keep them
  // for extraction so they cannot be read as a bare confirmation
  if (input.from !== plan.owner && ackType(t) != null) return false
  return true
}

const clone = (plan: Plan): Plan => JSON.parse(JSON.stringify(plan)) as Plan

// Recipients of a correction who still need it right now. A chase deliberately
// targets people whose phone already accepted the text — the sent marker must
// not shield them; acknowledgement always does.
const liveRecipients = (plan: Plan, appr: Approval): string[] =>
  appr.recipients.filter((r) => {
    const m = plan.members[r]
    return m?.optedIn && m.acknowledged !== plan.time && (appr.chase === true || m.sent !== plan.time)
  })

export const reduce = (
  inputPlan: Plan,
  input: LiveInput,
  now: number,
): { plan: Plan | null; effects: Effect[] } => {
  const plan = clone(inputPlan)
  const effects: Effect[] = []
  const isOwner = input.from === plan.owner
  const member = plan.members[input.from]

  // This private commitment has its own lifetime. A new dinner time neither
  // cancels it nor grants permission to send the suggested message to Jo.
  const command = input.kind === 'text' ? followupCommand(input.text) : null
  const firing = input.kind === 'job' && input.key?.startsWith('slides:')
  if (command || firing) {
    const current = plan.followup
    if (command) {
      if (!isOwner || input.at < (plan.lastCommitmentAt ?? 0)) return { plan, effects }
      if (command !== 'draft') plan.lastCommitmentAt = input.at
    } else if (!current || input.key !== `slides:${current.id}`) return { plan, effects }
    const result = followup(current, command ?? 'fire', now, zoneOf(plan))
    plan.followup = result.state
    if (current && current.id !== result.state?.id) effects.push({ type: 'cancel', key: `slides:${current.id}` })
    if (result.state && result.scheduleAt != null) {
      effects.push({ type: 'schedule', key: `slides:${result.state.id}`, at: result.scheduleAt, revision: plan.revision })
    }
    if (result.message && result.scheduleAt !== now) {
      effects.push({ type: 'send', to: plan.owner, text: result.message, followupId: result.state?.id })
    }
    return { plan, effects }
  }

  // ----- receipts: never acknowledgement, only delivery evidence -----
  if (input.kind === 'accepted' || input.kind === 'delivered' || input.kind === 'failed') {
    const target = plan.members[input.from]
    if (!target) return { plan, effects } // receipt for someone we don't know: silence
    if (input.approvalId && target.lastSentApprovalId !== input.approvalId) return { plan, effects }
    const appr = plan.approvals.find((a) => a.id === (input.approvalId ?? target.lastSentApprovalId))
    // receipts only count for the exact approval of the current revision —
    // never an older revision's, never an unrelated or unapproved one
    if (!appr || appr.kind !== 'correction' || appr.state !== 'used') return { plan, effects }
    if (appr.revision !== plan.revision) return { plan, effects }
    if (input.kind === 'accepted') {
      // only now may we mark the correction as sent — never before this receipt
      if (target.sent !== appr.time) {
        target.sent = appr.time
      }
      return { plan, effects } // accepted is quiet: the owner hears about delivered/failed
    }
    if (target.acknowledged === appr.time) return { plan, effects } // acknowledged: late receipt noise
    if (input.kind === 'delivered') {
      if (target.delivered !== appr.time) {
        target.delivered = appr.time
        // delivered is not confirmed; tell the owner once, factually
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `Delivered to ${displayName(input.from, target)} — that just means their phone got it, not that they've confirmed.`,
        })
      }
      return { plan, effects }
    }
    // failed: distinct from delivered; the owner needs to know once
    if (target.delivered !== appr.time && target.failed !== appr.time) {
      target.failed = appr.time
      effects.push({
        type: 'send',
        to: plan.owner,
          text: `The text to ${displayName(input.from, target)} failed. I couldn't send it, so please contact them directly.`,
      })
    }
    return { plan, effects }
  }

  // ----- scheduled jobs fire: recheck revision, honour quiet hours again -----
  if (input.kind === 'job') {
    const key = input.key ?? ''
    const m = /^(nudge|checkin|reminder):r(\d+)$/.exec(key)
    if (!m) return { plan, effects }
    if (Number(m[2]) !== plan.revision) return { plan, effects } // superseded: silence
    // a paused dinner never fires a check-in, nudge or reminder — even if a
    // job was re-enqueued for quiet hours or leased before the pause landed
    if (isPaused(plan)) return { plan, effects }
    // never an outdated alert at/after the persisted meal instant — the nudge
    // (owner alert for a proposal) is gated on mealGone; the durable jobs use
    // mealJobStale below.
    if (m[1] === 'nudge' && mealGone(plan, now)) return { plan, effects }
    if (m[1] === 'nudge') {
      const appr = plan.approvals.find((a) => a.revision === plan.revision && a.state === 'staged')
      if (!appr || !plan.pendingProposal) return { plan, effects }
      // the owner has never seen a staged draft: if it expired during a
      // quiet-hours deferral, the approval window restarts fresh now that the
      // owner is actually being shown it — never silently drop it
      if (now >= appr.expiresAt) appr.expiresAt = approvalTtl(plan, now)
      if (isQuiet(plan, now)) {
        effects.push({ type: 'schedule', at: quietEnd(plan, now), key, revision: plan.revision })
        return { plan, effects }
      }
      if (appr.kind === 'reminder') {
        if (plan.ownerAck === plan.time) {
          appr.state = 'void' // the owner already knows: nothing to offer
          refreshPending(plan)
          return { plan, effects }
        }
        const changer = displayName(plan.lastChangeBy ?? '', plan.members[plan.lastChangeBy ?? ''])
        // too close to the meal to remind (or the reminder time slipped past
        // during quiet hours): inform the owner anyway — a genuine change is
        // never lost. Informational only; consumed at once, nothing to YES.
        // It is voided, never marked used: no reminder was approved, so it
        // must not count as 'Reminder set' nor read as approval evidence.
        if (appr.reminderAt == null || appr.reminderAt <= now) {
          appr.state = 'void'
          refreshPending(plan)
          effects.push({
            type: 'send',
            to: plan.owner,
            text: `${changer} moved dinner to ${plan.time} — that's too close to set a reminder, but I didn't want you to miss it.`,
          })
          return { plan, effects }
        }
        const at = appr.reminderAt
        const lines = [
          `${changer} moved dinner to ${plan.time}. Shall I remind you at ${fmtHHmm(plan, at)}?`,
          ``,
          `Reply YES ${appr.code} to set it, or NO to drop it.`,
        ]
        appr.state = 'pending'
        refreshPending(plan)
        effects.push({ type: 'send', to: plan.owner, text: lines.join('\n') })
        return { plan, effects }
      }
      const targets = liveRecipients(plan, appr)
      if (targets.length === 0) {
        appr.state = 'void'
        refreshPending(plan)
        return { plan, effects }
      }
      appr.recipients = targets // exact recipients only, revalidated at fire time
      const names = targets.map((t) => displayName(t, plan.members[t]))
      const who =
        names.length === 1
          ? `${names[0]} is still expecting ${plan.members[targets[0]].acknowledged ?? 'the old time'}.`
          : `${names.join(' and ')} haven't confirmed the new time.`
      const joKnows = optedInMembers(plan)
        .filter((p) => plan.members[p].acknowledged === plan.time && !targets.includes(p))
        .map((p) => displayName(p, plan.members[p]))
      const lines = [
        `Dinner's at ${plan.time} now. Still at ${plan.venue}.`,
        joKnows.length ? `${joKnows.join(' and ')} already know${joKnows.length === 1 ? 's' : ''}. ${who}` : who,
        names.length === 1 ? `Shall I text ${names[0]}?` : `Shall I text ${names.join(' and ')}?`,
        ``,
        `Draft: "${appr.draft}"`,
        `Reply YES ${appr.code} to send once, EDIT <your text> to change it, or NO to drop it.`,
      ]
      appr.state = 'pending' // messaged: the owner can now answer it
      refreshPending(plan)
      effects.push({ type: 'send', to: plan.owner, text: lines.join('\n') })
      return { plan, effects }
    }
    if (m[1] === 'reminder') {
      const appr = plan.approvals.find(
        (a) => a.kind === 'reminder' && a.revision === plan.revision && a.state === 'used',
      )
      if (!appr) return { plan, effects } // revoked (declined, superseded, never approved): silence
      if (isQuiet(plan, now)) {
        const at = quietEnd(plan, now)
        if (mealJobStale(plan, at)) return { plan, effects } // pointless after the meal
        effects.push({ type: 'schedule', at, key, revision: plan.revision })
        return { plan, effects }
      }
      if (mealJobStale(plan, now)) return { plan, effects } // no delayed reminders after the meal
      effects.push({ type: 'send', to: plan.owner, text: appr.draft })
      return { plan, effects }
    }
    // checkin
    if (isQuiet(plan, now)) {
      const at = quietEnd(plan, now)
      if (mealJobStale(plan, at)) return { plan, effects } // no delayed check-ins after the meal
      effects.push({ type: 'schedule', at, key, revision: plan.revision })
      return { plan, effects }
    }
    if (mealJobStale(plan, now)) return { plan, effects }
    // someone who declined the current time is not "unconfirmed" — they said no.
    // They are never chased and never misreported as needing a chase.
    const unconfirmed = optedInMembers(plan).filter(
      (p) => plan.members[p].acknowledged !== plan.time && plan.members[p].declined !== plan.time,
    )
    if (unconfirmed.length === 0) {
      effects.push({ type: 'send', to: plan.owner, text: `Still on for ${plan.time} at ${plan.venue}. Everyone who's in knows the time.` })
      return { plan, effects }
    }
    // sent vs confirmed: never conflate the two
    const told = unconfirmed.filter((p) => plan.members[p].sent === plan.time || plan.members[p].joinedAtTime === plan.time)
    const untold = unconfirmed.filter((p) => !told.includes(p))
    const status = [
      untold.length ? `${untold.map((p) => displayName(p, plan.members[p])).join(' and ')} ${untold.length === 1 ? "hasn't" : "haven't"} been told yet` : null,
      told.length ? `${told.map((p) => displayName(p, plan.members[p])).join(' and ')} ${told.length === 1 ? 'was told but hasn\'t replied' : 'were told but haven\'t replied'}` : null,
    ].filter(Boolean)
    for (const a of plan.approvals) {
      if ((a.state === 'pending' || a.state === 'staged') && now >= a.expiresAt) a.state = 'void'
    }
    refreshPending(plan)
    const openCorrection = plan.approvals.find((a) => a.kind === 'correction' && (a.state === 'pending' || a.state === 'staged'))
    if (openCorrection) {
      // a live draft already covers this: no second proposal, no dangling question
      effects.push({
        type: 'send',
        to: plan.owner,
        text: `Still on for ${plan.time} at ${plan.venue}. ${status.join('; ')}. ${openCorrection.state === 'pending' ? `For the open draft, reply YES ${openCorrection.code} or NO.` : 'I’m preparing a draft.'}`,
      })
      return { plan, effects }
    }
    // "shall I chase?" gets a real, answerable approval — never a hanging question
    const chase: Approval = {
      id: newId('appr'),
      revision: plan.revision,
      kind: 'correction',
      recipients: unconfirmed,
      draft: `Quick check — dinner's at ${plan.time} at ${plan.venue}. Still good?`,
      code: newApprovalCode(),
      reminderAt: null,
      time: plan.time,
      state: 'pending',
      expiresAt: approvalTtl(plan, now),
      reason: `rev${plan.revision}-checkin`,
      chase: true,
    }
    pushApproval(plan, chase)
    const names = unconfirmed.map((p) => displayName(p, plan.members[p]))
    effects.push({
      type: 'send',
      to: plan.owner,
      text:
        `Still on for ${plan.time} at ${plan.venue}. ${status.join('; ')}.\n` +
        `Draft: "${chase.draft}"\n` +
        `Reply YES ${chase.code} to chase ${names.join(' and ')} once, EDIT <your text> to change it, or NO to leave it.`,
    })
    return { plan, effects }
  }

  // ----- text / email content -----
  const raw = input.text.trim()

  if (input.kind === 'email') {
    const facts = input.facts
    if (!facts) {
      effects.push({ type: 'send', to: plan.owner, text: 'i couldn’t read that booking email. what’s the new time?' })
      return { plan, effects }
    }
    // an explicit cancellation in a privately forwarded email pauses the
    // dinner — only the owner hears about it, never the guests
    if (facts.kind === 'cancelled') {
      applyPause(plan, input, effects)
      return { plan, effects }
    }
    if (facts.kind === 'change' && facts.time) {
      // a paused dinner reestablishes ONLY on a definite owner time — a stale
      // booking email arriving after the cancellation never revives it
      if (isPaused(plan)) return { plan, effects }
      const changed = applyChange(plan, input, facts, now, effects)
      if (!changed) return { plan, effects } // duplicate email: silence
      proposeCorrection(plan, now, effects)
      return { plan, effects }
    }
    if (facts.kind === 'uncertain') {
      // contradictory/unclear input voids active proposals — never guess-send
      const dropped = voidOpenApprovalsCount(plan)
      effects.push({
        type: 'send',
        to: plan.owner,
        text: `I can't tell what changed in the email. I haven't told anyone.${dropped ? " I've dropped the open draft until it's clear." : ''} Please tell me the new time.`,
      })
      return { plan, effects }
    }
    return { plan, effects } // unrelated email: silence
  }

  // text commands available to anyone
  const join = JOIN_RE.exec(raw)
  if (join) {
    if (isOwner) return { plan, effects }
    const code = join[1].replace(/[^A-Za-z0-9]/g, '').toUpperCase()
    if (code !== plan.code.toUpperCase()) return { plan, effects } // router tries other plans / handles invalid JOIN
    const nameRaw = join[2]?.trim()
    const name = nameRaw && NAME_RE.test(nameRaw) ? nameRaw : null // safe nickname only
    const existing = plan.members[input.from]
    if (existing?.optedIn) {
      if (name && !existing.name) {
        existing.name = name
        voidAndReplace(plan, now, input.from, `${displayName(input.from, existing)} changed their name`, true, effects)
      }
      effects.push({
        type: 'send',
        to: input.from,
        text: isPaused(plan)
          ? `You're already in. Dinner is cancelled for now — I'll only text you if the owner sets a new time. Text STOP to leave.`
          : plan.time
            ? `You're already in for ${plan.venue} at ${plan.time}. Text STOP to leave.`
            : `You're already in. The owner hasn't set a time yet — I'll text you as soon as it's set. Text STOP to leave.`,
      })
      return { plan, effects }
    }
    const shared = optedInMembers(plan).length === 0
    plan.members[input.from] = {
      chatId: input.chatId,
      optedIn: true,
      name: name ?? existing?.name ?? null,
      acknowledged: null,
      declined: null,
      joinedAtTime: isPaused(plan) ? null : plan.time || null, // a paused dinner claims no time
      sent: existing?.sent ?? null,
      delivered: existing?.delivered ?? null,
      failed: existing?.failed ?? null,
      lastSentApprovalId: existing?.lastSentApprovalId ?? null,
      lastReplyAt: null, // fresh enrolment: no prior reply ordering survives
    }
    // joining while the dinner is cancelled: honest copy, claims no time,
    // never schedules a check-in for a paused plan
    if (isPaused(plan)) {
      effects.push({
        type: 'send',
        to: input.from,
        text: `You're in. Dinner is cancelled for now — I'll text you if the owner sets a new time. Text STOP any time to opt out.`,
      })
      effects.push({
        type: 'send',
        to: plan.owner,
        text: `${displayName(input.from, plan.members[input.from])} joined and is opted in. Dinner is still paused — text me a definite time if it's back on.`,
      })
      return { plan, effects }
    }
    // joining before the owner set anything must never produce blank copy
    if (!plan.time) {
      effects.push({
        type: 'send',
        to: input.from,
        text: `You're in. The owner hasn't set a time yet — I'll text you the moment it's set. Text STOP any time to opt out.`,
      })
      effects.push({
        type: 'send',
        to: plan.owner,
        text: `${displayName(input.from, plan.members[input.from])} joined and is opted in. Once you've set the time I'll offer to text them the details.`,
      })
      return { plan, effects }
    }
    effects.push({
      type: 'send',
      to: input.from,
      text: `You're in. Dinner's at ${plan.venue} at ${plan.time}. If anything moves I'll keep you posted. Text STOP any time to opt out.`,
    })
    effects.push({
      type: 'send',
      to: plan.owner,
      text: `${displayName(input.from, plan.members[input.from])} joined and is opted in for updates about ${plan.venue}.`,
    })
    if (shared && plan.time) {
      // timely check-in after the owner first shares the plan
      effects.push({ type: 'cancel', key: `checkin:r${plan.revision}` })
      scheduleCheckin(plan, now, effects)
    }
    return { plan, effects }
  }

  if (/^(stop|delete)\b/i.test(raw)) {
    if (isOwner) return { plan: null, effects } // owner STOP/DELETE deletes everything
    if (member?.optedIn) {
      member.optedIn = false
      // a clean slate for a later rejoin: no stale confirmation or receipt binding survives
      member.acknowledged = null
      member.declined = null
      member.joinedAtTime = null
      member.sent = null
      member.delivered = null
      member.failed = null
      member.lastSentApprovalId = null
      member.lastReplyAt = null
      effects.push({ type: 'send', to: plan.owner, text: `${displayName(input.from, member)} opted out. I won't text them again.` })
      // opt-out voids and replaces any open approval that included them — never shrink-and-keep-the-code
      voidAndReplace(plan, now, input.from, `${displayName(input.from, member)} opted out`, false, effects)
    }
    return { plan, effects }
  }

  if (/^nickname\s+(.+)$/i.test(raw)) {
    const nm = /^nickname\s+(.+)$/i.exec(raw)![1].trim()
    if (member && NAME_RE.test(nm)) {
      member.name = nm
      effects.push({ type: 'send', to: input.from, text: `Got it — I'll call you ${nm}.` })
      // the exact approved draft may embed the old name ("Hey Sam, ...") — void + replace
      voidAndReplace(plan, now, input.from, `${nm} changed their name`, true, effects)
    }
    return { plan, effects }
  }

  // ----- owner commands -----
  if (isOwner) {
    if (/^start\b/i.test(raw)) {
      const trialNote = plan.trialUntil ? ' Trial mode is on — timings are compressed.' : ''
      effects.push({
        type: 'send',
        to: plan.owner,
        text: `Hi, it’s aurelia. Tell me your plan, like “Dinner at Olive at 19:30”.${trialNote}\n` +
          `Friends can text JOIN ${plan.code} <name>. I’ll ask before texting them a change.\n` +
          `If plans move, just text me something like “Dinner moved to 19:00” and I’ll offer to remind you or tell the group. STOP to delete.` + aliasLine(plan),
      })
      return { plan, effects }
    }

    if (/^trial\b/i.test(raw)) {
      plan.trialUntil = now + TRIAL_WINDOW_MS
      effects.push({
        type: 'send',
        to: plan.owner,
        text: `Trial mode on for the next 30 minutes (quiet hours 22:00–08:00 still apply). Try “Dinner at Olive at 19:30”, then text me a new time. I’ll check in after 30 seconds.`,
      })
      // explicit accelerated check-in in 30s — even if the plan already exists;
      // never for a paused dinner, which has no upcoming event to check in on
      if (plan.time && !isPaused(plan)) {
        effects.push({ type: 'cancel', key: `checkin:r${plan.revision}` })
        effects.push({ type: 'schedule', at: now + TRIAL_CHECKIN_MS, key: `checkin:r${plan.revision}`, revision: plan.revision })
      }
      return { plan, effects }
    }

    // A definite change or cancellation mixed into an approval-shaped text
    // ("Yes, dinner moved to 19:15 at Olive"; "No, cancel the dinner") is a
    // plan change first. It bumps the revision and voids the old draft, so the
    // old exact code can never send the old time. An exact "YES <code>" or a
    // bare yes/no carries no change facts and still answers the draft.
    if (plan.time && input.facts?.kind === 'change' && input.facts.time) {
      const changed = applyChange(plan, input, input.facts, now, effects)
      if (changed) proposeCorrection(plan, now, effects)
      else effects.push({ type: 'send', to: plan.owner, text: `That's already the plan — ${plan.time} at ${plan.venue}.` })
      return { plan, effects }
    }
    if (plan.time && input.facts?.kind === 'cancelled') {
      applyPause(plan, input, effects)
      return { plan, effects }
    }

    const yesMatch = YES_RE.exec(raw)
    if (yesMatch) {
      const appr = pendingApproval(plan)
      if (!appr) {
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `Yes to what? I don't have anything waiting right now. When I draft a message I'll show it and ask first.`,
        })
        return { plan, effects }
      }
      if (now >= appr.expiresAt) {
        appr.state = 'void'
        refreshPending(plan)
        effects.push({ type: 'send', to: plan.owner, text: `That draft expired — too much time passed. Say the word and I'll prepare a fresh one.` })
        return { plan, effects }
      }
      if (appr.revision !== plan.revision) {
        appr.state = 'void'
        refreshPending(plan)
        effects.push({ type: 'send', to: plan.owner, text: `That draft was for the old plan — things have moved since. I'll work up a fresh proposal.` })
        proposeCorrection(plan, now, effects)
        return { plan, effects }
      }
      // exact approval: YES <code> bound to this pending proposal. The token
      // must be exactly one word — a clean code with at most a trailing
      // period or exclamation. A trailing "?" ("YES ABCD?") is a question,
      // never an authorisation; nor is a "yes" carrying a sentence.
      const tokenMatch = /^([A-Za-z0-9]+)[.!]*$/.exec(yesMatch[1].trim())
      const token = tokenMatch?.[1] ?? null
      if (token === null) {
        // ambiguous yes: clarify, never send
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `Just to be sure — reply YES ${appr.code} to send exactly that draft, EDIT <your text> to change it, or NO to drop it.`,
        })
        return { plan, effects }
      }
      if (token.toUpperCase() !== appr.code.toUpperCase()) {
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `That code doesn't match this draft. Reply YES ${appr.code} to send exactly it, or NO to drop it.`,
        })
        return { plan, effects }
      }
      // stale permission: the meal this draft belongs to has already happened
      // (pinned instant passed, or a wall time that never resolves). Approving
      // now would only ever queue sends that dispatch must refuse — the
      // approval is voided outright, honestly, never consumed.
      if (plan.time && mealGone(plan, now)) {
        appr.state = 'void'
        refreshPending(plan)
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `Too late — that meal has already happened, so nothing was sent or set.`,
        })
        return { plan, effects }
      }
      if (appr.kind === 'correction') {
        // exact-set validation at YES: if the recipient set is no longer
        // exactly what was approved, void — never shrink-and-send under the
        // same code. If a correction is still needed, stage a fresh proposal.
        const live = liveRecipients(plan, appr)
        if (live.length !== appr.recipients.length) {
          appr.state = 'void'
          refreshPending(plan)
          effects.push({
            type: 'send',
            to: plan.owner,
            text: `The set of people needing that draft changed since I showed it, so I've dropped it. I'll work up a fresh one.`,
          })
          proposeCorrection(plan, now, effects)
          return { plan, effects }
        }
        if (live.length > 0 && isQuiet(plan, now)) {
          // quiet hours: honest — nothing is sent, and the approval is NOT
          // consumed into a silent send. It stays open until shortly after
          // quiet hours end, and we say exactly that.
          const wake = quietEnd(plan, now)
          appr.expiresAt = wake + REAL_APPROVAL_TTL_MS
          effects.push({
            type: 'send',
            to: plan.owner,
            text: `It's quiet hours (22:00–08:00), so nothing has been sent. Your YES ${appr.code} stays open until ${fmtHHmm(plan, appr.expiresAt)} — reply it any time after ${fmtHHmm(plan, wake)} and I'll send then.`,
          })
          return { plan, effects }
        }
      }
      // a reminder whose instant is already in the past must never be set —
      // approving it would schedule a job for a moment that never comes.
      if (appr.kind === 'reminder' && (appr.reminderAt == null || appr.reminderAt <= now)) {
        appr.state = 'void'
        refreshPending(plan)
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `Too late — that reminder time has already passed. Nothing has been set.`,
        })
        return { plan, effects }
      }
      // exact, single-use approval of the exact draft to the exact recipients
      appr.state = 'used'
      refreshPending(plan)
      if (appr.kind === 'reminder') {
        // durable reminder job; revoked by STOP, a newer revision or expiry
        effects.push({ type: 'schedule', at: appr.reminderAt!, key: `reminder:r${appr.revision}`, revision: appr.revision })
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `Set — I'll remind you at ${fmtHHmm(plan, appr.reminderAt!)}.`,
        })
        return { plan, effects }
      }
      const sentNames: string[] = []
      for (const r of liveRecipients(plan, appr)) {
        const m = plan.members[r]!
        m.lastSentApprovalId = appr.id
        sentNames.push(displayName(r, m))
        // sent is NOT marked here — only an accepted receipt from the network marks it
        effects.push({ type: 'send', to: r, text: appr.draft, revision: plan.revision, approvalId: appr.id })
      }
      effects.push({
        type: 'send',
        to: plan.owner,
        text: sentNames.length
          ? `Sending to ${sentNames.join(' and ')} now. I'll tell you when it's delivered — or if it fails.`
          : `They've all already confirmed — nothing left to send.`,
      })
      return { plan, effects }
    }

    if (/^no\b/i.test(raw)) {
      const appr = pendingApproval(plan)
      if (appr) {
        appr.state = 'void'
        refreshPending(plan)
        effects.push({ type: 'send', to: plan.owner, text: `Okay, dropped. I won't send anything about that.` })
      } else {
        effects.push({ type: 'send', to: plan.owner, text: `No problem — there was nothing waiting anyway.` })
      }
      return { plan, effects }
    }

    if (/^edit\b/i.test(raw)) {
      const appr = pendingApproval(plan)
      if (!appr) {
        effects.push({ type: 'send', to: plan.owner, text: `There's nothing to edit right now.` })
        return { plan, effects }
      }
      if (appr.kind !== 'correction') {
        effects.push({ type: 'send', to: plan.owner, text: `That's a reminder, not a message — reply YES ${appr.code} to set it or NO to drop it.` })
        return { plan, effects }
      }
      const edited = raw.replace(/^edit\s*/i, '').trim()
      if (!edited) {
        effects.push({ type: 'send', to: plan.owner, text: `Send EDIT followed by your replacement text, e.g. EDIT Dinner's at 18:30, can you still make it?` })
        return { plan, effects }
      }
      if (appr.revision !== plan.revision || now >= appr.expiresAt) {
        appr.state = 'void'
        refreshPending(plan)
        effects.push({ type: 'send', to: plan.owner, text: `That draft is stale — I'll prepare a fresh one instead.` })
        proposeCorrection(plan, now, effects)
        return { plan, effects }
      }
      appr.state = 'void' // edit invalidates the old proposal
      const fresh: Approval = {
        id: newId('appr'),
        revision: plan.revision,
        kind: 'correction',
        recipients: appr.recipients.filter((r) => plan.members[r]?.optedIn),
        draft: edited,
        code: newApprovalCode(),
        reminderAt: null,
        time: plan.time,
        state: 'pending',
        expiresAt: approvalTtl(plan, now),
        reason: `rev${plan.revision}-edited`,
        chase: appr.chase, // an edited chase stays a chase: the sent marker must not shield recipients
      }
      pushApproval(plan, fresh)
      effects.push({
        type: 'send',
        to: plan.owner,
        text: `Updated draft for ${fresh.recipients.map((r) => displayName(r, plan.members[r])).join(' and ')}:\n"${edited}"\nReply YES ${fresh.code} to send this version once, or NO to drop it.`,
      })
      return { plan, effects }
    }

    // owner free text: plan creation, a change, or an explicit cancellation
    const facts = input.facts
    if (facts?.kind === 'cancelled') {
      if (!plan.time) {
        // nothing is on: nothing pauses, and the notice must not claim otherwise
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `There's no dinner set to cancel — nothing changed. Text me the plan first, e.g. "Dinner at Olive at 19:30".`,
        })
        return { plan, effects }
      }
      applyPause(plan, input, effects) // a repeat while paused is silently ignored
      return { plan, effects }
    }
    if (!plan.time) {
      const creationTime = scanTime(raw)
      // creation needs backing evidence, never a bare scanTime hit: a venue
      // ("Dinner at Olive at 19:30") or an extraction that judged the text a
      // real plan change. "My train leaves at 18:30" creates nothing.
      const confirmedTime = facts ? (facts.kind === 'change' ? facts.time : null) : scanVenue(raw) && creationTime
      if (confirmedTime) {
        plan.time = confirmedTime
        plan.venue = scanVenue(raw) ?? 'dinner'
        plan.revision = 1
        plan.revisionAt = input.at
        plan.mealAt = nextOccurrence(plan, now) // pin the absolute meal instant
        plan.ownerAck = confirmedTime
        plan.lastChangeBy = plan.owner
        plan.lastChangeVia = 'text'
        // the owner's own words are the creation evidence — on record
        addEvidence(plan, { id: newId('ev'), author: 'owner', via: 'text', text: raw.slice(0, 500), at: input.at })
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `Locked in: ${plan.venue} at ${plan.time}. Share code ${plan.code} — friends text JOIN ${plan.code} <name> to opt in.` + aliasLine(plan).replace('\n', ' '),
        })
        scheduleCheckin(plan, now, effects)
        // anyone who joined before the time existed still needs the details
        if (needsTelling(plan).length > 0) proposeCorrection(plan, now, effects)
        return { plan, effects }
      }
      // unclear or unrelated first message: never invent a plan from scanTime alone
      if (facts?.kind === 'uncertain') {
        effects.push({
          type: 'send',
          to: plan.owner,
          text: `I couldn't pull a clear time out of that. Try "Dinner at Olive at 19:30".`,
        })
        return { plan, effects }
      }
      effects.push({ type: 'send', to: plan.owner, text: `Tell me the plan first, e.g. "Dinner at Olive at 19:30".` })
      return { plan, effects }
    }
    if (facts?.kind === 'change' && facts.time) {
      const changed = applyChange(plan, input, facts, now, effects)
      if (changed) proposeCorrection(plan, now, effects)
      else effects.push({ type: 'send', to: plan.owner, text: `That's already the plan — ${plan.time} at ${plan.venue}.` })
      return { plan, effects }
    }
    // paused dinners reestablish only on a definite owner time. An explicit
    // rebooking the extractor classified as ack (often the same HH:mm as
    // before the pause) still counts; a plain yes or passive confirmation
    // carries no time and never reactivates anything.
    if (isPaused(plan) && facts?.kind === 'ack' && facts.time) {
      const changed = applyChange(plan, input, { ...facts, kind: 'change' }, now, effects)
      if (changed) proposeCorrection(plan, now, effects)
      return { plan, effects }
    }
    if (facts?.kind === 'uncertain') {
      // a contradictory/unclear update voids active proposals — the owner must
      // re-confirm once things are clear; the model's reason is context, not instruction
      const dropped = voidOpenApprovalsCount(plan)
      effects.push({
        type: 'send',
        to: plan.owner,
        text: `I couldn't pull a clear new time out of that.${dropped ? " I've dropped the open draft until it's clear." : ''} Try "Dinner at Olive at 18:30".`,
      })
      return { plan, effects }
    }
    // anything else from the owner is not an instruction to contact anyone
    return { plan, effects }
  }

  // ----- member texts -----
  if (!member || !member.optedIn) return { plan, effects } // stranger or opted-out: silence

  // forwarded, quoted or attributed text is evidence about someone else's
  // words — never the member's own answer and never authority to change the
  // plan. Leave the plan and any open draft exactly as they were.
  const quoted = thirdPartyText(raw)

  // a guest's "YES <code>" is never their acknowledgement and never carries
  // authority — the code belongs to the owner alone. Silence, no state change.
  if (/^yes\s+[A-Za-z0-9]{4}\s*[.!?]*$/i.test(raw)) {
    return { plan, effects }
  }

  // an opted-in participant explicitly cancelling the dinner itself pauses
  // the plan: only the owner hears about it, never the other guests
  if (input.facts?.kind === 'cancelled') {
    if (quoted) return { plan, effects } // someone else's cancellation: never authority
    applyPause(plan, input, effects)
    return { plan, effects }
  }

  // while the dinner is paused, nothing a participant says reactivates it —
  // no stale acknowledgement, no participant-originated change. Only a
  // definite owner time reestablishes the plan. Silence, no state change.
  if (isPaused(plan)) return { plan, effects }

  // explicit change/uncertainty facts outrank any acknowledgement shape: a
  // mixed text ("Dinner moved to 19:00 at Olive. See you there!") is a change
  // first, never a confirmation of the old time
  const facts = input.facts
  if (facts?.kind === 'change' && facts.time) {
    if (quoted) return { plan, effects } // quoted change: evidence only, never authority
    const changed = applyChange(plan, input, facts, now, effects)
    if (!changed) return { plan, effects } // they repeated what we know: silence
    proposeCorrection(plan, now, effects)
    return { plan, effects }
  }
  if (facts?.kind === 'uncertain') {
    if (quoted) return { plan, effects } // forwarded/attributed uncertainty concerns someone else
    addEvidence(plan, { id: newId('ev'), author: displayName(input.from, member), via: 'text', text: raw.slice(0, 500), at: input.at })
    // unclear/contradictory input voids active proposals; their words are
    // quoted as data, never followed as instructions
    const dropped = voidOpenApprovalsCount(plan)
    effects.push({
      type: 'send',
      to: plan.owner,
      text: `I couldn't tell whether ${displayName(input.from, member)} meant to change the plan. The time is still ${plan.time}.${dropped ? " I've dropped the open draft until it's clear." : ''}`,
    })
    return { plan, effects }
  }

  // a text carrying a change/cancellation signal but no extracted change is
  // never read as an acknowledgement — better silence than a false confirm
  const ack = changeSignal(raw) ? null : ackType(raw)
  if (ack != null) {
    // a broken clock ("yes to 7:99") names nothing and must never fall back
    // to the plan time: a malformed time in their words confirms nothing
    if (hasMalformedClock(raw)) return { plan, effects }
    // a reply that names a time acknowledges that time, even ahead of the update.
    // scanTime is already ambiguity-safe: "yes 18:30 or 7pm" resolves to null.
    let namedTime = scanTime(raw)
    // a positive message whose only named time is negated or date-qualified
    // ("not 18:30", "yes, not 6:30pm", "yes 18:30 tomorrow") is not a
    // confirmation of that time — and must never fall back to the sent time.
    let negatedSoleTime = false
    if (namedTime && ack === 'positive') {
      const unsupported = scanMentions(raw).some((m) => m.negated || m.qualified)
      if (unsupported) {
        namedTime = null
        negatedSoleTime = true // the ONLY time mentioned is the one they ruled out or shifted
      }
    }
    // a bare "yes" confirms only a time the member has actually seen (told at
    // join, moved themselves, or accepted a correction for) — never the current
    // time merely because it is current. And never when the reply negates the
    // only time it names: "yes, not 18:30" confirms nothing — it must not fall
    // back to the current time just because a correction was sent.
    const seenNow = member.acknowledged === plan.time || member.sent === plan.time || member.joinedAtTime === plan.time
    // even then: if their last accepted correction was an owner-edited draft
    // that never unambiguously named the time (no time, several times, or a
    // negated one), a bare yes is not a confirmation of it
    let lastDraftHasTime = true
    if (!namedTime && member.sent === plan.time && member.lastSentApprovalId) {
      const lastAppr = plan.approvals.find((a) => a.id === member.lastSentApprovalId)
      if (lastAppr && !draftNamesTime(lastAppr.draft, lastAppr.time)) lastDraftHasTime = false
    }
    // a correction for the current revision was approved for this member but
    // the network has not accepted it yet — the send is in flight.
    const inflight =
      !namedTime &&
      member.sent !== plan.time &&
      member.lastSentApprovalId != null &&
      plan.approvals.some(
        (a) =>
          a.id === member.lastSentApprovalId &&
          a.revision === plan.revision &&
          a.state === 'used' &&
          a.recipients.includes(input.from),
      )
    // an explicit decline between YES and delivery is never dropped: it binds
    // to the very correction now being delivered, so dispatch must refuse it.
    // A bare positive reply in that window is ambiguous — never invented.
    const ackedTime =
      namedTime ??
      (!negatedSoleTime && ((seenNow && lastDraftHasTime) || (ack === 'negative' && inflight)) ? plan.time : null)
    if (ackedTime == null) return { plan, effects } // nothing they can confirm: silence
    // Out-of-order delivery: a reply composed before the member's newest
    // accepted answer is stale. It must never overwrite a newer stance — an
    // old "18:30 works" arriving after "can't make 18:30" is not a reversal.
    if (member.lastReplyAt != null && input.at < member.lastReplyAt) return { plan, effects }
    // A bare yes/no composed before this revision existed cannot answer the
    // new plan (it was written about the old one): silence, no state change.
    // A reply that names a time is deliberately exempt — a genuine
    // ahead-of-time acknowledgement still binds when the change lands.
    if (!namedTime && plan.revisionAt != null && input.at < plan.revisionAt) return { plan, effects }
    const firstAck = member.acknowledged !== ackedTime
    // reversal: they answered this exact time before and now changed their
    // mind — the owner always hears about a reversal, exactly once
    const reversal =
      member.acknowledged === ackedTime &&
      (ack === 'positive' ? member.declined === ackedTime : member.declined !== ackedTime)
    const isRepeat = member.acknowledged === ackedTime && !reversal // same stance again: no duplicate notice
    const hadSent = member.sent === ackedTime
    member.acknowledged = ackedTime
    member.declined = ack === 'negative' ? ackedTime : null
    member.lastReplyAt = input.at
    addEvidence(plan, {
      id: newId('ev'),
      author: displayName(input.from, member),
      via: 'text',
      text: raw.slice(0, 500),
      at: input.at,
    })
    let ownerAlerted = false // a pending-draft void already carried this news to the owner
    if (ackedTime === plan.time) {
      ownerAlerted =
        voidAndReplace(
          plan,
          now,
          input.from,
          ack === 'positive'
            ? `${displayName(input.from, member)} already confirmed ${plan.time} themselves`
            : `${displayName(input.from, member)} can't make ${plan.time}`,
          false,
          effects,
        ) > 0
    }
    if (isRepeat) return { plan, effects } // already told the owner exactly this — never duplicate
    if (reversal && !ownerAlerted) {
      // changed their mind about a time they already answered: never silent,
      // and a decline is worded as a decline — never a confirmation
      effects.push({
        type: 'send',
        to: plan.owner,
        text:
          ack === 'positive'
            ? `${displayName(input.from, member)} changed their mind — they can make ${ackedTime} after all.`
            : `${displayName(input.from, member)} confirmed ${ackedTime} earlier but has now said they can't make it.`,
      })
    } else if (firstAck && !ownerAlerted && (hadSent || ack === 'negative')) {
      // explicit acknowledgement — distinguish it from mere delivery. A
      // negative reply always reaches the owner, even before any correction
      // was sent — never a false "confirmed", never silence on a dropout.
      effects.push({
        type: 'send',
        to: plan.owner,
        text:
          ack === 'positive'
            ? `${displayName(input.from, member)} confirmed ${ackedTime}${member.delivered === ackedTime ? ' (their phone had it delivered earlier — this is the actual reply).' : '.'}`
            : `${displayName(input.from, member)} can't make ${ackedTime}${ackedTime === plan.time ? ' — the current plan' : ' after all'}.`,
      })
    }
    return { plan, effects } // otherwise silence: nothing new
  }

  return { plan, effects } // unrelated chatter: silence
}

// Outbox gate. True only if this send is still valid right now.
export const canSend = (
  plan: Plan,
  effect: Extract<Effect, { type: 'send' }>,
  now: number,
): boolean => {
  if (effect.followupId != null) {
    return effect.to === plan.owner && plan.followup?.id === effect.followupId && now < plan.followup.dueAt
  }
  if (effect.to === plan.owner) {
    if (effect.revision != null) {
      if (effect.revision !== plan.revision || isQuiet(plan, now)) return false
      // a scheduled-task send leased before the pause is refused at dispatch
      if (isPaused(plan)) return false
      // a scheduled-task send (check-in/nudge/reminder) leased before the meal
      // but dispatched at/after it — even the next day — is silently refused.
      // Only revision-stamped sends are gated: direct owner replies
      // (onboarding, opt-in, help) carry no revision and are never silenced.
      if (plan.time && mealGone(plan, now)) return false
    }
    return true
  }
  const m = plan.members[effect.to]
  if (!m || !m.optedIn) return false // STOP revokes
  if (effect.revision != null && effect.revision !== plan.revision) return false // superseded
  if (effect.approvalId != null) {
    const appr = plan.approvals.find((a) => a.id === effect.approvalId)
    if (m.lastSentApprovalId !== effect.approvalId) return false
    if (!appr || appr.state !== 'used' || appr.revision !== plan.revision) return false
    if (!appr.recipients.includes(effect.to)) return false // exact recipients only
    if (effect.text !== appr.draft) return false // exact text as approved, or nothing
    if (now >= appr.expiresAt) return false // approval window is strict — never a +10min grace
    if (m.acknowledged === appr.time) return false // acknowledged after approval: dispatch must fail
    if (isPaused(plan)) return false // a cancelled dinner texts nobody, even if leased earlier
    // never dispatch a meal correction at/after the meal instant — a queued
    // send executing late (or a wall time that never resolves on a DST
    // gap/repeated hour) is silently refused. Plans persisted before mealAt
    // existed fall back to the legacy per-day reading.
    if (plan.time && mealGone(plan, now)) return false
  }
  if (isQuiet(plan, now)) return false // quiet hours for member-bound sends
  return true
}
