import { test } from 'node:test'
import assert from 'node:assert/strict'
import { booking, exampleTime, initialTime } from '../shared/contract.ts'
import { localExtract } from '../shared/local-extract.ts'
import type { ReplayState } from '../client/replay.ts'
import {
  MAX_APPLIED_CHANGES,
  MAX_EVIDENCE,
  decide,
  newReplay,
  reply,
  update,
} from '../client/replay.ts'

const TZ = 'Europe/London'
const T0 = 1_760_000_000_000 // arbitrary fixed epoch ms; offsets are fixture timestamps

const change18 = {
  kind: 'change' as const,
  time: exampleTime,
  quote: 'We’ve moved your table at Olive to 18:30.',
}
function seed(): { state: ReplayState; now: number } {
  const now = T0
  return { state: newReplay(TZ, now), now }
}

function bookingUpdate(acknowledged: ('Sam' | 'Jo')[] = ['Jo']) {
  return { text: booking(exampleTime), acknowledged }
}

test('seed opens on the confirmed dinner with evidence for both people', () => {
  const { state } = seed()
  assert.equal(state.time, initialTime)
  assert.equal(state.timezone, TZ)
  assert.equal(state.revision, 1)
  assert.equal(state.status, 'ready')
  assert.equal(state.proposal, null)
  assert.equal(state.evidence.length, 3)
  assert.ok(state.evidence.some((e) => e.text.includes(initialTime) && e.author === 'Sam'))
  assert.ok(state.evidence.some((e) => e.text.includes(initialTime) && e.author === 'Jo'))
  for (const p of state.people) {
    assert.equal(p.optedIn, true)
    assert.equal(p.confirmed, initialTime)
    assert.equal(p.sent, null)
  }
})

test('booking change to 18:30 with Jo acknowledged proposes texting only Sam', () => {
  const { state, now } = seed()
  const next = update(state, bookingUpdate(), change18, now + 1000) as ReplayState

  assert.equal(next.status, 'proposed')
  assert.equal(next.time, exampleTime)
  assert.equal(next.previous, initialTime)
  assert.equal(next.revision, 2)
  assert.equal(
    next.note.includes('Dinner’s an hour earlier. Jo knows. Sam last confirmed 19:30. Shall I text Sam?'),
    true,
    `unexpected note: ${next.note}`,
  )
  const proposal = next.proposal!
  assert.deepEqual(proposal.recipients, ['Sam'])
  assert.equal(proposal.draft, 'Hey Sam, dinner’s at 18:30 now. Still at Olive. Can you make it?')
  assert.ok(!('expiresAt' in proposal))
  // evidence: the new source plus Jo's acknowledgement that proves "Jo knows"
  assert.ok(proposal.evidenceIds.length >= 2)
  const texts = proposal.evidenceIds.map((id) => next.evidence.find((e) => e.id === id)!.text)
  assert.ok(texts.some((t) => t === booking(exampleTime)))
  // Jo's own words — first-person copy, no machine paraphrase
  const joCited = proposal.evidenceIds
    .map((id) => next.evidence.find((e) => e.id === id)!)
    .filter((e) => e.author === 'Jo')
  assert.ok(joCited.length >= 1)
  assert.ok(joCited.every((e) => !e.text.startsWith('Jo confirmed')))
  // Jo recorded as confirming the new time, Sam still on the old one
  assert.equal(next.people.find((p) => p.name === 'Jo')!.confirmed, exampleTime)
  assert.equal(next.people.find((p) => p.name === 'Sam')!.confirmed, initialTime)
})

test('never mutates its arguments', () => {
  const { state, now } = seed()
  const frozen = JSON.parse(JSON.stringify(state))
  const input = bookingUpdate()
  const next = update(state, input, change18, now + 1000) as ReplayState
  assert.deepEqual(state, frozen)
  const id = next.proposal!.id
  const frozenNext = JSON.parse(JSON.stringify(next))
  decide(next, { action: 'yes', id }, now + 2000)
  assert.deepEqual(next, frozenNext)
  assert.equal(input.acknowledged.length, 1)
})

test('a repeat of the same change is silent but keeps a live proposal', () => {
  const { state, now } = seed()
  const first = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const proposal = first.proposal!
  const second = update(first, bookingUpdate(), change18, now + 2000) as ReplayState
  assert.deepEqual(second.proposal, proposal) // duplicate suppressed WITHOUT clearing
  assert.equal(second.status, 'proposed')
  assert.match(second.note, /again/i)
  // silence after resolution too: no new proposal is created
  const sent = decide(first, { action: 'yes', id: proposal.id }, now + 3000) as ReplayState
  const dupe = update(sent, bookingUpdate(), change18, now + 4000) as ReplayState
  assert.equal(dupe.proposal, null)
  assert.match(dupe.note, /silent/i)
})

test('a later correction supersedes and invalidates the old proposal', () => {
  const { state, now } = seed()
  const first = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const oldId = first.proposal!.id
  const second = update(
    first,
    { text: 'Actually the table is now at 20:00, sorry for the confusion.', acknowledged: [] },
    { kind: 'change', time: '20:00', quote: 'now at 20:00' },
    now + 2000,
  ) as ReplayState
  assert.equal(second.time, '20:00')
  assert.equal(second.revision, 3)
  assert.notEqual(second.proposal!.id, oldId)
  assert.match(second.note, /supersedes/i)
  assert.throws(
    () => decide(second, { action: 'yes', id: oldId }, now + 3000),
    /stale/,
  )
})

test('approval rechecks people and sends, reply confirms, approval is single-use', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const id = proposed.proposal!.id

  const sent = decide(proposed, { action: 'yes', id }, now + 2000) as ReplayState
  assert.equal(sent.status, 'sent')
  assert.equal(sent.proposal, null)
  assert.deepEqual(sent.lastRecipients, ['Sam'])
  const sam = sent.people.find((p) => p.name === 'Sam')!
  assert.equal(sam.sent, exampleTime)
  assert.equal(sam.confirmed, initialTime) // not yet confirmed — only sent

  // wrong id and second use are rejected
  assert.throws(() => reply(sent, 'wrong-id', now + 3000), /stale/)

  const done = reply(sent, id, now + 3000) as ReplayState
  assert.equal(done.status, 'confirmed')
  assert.equal(done.people.find((p) => p.name === 'Sam')!.confirmed, exampleTime)
  assert.equal(done.people.find((p) => p.name === 'Sam')!.delivered, exampleTime)
  assert.throws(() => reply(done, id, now + 4000), /stale/) // single-use
})

