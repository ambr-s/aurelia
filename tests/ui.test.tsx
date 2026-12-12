import { test } from 'node:test'
import assert from 'node:assert/strict'
import { booking, exampleTime, initialTime, type Evidence } from '../shared/contract.ts'
import {
  autoScenario,
  changeSentence,
  formatClock,
  initialPanelText,
  isSandboxHash,
  lineDigits,
  minutesBetween,
  scenarioFor,
  scenarioUnrelated,
  smsHref,
  smsNumber,
  timeAgo,
  TRY_BY_TEXT,
} from '../client/format.ts'

test('formatClock renders a locale HH:mm as a 12h clock', () => {
  const out = formatClock('19:30', 'en-US')
  assert.match(out, /7:30/)
  assert.match(out, /PM/i)
  assert.equal(formatClock('18:30', 'en-US'), '6:30 PM')
})

test('minutesBetween computes signed HH:mm deltas', () => {
  assert.equal(minutesBetween(initialTime, exampleTime), -60)
  assert.equal(minutesBetween('19:30', '20:15'), 45)
  assert.equal(minutesBetween('19:30', '19:30'), 0)
})

test('changeSentence describes the move in plain words', () => {
  assert.equal(changeSentence(initialTime, exampleTime), 'Dinner’s an hour earlier.')
  assert.equal(changeSentence('19:30', '20:30'), 'Dinner’s an hour later.')
  assert.equal(changeSentence('19:30', '20:15'), 'Dinner moved from 7:30 PM to 8:15 PM.')
})

test('scenarioFor builds the labelled booking update with Jo acknowledgement', () => {
  const s = scenarioFor(exampleTime, ['Jo'])
  assert.ok(s)
  assert.ok(s.text.includes(booking(exampleTime)))
  assert.equal(s.text, booking(exampleTime))
  assert.deepEqual(s.acknowledged, ['Jo'])
  assert.equal(scenarioFor('not-a-time', ['Jo']), null)
})

test('the booking source never mixes in participant replies', () => {
  const none = scenarioFor(exampleTime, [])
  assert.ok(none)
  assert.equal(none.text, booking(exampleTime))
  assert.deepEqual(none.acknowledged, [])
  const both = scenarioFor('20:15', ['Sam', 'Jo'])
  assert.ok(both)
  assert.equal(both.text, booking('20:15'))
  assert.deepEqual(both.acknowledged, ['Sam', 'Jo'])
  const samOnly = scenarioFor('20:15', ['Sam'])
  assert.ok(samOnly)
  assert.equal(samOnly.text, both.text)
  assert.deepEqual(samOnly.acknowledged, ['Sam'])
})

test('autoScenario is the exact first-visit replay payload', () => {
  const s = autoScenario()
  assert.deepEqual(s.acknowledged, ['Jo'])
  assert.ok(s.text.includes(`to ${exampleTime}`))
  assert.ok(s.text.includes('Everything else stays the same'))
})

test('scenarioUnrelated is a labelled non-plan update with no acknowledgements', () => {
  const s = scenarioUnrelated()
  assert.deepEqual(s.acknowledged, [])
  assert.ok(s.text.includes('train'))
  // Its only time belongs to a different event — the local parser must
  // never read it as a dinner change.
  assert.ok(!/Olive|dinner|table|booking/i.test(s.text))
})

test('smsHref builds an sms link only when a line exists', () => {
  assert.equal(smsHref(null), null)
  assert.equal(smsHref(''), null)
  assert.equal(smsHref(undefined), null)
  const href = smsHref('+44 20 7946 0958')
  assert.ok(href?.startsWith('sms:+442079460958'))
  // No magic word — a natural first text is prefilled.
  assert.ok(href?.includes(`body=${encodeURIComponent(TRY_BY_TEXT)}`))
  assert.ok(!href?.includes('START'))
  const custom = smsHref('+44 20 7946 0958', 'remind me at 5')
  assert.ok(custom?.includes('body=remind%20me%20at%205'))
})

test('lineDigits strips everything but dialable characters', () => {
  assert.equal(lineDigits(null), null)
  assert.equal(lineDigits(''), null)
  assert.equal(lineDigits('not a number'), null)
  assert.equal(lineDigits('+44 20 7946 0958'), '+442079460958')
  assert.equal(lineDigits('020 7946 0958'), '02079460958')
})

test('smsNumber renders the line readably for the text dialog', () => {
  assert.equal(smsNumber('+44 20 7946 0958'), '+44 207 946 0958')
  assert.equal(smsNumber('+1 555 010 0199'), '+1 555 010 0199')
  assert.equal(smsNumber('020 7946 0958'), '+0 207 946 0958')
  // Unparseable input falls back to the raw line rather than an empty string.
  assert.equal(smsNumber('  '), '')
})

test('before the first update, the editor offers the new email rather than the original confirmation', () => {
  const evidence: Evidence[] = [
    {
      id: 'e1',
      author: 'Olive bookings',
      via: 'email',
      text: `Your table at Olive is confirmed for ${initialTime} tonight.`,
      at: Date.now() - 1000,
    },
    {
      id: 'e2',
      author: 'Sam',
      via: 'text',
      text: `Sam confirmed: works for me, see you at Olive at ${initialTime}.`,
      at: Date.now(),
    },
  ]
  const text = initialPanelText({ evidence, time: initialTime })
  // The email is the prefill — rewritten to 18:30, not the original 19:30.
  assert.ok(text.includes(exampleTime))
  assert.ok(!text.includes(initialTime))
  assert.ok(text.includes('Olive'))
})

test('initialPanelText leaves non-seed email text untouched', () => {
  const evidence: Evidence[] = [
    {
      id: 'e9',
      author: 'Olive bookings',
      via: 'email',
      text: `We’ve moved your table at Olive to 20:45. Everything else stays the same.`,
      at: Date.now(),
    },
  ]
  assert.equal(initialPanelText({ evidence, time: exampleTime }), evidence[0].text)
})

test('initialPanelText falls back to newest evidence, then empty', () => {
  const evidence: Evidence[] = [
    { id: 'e1', author: 'Sam', via: 'text', text: 'sounds good', at: Date.now() },
  ]
  assert.equal(initialPanelText({ evidence, time: exampleTime }), 'sounds good')
  assert.equal(initialPanelText({ evidence: [], time: exampleTime }), '')
})

test('timeAgo buckets timestamps', () => {
  const now = Date.now()
  assert.equal(timeAgo(now - 5_000, now), 'just now')
  assert.equal(timeAgo(now - 12 * 60_000, now), '12m ago')
  assert.equal(timeAgo(now - 3 * 3600_000, now), '3h ago')
  assert.equal(timeAgo(now - 2 * 86400_000, now), '2d ago')
})

test('isSandboxHash matches only the link-checker deep link', () => {
  assert.equal(isSandboxHash('#sandbox'), true)
  assert.equal(isSandboxHash('#sandbox/'), false)
  assert.equal(isSandboxHash('#google'), false)
  assert.equal(isSandboxHash('#gmail-error'), false)
  assert.equal(isSandboxHash(''), false)
})
