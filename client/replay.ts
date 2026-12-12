import type {
  Decision,
  Evidence,
  Extraction,
  Name,
  Person,
  Proposal,
  Replay,
  Update,
} from '../shared/contract.ts'
import { initialTime } from '../shared/contract.ts'
import { hasMalformedClock, scanMentions } from '../shared/clock.ts'

// The public simulation has no transport or live recipients.
export const VENUE = 'Olive'
export const MAX_EVIDENCE = 30 // evidence log is bounded; oldest entries drop off
export const MAX_APPLIED_CHANGES = 30 // duplicate-suppression memory is bounded too

// Local extension of the shared Replay state (JSON-serialisable, no secrets).
export type ReplayState = Replay & {
  // Restore the delay of a pending simulated reply across a tab reload.
  lastApprovalAt: number | null
  // Bounded fingerprints of changes so a duplicate can't revive an old draft.
  appliedChanges: string[]
  // Explicit id binding to the evidence entry whose time governs the current
  // plan — a relative change ("45 minutes later") never contains the literal
  // HH:mm it resolves to, so a text search cannot find it after trimming.
  timeSourceId: string
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const order: Name[] = ['Sam', 'Jo']

function person(name: Name, confirmed: string | null): Person {
  return { name, optedIn: true, confirmed, sent: null, delivered: null }
}

const minutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const MAX_EVIDENCE_TEXT = 200

// Long free text is kept bounded but must retain the actual time-supporting
// excerpt (facts.quote) rather than blindly clipping the tail.
function excerptText(text: string, quote?: string | null): string {
  if (text.length <= MAX_EVIDENCE_TEXT) return text
  if (quote) {
    const idx = text.indexOf(quote)
    if (idx >= 0) {
      // reserve room for the ellipses so the result never exceeds the bound
      const budget = MAX_EVIDENCE_TEXT - 2
      const room = budget - quote.length
      const start = Math.max(0, idx - Math.floor(Math.max(room, 0) / 2))
      const end = Math.min(text.length, start + budget)
      const prefix = start > 0 ? '…' : ''
      const suffix = end < text.length ? '…' : ''
      return `${prefix}${text.slice(start, end)}${suffix}`
    }
  }
  return `${text.slice(0, MAX_EVIDENCE_TEXT - 3)}…`
}

function normalise(s: string): string {
  return s.replace(/\s+/g, ' ').replace(/[’‘]/g, "'").trim()
}

function requireQuote(text: string, quote: string): void {
  if (!quote || !normalise(text).includes(normalise(quote)))
    throw new Error('bad input: extraction quote is not a verbatim substring of the source text')
}

// Evidence ids stay unique even after old entries are trimmed away.
function nextEvidenceId(state: ReplayState): string {
  let max = 0
  for (const e of state.evidence) {
    const n = Number(/^e(\d+)$/.exec(e.id)?.[1])
    if (Number.isFinite(n) && n > max) max = n
  }
  return `e${max + 1}`
}

// A synchronous 64-bit FNV-1a fingerprint is enough for local duplicate
// detection. Never use it for consent, authentication or live delivery.
function textDigest(text: string): string {
  let hash = 0xcbf29ce484222325n
  const value = normalise(text)
  for (let i = 0; i < value.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(value.charCodeAt(i))) * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, '0')
}