test('recheck on approval: a newer ack switches the recipient, then silence', () => {
  const { state, now } = seed()
  // nobody acknowledged in the grouped update: both need telling
  const both = update(state, bookingUpdate([]), change18, now + 1000) as ReplayState
  assert.deepEqual(both.proposal!.recipients, ['Sam', 'Jo'])
  assert.match(both.proposal!.draft, /Hey Sam and Jo/)
  assert.match(both.note, /Shall I text Sam and Jo\?/)

  // Jo's ack arrives before approval — recipient list narrows to Sam
  const narrowed = update(
    both,
    { text: 'Jo here — confirmed for 18:30, see you then!', acknowledged: ['Jo'] },
    { kind: 'ack', time: exampleTime, quote: 'confirmed for 18:30' },
    now + 2000,
  ) as ReplayState
  assert.deepEqual(narrowed.proposal!.recipients, ['Sam'])

  // approving the narrowed proposal sends only to Sam, not Jo
  const sent = decide(narrowed, { action: 'yes', id: narrowed.proposal!.id }, now + 3000) as ReplayState
  assert.deepEqual(sent.lastRecipients, ['Sam'])
  assert.equal(sent.people.find((p) => p.name === 'Jo')!.sent, null)
  assert.equal(sent.people.find((p) => p.name === 'Sam')!.sent, exampleTime)

  // alternatively Sam's ack lands before anyone presses yes — silence, nothing sent
  const allKnow = update(
    narrowed,
    { text: 'Sam: yes, 18:30 works for me.', acknowledged: ['Sam'] },
    { kind: 'ack', time: exampleTime, quote: '18:30 works' },
    now + 3000,
  ) as ReplayState
  assert.equal(allKnow.proposal, null)
  assert.equal(allKnow.status, 'quiet')
  assert.equal(allKnow.people.find((p) => p.name === 'Sam')!.sent, null)

  // a duplicate change carrying Sam's ack resolves a live proposal the same way
  const dupWithAck = update(
    narrowed,
    { text: booking(exampleTime), acknowledged: ['Sam'] },
    change18,
    now + 3000,
  ) as ReplayState
  assert.equal(dupWithAck.proposal, null)
  assert.equal(dupWithAck.status, 'quiet')
})

test('drafts and simulated replies stay actionable until superseded or consumed', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000)
  const id = proposed.proposal!.id
  const later = now + 24 * 60 * 60_000
  const edited = decide(proposed, { action: 'edit', id, draft: 'Sam, Olive at 18:30?' }, later)
  assert.throws(() => decide(edited, { action: 'yes', id }, later), /stale/)
  const current = edited.proposal!.id
  const repeat = update(edited, bookingUpdate(), change18, later + 3_600_000)
  assert.deepEqual(repeat.proposal, edited.proposal)
  const sent = decide(repeat, { action: 'yes', id: current }, later + 7_200_000)
  assert.equal(sent.lastDraft, 'Sam, Olive at 18:30?')
  assert.throws(() => decide(sent, { action: 'yes', id: current }, later), /stale/)
  const confirmed = reply(sent, current, later + 86_400_000)
  assert.equal(confirmed.status, 'confirmed')
  assert.throws(() => reply(confirmed, current, later + 86_400_001), /stale/)
})

test('decline and edit resolve the proposal without sending', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const id = proposed.proposal!.id

  const declined = decide(proposed, { action: 'no', id }, now + 2000)
  assert.equal(declined.status, 'declined')
  assert.equal(declined.proposal, null)
  assert.equal(declined.people.find((p) => p.name === 'Sam')!.sent, null)
  assert.throws(() => decide(declined, { action: 'yes', id }, now + 2000), /stale/)

  const edited = decide(
    proposed,
    { action: 'edit', id, draft: 'Hey Sam — dinner moved to 18:30 at Olive. Ok?' },
    now + 2000,
  ) as ReplayState
  assert.equal(edited.status, 'proposed')
  assert.equal(edited.proposal!.draft, 'Hey Sam — dinner moved to 18:30 at Olive. Ok?')
  assert.throws(() => decide(proposed, { action: 'edit', id }, now + 2000), /bad input/)
})

test('unrelated and uncertain updates never propose or change the plan', () => {
  const { state, now } = seed()
  const unrelated = update(
    state,
    { text: 'Anyone fancy bringing wine? Jo has allergies to check.', acknowledged: [] },
    { kind: 'unrelated', time: null, quote: 'bringing wine' },
    now + 1000,
  )
  assert.equal(unrelated.proposal, null)
  assert.equal(unrelated.time, initialTime)
  assert.match(unrelated.note, /unchanged/i)

  const uncertain = update(
    state,
    { text: 'Table might be 18:30 or 19:00, checking with the team.', acknowledged: [] },
    { kind: 'uncertain', time: null, quote: '18:30 or 19:00', reason: 'conflicting candidate times' },
    now + 2000,
  )
  assert.equal(uncertain.status, 'uncertain')
  assert.equal(uncertain.time, initialTime)
  assert.equal(uncertain.proposal, null)
  assert.match(uncertain.note, /conflicting candidate times/)
})

test('bad input is rejected', () => {
  const { state, now } = seed()
  assert.throws(
    () => update(state, bookingUpdate(), { kind: 'change', time: exampleTime, quote: 'not in the source' }, now),
    /bad input/,
  )
  assert.throws(
    () => update(state, bookingUpdate(), { kind: 'change', time: '25:99', quote: 'to 18:30' }, now),
    /bad input/,
  )
  assert.throws(() => update(state, { text: '', acknowledged: [] }, change18, now), /bad input/)
  assert.throws(() => newReplay('', now), /bad input/)
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  assert.throws(() => decide(proposed, { action: 'yes', id: 'prop-999' }, now + 1000), /stale/)
})

test('multiple acks in one grouped update are all applied', () => {
  const { state, now } = seed()
  // both Sam and Jo acknowledged 18:30 in the coalesced input — nothing to send
  const allKnow = update(state, bookingUpdate(['Sam', 'Jo']), change18, now + 1000) as ReplayState
  assert.equal(allKnow.status, 'quiet')
  assert.equal(allKnow.proposal, null)
  assert.equal(allKnow.time, exampleTime)
  assert.match(allKnow.note, /staying silent/i)
  assert.equal(allKnow.people.find((p) => p.name === 'Sam')!.confirmed, exampleTime)
  assert.equal(allKnow.people.find((p) => p.name === 'Jo')!.confirmed, exampleTime)
})

