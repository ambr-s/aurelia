import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DateTime } from 'luxon'
import { followup, followupCommand, type Followup } from '../server/followup.ts'

const TZ = 'Europe/London'
const at = (hour: number, minute = 0) =>
  DateTime.now().setZone(TZ).set({ hour, minute, second: 0, millisecond: 0 }).toMillis()

// ---------- classifier ----------

test('recognizes anchored promises', () => {
  assert.equal(followupCommand("I'll send Jo the slides by five"), 'promise')
  assert.equal(followupCommand("I'll send Jo the slides by 17:00"), 'promise')
  assert.equal(followupCommand('I’ll send Jo the slides by 5pm'), 'promise')
  assert.equal(followupCommand("I'll send Jo the slides by five."), 'promise') // trailing period ok
  assert.equal(followupCommand("I'll send Jo the slides by five!"), 'promise') // trailing exclamation ok
})

test('rejects the reproductions: only whole-message positive phrases classify', () => {
  assert.equal(followupCommand('I have not sent the slides'), null)
  assert.equal(followupCommand('She sent Jo the slides'), null)
  assert.equal(followupCommand("Sam: I'll send Jo the slides by five"), null)
  assert.equal(followupCommand("I'll never send Jo the slides by five"), null)
  assert.equal(followupCommand("I'll send Pat the slides by five"), null)
  // other negation / embedded / third-party variants stay out too
  assert.equal(followupCommand("I didn't send Jo the slides"), null)
  assert.equal(followupCommand("reminder: I'll send Jo the slides by five"), null)
  assert.equal(followupCommand("I'll send Jo the slides by five, then dinner"), null)
  assert.equal(followupCommand("he'll send Jo the slides by five"), null)
})

test('recognizes fulfilment', () => {
  assert.equal(followupCommand('I sent Jo the slides'), 'done')
  assert.equal(followupCommand('sent the slides'), 'done')
  assert.equal(followupCommand('slides sent'), 'done')
})

test('recognizes only exact DRAFT SLIDES, never YES', () => {
  assert.equal(followupCommand('DRAFT SLIDES'), 'draft')
  assert.equal(followupCommand('YES'), null)
  assert.equal(followupCommand('yes'), null)
  assert.equal(followupCommand('yes draft the slides'), null)
  assert.equal(followupCommand('draft slides'), null)
})

test('rejects unknown, questions, quotes and unrelated text', () => {
  assert.equal(followupCommand(''), null)
  assert.equal(followupCommand('what time is dinner?'), null)
  assert.equal(followupCommand('did I send the slides?'), null)
  assert.equal(followupCommand('> I sent Jo the slides'), null)
  assert.equal(followupCommand('"I\'ll send Jo the slides by five"'), null)
  assert.equal(followupCommand('Jo said she sent the slides? no'), null) // contains '?'
  assert.equal(followupCommand('dinner at seven'), null)
  assert.equal(followupCommand('I might send the slides'), null) // not anchored "I'll"
})

// ---------- reducer ----------

test('fresh promise: random id, due 17:00 plan zone, nudge 10m before', () => {
  const now = at(10)
  const r = followup(undefined, 'promise', now, TZ)
  assert.ok(r.state)
  const due = DateTime.fromMillis(r.state!.dueAt, { zone: TZ })
  assert.equal(due.hour, 17)
  assert.equal(due.minute, 0)
  assert.equal(r.scheduleAt, r.state!.dueAt - 10 * 60_000)
  assert.equal(r.state!.nudgeAt, r.scheduleAt)
  assert.ok(r.state!.id.length > 4)
  assert.match(r.message!, /slides/)
})

test('two fresh promises get distinct ids (fresh commitment replaces old)', () => {
  const now = at(10)
  const a = followup(undefined, 'promise', now, TZ)
  const b = followup(a.state, 'promise', now, TZ)
  assert.notEqual(a.state!.id, b.state!.id)
  assert.equal(b.state!.prompted, undefined)
})