function proposalId(): string {
  // randomUUID is restricted to secure contexts, but the demo can also
  // be served over plain HTTP on a local network.
  return 'prop-' + (crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-'))
}

// The evidence entry whose time governs the current plan. Prefer the explicit
// id binding (survives trimming and works for relative changes whose text
// never spells the HH:mm); fall back to the legacy booking-text search.
function governingSource(state: ReplayState): Evidence | null {
  if (state.timeSourceId) {
    const bound = state.evidence.find((e) => e.id === state.timeSourceId)
    if (bound) return bound
  }
  let governing: Evidence | null = null
  for (const e of state.evidence)
    if (e.author === 'Olive bookings' && e.text.includes(state.time)) governing = e
  return governing
}

// Entries that must survive trimming regardless of age: the original and the
// latest governing booking emails, whatever a live proposal cites, and each
// person's newest evidence of what they confirmed.
function protectedEvidence(state: ReplayState): Set<string> {
  const keep = new Set<string>()
  const first = state.evidence.find((e) => e.author === 'Olive bookings')
  if (first) keep.add(first.id)
  const governing = governingSource(state)
  if (governing) keep.add(governing.id)
  for (const id of state.proposal?.evidenceIds ?? []) keep.add(id)
  for (const n of order) {
    const latest = latestEvidenceBy(state, n)
    if (latest) keep.add(latest.id)
  }
  return keep
}

function pushEvidence(state: ReplayState, ev: Omit<Evidence, 'id'> & { quote?: string | null }): Evidence {
  const full: Evidence = {
    id: nextEvidenceId(state),
    author: ev.author,
    via: ev.via,
    text: excerptText(ev.text, ev.quote),
    at: ev.at,
  }
  state.evidence.push(full)
  if (state.evidence.length > MAX_EVIDENCE) {
    const keep = protectedEvidence(state)
    const survivors = state.evidence.filter((e) => keep.has(e.id))
    // newest-first among unprotected entries, keeping protected ones in place
    let room = MAX_EVIDENCE - survivors.length
    const keepUnprotected = new Set<string>()
    for (let i = state.evidence.length - 1; i >= 0 && room > 0; i--) {
      const e = state.evidence[i]
      if (!keep.has(e.id)) {
        keepUnprotected.add(e.id)
        room--
      }
    }
    state.evidence = state.evidence.filter((e) => keep.has(e.id) || keepUnprotected.has(e.id))
  }
  return full
}

// No machine labels: infer the source from the update's own content. The
// sample update is a booking email, not something Sam or Jo wrote — original
// pasted text must never be attributed to a participant. Acknowledgements get
// their own separate participant evidence instead (see applyAcks).
function inferAuthor(input: Update): { author: string; via: 'email' | 'text' } {
  if (/\bOlive\b/i.test(input.text)) return { author: 'Olive bookings', via: 'email' }
  if (/\b(table|booking|reservation)\b/i.test(input.text)) return { author: 'Booking update', via: 'email' }
  return { author: 'Incoming update', via: 'text' }
}

function latestEvidenceBy(state: ReplayState, author: string): Evidence | null {
  for (let i = state.evidence.length - 1; i >= 0; i--)
    if (state.evidence[i].author === author) return state.evidence[i]
  return null
}

// Who still needs telling: opted-in people whose last acknowledgement
// (what they actually confirmed, not what we sent) differs from the time.
export function recipientsNeeded(state: Pick<Replay, 'people' | 'time'>): Name[] {
  return order.filter((n) => {
    const p = state.people.find((x) => x.name === n)
    return p != null && p.optedIn && p.confirmed !== state.time
  })
}

const sameNames = (a: Name[], b: Name[]): boolean =>
  a.length === b.length && a.every((n) => b.includes(n))

// Signed minute delta within ±12h, so midnight rollover reads naturally:
// 23:45 -> 00:15 is "30 minutes later", not "1425 minutes earlier".
function changeSentence(prev: string, time: string): string {
  const delta = (((minutes(time) - minutes(prev)) % 1440) + 2160) % 1440 - 720
  const abs = Math.abs(delta)
  const dir = delta > 0 ? 'later' : 'earlier'
  if (abs === 60) return `Dinner’s an hour ${dir}.`
  if (abs === 120) return `Dinner’s two hours ${dir}.`
  if (abs !== 0 && abs % 60 === 0) return `Dinner’s ${abs / 60} hours ${dir}.`
  if (abs !== 0) return `Dinner’s ${abs} minute${abs === 1 ? '' : 's'} ${dir}.`
  return `Dinner is back on at ${time}.`
}

function compose(state: ReplayState, recipients: Name[]): { message: string; draft: string } {
  const prev = state.previous ?? initialTime
  const knowers = order.filter((n) => !recipients.includes(n))
  const parts = [`${changeSentence(prev, state.time)}`]
  for (const k of knowers) parts.push(`${k} knows.`)
  for (const r of recipients) {
    const p = state.people.find((x) => x.name === r)!
    parts.push(p.confirmed ? `${r} last confirmed ${p.confirmed}.` : `${r} hasn’t confirmed yet.`)
  }
  const names = recipients.join(' and ')
  const message = `${parts.join(' ')} Shall I text ${names}?`
  const draft =
    recipients.length === 1
      ? `Hey ${recipients[0]}, dinner’s at ${state.time} now. Still at ${VENUE}. Can you make it?`
      : `Hey ${names}, dinner’s at ${state.time} now. Still at ${VENUE}. Can you both make it?`
  return { message, draft }
}

function makeProposal(state: ReplayState, recipients: Name[], source: Evidence): Proposal {
  const { message, draft } = compose(state, recipients)
  const knowers = order.filter((n) => !recipients.includes(n))
  const evidenceIds: string[] = []
  const cite = (ev: Evidence | null | undefined) => {
    if (ev && !evidenceIds.includes(ev.id) && state.evidence.some((e) => e.id === ev.id))
      evidenceIds.push(ev.id)
  }
  // The original booking first, then the source that actually governs the
  // revised time (id-bound, so relative changes cite correctly), then the new
  // source — an ack-triggered revision must still point at the real booking
  // email, not only at the ack…
  cite(state.evidence.find((e) => e.author === 'Olive bookings'))
  cite(governingSource(state))
  cite(source)
  // …the ack text evidence proving each knower confirmed the chosen time…
  for (const k of knowers) cite(latestEvidenceBy(state, k))
  // …and the latest prior evidence of what each recipient last confirmed.
  for (const r of recipients) cite(latestEvidenceBy(state, r))
  return {
    id: proposalId(), // unique per proposal — never reused across revisions, edits or sessions
    revision: state.revision,
    recipients,
    draft,
    message,
    evidenceIds,
  }
}

export function newReplay(timezone: string, now: number): ReplayState {
  if (!timezone || typeof timezone !== 'string') throw new Error('bad input: timezone required')
  if (!Number.isFinite(now)) throw new Error('bad input: now must be a finite timestamp')
  const evidence: Evidence[] = [
    {
      id: 'e1',
      author: 'Olive bookings',
      via: 'email',
      text: `Your table at ${VENUE} is confirmed for ${initialTime} tonight.`,
      at: now - 90 * 60_000,
    },
    {
      id: 'e2',
      author: 'Sam',
      via: 'text',
      text: `${initialTime} works for me. See you at ${VENUE}!`,
      at: now - 72 * 60_000,
    },
    {
      id: 'e3',
      author: 'Jo',
      via: 'text',
      text: `${initialTime} at ${VENUE}? Count me in.`,
      at: now - 65 * 60_000,
    },
  ]
  return {
    revision: 1,
    time: initialTime,
    previous: null,
    timezone,
    people: [person('Sam', initialTime), person('Jo', initialTime)],
    evidence,
    proposal: null,
    status: 'ready',
    note: `Dinner at ${VENUE} at ${initialTime}. Sam and Jo have confirmed. Watching for changes.`,
    lastApprovalId: null,
    lastApprovalAt: null,
    appliedChanges: [],
    timeSourceId: 'e1',
  }
}

// Record acknowledgements: update what each person last confirmed AND append
// separate ack text evidence timestamped with the chosen time, so the trail
// shows exactly who confirmed what, when. Two defences:
// - never demote someone who already confirmed the plan's current governing
//   time because a stale repeated email names an older one;
// - never duplicate identical ack evidence — an ack selection already applied
//   is a no-op, only a genuinely new selection changes anything.
function applyAcks(state: ReplayState, names: Name[], time: string, now: number): void {
  for (const n of new Set(names)) {
    const p = state.people.find((x) => x.name === n)
    if (!p) throw new Error(`bad input: unknown participant ${n}`)
    if (time !== state.time && p.confirmed === state.time) continue // stale email, newer ack already on record
    if (p.confirmed === time && state.evidence.some((e) => e.author === n && e.text.includes(time))) continue
    p.confirmed = time
    pushEvidence(state, {
      author: n,
      via: 'text',
      text: `${time} works for me. See you at ${VENUE}!`,
      at: now,
    })
  }
}

// Withdraw any live proposal so an unclear/contradictory update never leaves
// an actionable stale proposal behind.
function withdrawProposal(next: ReplayState): string {
  if (!next.proposal) return ''
  next.proposal = null
  return ' The earlier proposal is withdrawn until this is resolved.'
}

// Wording shared by every "no new information" path (an exact repeat of a
// change email, or a fresh email that merely restates the current time).
const repeatNotes = {
  silent: 'Same change seen again — and everyone now knows. Staying silent.',
  narrowed: (recipients: Name[]) =>
    `Same change seen again — the proposal still stands, now for ${recipients.join(' and ')} only.`,
  stands: 'Same change seen again — the existing proposal still stands.',
  noProposal: (time: string) =>
    `Same change seen again — already reflected in the plan at ${time}. Staying silent.`,
}

// Recheck a live proposal against who still needs telling, one shared
// implementation for repeats, same-time restatements and pure acks:
// - nobody left: withdraw and stay quiet
// - recipient set unchanged: NEVER re-mint — the live proposal (possibly an
//   edited draft with its unique id) stands untouched
// - narrowed set: rebuild once with fresh citations
function reconcileProposal(
  next: ReplayState,
  evidence: Evidence,
  notes: {
    silent: string
    narrowed: (recipients: Name[], message: string) => string
    stands: string
  },
): void {
  const recipients = recipientsNeeded(next)
  if (recipients.length === 0) {
    next.proposal = null
    next.status = 'quiet'
    next.note = notes.silent
  } else if (sameNames(recipients, next.proposal!.recipients)) {
    next.note = notes.stands
  } else {
    next.proposal = makeProposal(next, recipients, evidence)
    next.note = notes.narrowed(recipients, next.proposal.message)
  }
}

export function update(state: ReplayState, input: Update, facts: Extraction, now: number): ReplayState {
  if (!input || typeof input.text !== 'string' || input.text.trim() === '')
    throw new Error('bad input: update text required')
  if (!facts || typeof facts.kind !== 'string') throw new Error('bad input: extraction required')
  requireQuote(input.text, facts.quote)

  const next = clone(state) as ReplayState
  const digest = textDigest(input.text)
  const { author, via } = inferAuthor(input)

  if (facts.kind === 'cancelled') {
    if (next.paused) return next
    // A repeated cancellation email (provider redelivery of the same source)
    // must never cancel a NEW booking made since: it carries no new
    // information. Fingerprint it like any other applied change so the repeat
    // is a silent no-op — a genuinely different cancellation still applies.
    const repeatedCancel = next.appliedChanges.some(
      (k) => k.slice(k.indexOf('|') + 1) === digest,
    )
    if (repeatedCancel) {
      next.note = 'That exact cancellation was already handled — a repeat cannot cancel the current booking. Staying silent.'
      return next
    }
    pushEvidence(next, { author, via, text: input.text, at: now, quote: facts.quote })
    next.appliedChanges.push(`${next.time}|${digest}`)
    if (next.appliedChanges.length > MAX_APPLIED_CHANGES)
      next.appliedChanges.splice(0, next.appliedChanges.length - MAX_APPLIED_CHANGES)
    next.paused = true
    next.revision++
    next.proposal = null
    next.lastApprovalId = null
    next.lastApprovalAt = null
    delete next.lastRecipients
    delete next.lastDraft
    next.people = next.people.map(p => ({ ...person(p.name, null), optedIn: p.optedIn }))
    next.status = 'quiet'
    next.note = 'Dinner was cancelled. I’ve paused the booking and dropped the draft. Nobody was texted.'
    return next
  }

  // Duplicate suppression keyed on the email itself (hashed, never cleartext):
  // a repeated email never reverts the plan, never revives a dismissed or
  // superseded proposal, never overwrites a live (possibly edited) draft, and
  // never appends duplicate evidence. This holds however the extractor labels
  // the repeat — including the repeat-as-ack case.
  //
  // Match on the normalised-text digest alone: a repeat of a relative change
  // ("Dinner moved 45 minutes later") re-extracts against the NEW plan time
  // and would otherwise compute a shifted-again time and never match.
  const priorKey = next.appliedChanges.find((k) => k.slice(k.indexOf('|') + 1) === digest)
  // The time originally computed for this exact source — reuse it, never
  // shift twice. Facts.time only matches when the source is not a repeat.
  const repeatTime = priorKey ? priorKey.slice(0, priorKey.indexOf('|')) : null
  const isRepeat =
    (facts.kind === 'change' || facts.kind === 'ack') && repeatTime != null && HHMM_RE.test(repeatTime)

  if (next.paused) {
    if (isRepeat || !facts.time || !(facts.kind === 'change' ||
      (facts.kind === 'ack' && /\b(back on|rebooked|rescheduled|booked)\b/i.test(input.text)))) {
      next.note = 'Dinner is still paused. Share a new booking with a definite time to resume.'
      return next
    }
    facts = { ...facts, kind: 'change' }
    next.paused = false
  }

  // A repeated email adds no new evidence — cite the original stored copy
  // (which may be the excerpted form of a long source) instead.
  const evidence = isRepeat
    ? [...next.evidence].reverse().find(
        (e) => e.author === author && e.text === excerptText(input.text, facts.quote),
      ) ?? pushEvidence(next, { author, via, text: input.text, at: now, quote: facts.quote })
    : pushEvidence(next, { author, via, text: input.text, at: now, quote: facts.quote })

  // The acknowledgement selection is handled independently of the email: it
  // counts only when genuinely new (applyAcks itself dedupes per person+time).
  // An out-of-date repeat carries out-of-date acknowledgements — never apply
  // them at all. A CURRENT repeat may carry new acks that narrow the list.
  if (isRepeat) {
    if (repeatTime === next.time) applyAcks(next, input.acknowledged, repeatTime, now)
    if (next.proposal) {
      reconcileProposal(next, evidence, repeatNotes)
    } else {
      // Leave the status alone: a duplicate must not erase sent/declined state.
      next.note = repeatNotes.noProposal(next.time)
    }
    return next
  }

  switch (facts.kind) {
    case 'unrelated':
      next.note = `Unrelated update — the plan is unchanged at ${next.time}. Nothing to do.`
      return next

    case 'uncertain':
      const withdrawn = withdrawProposal(next)
      next.status = 'uncertain'
      next.note = `This update is unclear${facts.reason ? ` (${facts.reason})` : ''}. Plan stays at ${next.time}; nothing proposed.${withdrawn}`
      return next

    case 'ack': {
      if (facts.time && facts.time !== next.time) {
        const w = withdrawProposal(next)
        next.status = 'uncertain'
        next.note = `The confirmation mentions ${facts.time} but the plan is ${next.time}. Nothing proposed.${w}`
        return next
      }
      applyAcks(next, input.acknowledged, next.time, now)
      if (next.proposal) {
        // Recheck the affected people against the live proposal. If the ack
        // leaves the recipient set unchanged the proposal is NOT re-minted —
        // its id, edited draft and citations stand untouched.
        reconcileProposal(next, evidence, {
          silent: 'Everyone already knows the current time — staying silent.',
          narrowed: (_recipients, message) => `Acknowledgement noted. ${message}`,
          stands: 'Acknowledgement noted — the existing proposal already covers exactly who still needs telling.',
        })
      } else {
        next.status = 'quiet'
        next.note = 'Acknowledgement noted — nothing needs sending.'
      }
      return next
    }

    case 'change': {
      if (!facts.time || !HHMM_RE.test(facts.time))
        throw new Error('bad input: a change extraction needs a valid 24h HH:mm time')

      // Same-time restatement: the plan already reflects this change, so this
      // email carries no new information either — same silence rules as a
      // repeat, and new grouped acknowledgements are still honoured.
      if (facts.time === next.time && !state.paused) {
        applyAcks(next, input.acknowledged, facts.time, now)
        if (next.proposal) {
          reconcileProposal(next, evidence, repeatNotes)
        } else {
          next.note = repeatNotes.noProposal(next.time)
        }
        return next
      }

      next.appliedChanges.push(`${facts.time}|${digest}`)
      if (next.appliedChanges.length > MAX_APPLIED_CHANGES)
        next.appliedChanges.splice(0, next.appliedChanges.length - MAX_APPLIED_CHANGES)
      next.previous = next.time
      next.time = facts.time
      // Bind the governing source id explicitly: the excerpt for a long or
      // relative change may not contain the literal HH:mm, so citations must
      // never depend on a text search.
      next.timeSourceId = evidence.id
      next.revision += 1
      // A new revision invalidates any approval/reply context from the old
      // one: nothing approved earlier may be replied to as if current.
      next.lastApprovalId = null
      next.lastApprovalAt = null
      delete next.lastDraft
      delete next.lastRecipients
      applyAcks(next, input.acknowledged, facts.time, now)

      const recipients = recipientsNeeded(next)
      if (recipients.length === 0) {
        next.proposal = null
        next.status = 'quiet'
        next.note = `${changeSentence(next.previous, next.time)} Everyone affected already knows — staying silent.`
        return next
      }

      const superseded = next.proposal != null
      next.proposal = makeProposal(next, recipients, evidence)
      next.status = 'proposed'
      next.note = `${superseded ? 'This correction supersedes the earlier proposal, which is no longer valid. ' : ''}${next.proposal.message}`
      return next
    }

    default:
      throw new Error(`bad input: unknown extraction kind ${String(facts.kind)}`)
  }
}

export function decide(state: ReplayState, input: Decision, now: number): ReplayState {
  const proposal = state.proposal
  if (!proposal) throw new Error('stale input: there is no active proposal to decide on')
  if (input.id !== proposal.id || proposal.revision !== state.revision)
    throw new Error(`stale input: decision references ${input.id} but the live proposal is ${proposal.id}`)

  const next = clone(state) as ReplayState

  switch (input.action) {
    case 'no':
      next.proposal = null
      next.status = 'declined'
      next.note = 'Proposal dismissed. Nothing was sent.'
      return next

    case 'edit': {
      if (!input.draft || input.draft.trim() === '')
        throw new Error('bad input: an edit needs replacement draft text')
      // Editing invalidates the prior exact-content approval binding: it is a
      // new proposal with a fresh unique id, and the revised wording must be
      // approved again — decisions against the pre-edit id are now stale.
      next.proposal = { ...next.proposal!, id: proposalId(), draft: input.draft }
      next.status = 'proposed'
      next.note = 'Draft edited. Approve the new wording to send it.'
      return next
    }

    case 'yes': {
      // Recheck the affected people at approval time: the recipient set must
      // still match the proposal exactly, otherwise the proposal is stale and
      // nothing is sent.
      const recipients = recipientsNeeded(next)
      if (!sameNames(recipients, proposal.recipients))
        throw new Error('stale input: who needs the text has changed since this proposal was drafted')
      next.proposal = null
      if (recipients.length === 0) {
        next.status = 'quiet'
        next.note = 'Everyone already knows the current time — nothing was sent.'
        return next
      }
      for (const r of recipients) {
        const p = next.people.find((x) => x.name === r)!
        p.sent = next.time
        p.delivered = next.time // simulated recipient delivery
      }
      next.lastApprovalId = proposal.id
      next.lastApprovalAt = now
      next.lastDraft = proposal.draft
      next.lastRecipients = recipients
      next.status = 'sent'
      next.note = `Sent to ${recipients.join(' and ')}: “${proposal.draft}”`
      return next
    }

    default:
      throw new Error(`bad input: unknown decision action ${String(input.action)}`)
  }
}

function draftVerdict(draft: string | undefined, time: string): 'mentions' | 'contradicts' | 'absent' {
  if (!draft) return 'absent'
  if (hasMalformedClock(draft)) return 'contradicts'
  // Unified clock scan: "18:30", "6:30pm", "half six" all normalise alike, so
  // equivalence is judged on the instant — while juggling different times
  // ("18:30 or 7pm instead?", "18:30 or quarter to eight?") never passes.
  const mentions = scanMentions(draft)
  if (mentions.length === 0) return 'absent'
  if (new Set(mentions.map((m) => m.hhmm)).size > 1) return 'contradicts' // offers more than one time
  for (const m of mentions) {
    if (m.hhmm !== time) return 'contradicts' // states a different time
    if (m.negated || m.qualified) return 'contradicts' // negated or date-qualified: not a plain statement
  }
  return 'mentions'
}

export function reply(state: ReplayState, id: string, now: number): ReplayState {
  const approvalId = state.lastApprovalId
  if (!approvalId) throw new Error('stale input: no approval is awaiting a reply')
  if (id !== approvalId) throw new Error(`stale input: reply references ${id}, not the last approval`)
  if (state.status !== 'sent') throw new Error('stale input: nothing is awaiting a reply')

  const next = clone(state) as ReplayState
  next.lastApprovalId = null // single-use
  next.lastApprovalAt = null
  const recipients = state.lastRecipients ?? []

  // What does the sent draft actually say about the revised time?
  // 'mentions': states it plainly · 'contradicts': negates it or states a
  // different time · 'absent': never mentions it. Only 'mentions' can ever
  // justify treating a reply as confirming — an older confirmation is never
  // reused for a revised time the person never saw.
  const verdict = draftVerdict(state.lastDraft, next.time)

  // Simulated inbound reply evidence: a real text message in the trail.
  for (const r of recipients) {
    pushEvidence(next, {
      author: r,
      via: 'text',
      text: verdict === 'mentions' ? `Yes, ${next.time} works for me!` : 'Ok, see you there!',
      at: now,
    })
  }

  // Never silently confirm a reply to an arbitrarily edited draft that never
  // mentioned the revised time — or worse, negated or contradicted it.
  if (verdict !== 'mentions') {
    for (const r of recipients) {
      const p = next.people.find((x) => x.name === r)!
      p.delivered = next.time // distinct: delivered the current time, confirmed nothing new
    }
    next.status = 'uncertain'
    next.note =
      verdict === 'contradicts'
        ? `${recipients.join(' and ')} replied, but the sent draft negates or contradicts ${next.time} — ` +
          'the reply is not treated as confirming the time. Propose the corrected wording again.'
        : `${recipients.join(' and ')} replied, but the sent draft never mentioned ${next.time} — ` +
          'the reply is not treated as confirming the time. Propose the corrected wording again.'
    return next
  }

  for (const r of recipients) {
    const p = next.people.find((x) => x.name === r)!
    p.delivered = next.time
    p.confirmed = next.time
  }
  next.status = 'confirmed'
  next.note =
    recipients.length > 0
      ? `${recipients.join(' and ')} confirmed ${next.time}. Everyone now knows.`
      : 'Reply recorded.'
  return next
}