test('proposal ids are unique across corrections and edits, stale ids rejected', () => {
  const { state, now } = seed()
  const first = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const firstId = first.proposal!.id
  assert.match(firstId, /^prop-[0-9a-f-]{36}$/)

  const second = update(
    first,
    { text: 'Actually the table is now at 20:00, sorry for the confusion.', acknowledged: [] },
    { kind: 'change', time: '20:00', quote: 'now at 20:00' },
    now + 2000,
  ) as ReplayState
  assert.notEqual(second.proposal!.id, firstId)

  // an edit mints a brand new id; the pre-edit id is dead
  const edited = decide(
    second,
    { action: 'edit', id: second.proposal!.id, draft: 'Hey Sam and Jo — dinner is now 20:00 at Olive. Ok?' },
    now + 3000,
  ) as ReplayState
  assert.notEqual(edited.proposal!.id, second.proposal!.id)
  assert.throws(() => decide(edited, { action: 'yes', id: second.proposal!.id }, now + 4000), /stale/)
  const sent = decide(edited, { action: 'yes', id: edited.proposal!.id }, now + 4000) as ReplayState
  assert.equal(sent.status, 'sent')
})

test('acks append their own text evidence and proposals cite booking, ack and prior evidence', () => {
  const { state, now } = seed()
  const next = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  // Jo's ack produced separate ack text evidence authored by Jo, timestamped now
  const joAcks = next.evidence.filter((e) => e.author === 'Jo')
  const ack = joAcks[joAcks.length - 1]
  assert.equal(ack.via, 'text')
  assert.equal(ack.at, now + 1000)
  assert.ok(ack.text.includes(exampleTime))

  const ids = next.proposal!.evidenceIds
  const cited = ids.map((id) => next.evidence.find((e) => e.id === id)!)
  // every cited id must resolve — no dangling references
  assert.equal(cited.length, ids.length)
  // original Olive booking
  assert.ok(cited.some((e) => e.author === 'Olive bookings' && e.text.includes(initialTime)))
  // the new booking-change source email (no machine 'update' label)
  assert.ok(cited.some((e) => e.author === 'Olive bookings' && e.text.includes(exampleTime)))
  // Jo's ack evidence for the chosen time
  assert.ok(cited.some((e) => e.id === ack.id))
  // latest prior evidence of what Sam last confirmed (the old time)
  assert.ok(cited.some((e) => e.author === 'Sam' && e.text.includes(initialTime)))
  // no evidence authored by the machine label 'update' anywhere
  assert.ok(next.evidence.every((e) => e.author !== 'update'))
})

test('an uncertain update withdraws a live actionable proposal', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  assert.ok(proposed.proposal)
  const confused = update(
    proposed,
    { text: 'Table might be 18:30 or 19:00, checking with the team.', acknowledged: [] },
    { kind: 'uncertain', time: null, quote: '18:30 or 19:00', reason: 'conflicting candidate times' },
    now + 2000,
  ) as ReplayState
  assert.equal(confused.proposal, null)
  assert.equal(confused.status, 'uncertain')
  assert.match(confused.note, /withdrawn/i)
})

test('a duplicate email never reverts, revives or overwrites', () => {
  const { state, now } = seed()
  const first = update(state, bookingUpdate(), change18, now + 1000) as ReplayState

  // correction supersedes to 20:00
  const corrected = update(
    first,
    { text: 'Actually the table is now at 20:00, sorry for the confusion.', acknowledged: [] },
    { kind: 'change', time: '20:00', quote: 'now at 20:00' },
    now + 2000,
  ) as ReplayState
  assert.equal(corrected.time, '20:00')

  // duplicate of the OLD 18:30 email after the correction: plan must not revert,
  // superseded 18:30 proposal must not come back
  const dupeOld = update(corrected, bookingUpdate(), change18, now + 3000) as ReplayState
  assert.equal(dupeOld.time, '20:00')
  assert.equal(dupeOld.time, corrected.time)
  assert.deepEqual(dupeOld.proposal, corrected.proposal)
  assert.match(dupeOld.note, /again/i)

  // duplicate after dismissal must not revive the proposal
  const declined = decide(corrected, { action: 'no', id: corrected.proposal!.id }, now + 3000) as ReplayState
  const dupeAfterNo = update(
    declined,
    { text: 'Actually the table is now at 20:00, sorry for the confusion.', acknowledged: [] },
    { kind: 'change', time: '20:00', quote: 'now at 20:00' },
    now + 4000,
  ) as ReplayState
  assert.equal(dupeAfterNo.proposal, null)
  assert.equal(dupeAfterNo.status, 'declined')

  // duplicate must not overwrite a live edited draft
  const edited = decide(
    corrected,
    { action: 'edit', id: corrected.proposal!.id, draft: 'Sam, Jo — 20:00 at Olive now, ok?' },
    now + 3000,
  ) as ReplayState
  const dupeAfterEdit = update(
    edited,
    { text: 'Actually the table is now at 20:00, sorry for the confusion.', acknowledged: [] },
    { kind: 'change', time: '20:00', quote: 'now at 20:00' },
    now + 4000,
  ) as ReplayState
  assert.deepEqual(dupeAfterEdit.proposal, edited.proposal)
  assert.equal(dupeAfterEdit.proposal!.draft, 'Sam, Jo — 20:00 at Olive now, ok?')
})

test('a reply to a draft that never mentioned the revised time is not confirmed', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  // arbitrary edit that drops the revised time entirely
  const edited = decide(
    proposed,
    { action: 'edit', id: proposed.proposal!.id, draft: 'Hey Sam, looking forward to dinner tonight!' },
    now + 2000,
  ) as ReplayState
  const sent = decide(edited, { action: 'yes', id: edited.proposal!.id }, now + 3000) as ReplayState
  assert.equal(sent.status, 'sent')

  const done = reply(sent, edited.proposal!.id, now + 4000) as ReplayState
  const sam = done.people.find((p) => p.name === 'Sam')!
  assert.equal(done.status, 'uncertain')
  assert.equal(sam.confirmed, initialTime) // NOT silently confirmed to 18:30
  assert.equal(sam.delivered, exampleTime) // distinct from confirmed
  assert.match(done.note, /never mentioned/)
  // the inbound reply still exists as evidence, in Sam's own words
  assert.ok(done.evidence.some((e) => e.author === 'Sam' && e.via === 'text' && /see you/i.test(e.text)))
})