test('promise at or after 17:00: no roll to tomorrow, short clarification, no state or schedule', () => {
  for (const [h, m] of [[17, 0], [17, 30], [18, 0], [23, 59]] as const) {
    const r = followup(undefined, 'promise', at(h, m), TZ)
    assert.equal(r.state, undefined, `at ${h}:${m}`)
    assert.equal(r.scheduleAt, undefined, `at ${h}:${m}`)
    assert.ok(typeof r.message === 'string' && r.message.length > 0 && r.message.length < 200, `at ${h}:${m}`)
  }
})

test('late promise (within 10m of deadline): nudge fires immediately, still before deadline', () => {
  const now = at(16, 55)
  const r = followup(undefined, 'promise', now, TZ)
  assert.equal(r.scheduleAt, now)
  assert.ok(r.scheduleAt! < r.state!.dueAt)
})

test('fire emits the exact prompt once; repeats stay silent and retain id', () => {
  const now = at(10)
  const p = followup(undefined, 'promise', now, TZ)
  const f1 = followup(p.state, 'fire', at(16, 50), TZ)
  assert.equal(f1.message, 'You said you’d send Jo the slides by five. Shall I draft the message? Reply DRAFT SLIDES.')
  assert.equal(f1.state!.id, p.state!.id)
  assert.equal(f1.state!.prompted, true)
  const f2 = followup(f1.state, 'fire', at(16, 55), TZ)
  assert.equal(f2.message, undefined)
  assert.equal(f2.state!.id, p.state!.id)
})

test('fire with no commitment is silent', () => {
  const r = followup(undefined, 'fire', at(16, 50), TZ)
  assert.deepEqual(r, {})
})

test('fire before nudgeAt is a silent no-op and never emits a message', () => {
  const now = at(10)
  const p = followup(undefined, 'promise', now, TZ)
  assert.ok(p.state!.nudgeAt! > now)
  const f = followup(p.state, 'fire', now + 60_000, TZ) // well before nudgeAt
  assert.equal(f.message, undefined)
  assert.equal(f.state!.id, p.state!.id)
  assert.equal(f.state!.prompted, undefined) // prompt still unconsumed
  // when the nudge is due, fire emits exactly once
  const g = followup(p.state, 'fire', p.state!.nudgeAt!, TZ)
  assert.match(g.message!, /DRAFT SLIDES/)
})

test('done clears state and cancels the nudge', () => {
  const now = at(10)
  const p = followup(undefined, 'promise', now, TZ)
  const d = followup(p.state, 'done', at(15), TZ)
  assert.equal(d.state, undefined)
  assert.match(d.message!, /sent/)
  // done with nothing outstanding is a silent no-op
  assert.deepEqual(followup(undefined, 'done', now, TZ), {})
})

test('draft returns copyable text, keeps commitment open, no delivery claim', () => {
  const now = at(10)
  const p = followup(undefined, 'promise', now, TZ)
  const d = followup(p.state, 'draft', at(16, 52), TZ)
  assert.equal(d.state, p.state)
  assert.match(d.message!, /^Here’s a draft/)
  assert.match(d.message!, /copy/)
  // repeated drafts are fine and idempotent
  const d2 = followup(d.state, 'draft', at(16, 53), TZ)
  assert.equal(d2.message, d.message)
})

test('expired commitment clears on any command', () => {
  const now = at(10)
  const p = followup(undefined, 'promise', now, TZ)
  const after = p.state!.dueAt + 1
  assert.deepEqual(followup(p.state, 'fire', after, TZ), {})
  assert.deepEqual(followup(p.state, 'draft', after, TZ), {})
  const d = followup(p.state, 'done', after, TZ)
  assert.deepEqual(d, {}) // already expired: no celebration, no state
})

test('never after deadline: nudge always strictly before dueAt', () => {
  for (const [h, m] of [[0, 0], [9, 30], [16, 0], [16, 49], [16, 50], [16, 59]] as const) {
    const now = at(h, m)
    const r = followup(undefined, 'promise', now, TZ)
    assert.ok(r.scheduleAt! < r.state!.dueAt, `at ${h}:${m}`)
  }
})