test('a normal reply appends inbound reply evidence and confirms distinctly', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const id = proposed.proposal!.id
  const sent = decide(proposed, { action: 'yes', id }, now + 2000) as ReplayState
  const before = sent.evidence.length
  const done = reply(sent, id, now + 3000) as ReplayState
  assert.ok(done.evidence.length > before)
  const inbound = done.evidence[done.evidence.length - 1]
  assert.equal(inbound.author, 'Sam')
  assert.equal(inbound.via, 'text')
  assert.equal(inbound.at, now + 3000)
  assert.ok(inbound.text.includes(exampleTime))
  const sam = done.people.find((p) => p.name === 'Sam')!
  assert.equal(sam.sent, exampleTime)
  assert.equal(sam.delivered, exampleTime)
  assert.equal(sam.confirmed, exampleTime)
})

test('varied time copy: minutes later/earlier and midnight rollover', () => {
  const { state, now } = seed()
  const later = update(
    state,
    { text: 'We’ve moved your table at Olive to 20:15. Everything else stays the same.', acknowledged: [] },
    { kind: 'change', time: '20:15', quote: 'to 20:15' },
    now + 1000,
  ) as ReplayState
  assert.match(later.note, /Dinner’s 45 minutes later\./)

  const lateNight = update(
    state,
    { text: 'We’ve moved your table at Olive to 23:45. Everything else stays the same.', acknowledged: [] },
    { kind: 'change', time: '23:45', quote: 'to 23:45' },
    now + 1000,
  ) as ReplayState
  const rollover = update(
    lateNight,
    { text: 'We’ve moved your table at Olive to 00:15. Everything else stays the same.', acknowledged: [] },
    { kind: 'change', time: '00:15', quote: 'to 00:15' },
    now + 2000,
  ) as ReplayState
  assert.match(rollover.note, /Dinner’s 30 minutes later\./)
  assert.equal(rollover.time, '00:15')
})

test('evidence log is bounded to 30 entries with unique ids', () => {
  const { state, now } = seed()
  let cur = state
  for (let i = 0; i < 40; i++) {
    cur = update(
      cur,
      { text: 'Anyone fancy bringing wine?', acknowledged: [] },
      { kind: 'unrelated', time: null, quote: 'wine' },
      now + 1000 * (i + 1),
    ) as ReplayState
  }
  assert.ok(cur.evidence.length <= 30)
  const ids = cur.evidence.map((e) => e.id)
  assert.equal(new Set(ids).size, ids.length)
})

test('approval requires the exact recipient set — nothing sent on mismatch', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  // simulate drift: Jo's confirmation of the old time is lost so she needs telling too
  const drifted = cloneState(proposed)
  drifted.people.find((p) => p.name === 'Jo')!.confirmed = null
  assert.throws(() => decide(drifted, { action: 'yes', id: proposed.proposal!.id }, now + 2000), /stale/)
  assert.equal(drifted.people.find((p) => p.name === 'Sam')!.sent, null)
})

function cloneState(s: ReplayState): ReplayState {
  return JSON.parse(JSON.stringify(s)) as ReplayState
}

test('a correction still invalidates a long-open proposal', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const later = now + 86_400_000
  const next = update(
    proposed,
    { text: 'Update: table now at 20:30.', acknowledged: [] },
    { kind: 'change', time: '20:30', quote: 'now at 20:30' },
    later,
  ) as ReplayState
  assert.equal(next.time, '20:30')
  assert.equal(next.proposal!.revision, 3)
  assert.equal(next.status, 'proposed')
  assert.throws(() => decide(next, { action: 'yes', id: proposed.proposal!.id }, later), /stale/)
})

function unchangedCore(before: ReplayState, after: ReplayState): void {
  assert.deepEqual(after.proposal, before.proposal)
  assert.deepEqual(after.evidence, before.evidence)
  assert.deepEqual(after.people, before.people)
  assert.deepEqual(after.appliedChanges, before.appliedChanges)
  assert.equal(after.time, before.time)
  assert.equal(after.revision, before.revision)
  assert.equal(after.status, before.status)
}

test('a repeat of the same email mutates nothing — including after edit, decline and send', () => {
  const { state, now } = seed()
  const first = update(state, bookingUpdate(), change18, now + 1000) as ReplayState

  // repeat while proposed
  const again = update(first, bookingUpdate(), change18, now + 2000) as ReplayState
  unchangedCore(first, again)
  assert.match(again.note, /again/i)

  // repeat after edit: edited draft and fresh id untouched, no evidence churn
  const edited = decide(
    first,
    { action: 'edit', id: first.proposal!.id, draft: 'Hey Sam — dinner moved to 18:30 at Olive. Ok?' },
    now + 2000,
  ) as ReplayState
  const afterEdit = update(edited, bookingUpdate(), change18, now + 3000) as ReplayState
  unchangedCore(edited, afterEdit)

  // repeat after decline: stays declined, nothing revived
  const declined = decide(first, { action: 'no', id: first.proposal!.id }, now + 2000) as ReplayState
  const afterDecline = update(declined, bookingUpdate(), change18, now + 3000) as ReplayState
  unchangedCore(declined, afterDecline)

  // repeat after send: stays sent, sent/delivered untouched
  const sent = decide(first, { action: 'yes', id: first.proposal!.id }, now + 2000) as ReplayState
  const afterSent = update(sent, bookingUpdate(), change18, now + 3000) as ReplayState
  unchangedCore(sent, afterSent)
})

test('the real localExtract drives the main journey and maps an identical repeat to ack', () => {
  const ctx = { venue: 'Olive', time: initialTime, source: 'email' as const }
  const facts = localExtract(booking(exampleTime), ctx)
  assert.equal(facts.kind, 'change')
  assert.equal(facts.time, exampleTime)

  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), facts, now + 1000) as ReplayState
  assert.equal(proposed.status, 'proposed')
  assert.deepEqual(proposed.proposal!.recipients, ['Sam'])
  assert.equal(
    proposed.proposal!.draft,
    'Hey Sam, dinner’s at 18:30 now. Still at Olive. Can you make it?',
  )

  // The same email again: localExtract maps it to ack (it restates the now-
  // current time), and the replay treats it as a pure repeat — silence,
  // nothing mutated, whatever kind the extractor returned.
  const factsAgain = localExtract(booking(exampleTime), { ...ctx, time: exampleTime })
  assert.equal(factsAgain.kind, 'ack')
  const again = update(proposed, bookingUpdate(), factsAgain, now + 2000) as ReplayState
  unchangedCore(proposed, again)
  assert.match(again.note, /again/i)
})

test('a late repeat of an older email never demotes someone who already knows the newer time', () => {
  const { state, now } = seed()
  const first = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const corrected = update(
    first,
    { text: 'Actually the table is now at 20:00, sorry for the confusion.', acknowledged: ['Jo'] },
    { kind: 'change', time: '20:00', quote: 'now at 20:00' },
    now + 2000,
  ) as ReplayState
  assert.equal(corrected.people.find((p) => p.name === 'Jo')!.confirmed, '20:00')

  // the OLD 18:30 email arrives again late, still carrying Jo's ack of 18:30
  const dupeOld = update(corrected, bookingUpdate(), change18, now + 3000) as ReplayState
  assert.equal(dupeOld.time, '20:00')
  assert.equal(dupeOld.people.find((p) => p.name === 'Jo')!.confirmed, '20:00') // defended
  assert.deepEqual(dupeOld.evidence, corrected.evidence) // no evidence churn from the stale repeat
})

test('a changed acknowledgement selection on a repeat counts only if new', () => {
  const { state, now } = seed()
  const first = update(state, bookingUpdate(), change18, now + 1000) as ReplayState

  // repeat with a NEW ack selection (Sam this time): the ack still counts,
  // independently of the email being a duplicate
  const withSam = update(first, bookingUpdate(['Sam']), change18, now + 2000) as ReplayState
  assert.equal(withSam.proposal, null)
  assert.equal(withSam.status, 'quiet')
  assert.equal(withSam.people.find((p) => p.name === 'Sam')!.confirmed, exampleTime)
  assert.ok(withSam.evidence.some((e) => e.author === 'Sam' && e.text.includes(exampleTime)))

  // repeat again with the SAME selections: no duplicate ack evidence appears
  const before = withSam.evidence.length
  const thrice = update(withSam, bookingUpdate(['Jo']), change18, now + 3000) as ReplayState
  const fourth = update(thrice, bookingUpdate(['Sam']), change18, now + 4000) as ReplayState
  assert.equal(fourth.evidence.length, before)
  unchangedCore(withSam, fourth)
})

test('appliedChanges is bounded and never stores cleartext', () => {
  const { state, now } = seed()
  let cur = state
  for (let i = 0; i < 40; i++) {
    const t = `18:${String(10 + (i % 50)).padStart(2, '0')}`
    cur = update(
      cur,
      { text: `We’ve moved your table at Olive to ${t}. Everything else stays the same.`, acknowledged: ['Sam', 'Jo'] },
      { kind: 'change', time: t, quote: `to ${t}` },
      now + 1000 * (i + 1),
    ) as ReplayState
  }
  assert.ok(cur.appliedChanges!.length <= MAX_APPLIED_CHANGES)
  for (const key of cur.appliedChanges!) {
    assert.match(key, /^\d{2}:\d{2}\|[0-9a-f]{16}$/)
    assert.ok(!key.includes('Olive') && !key.includes('moved'))
  }
})

test('trimming preserves the original and governing bookings and cited ack evidence', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const joAckId = proposed.evidence.filter((e) => e.author === 'Jo').at(-1)!.id
  assert.ok(proposed.proposal!.evidenceIds.includes(joAckId))

  let cur = proposed
  for (let i = 0; i < 40; i++) {
    cur = update(
      cur,
      { text: 'Anyone fancy bringing wine?', acknowledged: [] },
      { kind: 'unrelated', time: null, quote: 'wine' },
      now + 2000 + 1000 * i,
    ) as ReplayState
  }
  assert.ok(cur.evidence.length <= MAX_EVIDENCE)
  const texts = cur.evidence.map((e) => e.text)
  // original booking…
  assert.ok(cur.evidence.some((e) => e.id === 'e1' && e.author === 'Olive bookings'))
  // …the booking governing the current revised time…
  assert.ok(texts.some((t) => t === booking(exampleTime)))
  // …every id the live proposal cites resolves…
  const cited = cur.proposal!.evidenceIds.map((id) => cur.evidence.find((e) => e.id === id))
  assert.ok(cited.every((e) => e != null))
  // …and Jo's ack evidence for the revised time survived.
  assert.ok(cur.evidence.some((e) => e.id === joAckId))
})

test('a proposal rebuilt after an ack still cites the governing booking email', () => {
  const { state, now } = seed()
  const both = update(state, bookingUpdate([]), change18, now + 1000) as ReplayState
  const narrowed = update(
    both,
    { text: 'Jo here — confirmed for 18:30, see you then!', acknowledged: ['Jo'] },
    { kind: 'ack', time: exampleTime, quote: 'confirmed for 18:30' },
    now + 2000,
  ) as ReplayState
  const cited = narrowed.proposal!.evidenceIds.map((id) => narrowed.evidence.find((e) => e.id === id)!)
  // not just the ack: the actual revised booking email must be in there
  assert.ok(cited.some((e) => e.author === 'Olive bookings' && e.text.includes(initialTime)))
  assert.ok(cited.some((e) => e.author === 'Olive bookings' && e.text === booking(exampleTime)))
  assert.ok(cited.some((e) => e.author === 'Jo' && e.text.includes(exampleTime)))
})

test('a new revision clears stale lastDraft and lastApprovalId', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const sent = decide(proposed, { action: 'yes', id: proposed.proposal!.id }, now + 2000) as ReplayState
  assert.equal(sent.lastApprovalId, proposed.proposal!.id)
  assert.ok(sent.lastDraft)

  const revised = update(
    sent,
    { text: 'Actually the table is now at 20:00, sorry for the confusion.', acknowledged: [] },
    { kind: 'change', time: '20:00', quote: 'now at 20:00' },
    now + 3000,
  ) as ReplayState
  assert.equal(revised.revision, 3)
  assert.equal(revised.lastApprovalId, null)
  assert.equal(revised.lastApprovalAt, null)
  assert.equal(revised.lastDraft, undefined)
  assert.equal(revised.lastRecipients, undefined)
  // the old approval id cannot be replied to as if it still governed
  assert.throws(() => reply(revised, proposed.proposal!.id, now + 4000), /stale/)
})

test('a reply to a draft that negates or contradicts the revised time is not confirmed', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState

  // explicit negation of the revised time
  const negated = decide(
    proposed,
    { action: 'edit', id: proposed.proposal!.id, draft: 'Hey Sam, dinner is not 18:30 after all. Ok?' },
    now + 2000,
  ) as ReplayState
  const sentNegated = decide(negated, { action: 'yes', id: negated.proposal!.id }, now + 3000) as ReplayState
  const doneNegated = reply(sentNegated, negated.proposal!.id, now + 4000) as ReplayState
  assert.equal(doneNegated.status, 'uncertain')
  assert.equal(doneNegated.people.find((p) => p.name === 'Sam')!.confirmed, initialTime)
  assert.match(doneNegated.note, /negates or contradicts/)

  // contradiction: the draft states a different time than the plan
  const contradicted = decide(
    proposed,
    { action: 'edit', id: proposed.proposal!.id, draft: 'Hey Sam, dinner’s at 19:45 now. Ok?' },
    now + 2000,
  ) as ReplayState
  const sentContra = decide(contradicted, { action: 'yes', id: contradicted.proposal!.id }, now + 3000) as ReplayState
  const doneContra = reply(sentContra, contradicted.proposal!.id, now + 4000) as ReplayState
  assert.equal(doneContra.status, 'uncertain')
  assert.equal(doneContra.people.find((p) => p.name === 'Sam')!.confirmed, initialTime)
  assert.match(doneContra.note, /negates or contradicts/)
})

test('a reply to an edited draft offering alternative times is never confirmed', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  for (const draft of [
    'Hey Sam — dinner’s at 18:30 or 7pm instead? Ok?',
    'Hey Sam — dinner’s at 18:30 or quarter to eight? Ok?',
  ]) {
    const edited = decide(proposed, { action: 'edit', id: proposed.proposal!.id, draft }, now + 2000) as ReplayState
    const sent = decide(edited, { action: 'yes', id: edited.proposal!.id }, now + 3000) as ReplayState
    const done = reply(sent, edited.proposal!.id, now + 4000) as ReplayState
    assert.equal(done.status, 'uncertain', `either/or draft must not confirm: ${draft}`)
    assert.equal(done.people.find((p) => p.name === 'Sam')!.confirmed, initialTime)
    assert.match(done.note, /negates or contradicts/)
  }
})

test('a reply to an edited draft naming 18:30 as an equivalent word time IS confirmed', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const edited = decide(
    proposed,
    { action: 'edit', id: proposed.proposal!.id, draft: 'Hey Sam — dinner’s at half past six at Olive. Ok?' },
    now + 2000,
  ) as ReplayState
  const sent = decide(edited, { action: 'yes', id: edited.proposal!.id }, now + 3000) as ReplayState
  const done = reply(sent, edited.proposal!.id, now + 4000) as ReplayState
  assert.equal(done.status, 'confirmed')
  assert.equal(done.people.find((p) => p.name === 'Sam')!.confirmed, exampleTime)
})

test('a booking email without the word Olive is a Booking update — never attributed to Sam or Jo', () => {
  const { state, now } = seed()
  const text = 'Booking update: your table has been moved to 18:30 tonight. Everything else stays the same.'
  const next = update(
    state,
    { text, acknowledged: ['Jo'] },
    { kind: 'change', time: exampleTime, quote: 'table has been moved to 18:30' },
    now + 1000,
  ) as ReplayState
  const sourceEvidence = next.evidence.find((e) => e.text.includes('table has been moved'))!
  assert.equal(sourceEvidence.author, 'Booking update')
  assert.equal(sourceEvidence.via, 'email')
  // the original pasted words are never attributed to a participant…
  assert.ok(next.evidence.every((e) => !(e.author === 'Jo' && e.text.includes('table has been moved'))))
  assert.ok(next.evidence.every((e) => !(e.author === 'Sam' && e.text.includes('table has been moved'))))
  // …Jo's acknowledgement is generated as separate participant evidence
  assert.ok(next.evidence.some((e) => e.author === 'Jo' && e.via === 'text' && e.text.includes(exampleTime)))
  // unrelated pasted text is an Incoming update, not a person either
  const unrelated = update(
    state,
    { text: 'Anyone fancy bringing wine?', acknowledged: [] },
    { kind: 'unrelated', time: null, quote: 'wine' },
    now + 1000,
  )
  assert.equal(unrelated.evidence.at(-1)!.author, 'Incoming update')
})

test('a repeat of a relative change keeps the computed time — never shifts twice', () => {
  const { state, now } = seed()
  const text = 'Dinner moved 45 minutes later. Table at Olive confirmed.'
  const facts = { kind: 'change' as const, time: '20:15', quote: 'Dinner moved 45 minutes later.' }
  const first = update(state, { text, acknowledged: ['Jo'] }, facts, now + 1000) as ReplayState
  assert.equal(first.time, '20:15')

  // on a repeat the extractor re-runs against the NEW plan time and would
  // compute 21:00 — the replay must reuse the original 20:15 instead
  const shifted = { kind: 'change' as const, time: '21:00', quote: 'Dinner moved 45 minutes later.' }
  const again = update(first, { text, acknowledged: [] }, shifted, now + 2000) as ReplayState
  assert.equal(again.time, '20:15')
  unchangedCore(first, again)
  assert.match(again.note, /again/i)

  // repeat after edit: edited draft and fresh id untouched
  const edited = decide(
    first,
    { action: 'edit', id: first.proposal!.id, draft: 'Hey Sam — dinner moved to 20:15 at Olive. Ok?' },
    now + 2000,
  ) as ReplayState
  const afterEdit = update(
    edited,
    { text, acknowledged: ['Jo'] },
    { kind: 'ack', time: '20:15', quote: 'Dinner moved 45 minutes later.' },
    now + 3000,
  ) as ReplayState
  unchangedCore(edited, afterEdit)
  assert.equal(afterEdit.proposal!.draft, 'Hey Sam — dinner moved to 20:15 at Olive. Ok?')
})

test('long free text stores the time-supporting excerpt and repeats cite the original copy', () => {
  const { state, now } = seed()
  const filler = 'As discussed on the phone earlier this week, here are the full notes from our conversation about the party. '
  const longText = `${filler.repeat(3)}We’ve now moved your table at Olive to 20:15 tonight. ${filler.repeat(2)}`
  const facts = { kind: 'change' as const, time: '20:15', quote: 'moved your table at Olive to 20:15' }
  const first = update(state, { text: longText, acknowledged: ['Jo'] }, facts, now + 1000) as ReplayState
  const stored = first.evidence.find((e) => e.author === 'Olive bookings' && e.id !== 'e1')!
  assert.ok(stored.text.length <= 200)
  assert.ok(stored.text.includes(facts.quote)) // the time-supporting excerpt survives truncation
  // repeat: no new evidence entry; citations point at the original stored copy
  const again = update(first, { text: longText, acknowledged: [] }, facts, now + 2000) as ReplayState
  assert.equal(again.evidence.length, first.evidence.length)
  assert.ok(again.proposal!.evidenceIds.includes(stored.id))
})

test('relative-change citations survive trimming and ack-triggered re-proposals', () => {
  const { state, now } = seed()
  const text = 'Dinner moved 45 minutes later. Table at Olive confirmed.'
  // the source never spells the literal HH:mm it resolves to
  const first = update(
    state,
    { text, acknowledged: [] },
    { kind: 'change', time: '20:15', quote: 'Dinner moved 45 minutes later.' },
    now + 1000,
  ) as ReplayState
  const sourceId = first.evidence.at(-1)!.id
  assert.ok(first.proposal!.evidenceIds.includes(sourceId))

  let cur = first
  for (let i = 0; i < 40; i++) {
    cur = update(
      cur,
      { text: 'Anyone fancy bringing wine?', acknowledged: [] },
      { kind: 'unrelated', time: null, quote: 'wine' },
      now + 2000 + 1000 * i,
    ) as ReplayState
  }
  assert.ok(cur.evidence.length <= MAX_EVIDENCE)
  // governing source survived trimming even though its text lacks "20:15"
  const governing = cur.evidence.find((e) => e.id === sourceId)
  assert.ok(governing)
  assert.ok(!governing!.text.includes('20:15'))
  assert.ok(cur.proposal!.evidenceIds.includes(sourceId))
  assert.ok(cur.proposal!.evidenceIds.every((id) => cur.evidence.some((e) => e.id === id)))

  // an ack-triggered re-proposal still cites the governing source by id
  const narrowed = update(
    cur,
    { text: 'Jo here — confirmed for 20:15!', acknowledged: ['Jo'] },
    { kind: 'ack', time: '20:15', quote: 'confirmed for 20:15' },
    now + 60_000,
  ) as ReplayState
  assert.deepEqual(narrowed.proposal!.recipients, ['Sam'])
  assert.ok(narrowed.proposal!.evidenceIds.includes(sourceId))
  assert.ok(narrowed.proposal!.evidenceIds.every((id) => narrowed.evidence.some((e) => e.id === id)))
})

test('an out-of-date repeat never applies its stale ack selection; a current repeat may narrow', () => {
  const { state, now } = seed()
  const first = update(state, bookingUpdate([]), change18, now + 1000) as ReplayState
  const corrected = update(
    first,
    { text: 'Actually the table is now at 20:00, sorry for the confusion.', acknowledged: ['Jo'] },
    { kind: 'change', time: '20:00', quote: 'now at 20:00' },
    now + 2000,
  ) as ReplayState
  assert.deepEqual(corrected.proposal!.recipients, ['Sam'])

  // the OLD email repeats, now carrying Sam's ack of the outdated 18:30:
  // that ack must not be applied at all — Sam is still on 19:30 and needs telling
  const dupeOld = update(corrected, bookingUpdate(['Sam']), change18, now + 3000) as ReplayState
  assert.equal(dupeOld.people.find((p) => p.name === 'Sam')!.confirmed, initialTime)
  unchangedCore(corrected, dupeOld)

  // a repeat of the CURRENT change may narrow the list with a genuinely new ack
  const dupeCurrent = update(
    corrected,
    { text: 'Actually the table is now at 20:00, sorry for the confusion.', acknowledged: ['Sam'] },
    { kind: 'change', time: '20:00', quote: 'now at 20:00' },
    now + 3000,
  ) as ReplayState
  assert.equal(dupeCurrent.proposal, null)
  assert.equal(dupeCurrent.status, 'quiet')
  assert.equal(dupeCurrent.people.find((p) => p.name === 'Sam')!.confirmed, '20:00')
})

test('an ack that leaves recipients unchanged never re-mints the proposal', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState // Jo acked; Sam needs telling
  const id = proposed.proposal!.id
  const joAgain = { text: 'Jo here — still confirmed for 18:30!', acknowledged: ['Jo' as const] }
  const joAck = { kind: 'ack' as const, time: exampleTime, quote: 'confirmed for 18:30' }

  // Jo acknowledges again in a separate update — recipients unchanged, no re-mint
  const again = update(proposed, joAgain, joAck, now + 2000) as ReplayState
  assert.deepEqual(again.proposal, proposed.proposal)
  assert.equal(again.proposal!.id, id)

  // an edited draft is protected the same way
  const edited = decide(
    proposed,
    { action: 'edit', id, draft: 'Hey Sam — 18:30 at Olive. Ok?' },
    now + 2000,
  ) as ReplayState
  const afterAck = update(edited, joAgain, joAck, now + 3000) as ReplayState
  assert.deepEqual(afterAck.proposal, edited.proposal)
  assert.equal(afterAck.proposal!.draft, 'Hey Sam — 18:30 at Olive. Ok?')
  assert.equal(afterAck.proposal!.id, edited.proposal!.id)
})

const cancelEmail = { text: 'Your table at Olive tonight has been cancelled. Sorry!', acknowledged: [] as ('Sam' | 'Jo')[] }
const cancelFacts = { kind: 'cancelled' as const, time: null, quote: 'cancelled' }

test('an explicit cancellation voids the open proposal and any delayed reply', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const id = proposed.proposal!.id

  // proposal not yet approved: cancellation withdraws it, nothing actionable left
  const cancelled = update(proposed, cancelEmail, cancelFacts, now + 2000) as ReplayState
  assert.equal(cancelled.paused, true)
  assert.equal(cancelled.proposal, null)
  assert.equal(cancelled.status, 'quiet')
  assert.equal(cancelled.lastApprovalId, null)
  assert.equal(cancelled.lastApprovalAt, null)
  assert.equal(cancelled.lastDraft, undefined)
  assert.equal(cancelled.lastRecipients, undefined)
  assert.match(cancelled.note, /cancelled/i)
  assert.throws(() => decide(cancelled, { action: 'yes', id }, now + 3000), /stale/)

  // approval already sent, recipient reply still pending: cancellation voids it
  const sent = decide(proposed, { action: 'yes', id }, now + 2000) as ReplayState
  assert.equal(sent.status, 'sent')
  const cancelledAfterSend = update(sent, cancelEmail, cancelFacts, now + 3000) as ReplayState
  assert.equal(cancelledAfterSend.paused, true)
  assert.equal(cancelledAfterSend.lastApprovalId, null)
  assert.throws(() => reply(cancelledAfterSend, id, now + 4000), /stale/)
  // everyone must be re-told after any rebook — prior confirmations cleared
  assert.equal(cancelledAfterSend.people.find((p) => p.name === 'Sam')!.confirmed, null)
  assert.equal(cancelledAfterSend.people.find((p) => p.name === 'Jo')!.confirmed, null)
})

test('a repeated cancellation email can never re-cancel a new booking', () => {
  const { state, now } = seed()
  const cancelled = update(state, cancelEmail, cancelFacts, now + 1000) as ReplayState

  // fresh booking evidence rebooks dinner at the exact same time — that IS possible
  const rebookText = 'Good news — your table at Olive is rebooked for 19:30 tonight.'
  const rebooked = update(
    cancelled,
    { text: rebookText, acknowledged: [] },
    { kind: 'change', time: initialTime, quote: 'rebooked for 19:30' },
    now + 2000,
  ) as ReplayState
  assert.equal(rebooked.paused, false)
  assert.equal(rebooked.status, 'proposed')
  assert.equal(rebooked.time, initialTime)
  assert.equal(rebooked.revision, 3)
  // everyone needs telling again — cancellations cleared all confirmations
  assert.deepEqual(rebooked.proposal!.recipients, ['Sam', 'Jo'])
  // the rebook evidence is cited, proving fresh evidence governs
  assert.ok(rebooked.evidence.some((e) => e.text.includes('rebooked for 19:30')))

  // the SAME cancellation email arrives again late: must not re-cancel
  const dupeCancel = update(rebooked, cancelEmail, cancelFacts, now + 3000) as ReplayState
  assert.equal(dupeCancel.paused, false)
  assert.equal(dupeCancel.time, initialTime)
  assert.deepEqual(dupeCancel.proposal, rebooked.proposal)
  assert.equal(dupeCancel.status, 'proposed')
  assert.equal(dupeCancel.evidence.length, rebooked.evidence.length) // no evidence churn

  // a genuinely different cancellation still cancels the new booking
  const fresh = update(
    rebooked,
    { text: 'We are very sorry: Olive cannot honour your table tonight after all.', acknowledged: [] },
    { kind: 'cancelled', time: null, quote: 'cannot honour your table tonight' },
    now + 3000,
  ) as ReplayState
  assert.equal(fresh.paused, true)
  assert.equal(fresh.proposal, null)
  assert.equal(fresh.status, 'quiet')

  // a repeat while paused stays a no-op
  const againPaused = update(fresh, cancelEmail, cancelFacts, now + 4000) as ReplayState
  assert.equal(againPaused.paused, true)
  assert.equal(againPaused.revision, fresh.revision)
})

test('a non-booking email while paused cannot resume; rebook wording can', () => {
  const { state, now } = seed()
  const cancelled = update(state, cancelEmail, cancelFacts, now + 1000) as ReplayState

  // a plain change email without rebooking evidence is not enough
  const notFresh = update(
    cancelled,
    { text: 'We’ve moved your table at Olive to 20:00. Everything else stays the same.', acknowledged: [] },
    { kind: 'ack', time: '20:00', quote: 'to 20:00' },
    now + 2000,
  ) as ReplayState
  assert.equal(notFresh.paused, true)
  assert.equal(notFresh.time, initialTime)
  assert.equal(notFresh.proposal, null)

  // an ack carrying explicit rebooking language resumes the plan
  const resumed = update(
    cancelled,
    { text: 'Your table at Olive is back on — rebooked for 20:00 tonight.', acknowledged: ['Jo'] },
    { kind: 'ack', time: '20:00', quote: 'rebooked for 20:00' },
    now + 2000,
  ) as ReplayState
  assert.equal(resumed.paused, false)
  assert.equal(resumed.time, '20:00')
  assert.equal(resumed.status, 'proposed')
  assert.deepEqual(resumed.proposal!.recipients, ['Sam']) // Jo acked the rebook
})

test('a reply to an edited draft with a malformed clock is never confirmed', () => {
  const { state, now } = seed()
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const edited = decide(
    proposed,
    { action: 'edit', id: proposed.proposal!.id, draft: 'Hey Sam — dinner’s at 18:99 at Olive. Ok?' },
    now + 2000,
  ) as ReplayState
  const sent = decide(edited, { action: 'yes', id: edited.proposal!.id }, now + 3000) as ReplayState
  const done = reply(sent, edited.proposal!.id, now + 4000) as ReplayState
  assert.equal(done.status, 'uncertain')
  assert.equal(done.people.find((p) => p.name === 'Sam')!.confirmed, initialTime)
  assert.match(done.note, /negates or contradicts/)
})

test('when the time cycles back, people who only knew the interim time are re-alerted', () => {
  const { state, now } = seed()
  // 19:30 -> 18:30, sent to Sam, reply confirms him on 18:30
  const proposed = update(state, bookingUpdate(), change18, now + 1000) as ReplayState
  const sent = decide(proposed, { action: 'yes', id: proposed.proposal!.id }, now + 2000) as ReplayState
  const confirmed = reply(sent, proposed.proposal!.id, now + 3000) as ReplayState
  assert.equal(confirmed.people.find((p) => p.name === 'Sam')!.confirmed, exampleTime)
  assert.equal(confirmed.people.find((p) => p.name === 'Jo')!.confirmed, exampleTime)

  // the restaurant moves the table back to 19:30 — a fresh email, not a repeat
  const back = update(
    confirmed,
    { text: booking(initialTime), acknowledged: [] },
    { kind: 'change', time: initialTime, quote: 'to 19:30' },
    now + 4000,
  ) as ReplayState
  assert.equal(back.time, initialTime)
  assert.equal(back.status, 'proposed')
  // both only ever confirmed 18:30 — both need telling again
  assert.deepEqual(back.proposal!.recipients, ['Sam', 'Jo'])
  assert.match(back.note, /Sam last confirmed 18:30\./)
  assert.match(back.note, /Jo last confirmed 18:30\./)
  assert.match(back.proposal!.draft, /dinner’s at 19:30 now/)
})
