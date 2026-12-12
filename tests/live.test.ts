import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createPlan, reduce, canSend, needsFacts, nextOccurrence, scanTime, normalizedTimes,
  type Plan, type LiveInput, type Effect,
} from '../server/live.ts'
import { booking } from '../shared/contract.ts'
import type { Extraction } from '../shared/contract.ts'

// ---------- fixtures ----------

const OWNER = '+447000000001'
const SAM = '+447000000002'
const JO = '+447000000003'
const CHAT = 'chat-owner'
const T0 = Date.parse('2026-06-15T10:00:00+01:00') // Monday morning, London
const DOMAIN = 'in.aurelia.example'

const change = (time: string): Extraction => ({ kind: 'change', time, quote: time })

const text = (from: string, body: string, at = T0, extra: Partial<LiveInput> = {}): LiveInput => ({
  kind: 'text', at, from, chatId: `chat-${from}`, text: body, ...extra,
})

const email = (body: string, facts: Extraction, at = T0): LiveInput => ({
  kind: 'email', at, from: 'inbound', chatId: 'email', text: body, facts,
})

const job = (key: string, at: number): LiveInput => ({
  kind: 'job', at, from: 'scheduler', chatId: '', text: '', key,
})

const receipt = (kind: 'accepted' | 'delivered' | 'failed', phone: string, approvalId: string, at: number): LiveInput => ({
  kind, at, from: phone, chatId: '', text: '', approvalId,
})

const sends = (fx: Effect[]) => fx.filter((f): f is Extract<Effect, { type: 'send' }> => f.type === 'send')
const schedules = (fx: Effect[]) => fx.filter((f): f is Extract<Effect, { type: 'schedule' }> => f.type === 'schedule')
const cancels = (fx: Effect[]) => fx.filter((f) => f.type === 'cancel')
const memberSends = (fx: Effect[]) => sends(fx).filter((s) => s.to !== OWNER)

const ownerJoins = (p: Plan) => reduce(p, text(OWNER, 'Dinner at Olive at 19:30'), T0).plan!

// full journey: created plan, Sam + Jo joined
const setup = (): { plan: Plan; now: number } => {
  let plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  plan = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), T0).plan!
  plan = reduce(plan, text(SAM, `JOIN ${plan.code} Sam`), T0 + 1000).plan!
  plan = reduce(plan, text(JO, `JOIN ${plan.code} Jo`), T0 + 2000).plan!
  return { plan, now: T0 + 3000 }
}

// plan with only Jo as guest (critical fix: sole guest moves dinner -> owner reminder)
const setupJoOnly = (): { plan: Plan; now: number } => {
  let plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  plan = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), T0).plan!
  plan = reduce(plan, text(JO, `JOIN ${plan.code} Jo`), T0 + 1000).plan!
  return { plan, now: T0 + 2000 }
}

// drive a change through to the owner proposal: change -> nudge job fires
const proposeTo = (plan: Plan, input: LiveInput, now: number) => {
  const r1 = reduce(plan, input, now)
  const nudgeKey = schedules(r1.effects).find((s) => s.key.startsWith('nudge:'))!
  const r2 = reduce(r1.plan!, job(nudgeKey.key, nudgeKey.at), nudgeKey.at)
  return { plan: r2.plan!, fx: [...r1.effects, ...r2.effects], nudgeKey }
}

const pendingCode = (plan: Plan) => plan.approvals.find((a) => a.state === 'pending')!.code

// owner approves with the exact code
const approve = (plan: Plan, at: number) => reduce(plan, text(OWNER, `YES ${pendingCode(plan)}`, at), at)

// ---------- creation ----------

test('createPlan: strong random ids, >=7-char join code, alias only with domain', () => {
  const a = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  const b = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  assert.notEqual(a.id, b.id)
  assert.notEqual(a.code, b.code)
  assert.match(a.code, /^[A-Z2-9]{8}$/) // >= 7 chars, unambiguous alphabet
  assert.match(a.alias, /^[0-9a-f]{32}@in\.aurelia\.example$/) // 128-bit random local part
  assert.notEqual(a.alias, b.alias)
  assert.equal(a.timezone, 'Europe/London')
  assert.equal(a.revision, 0)
  assert.equal(Object.keys(a.members).length, 0)
  const c = createPlan(OWNER, CHAT, T0, '')
  assert.equal(c.timezone, 'Europe/London')
  // no domain configured: empty alias, never a forwarding reference
  const d = createPlan(OWNER, CHAT, T0, 'Europe/London')
  assert.equal(d.alias, '')
  const s = reduce(d, text(OWNER, 'START'), T0)
  assert.ok(!sends(s.effects)[0].text.includes('@'), 'no alias reference without a domain')
  assert.ok(!/forward/i.test(sends(s.effects)[0].text))
})

test('START: welcome carries scoped join code and private alias when configured', () => {
  const plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  const { plan: p, effects } = reduce(plan, text(OWNER, 'START'), T0)
  assert.ok(p)
  const s = sends(effects)
  assert.equal(s.length, 1)
  assert.equal(s[0].to, OWNER)
  assert.match(s[0].text, new RegExp(`JOIN ${p.code}`))
  assert.match(s[0].text, /aurelia/)
  assert.match(s[0].text, new RegExp(p.alias))
})

test('direct owner text creates plan: Dinner at Olive at 19:30', () => {
  const plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  const { plan: p, effects } = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), T0)
  assert.equal(p!.time, '19:30')
  assert.equal(p!.venue, 'Olive')
  assert.equal(p!.revision, 1)
  assert.equal(p!.ownerAck, '19:30')
  assert.match(sends(effects)[0].text, /19:30/)
  assert.equal(schedules(effects)[0].key, 'checkin:r1')
})

test('scanTime handles 24h, am/pm, word forms', () => {
  assert.equal(scanTime('Dinner at Olive at 19:30'), '19:30')
  assert.equal(scanTime('move it to 6:45pm'), '18:45')
  assert.equal(scanTime('half seven'), '19:30')
  assert.equal(scanTime("seven o'clock"), '19:00')
  assert.equal(scanTime('no time here'), null)
})

// ---------- join / opt-in ----------

test('JOIN is case insensitive; owner and friend both told; check-in scheduled', () => {
  const plan = ownerJoins(createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN))
  const { plan: p, effects } = reduce(plan, text(SAM, `join ${plan.code.toLowerCase()} Sam`), T0 + 1000)
  const m = p!.members[SAM]
  assert.equal(m.optedIn, true)
  assert.equal(m.name, 'Sam')
  assert.equal(m.chatId, `chat-${SAM}`) // member chatId preserved
  assert.equal(m.acknowledged, null)
  assert.equal(m.joinedAtTime, '19:30')
  const s = sends(effects)
  assert.ok(s.some((x) => x.to === SAM && /you're in/i.test(x.text)))
  const ownerMsg = s.find((x) => x.to === OWNER)!
  assert.match(ownerMsg.text, /joined/i)
  assert.doesNotMatch(ownerMsg.text, /confirmed/i) // no invented confirmation on JOIN
  assert.ok(schedules(effects).some((x) => x.key === 'checkin:r1'))
})

test('JOIN without name gets a safe nickname in copy, never the phone number', () => {
  const plan = ownerJoins(createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN))
  const { plan: p, effects } = reduce(plan, text(SAM, `JOIN ${plan.code}`), T0 + 1000)
  assert.equal(p!.members[SAM].name, null)
  for (const s of sends(effects)) assert.ok(!s.text.includes(SAM), 'phone leaked into copy')
  assert.ok(sends(effects).some((x) => x.to === OWNER && /your friend joined/i.test(x.text)))
})

test('JOIN with wrong code produces silence (router handles invalid JOIN)', () => {
  const plan = ownerJoins(createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN))
  const { effects } = reduce(plan, text(SAM, 'JOIN ZZZZZZZZ Sam'), T0 + 1000)
  assert.equal(sends(effects).length, 0)
})

test('JOIN rejects unsafe names (digits etc.)', () => {
  const plan = ownerJoins(createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN))
  const { plan: p } = reduce(plan, text(SAM, `JOIN ${plan.code} Sam123 <script>`), T0 + 1000)
  assert.equal(p!.members[SAM].name, null)
})

// ---------- the core change journey ----------

test('booking email change: revision bump, only Sam needs telling, exact draft, 1200ms debounce', () => {
  const { plan, now } = setup()
  // Jo acknowledges the new time first, in a separate message
  const r0 = reduce(plan, text(JO, 'yes 18:30 works for me', now), now)
  const { plan: plan2, fx, nudgeKey } = proposeTo(r0.plan!, email(booking('18:30'), change('18:30'), now + 100), now + 100)
  assert.equal(plan2.revision, 2)
  assert.equal(plan2.time, '18:30')
  assert.equal(plan2.members[JO].acknowledged, '18:30') // Jo knows
  assert.equal(plan2.members[SAM].acknowledged, null)
  // nudge fired at the 1200ms coalescing delay
  assert.equal(nudgeKey.at - (now + 100), 1_200)
  const proposal = sends(fx).find((s) => s.to === OWNER && /Shall I text/.test(s.text))!
  assert.match(proposal.text, /Shall I text Sam\?/) // only Sam
  assert.doesNotMatch(proposal.text, /text Jo/)
  assert.match(proposal.text, /Jo already knows/)
  assert.match(proposal.text, /Hey Sam, dinner's at 18:30 now\. Still at Olive\. Can you make it\?/)
  assert.match(proposal.text, /Reply YES [A-Z2-9]{4} to send once/) // exact code required
})

test('repeat of the same email produces silence', () => {
  const { plan, now } = setup()
  const r1 = reduce(plan, email(booking('18:30'), change('18:30'), now), now)
  const r2 = reduce(r1.plan!, email(booking('18:30'), change('18:30'), now + 50_000), now + 50_000)
  assert.equal(r2.effects.length, 0)
  assert.equal(r2.plan!.revision, r1.plan!.revision)
})

// ---------- critical fix 1: sole guest moves dinner -> owner reminder ----------

test('Jo (sole guest) moves dinner: owner gets proactive reminder proposal, YES code sets durable job', () => {
  const { plan, now } = setupJoOnly()
  const mover = text(JO, 'Actually can we do seven instead?', now, { facts: change('19:00') })
  const { plan: p2, fx, nudgeKey } = proposeTo(plan, mover, now)
  assert.equal(p2.revision, 2)
  assert.equal(p2.members[JO].acknowledged, '19:00') // Jo knows — nobody else needs telling
  const proposal = sends(fx).find((s) => s.to === OWNER)!
  assert.match(proposal.text, /Jo moved dinner to 19:00\. Shall I remind you at 18:00\?/)
  assert.match(proposal.text, /YES [A-Z2-9]{4}/)
  assert.equal(memberSends(fx).length, 0) // absolutely nothing goes to Jo
  // approval is reminder-kind, owner-only
  const appr = p2.approvals.find((a) => a.state === 'pending')!
  assert.equal(appr.kind, 'reminder')
  assert.equal(appr.recipients.length, 0)
  assert.equal(appr.reminderAt, Date.parse('2026-06-15T18:00:00+01:00'))
  // approve with exact code: durable reminder job scheduled, owner confirmed
  const r = approve(p2, now + 10_000)
  assert.ok(schedules(r.effects).some((s) => s.key === 'reminder:r2' && s.at === appr.reminderAt))
  assert.match(sends(r.effects).find((s) => s.to === OWNER)!.text, /Set — I'll remind you at 18:00/)
  assert.equal(memberSends(r.effects).length, 0)
  // the job fires (browser closed, durable): recheck passes, reminder is sent
  const fire = reduce(r.plan!, job('reminder:r2', appr.reminderAt!), appr.reminderAt!)
  const rem = sends(fire.effects).find((s) => s.to === OWNER)!
  assert.match(rem.text, /dinner's at 19:00 at Olive/)
  assert.equal(memberSends(fire.effects).length, 0)
  // firing again does not repeat via a stale revision only; same key revalidated by revision
  void nudgeKey
})

test('reminder is revoked by a newer revision and by decline', () => {
  const { plan, now } = setupJoOnly()
  const { plan: p2 } = proposeTo(plan, text(JO, 'seven?', now, { facts: change('19:00') }), now)
  const r = approve(p2, now + 10_000)
  // newer correction revokes the durable job
  const r2 = reduce(r.plan!, email(booking('18:30'), change('18:30'), now + 20_000), now + 20_000)
  assert.ok(cancels(r2.effects).some((c) => c.key === 'reminder:r2'))
  const fire = reduce(r2.plan!, job('reminder:r2', now + 30_000), now + 30_000)
  assert.equal(fire.effects.length, 0) // revision mismatch: silence
  // decline path: no job at all
  const { plan: q2 } = proposeTo(plan, text(JO, 'seven?', now, { facts: change('19:00') }), now)
  const rn = reduce(q2, text(OWNER, 'no', now + 10_000), now + 10_000)
  assert.equal(schedules(rn.effects).length, 0)
  assert.match(sends(rn.effects)[0].text, /dropped/i)
  const fire2 = reduce(rn.plan!, job('reminder:r2', now + 30_000), now + 30_000)
  assert.equal(fire2.effects.length, 0) // state is void: revoked
})

test('reminder job honours quiet hours but never fires after the meal', () => {
  const { plan, now } = setupJoOnly()
  // Jo moves dinner to 08:30 tomorrow-morning-ish: reminder would be 07:30 (quiet)
  const mover = text(JO, 'make it half eight in the morning', now, { facts: change('08:30') })
  const { plan: p2 } = proposeTo(plan, mover, now)
  const r = approve(p2, now + 10_000)
  const appr = r.plan!.approvals.find((a) => a.kind === 'reminder' && a.state === 'used')!
  assert.equal(fmtHour(r.plan!, appr.reminderAt!), '07:30')
  // job fires at 07:30 -> quiet -> deferred to 08:00, still before the 08:30 meal
  const fire = reduce(r.plan!, job('reminder:r2', appr.reminderAt!), appr.reminderAt!)
  assert.equal(sends(fire.effects).length, 0)
  const resched = schedules(fire.effects).find((s) => s.key === 'reminder:r2')!
  assert.equal(fmtHour(r.plan!, resched.at), '08:00')
  const fire2 = reduce(r.plan!, job('reminder:r2', resched.at), resched.at)
  assert.match(sends(fire2.effects).find((s) => s.to === OWNER)!.text, /dinner's at 08:30/)
  // a reminder for a meal that already passed today never fires late
  const late = reduce(r.plan!, job('reminder:r2', Date.parse('2026-06-15T21:00:00+01:00')), Date.parse('2026-06-15T21:00:00+01:00'))
  assert.equal(late.effects.length, 0)
})

const fmtHour = (plan: Plan, ts: number) =>
  new Date(ts).toLocaleTimeString('en-GB', { timeZone: plan.timezone, hour: '2-digit', minute: '2-digit' })

// ---------- critical fix 2: exact YES <code> approval lifecycle ----------

test('YES <code> sends once to exact recipients; sent is NOT marked until accepted receipt', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r = approve(p2, now + 10_000)
  const ms = memberSends(r.effects)
  assert.equal(ms.length, 2) // Sam and Jo both lack ack of 18:30 here
  for (const s of ms) {
    assert.equal(s.text, "Dinner's at 18:30 now. Still at Olive. Can you make it?")
    assert.ok(s.approvalId)
    assert.equal(s.revision, 2)
  }
  assert.equal(new Set(ms.map((s) => s.approvalId)).size, 1)
  const ownerMsg = sends(r.effects).find((s) => s.to === OWNER)!
  assert.match(ownerMsg.text, /Sending to Sam and Jo now/)
  assert.doesNotMatch(ownerMsg.text, /Done — sent/) // never claim sent before the network accepts
  // critical: not marked sent yet
  assert.equal(r.plan!.members[SAM].sent, null)
  assert.ok(r.plan!.members[SAM].lastSentApprovalId)
  // second YES: single-use — nothing pending
  const r2 = reduce(r.plan!, text(OWNER, `yes ${pendingCodeOrX(r.plan!)}`, now + 20_000), now + 20_000)
  assert.equal(memberSends(r2.effects).length, 0)
  assert.match(sends(r2.effects)[0].text, /Yes to what/)
})

const pendingCodeOrX = (plan: Plan) => plan.approvals.find((a) => a.state === 'pending')?.code ?? 'XXXX'

test('bare yes with a pending proposal is ambiguous: clarifies, never sends', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r = reduce(p2, text(OWNER, 'yes', now + 10_000), now + 10_000)
  assert.equal(memberSends(r.effects).length, 0)
  const msg = sends(r.effects).find((s) => s.to === OWNER)!
  assert.match(msg.text, /Just to be sure/)
  assert.match(msg.text, new RegExp(`YES ${pendingCode(r.plan!)}`))
  // the proposal is still open: exact code then sends
  const r2 = approve(r.plan!, now + 20_000)
  assert.ok(memberSends(r2.effects).length > 0)
})

test('wrong code never sends', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r = reduce(p2, text(OWNER, 'YES ZZZZ', now + 10_000), now + 10_000)
  assert.equal(memberSends(r.effects).length, 0)
  assert.match(sends(r.effects)[0].text, /doesn't match this draft/)
})

test('bare yes without pending proposal is clarified', () => {
  const { plan, now } = setup()
  const r = reduce(plan, text(OWNER, 'yes', now), now)
  assert.equal(sends(r.effects).length, 1)
  assert.match(sends(r.effects)[0].text, /Yes to what\?/)
})

test('NO declines once and nothing is sent', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r = reduce(p2, text(OWNER, 'no', now + 10_000), now + 10_000)
  assert.equal(memberSends(r.effects).length, 0)
  assert.match(sends(r.effects)[0].text, /dropped/i)
  assert.equal(r.plan!.approvals[0].state, 'void')
  // a late yes afterwards does nothing
  const r2 = reduce(r.plan!, text(OWNER, 'yes XXXX', now + 20_000), now + 20_000)
  assert.equal(memberSends(r2.effects).length, 0)
})

test('EDIT invalidates old approval, new draft binds to edit text and a new code', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const old = p2.approvals.find((a) => a.state === 'pending')!
  const r = reduce(p2, text(OWNER, 'EDIT Table is at 18:30 — bring a jacket!', now + 10_000), now + 10_000)
  assert.equal(r.plan!.approvals.find((a) => a.id === old.id)!.state, 'void')
  const fresh = r.plan!.approvals.find((a) => a.state === 'pending')!
  assert.notEqual(fresh.id, old.id)
  assert.notEqual(fresh.code, old.code)
  assert.equal(fresh.draft, 'Table is at 18:30 — bring a jacket!')
  // the OLD code must not approve the new draft
  const bad = reduce(r.plan!, text(OWNER, `yes ${old.code}`, now + 15_000), now + 15_000)
  assert.equal(memberSends(bad.effects).length, 0)
  const r2 = reduce(bad.plan!, text(OWNER, `yes ${fresh.code}`, now + 20_000), now + 20_000)
  const ms = memberSends(r2.effects)
  assert.ok(ms.length > 0)
  assert.ok(ms.every((s) => s.text === 'Table is at 18:30 — bring a jacket!'))
})

test('stale approval after superseding correction is refused and re-proposed', () => {
  const { plan, now } = setup()
  const { plan: p2, nudgeKey } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  // a later correction arrives before the owner answers
  const r1 = reduce(p2, email(booking('18:00'), change('18:00'), now + 5_000), now + 5_000)
  assert.equal(r1.plan!.revision, 3)
  // old nudge key is cancelled / obsolete
  assert.ok(cancels(r1.effects).some((c) => c.key === nudgeKey.key))
  // owner answers the voided draft — nothing is sent
  const r2 = reduce(r1.plan!, text(OWNER, `yes ${pendingCodeOrX(p2)}`, now + 6_000), now + 6_000)
  assert.equal(memberSends(r2.effects).length, 0)
  assert.match(sends(r2.effects).find((s) => s.to === OWNER)!.text, /Yes to what\?/)
  // the fresh correction is staged and its nudge will propose it
  assert.ok(schedules(r1.effects).some((s) => s.key === 'nudge:r3'))
  // firing the old nudge now yields silence
  const r3 = reduce(r2.plan!, job(nudgeKey.key, now + 7_000), now + 7_000)
  assert.equal(r3.effects.length, 0)
})

test('expired approval cannot fire', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const code = pendingCode(p2)
  const later = now + 11 * 60_000 // past the 10-minute TTL
  const r = reduce(p2, text(OWNER, `yes ${code}`, later), later)
  assert.equal(memberSends(r.effects).length, 0)
  assert.match(sends(r.effects)[0].text, /expired/)
})

test('recipient acknowledgement voids and replaces a pending approval — never shrink keeping the same code', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const before = p2.approvals.find((a) => a.state === 'pending')!
  // Jo confirms the new time in her own words before the owner answers
  const r1 = reduce(p2, text(JO, 'yes 18:30 works for me', now + 5_000), now + 5_000)
  // the approval the owner saw is voided outright — its recipient list never shrinks under the same code/id
  const old = r1.plan!.approvals.find((a) => a.id === before.id)!
  assert.equal(old.state, 'void')
  assert.deepEqual(old.recipients, [SAM, JO])
  // replaced by a fresh approval: new id, new code, fresh draft for the exact remaining set
  const appr = r1.plan!.approvals.find((a) => a.state === 'pending')!
  assert.deepEqual(appr.recipients, [SAM])
  assert.notEqual(appr.id, before.id)
  assert.notEqual(appr.code, before.code)
  assert.match(appr.draft, /^Hey Sam,/)
  // the owner is shown the fresh draft and code immediately
  const msg = sends(r1.effects).find((s) => s.to === OWNER)!
  assert.match(msg.text, /dropped that draft/)
  assert.match(msg.text, /Updated draft for Sam/)
  assert.match(msg.text, new RegExp(`YES ${appr.code}`))
  // the OLD code is dead
  const bad = reduce(r1.plan!, text(OWNER, `yes ${before.code}`, now + 8_000), now + 8_000)
  assert.equal(memberSends(bad.effects).length, 0)
  assert.match(sends(bad.effects)[0].text, /doesn't match this draft/)
  const r2 = approve(r1.plan!, now + 10_000)
  assert.ok(memberSends(r2.effects).every((s) => s.to === SAM))
})

test('recipient acknowledgement that empties an approval voids it and tells the owner honestly', () => {
  // single-guest plan: Sam only
  let plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  plan = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), T0).plan!
  plan = reduce(plan, text(SAM, `JOIN ${plan.code} Sam`), T0 + 1000).plan!
  const now = T0 + 2000
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = reduce(p2, text(SAM, 'yes 18:30 works for me', now + 5_000), now + 5_000)
  assert.equal(r1.plan!.approvals.find((a) => a.kind === 'correction')!.state, 'void')
  const msg = sends(r1.effects).find((s) => s.to === OWNER)!
  assert.match(msg.text, /Sam already confirmed 18:30 themselves/)
  assert.match(msg.text, /dropped that draft/)
  // owner's yes now does nothing
  const r2 = reduce(r1.plan!, text(OWNER, 'yes XXXX', now + 10_000), now + 10_000)
  assert.equal(memberSends(r2.effects).length, 0)
})

// ---------- correction to the third opted-in participant ----------

test('correction goes to the third opted-in participant only', () => {
  const { plan, now } = setup()
  // Jo moved dinner: participant-originated change
  const { plan: p2 } = proposeTo(
    plan,
    text(JO, 'Jo moved dinner to seven — wait, to 18:30', now, { facts: change('18:30') }),
    now,
  )
  assert.equal(p2.members[JO].acknowledged, '18:30')
  const r = approve(p2, now + 10_000)
  const ms = memberSends(r.effects)
  assert.ok(ms.every((s) => s.to !== JO), 'Jo must not receive the correction')
  assert.ok(ms.some((s) => s.to === SAM))
})

// ---------- receipts: accepted / delivered / failed ----------

test('accepted receipt marks sent; before it, member is never marked sent', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  assert.equal(r1.plan!.members[SAM].sent, null) // send effect exists, but not accepted yet
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const r2 = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  assert.equal(r2.plan!.members[SAM].sent, '18:30')
  assert.equal(r2.effects.length, 0) // accepted is quiet
  // duplicate accepted: silence, no double counting
  const r3 = reduce(r2.plan!, receipt('accepted', SAM, apprId, now + 12_000), now + 12_000)
  assert.equal(r3.effects.length, 0)
})

test('delivered receipt informs owner once but is never acknowledgement', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const plan3 = r1.plan!
  assert.equal(plan3.members[SAM].acknowledged, null)
  const apprId = plan3.members[SAM].lastSentApprovalId!
  const rcpt = receipt('delivered', SAM, apprId, now + 15_000)
  const r2 = reduce(plan3, rcpt, now + 15_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, null, 'delivery is not confirmation')
  assert.equal(r2.plan!.members[SAM].delivered, '18:30')
  assert.match(sends(r2.effects)[0].text, /not that they've confirmed/)
  // duplicate receipt: silence
  const r3 = reduce(r2.plan!, rcpt, now + 16_000)
  assert.equal(r3.effects.length, 0)
  // receipt with wrong approvalId: ignored
  const r4 = reduce(r2.plan!, receipt('delivered', SAM, 'appr_forged', now + 17_000), now + 17_000)
  assert.equal(r4.effects.length, 0)
})

test('failed receipt is distinct: owner told it failed, member never marked delivered', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const r2 = reduce(r1.plan!, receipt('failed', SAM, apprId, now + 15_000), now + 15_000)
  assert.equal(r2.plan!.members[SAM].delivered, null)
  assert.equal(r2.plan!.members[SAM].failed, '18:30')
  const msg = sends(r2.effects).find((s) => s.to === OWNER)!
  assert.match(msg.text, /failed/)
  assert.match(msg.text, /couldn't send it/)
  // duplicate failure receipt: silence
  const r3 = reduce(r2.plan!, receipt('failed', SAM, apprId, now + 16_000), now + 16_000)
  assert.equal(r3.effects.length, 0)
})

test('member reply is the explicit acknowledgement; owner is told once', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'yes I can make it!', now + 20_000), now + 20_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, '18:30')
  const ownerMsg = sends(r2.effects).find((s) => s.to === OWNER)!
  assert.match(ownerMsg.text, /Sam confirmed 18:30/)
  // Sam repeats: silence
  const r3 = reduce(r2.plan!, text(SAM, 'yes still good', now + 30_000), now + 30_000)
  assert.equal(r3.effects.length, 0)
})

test('bare thanks is never an acknowledgement and never confirms anything', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'thanks!', now + 20_000, { facts: { kind: 'unrelated', time: null, quote: 'thanks' } }), now + 20_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, null, 'thanks invents no confirmation')
  assert.equal(sends(r2.effects).filter((s) => /confirmed/i.test(s.text)).length, 0)
})

test('negative reply is recorded but never authorises anything', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, "sorry can't make it", now + 20_000), now + 20_000)
  assert.match(sends(r2.effects).find((s) => s.to === OWNER)!.text, /can't make 18:30/)
  assert.equal(memberSends(r2.effects).length, 0)
})

// ---------- STOP / opt-out / delete ----------

test('member STOP opts out, voids+replaces pending approvals, wipes membership state, no more sends', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const before = p2.approvals.find((a) => a.state === 'pending')!
  const r1 = reduce(p2, text(SAM, 'STOP', now + 5_000), now + 5_000)
  assert.equal(r1.plan!.members[SAM].optedIn, false)
  // clean slate: no stale confirmation or receipt binding survives STOP
  assert.equal(r1.plan!.members[SAM].acknowledged, null)
  assert.equal(r1.plan!.members[SAM].sent, null)
  assert.equal(r1.plan!.members[SAM].delivered, null)
  assert.equal(r1.plan!.members[SAM].failed, null)
  assert.equal(r1.plan!.members[SAM].lastSentApprovalId, null)
  assert.match(sends(r1.effects)[0].text, /opted out/)
  // approval voided outright and replaced — Sam's slice is never silently dropped under the old code
  const old = r1.plan!.approvals.find((a) => a.id === before.id)!
  assert.equal(old.state, 'void')
  assert.deepEqual(old.recipients, [SAM, JO])
  const fresh = r1.plan!.approvals.find((a) => a.state === 'pending')!
  assert.deepEqual(fresh.recipients, [JO])
  assert.notEqual(fresh.code, before.code)
  const r2 = approve(r1.plan!, now + 10_000)
  assert.ok(memberSends(r2.effects).every((s) => s.to === JO))
  // canSend also refuses
  const ghost: Extract<Effect, { type: 'send' }> = { type: 'send', to: SAM, text: 'hi', revision: 2 }
  assert.equal(canSend(r2.plan!, ghost, now + 11_000), false)
})

test('DELETE is a member opt-out, exactly like STOP', () => {
  const { plan, now } = setup()
  const r1 = reduce(plan, text(SAM, 'delete', now), now)
  assert.equal(r1.plan!.members[SAM].optedIn, false)
  assert.equal(r1.plan!.members[SAM].acknowledged, null)
  assert.match(sends(r1.effects)[0].text, /opted out/)
})

test('owner STOP or DELETE removes everything (null plan)', () => {
  const { plan, now } = setup()
  assert.equal(reduce(plan, text(OWNER, 'STOP', now), now).plan, null)
  assert.equal(reduce(plan, text(OWNER, 'delete', now), now).plan, null)
  // member delete does nothing destructive
  const r = reduce(plan, text(SAM, 'delete', now), now)
  assert.ok(r.plan)
})

// ---------- trial ----------

test('TRIAL: explicit 30s check-in even when the plan exists, 1200ms debounce, daytime', () => {
  let plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  plan = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), T0).plan!
  // TRIAL after the plan exists: the old check-in is replaced with the 30s one
  const tr = reduce(plan, text(OWNER, 'TRIAL'), T0 + 500)
  assert.ok(tr.plan!.trialUntil! > T0)
  assert.ok(cancels(tr.effects).some((c) => c.key === 'checkin:r1'))
  const chk = schedules(tr.effects).find((s) => s.key === 'checkin:r1')!
  assert.equal(chk.at - (T0 + 500), 30_000)
  plan = tr.plan!
  plan = reduce(plan, text(SAM, `JOIN ${plan.code} Sam`), T0 + 1000).plan!
  const r = reduce(plan, text(OWNER, 'Actually make that half six', T0 + 2000, { facts: change('18:30') }), T0 + 2000)
  const nudge = schedules(r.effects).find((s) => s.key.startsWith('nudge:'))!
  assert.equal(nudge.at - (T0 + 2000), 1_200)
  const r2 = reduce(r.plan!, job(nudge.key, nudge.at), nudge.at)
  assert.ok(sends(r2.effects).some((s) => s.to === OWNER && /Shall I text Sam\?/.test(s.text)))
})

test('quiet hours always apply, even in trial mode', () => {
  // start the trial inside quiet hours (22:55 London)
  const Tt = Date.parse('2026-06-15T22:55:00+01:00')
  let plan = createPlan(OWNER, CHAT, Tt, 'Europe/London', DOMAIN)
  plan = reduce(plan, text(OWNER, 'TRIAL'), Tt).plan!
  const created = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), Tt + 1000)
  plan = created.plan!
  // explicit accelerated check-in is still SCHEDULED 30s out…
  const checkinFx = schedules(created.effects)
  assert.equal(checkinFx[0].at - (Tt + 1000), 30_000)
  // …but when it fires inside quiet hours it defers to 08:00 local
  const fire = reduce(plan, job('checkin:r1', checkinFx[0].at), checkinFx[0].at)
  assert.equal(sends(fire.effects).length, 0)
  const resched = schedules(fire.effects).find((s) => s.key === 'checkin:r1')!
  assert.match(new Date(resched.at).toLocaleString('en-GB', { timeZone: 'Europe/London' }), /08:00:00/)
})

// ---------- quiet hours via luxon ----------

test('quiet hours defer the owner nudge to 08:00 local', () => {
  // 23:00 London
  const late = Date.parse('2026-06-15T23:00:00+01:00')
  let plan = createPlan(OWNER, CHAT, late, 'Europe/London', DOMAIN)
  plan = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), late).plan!
  plan = reduce(plan, text(SAM, `JOIN ${plan.code} Sam`), late + 1000).plan!
  const r = reduce(plan, email(booking('18:30'), change('18:30'), late + 2000), late + 2000)
  const nudge = schedules(r.effects).find((s) => s.key.startsWith('nudge:'))!
  const local = new Date(nudge.at).toLocaleString('en-GB', { timeZone: 'Europe/London' })
  assert.match(local, /08:00:00/)
})

test('canSend blocks member sends during quiet hours', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r = approve(p2, now + 10_000)
  const memberSend = memberSends(r.effects).find((s) => s.to === SAM)!
  assert.equal(canSend(r.plan!, memberSend, now + 11_000), true) // midday: fine
  const quiet = Date.parse('2026-06-15T23:30:00+01:00')
  assert.equal(canSend(r.plan!, memberSend, quiet), false)
})

// ---------- canSend gate ----------

test('canSend: revision guard, recipient exactness, exact text, foreign approval', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r = approve(p2, now + 10_000)
  const p3 = r.plan!
  const memberSend = memberSends(r.effects).find((s) => s.to === SAM)!
  assert.equal(canSend(p3, memberSend, now + 11_000), true)
  // stale revision
  assert.equal(canSend(p3, { ...memberSend, revision: 1 }, now + 11_000), false)
  // forged recipient on a valid approval
  assert.equal(canSend(p3, { ...memberSend, to: '+447000009999' }, now + 11_000), false)
  // unknown approvalId
  assert.equal(canSend(p3, { ...memberSend, approvalId: 'appr_nope' }, now + 11_000), false)
  // text other than the exact approved draft
  assert.equal(canSend(p3, { ...memberSend, text: memberSend.text + '!' }, now + 11_000), false)
  // owner messages always allowed
  assert.equal(canSend(p3, { type: 'send', to: OWNER, text: 'note' }, now + 11_000), true)
})

// ---------- jobs: check-in ----------

test('check-in fires with revision match, rechecks who knows what', () => {
  const { plan } = setup()
  const key = `checkin:r${plan.revision}`
  const at = Date.parse('2026-06-15T17:30:00+01:00') // 2h before 19:30
  const r = reduce(plan, job(key, at), at)
  const msg = sends(r.effects).find((s) => s.to === OWNER)!
  assert.match(msg.text, /Still on for 19:30 at Olive/)
  assert.match(msg.text, /haven't replied/)
  assert.match(msg.text, /Reply YES [A-Z2-9]{4}/)
  // wrong revision: silence
  const r2 = reduce(plan, job('checkin:r99', at), at)
  assert.equal(r2.effects.length, 0)
})

test('no delayed check-in after the meal has passed', () => {
  const { plan } = setup()
  const at = Date.parse('2026-06-15T20:30:00+01:00') // after 19:30 dinner
  const r = reduce(plan, job('checkin:r1', at), at)
  assert.equal(r.effects.length, 0) // silence: the meal is over
})

test('check-in rescheduled after revision change; obsolete keys cancelled', () => {
  const { plan, now } = setup()
  const r = reduce(plan, email(booking('18:30'), change('18:30'), now), now)
  assert.ok(cancels(r.effects).some((c) => c.key === 'checkin:r1'))
  assert.ok(schedules(r.effects).some((s) => s.key === 'checkin:r2'))
})

test('a plan created minutes before the meal does not schedule a check-in after it', () => {
  const late = Date.parse('2026-06-15T19:00:00+01:00')
  let plan = createPlan(OWNER, CHAT, late, 'Europe/London', DOMAIN)
  const r = reduce(plan, text(OWNER, 'Dinner at Olive at 19:05'), late)
  assert.equal(r.plan!.time, '19:05')
  // fallback lead would land 21:00 — after the meal — so nothing is scheduled
  assert.equal(schedules(r.effects).filter((s) => s.key.startsWith('checkin:')).length, 0)
})

// ---------- mealAt: pinned absolute meal instant (restart regression) ----------

test('mealAt pins the absolute meal instant per revision; creation after the meal rolls to tomorrow', () => {
  // created in the morning: today's occurrence
  const plan = reduce(createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN), text(OWNER, 'Dinner at Olive at 19:30'), T0).plan!
  assert.equal(plan.mealAt, Date.parse('2026-06-15T19:30:00+01:00'))
  // created after today's occurrence has passed: the meal instant is tomorrow
  const late = Date.parse('2026-06-15T21:00:00+01:00')
  const plan2 = reduce(createPlan(OWNER, CHAT, late, 'Europe/London', DOMAIN), text(OWNER, 'Dinner at Olive at 19:30'), late).plan!
  assert.equal(plan2.mealAt, Date.parse('2026-06-16T19:30:00+01:00'), 'next occurrence is tomorrow')
  // every change re-pins it
  const p3 = reduce(plan, email(booking('18:30'), change('18:30'), T0 + 1000), T0 + 1000).plan!
  assert.equal(p3.mealAt, Date.parse('2026-06-15T18:30:00+01:00'))
})

test('a check-in queued before a worker restart never fires stale the next morning', () => {
  const { plan } = setup()
  const nextMorning = Date.parse('2026-06-16T09:00:00+01:00')
  const r = reduce(plan, job('checkin:r1', nextMorning), nextMorning)
  assert.equal(r.effects.length, 0, 'yesterday’s meal must never produce a next-morning check-in')
  // contrast: legacy documents without mealAt misread the fresh day — the regression being fixed
  const legacy = JSON.parse(JSON.stringify(plan)) as Plan
  delete legacy.mealAt
  const buggy = reduce(legacy, job('checkin:r1', nextMorning), nextMorning)
  assert.ok(sends(buggy.effects).length > 0, 'without mealAt the stale job would fire')
})

test('an armed reminder never fires stale the next morning after a restart', () => {
  const { plan } = setupJoOnly()
  const eve = Date.parse('2026-06-15T21:00:00+01:00')
  const mover = text(JO, 'move dinner to half eleven', eve, { facts: change('23:30') })
  const { plan: p2, fx } = proposeTo(plan, mover, eve)
  assert.match(sends(fx).find((s) => s.to === OWNER)!.text, /Shall I remind you at 22:30\?/)
  const r = approve(p2, eve + 10_000)
  const appr = r.plan!.approvals.find((a) => a.kind === 'reminder' && a.state === 'used')!
  assert.equal(appr.reminderAt, Date.parse('2026-06-15T22:30:00+01:00'))
  assert.equal(r.plan!.mealAt, Date.parse('2026-06-15T23:30:00+01:00'))
  // worker restarts; the queued reminder only fires the next morning
  const nextMorning = Date.parse('2026-06-16T09:00:00+01:00')
  const fire = reduce(r.plan!, job('reminder:r2', nextMorning), nextMorning)
  assert.equal(fire.effects.length, 0, 'yesterday’s reminder never fires late')
  // legacy fallback: without mealAt the fresh-day misreading would send it
  const legacy = JSON.parse(JSON.stringify(r.plan!)) as Plan
  delete legacy.mealAt
  const buggy = reduce(legacy, job('reminder:r2', nextMorning), nextMorning)
  assert.ok(sends(buggy.effects).length > 0, 'without mealAt the stale reminder would fire')
})

test('a quiet-deferred nudge never fires stale after the meal day', () => {
  const { plan } = setupJoOnly()
  const late = Date.parse('2026-06-15T22:40:00+01:00')
  const r1 = reduce(plan, text(JO, 'make it half eleven', late, { facts: change('23:30') }), late)
  const nudge = schedules(r1.effects).find((s) => s.key.startsWith('nudge:'))!
  assert.equal(fmtHour(r1.plan!, nudge.at), '08:00', 'quiet hours defer the nudge')
  // it fires the next morning — the meal is long past: silence, rechecking revision
  const fire = reduce(r1.plan!, job(nudge.key, nudge.at), nudge.at)
  assert.equal(fire.effects.length, 0, 'no next-morning owner alert for a meal already gone')
  // contrast: legacy documents would alert the next morning
  const legacy = JSON.parse(JSON.stringify(r1.plan!)) as Plan
  delete legacy.mealAt
  const buggy = reduce(legacy, job(nudge.key, nudge.at), nudge.at)
  assert.ok(sends(buggy.effects).length > 0, 'without mealAt the stale nudge would alert')
})

test('a meal moved past tonight rolls to tomorrow: corrections stay dispatchable until the pinned instant', () => {
  const { plan } = setup()
  const eve = Date.parse('2026-06-15T20:00:00+01:00') // tonight's 19:30 already passed
  const r1 = reduce(plan, email(booking('19:00'), change('19:00'), eve), eve)
  assert.equal(r1.plan!.time, '19:00')
  assert.equal(r1.plan!.mealAt, Date.parse('2026-06-16T19:00:00+01:00'), 'the meal instant is tomorrow')
  const nudgeKey = schedules(r1.effects).find((s) => s.key.startsWith('nudge:'))!
  const r2 = reduce(r1.plan!, job(nudgeKey.key, nudgeKey.at), nudgeKey.at)
  assert.ok(sends(r2.effects).some((s) => /Shall I text/.test(s.text)), 'the owner is still asked — this is tomorrow’s dinner')
  const appr = r2.plan!.approvals.find((a) => a.state === 'pending')!
  const ra = reduce(r2.plan!, text(OWNER, `yes ${appr.code}`, eve + 5 * 60_000), eve + 5 * 60_000)
  const memberSend = memberSends(ra.effects).find((s) => s.to === SAM)!
  // dispatchable this evening — the legacy per-day reading would refuse it
  assert.equal(canSend(ra.plan!, memberSend, eve + 6 * 60_000), true)
  // but never at/after the pinned instant itself
  assert.equal(canSend(ra.plan!, memberSend, Date.parse('2026-06-16T19:00:00+01:00')), false)
  // legacy documents fall back to the per-day reading
  const legacy = JSON.parse(JSON.stringify(ra.plan!)) as Plan
  delete legacy.mealAt
  assert.equal(canSend(legacy, memberSend, eve + 6 * 60_000), false, 'old docs keep the legacy reading')
})

test('a plan time in a DST-ambiguous hour pins no instant: nothing is scheduled or fired', () => {
  // Europe/London 2027-10-31: 01:30 occurs twice — never guess an instant
  const before = Date.parse('2027-10-30T20:00:00+01:00')
  const r = reduce(createPlan(OWNER, CHAT, before, 'Europe/London', DOMAIN), text(OWNER, 'Dinner at Olive at 01:30'), before)
  assert.equal(r.plan!.time, '01:30')
  assert.equal(r.plan!.mealAt, null, 'no instant is invented for a repeated hour')
  assert.equal(schedules(r.effects).filter((s) => s.key.startsWith('checkin:')).length, 0)
  // a leftover job firing that night must stay silent
  const fire = reduce(r.plan!, job('checkin:r1', Date.parse('2027-10-31T00:30:00+01:00')), Date.parse('2027-10-31T00:30:00+01:00'))
  assert.equal(fire.effects.length, 0)
})

// ---------- last-minute participant change: owner is informed, never a past reminder ----------

test('a last-minute participant move still informs the owner even when it is too late to remind', () => {
  const { plan } = setupJoOnly()
  const eve = Date.parse('2026-06-15T18:45:00+01:00') // 15 minutes before the moved meal
  const mover = text(JO, 'can we do seven instead?', eve, { facts: change('19:00') })
  const { plan: p2, fx } = proposeTo(plan, mover, eve)
  const notice = sends(fx).find((s) => s.to === OWNER)!
  assert.match(notice.text, /Jo moved dinner to 19:00/)
  assert.match(notice.text, /too close/)
  assert.doesNotMatch(notice.text, /Shall I remind/, 'never offer a reminder in the past')
  assert.equal(memberSends(fx).length, 0)
  // informational only: consumed at once, there is nothing to approve
  assert.equal(p2.approvals.every((a) => a.state !== 'pending' && a.state !== 'staged'), true)
  const ry = reduce(p2, text(OWNER, 'yes XXXX', eve + 10_000), eve + 10_000)
  assert.match(sends(ry.effects).find((s) => s.to === OWNER)!.text, /Yes to what\?/)
})

test('the too-late notice honours quiet hours at staging: deferred, never sent at night', () => {
  const { plan } = setupJoOnly()
  const late = Date.parse('2026-06-15T22:30:00+01:00')
  const mover = text(JO, 'move it to half eleven', late, { facts: change('23:30') })
  const r1 = reduce(plan, mover, late)
  const nudge = schedules(r1.effects).find((s) => s.key.startsWith('nudge:'))!
  assert.equal(fmtHour(r1.plan!, nudge.at), '08:00', 'the owner alert is deferred out of quiet hours')
  assert.equal(sends(r1.effects).length, 0, 'nothing sent at night')
})

test('YES never accepts a reminder whose time has already passed', () => {
  const { plan } = setupJoOnly()
  // Jo moves dinner to 11:05 at 10:00: reminder is offerable at 10:05…
  const mover = text(JO, 'make it five past eleven', T0, { facts: change('11:05') })
  const { plan: p2, fx } = proposeTo(plan, mover, T0)
  assert.match(sends(fx).find((s) => s.to === OWNER)!.text, /Shall I remind you at 10:05\?/)
  const appr = p2.approvals.find((a) => a.state === 'pending')!
  // …but the owner only answers at 10:06, after the reminder moment
  const lateYes = Date.parse('2026-06-15T10:06:00+01:00')
  const r = reduce(p2, text(OWNER, `yes ${appr.code}`, lateYes), lateYes)
  assert.match(sends(r.effects).find((s) => s.to === OWNER)!.text, /already passed/)
  assert.equal(schedules(r.effects).filter((s) => s.key.startsWith('reminder:')).length, 0, 'no reminder job in the past')
  assert.equal(r.plan!.approvals.find((a) => a.id === appr.id)!.state, 'void')
})

// ---------- DST ----------

test('DST spring-forward gap does not silently invent a different plan time', () => {
  // America/New_York 2026-03-08: 02:00 -> 03:00, so 02:30 does not exist
  const plan = createPlan(OWNER, CHAT, T0, 'America/New_York', DOMAIN)
  plan.time = '02:30'
  const before = Date.parse('2026-03-07T12:00:00-05:00')
  assert.equal(nextOccurrence(plan, before), null)
})

// ---------- needsFacts ----------

test('needsFacts: commands and acks skip extraction; content and email need it', () => {
  const plan = ownerJoins(createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN))
  const no = (body: string, from = OWNER) => assert.equal(needsFacts(plan, text(from, body)), false, body)
  const yes = (body: string, from = OWNER) => assert.equal(needsFacts(plan, text(from, body)), true, body)
  no('START'); no('yes'); no('yes ABCD'); no('no'); no('EDIT new draft'); no('STOP'); no(`JOIN ${plan.code} Sam`, SAM); no('NICKNAME Sam', SAM)
  no('yes I can make it', SAM) // ack from a member
  no('yes 18:30 works for me', SAM) // genuine ack naming the time
  no("yes I'll be there", SAM) // genuine ack
  yes('Jo moved dinner to seven.') // owner free text
  yes('can we push it to eight?', SAM) // member content beyond a bare ack
  yes('thanks!', SAM) // bare thanks is not an ack — extraction must decide
  // explicit change signals outrank ack phrases even when mixed in one text
  yes('Dinner moved to 19:00 at Olive. See you there!', JO)
  yes("it's at seven instead — see you there!", JO)
  yes('cancelled lol, see you there', SAM)
  // approval-shaped text carrying a definite change/cancellation needs facts:
  // the change must win, never the yes/no command or the old draft's code
  yes('Yes, dinner moved to 19:15 at Olive')
  yes('No, dinner moved to 19:15 at Olive', SAM)
  yes('Yes, dinner is cancelled', SAM)
  yes('No, cancel dinner')
  // other events and attributed/forwarded replies are never acks
  yes('The train at 18:30 works for me.', SAM)
  yes('Jo says yes, see you there!', SAM)
  yes('Fwd: yes 18:30 works for me', SAM)
  yes('Forwarded message:\nJo: 18:30 works for me.', SAM)
  yes('Jo: 18:30 works for me.', SAM)
  yes('I cannot confirm 18:30 yet.', SAM)
  assert.equal(needsFacts(plan, email(booking('18:30'), change('18:30'))), false) // facts already attached
  assert.equal(needsFacts(plan, { kind: 'email', at: T0, from: 'x', chatId: '', text: booking('18:30') }), true)
  assert.equal(needsFacts(plan, job('checkin:r1', T0)), false)
})

// ---------- misc / safety ----------

test('unrelated email and unknown member chatter produce silence', () => {
  const { plan, now } = setup()
  const r1 = reduce(plan, email('Your receipt from Olive', { kind: 'unrelated', time: null, quote: 'Olive' }, now), now)
  assert.equal(r1.effects.length, 0)
  const r2 = reduce(plan, text(SAM, 'anyone bringing wine?', now), now)
  assert.equal(r2.effects.length, 0)
  const stranger = reduce(plan, text('+447000009999', 'hello?', now), now)
  assert.equal(stranger.effects.length, 0)
})

test('uncertain extraction tells the owner honestly, changes nothing', () => {
  const { plan, now } = setup()
  const r = reduce(plan, email('Something about your booking…', { kind: 'uncertain', time: null, quote: 'booking', reason: 'no clear time' }, now), now)
  assert.equal(r.plan!.revision, 1)
  assert.match(sends(r.effects)[0].text, /can't tell what changed/)
  assert.match(sends(r.effects)[0].text, /haven't told anyone/)
})

test('no phone numbers appear in any outbound copy across the journey', () => {
  const { plan, now } = setup()
  const { fx } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const phones = [OWNER, SAM, JO]
  for (const s of sends(fx)) for (const ph of phones) assert.ok(!s.text.includes(ph), `leaked ${ph}`)
})

test('bounded data: evidence and approvals are capped', () => {
  const { plan, now } = setup()
  let p = plan
  for (let i = 0; i < 30; i++) {
    p = reduce(p, email(`Update ${i}: moved to ${18 + (i % 5)}:${String(i % 60).padStart(2, '0')}`, change(`${18 + (i % 5)}:${String(i % 60).padStart(2, '0')}`), now + i * 1000), now + i * 1000).plan!
  }
  assert.ok(p.evidence.length <= 20)
  assert.ok(p.approvals.length <= 10)
})

test('reduce never mutates the input plan', () => {
  const { plan, now } = setup()
  const before = JSON.stringify(plan)
  reduce(plan, email(booking('18:30'), change('18:30'), now), now)
  assert.equal(JSON.stringify(plan), before)
})

test('nextOccurrence: today if future, tomorrow if past, null without time', () => {
  const { plan } = setup()
  const at = nextOccurrence(plan, Date.parse('2026-06-15T10:00:00+01:00'))
  assert.equal(new Date(at!).toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' }), '19:30')
  const tomorrow = nextOccurrence(plan, Date.parse('2026-06-15T20:00:00+01:00'))
  assert.ok(tomorrow! > Date.parse('2026-06-16T00:00:00+01:00'))
  const empty = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  assert.equal(nextOccurrence(empty, T0), null)
})

test('member joins after revision know the current time', () => {
  const { plan, now } = setup()
  const r1 = reduce(plan, email(booking('18:30'), change('18:30'), now), now)
  const r2 = reduce(r1.plan!, text('+447000000004', `JOIN ${plan.code} Alex`, now + 5000), now + 5000)
  assert.equal(r2.plan!.members['+447000000004'].acknowledged, null)
  assert.equal(r2.plan!.members['+447000000004'].joinedAtTime, '18:30')
})

test('no scheduling at a nonexistent or repeated London time', () => {
  const plan = { ...createPlan(OWNER, CHAT, T0, 'Europe/London'), time: '01:30' }
  assert.equal(nextOccurrence(plan, Date.parse('2027-03-27T20:00:00Z')), null)
  assert.equal(nextOccurrence(plan, Date.parse('2027-10-30T20:00:00Z')), null)
})

// ---------- scanTime: midnight, zero-padded hours, am/pm ----------

test('scanTime: midnight zero-padded and explicit am/pm are never shifted to evening', () => {
  assert.equal(scanTime('make it 00:30'), '00:30') // midnight stays midnight
  assert.equal(scanTime('at 0:30'), '00:30') // "0" is midnight, not noon
  assert.equal(scanTime('dinner at 09:30'), '09:30') // zero-padded hour is literal 24h
  assert.equal(scanTime('6:45pm'), '18:45') // pm suffix wins
  assert.equal(scanTime('6:45 am'), '06:45') // am suffix wins — never evening-shifted
  assert.equal(scanTime('12:30 am'), '00:30') // midnight, not noon
  assert.equal(scanTime('12:30 pm'), '12:30') // noon
  assert.equal(scanTime('Dinner at Olive at 19:30'), '19:30') // unchanged
  assert.equal(scanTime('half seven'), '19:30') // unchanged heuristic
})

// ---------- creation evidence and discipline ----------

test('scanTime alone never creates a plan: train, ambiguous or unrelated text', () => {
  let plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  const train = reduce(plan, text(OWNER, 'My train leaves at 18:30'), T0)
  assert.equal(train.plan!.time, '', 'a train is not plan creation')
  assert.match(sends(train.effects)[0].text, /Tell me the plan first/)
  const ambig = reduce(plan, text(OWNER, 'maybe 18:30?', T0, { facts: { kind: 'uncertain', time: null, quote: '18:30' } }), T0)
  assert.equal(ambig.plan!.time, '', 'ambiguous text never creates a plan')
  assert.match(sends(ambig.effects)[0].text, /couldn't pull a clear time/)
  const unre = reduce(plan, text(OWNER, 'lunch was nice at 18:30 yesterday', T0, { facts: { kind: 'unrelated', time: null, quote: 'x' } }), T0)
  assert.equal(unre.plan!.time, '', 'unrelated text never creates a plan')
})

test('creation records evidence; extraction-backed creation works without a venue', () => {
  let plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  const r = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), T0)
  assert.equal(r.plan!.evidence.length, 1)
  assert.equal(r.plan!.evidence[0].author, 'owner')
  assert.match(r.plan!.evidence[0].text, /Dinner at Olive at 19:30/)
  // no venue scannable, but extraction judged it a real change
  const p2 = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  const r2 = reduce(p2, text(OWNER, 'can we do half seven?', T0, { facts: change('19:30') }), T0)
  assert.equal(r2.plan!.time, '19:30')
  assert.equal(r2.plan!.revision, 1)
  assert.match(sends(r2.effects)[0].text, /Locked in: dinner at 19:30/)
  assert.ok(r2.plan!.evidence.length > 0)
})

// ---------- JOIN before setup ----------

test('JOIN before the owner set a time never shows blanks', () => {
  const plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  const r = reduce(plan, text(SAM, `JOIN ${plan.code} Sam`), T0)
  const s = sends(r.effects)
  const memberMsg = s.find((x) => x.to === SAM)!
  assert.match(memberMsg.text, /hasn't set a time yet/)
  assert.doesNotMatch(memberMsg.text, /at\s*\./) // no "at ." blank copy
  const ownerMsg = s.find((x) => x.to === OWNER)!
  assert.doesNotMatch(ownerMsg.text, /updates about\s*\./)
  // when the time is set afterwards, the early joiner needs the details
  const r2 = reduce(r.plan!, text(OWNER, 'Dinner at Olive at 19:30'), T0 + 1000)
  assert.ok(schedules(r2.effects).some((x) => x.key.startsWith('nudge:')), 'early joiner gets proposed the details')
})

test('START keeps JOIN code and STOP, shows a natural reminder example instead of trial commands', () => {
  const plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  const r = reduce(plan, text(OWNER, 'START'), T0)
  const msg = sends(r.effects)[0].text
  assert.match(msg, new RegExp(`JOIN ${r.plan!.code}`))
  assert.match(msg, /STOP to delete/)
  assert.match(msg, /Dinner moved to 19:00/, 'a natural example of how to start a change/reminder')
  assert.doesNotMatch(msg, /TRIAL/, 'no trial command instructions in the welcome')
  // TRIAL itself is still supported as a command
  const t = reduce(r.plan!, text(OWNER, 'TRIAL'), T0 + 1000)
  assert.ok(t.plan!.trialUntil! > T0)
})

// ---------- approval lifecycle hardening ----------

test('approval expires exactly at expiresAt (>= boundary)', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const appr = p2.approvals.find((a) => a.state === 'pending')!
  const r = reduce(p2, text(OWNER, `yes ${appr.code}`, appr.expiresAt), appr.expiresAt)
  assert.equal(memberSends(r.effects).length, 0)
  assert.match(sends(r.effects)[0].text, /expired/)
})

test('owner YES in quiet hours: honest, nothing sent, approval not consumed', () => {
  const evening = Date.parse('2026-06-15T21:55:00+01:00')
  let plan = createPlan(OWNER, CHAT, evening, 'Europe/London', DOMAIN)
  plan = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), evening).plan!
  plan = reduce(plan, text(SAM, `JOIN ${plan.code} Sam`), evening + 1000).plan!
  // change at 21:55: the nudge fires 1.2s later, still before quiet hours —
  // the proposal is pending with a 10-minute TTL that expires inside quiet hours
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), evening + 2000), evening + 2000)
  const appr = p2.approvals.find((a) => a.state === 'pending')!
  const quietYes = Date.parse('2026-06-15T22:02:00+01:00') // quiet, but before expiry
  const r = reduce(p2, text(OWNER, `yes ${appr.code}`, quietYes), quietYes)
  assert.equal(memberSends(r.effects).length, 0, 'never consumed into a silent send')
  const msg = sends(r.effects).find((s) => s.to === OWNER)!
  assert.match(msg.text, /quiet hours/)
  assert.match(msg.text, /nothing has been sent/i)
  assert.equal(r.plan!.approvals.find((a) => a.id === appr.id)!.state, 'pending', 'approval stays open')
  assert.equal(r.plan!.members[SAM].lastSentApprovalId, null, 'no silent dispatch attempted')
  // after quiet hours — within the extended window — the same YES sends
  const afterQuiet = Date.parse('2026-06-16T08:00:01+01:00')
  const r2 = reduce(r.plan!, text(OWNER, `yes ${appr.code}`, afterQuiet), afterQuiet)
  assert.ok(memberSends(r2.effects).length > 0)
  assert.match(sends(r2.effects).find((s) => s.to === OWNER)!.text, /Sending to Sam now/)
})

test('YES token must be exactly one word', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const code = pendingCode(p2)
  // two words never authorise — even if the letters concatenate to the code
  const r1 = reduce(p2, text(OWNER, `YES ${code.slice(0, 2)} ${code.slice(2)}`, now + 1_000), now + 1_000)
  assert.equal(memberSends(r1.effects).length, 0)
  // trailing punctuation is fine; the single exact token still works
  const r2 = reduce(p2, text(OWNER, `yes ${code.toLowerCase()}.`, now + 2_000), now + 2_000)
  assert.ok(memberSends(r2.effects).length > 0)
})

test('YES CODE? is a question, never an approval; clean . and ! endings approve', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const code = pendingCode(p2)
  // a question mark makes it a question — ambiguous, clarifies, never sends
  const rq = reduce(p2, text(OWNER, `YES ${code}?`, now + 1_000), now + 1_000)
  assert.equal(memberSends(rq.effects).length, 0)
  assert.match(sends(rq.effects).find((s) => s.to === OWNER)!.text, /Just to be sure/)
  // the proposal survives: clean YES CODE still sends
  const r2 = approve(rq.plan!, now + 2_000)
  assert.ok(memberSends(r2.effects).length > 0)
  // trailing period and exclamation are clean approvals
  const { plan: q2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const code2 = pendingCode(q2)
  const rp = reduce(q2, text(OWNER, `YES ${code2}.`, now + 1_000), now + 1_000)
  assert.ok(memberSends(rp.effects).length > 0, 'YES CODE. approves')
  const { plan: e2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const re = reduce(e2, text(OWNER, `YES ${pendingCode(e2)}!`, now + 1_000), now + 1_000)
  assert.ok(memberSends(re.effects).length > 0, 'YES CODE! approves')
})

test('a two-line YES newline CODE never approves', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const code = pendingCode(p2)
  const r = reduce(p2, text(OWNER, `YES\n${code}`, now + 1_000), now + 1_000)
  assert.equal(memberSends(r.effects).length, 0, 'a line break never joins YES to the code')
  assert.ok(!sends(r.effects).some((s) => /Sending to/.test(s.text)))
  const r2 = reduce(p2, text(OWNER, `yes  \n${code}`, now + 2_000), now + 2_000)
  assert.equal(memberSends(r2.effects).length, 0, 'even padded with spaces')
  // the proposal is untouched: a clean single-line YES CODE still works
  const r3 = approve(p2, now + 3_000)
  assert.ok(memberSends(r3.effects).length > 0)
})

test('YES <code> from a guest is never their ack and never carries authority', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = reduce(p2, text(SAM, `yes ${pendingCode(p2)}`, now + 5_000), now + 5_000)
  assert.equal(r1.effects.length, 0, 'complete silence')
  assert.equal(r1.plan!.members[SAM].acknowledged, null, 'no invented confirmation')
  assert.equal(r1.plan!.approvals.find((a) => a.state === 'pending')!.recipients.includes(SAM), true, 'approval untouched')
})

test('bare guest yes never confirms an unseen time', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = reduce(p2, text(SAM, 'yes', now + 5_000), now + 5_000)
  assert.equal(r1.effects.length, 0, 'silence — there is nothing Sam can confirm')
  assert.equal(r1.plan!.members[SAM].acknowledged, null)
  // the pending approval still targets Sam
  const appr = r1.plan!.approvals.find((a) => a.state === 'pending')!
  assert.ok(appr.recipients.includes(SAM))
  // but once the correction was accepted, a bare yes IS the confirmation
  const r2 = approve(r1.plan!, now + 10_000)
  const apprId = r2.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r2.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r3 = reduce(ra.plan!, text(SAM, 'yes', now + 20_000), now + 20_000)
  assert.equal(r3.plan!.members[SAM].acknowledged, '18:30')
  assert.match(sends(r3.effects).find((s) => s.to === OWNER)!.text, /Sam confirmed 18:30/)
})

test('canSend fails at exactly expiresAt, never +10min grace', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r = approve(p2, now + 10_000)
  const memberSend = memberSends(r.effects).find((s) => s.to === SAM)!
  const appr = r.plan!.approvals.find((a) => a.state === 'used')!
  assert.equal(canSend(r.plan!, memberSend, appr.expiresAt - 1), true)
  assert.equal(canSend(r.plan!, memberSend, appr.expiresAt), false)
})

test('canSend fails when the member acknowledged after approval (later ack)', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r = approve(p2, now + 10_000)
  const memberSend = memberSends(r.effects).find((s) => s.to === SAM)!
  const apprId = r.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  assert.equal(canSend(ra.plan!, memberSend, now + 12_000), true)
  // Sam confirms in his own words before the outbox job dispatches
  const r2 = reduce(ra.plan!, text(SAM, 'yes count me in', now + 13_000), now + 13_000)
  assert.equal(canSend(r2.plan!, memberSend, now + 14_000), false, 'dispatch must fail on the later ack')
})

test('receipts for an old or superseded revision are ignored entirely', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  // a newer revision supersedes before any receipt arrives
  const r2 = reduce(r1.plan!, email(booking('19:00'), change('19:00'), now + 20_000), now + 20_000)
  assert.equal(r2.plan!.revision, 3)
  const ra = reduce(r2.plan!, receipt('accepted', SAM, apprId, now + 21_000), now + 21_000)
  assert.equal(ra.effects.length, 0)
  assert.equal(ra.plan!.members[SAM].sent, null, 'old revision never marks sent')
  const rd = reduce(ra.plan!, receipt('delivered', SAM, apprId, now + 22_000), now + 22_000)
  assert.equal(rd.effects.length, 0)
  assert.equal(rd.plan!.members[SAM].delivered, null, 'old revision never marks delivered')
})

test('failed/delivered receipts after the member already acknowledged are noise', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'yes I can make it!', now + 12_000), now + 12_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, '18:30')
  // a late failed receipt must not unset the confirmation or alarm the owner
  const rf = reduce(r2.plan!, receipt('failed', SAM, apprId, now + 13_000), now + 13_000)
  assert.equal(rf.effects.length, 0)
  assert.equal(rf.plan!.members[SAM].failed, null)
  assert.equal(rf.plan!.members[SAM].acknowledged, '18:30')
})

test('cycling the plan back to the same HH:mm carries no stale confirmation', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  assert.equal(ra.plan!.members[SAM].sent, '18:30')
  // move away, then back to 18:30
  const r2 = reduce(ra.plan!, email(booking('19:00'), change('19:00'), now + 20_000), now + 20_000)
  const r3 = reduce(r2.plan!, email(booking('18:30'), change('18:30'), now + 30_000), now + 30_000)
  assert.equal(r3.plan!.time, '18:30')
  assert.equal(r3.plan!.revision, 4)
  // wiped with each change: the old cycle's sent marker must not skip Sam now
  assert.equal(r3.plan!.members[SAM].sent, null)
  assert.equal(r3.plan!.members[SAM].acknowledged, null)
  const staged = r3.plan!.approvals.find((a) => a.state === 'staged')!
  assert.ok(staged.recipients.includes(SAM), 'Sam needs telling again — no stale confirmation')
})

test('member rename voids and replaces an open approval with a fresh exact draft', () => {
  let plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  plan = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), T0).plan!
  plan = reduce(plan, text(SAM, `JOIN ${plan.code} Sam`), T0 + 1000).plan!
  const now = T0 + 2000
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const before = p2.approvals.find((a) => a.state === 'pending')!
  assert.match(before.draft, /^Hey Sam,/)
  const r1 = reduce(p2, text(SAM, 'NICKNAME Sammy', now + 5_000), now + 5_000)
  assert.match(sends(r1.effects).find((s) => s.to === SAM)!.text, /I'll call you Sammy/)
  const old = r1.plan!.approvals.find((a) => a.id === before.id)!
  assert.equal(old.state, 'void')
  const fresh = r1.plan!.approvals.find((a) => a.state === 'pending')!
  assert.notEqual(fresh.code, before.code)
  assert.match(fresh.draft, /^Hey Sammy,/, 'the exact draft is regenerated with the new name')
  assert.match(sends(r1.effects).find((s) => s.to === OWNER)!.text, /Updated draft/)
})

test('unclear or contradictory updates void active proposals, change nothing else', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  // "Olive might be at six or seven": uncertainty voids the pending draft
  const r1 = reduce(p2, email('Olive might seat us at six or seven — unclear', { kind: 'uncertain', time: null, quote: 'six or seven' }, now + 5_000), now + 5_000)
  assert.equal(r1.plan!.approvals.every((a) => a.state !== 'pending'), true)
  assert.match(sends(r1.effects)[0].text, /dropped the open draft/)
  assert.equal(r1.plan!.time, '18:30', 'no invented time')
  assert.equal(r1.plan!.revision, 2)
  // same for contradictory member chatter
  const { plan: q2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r2 = reduce(q2, text(JO, 'wait is it six or seven?', now + 5_000, { facts: { kind: 'uncertain', time: null, quote: 'six or seven' } }), now + 5_000)
  assert.equal(r2.plan!.approvals.every((a) => a.state !== 'pending'), true)
  assert.match(sends(r2.effects).find((s) => s.to === OWNER)!.text, /dropped the open draft/)
  assert.equal(r2.plan!.revision, 2)
})

// ---------- check-in: sent vs confirmed ----------

// ---------- ack correctness after corrections ----------

test('"18:30 works" after a correction is an acknowledgement and the owner is told once', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, '18:30 works', now + 20_000), now + 20_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, '18:30', '"18:30 works" acknowledges the time')
  const ownerMsg = sends(r2.effects).find((s) => s.to === OWNER)!
  assert.match(ownerMsg.text, /Sam confirmed 18:30/)
  // a repeat is silence — the owner is told exactly once
  const r3 = reduce(r2.plan!, text(SAM, 'yes 18:30 works', now + 30_000), now + 30_000)
  assert.equal(r3.effects.length, 0)
})

test('negative reply before approval is reported as a dropout, never as a confirmation', () => {
  const { plan, now } = setup()
  // change staged but owner has not yet answered; Jo drops out in her own words
  const r1 = reduce(plan, email(booking('18:30'), change('18:30'), now), now)
  const r2 = reduce(r1.plan!, text(JO, "I can't make it at 18:30", now + 5_000), now + 5_000)
  assert.equal(r2.plan!.members[JO].acknowledged, '18:30')
  const ownerMsgs = sends(r2.effects).filter((s) => s.to === OWNER)
  assert.ok(ownerMsgs.some((s) => /can't make 18:30/.test(s.text)), 'owner told of the dropout')
  assert.equal(ownerMsgs.filter((s) => /confirmed/i.test(s.text)).length, 0, 'never a false confirmation')
  // Jo is out of the correction set: the staged draft no longer targets her
  const staged = r2.plan!.approvals.find((a) => a.state === 'staged')!
  assert.deepEqual(staged.recipients, [SAM])
})

test('staging-era acknowledgements within 150ms produce no owner alert; pending still does', () => {
  const { plan, now } = setup()
  // booking change stages a correction; both guests acknowledge inside the debounce window
  const r1 = reduce(plan, email(booking('18:30'), change('18:30'), now), now)
  const r2 = reduce(r1.plan!, text(JO, 'yes 18:30 works for me', now + 50), now + 50)
  const r3 = reduce(r2.plan!, text(SAM, 'yes 18:30 works for me', now + 150), now + 150)
  assert.equal(sends(r2.effects).length + sends(r3.effects).length, 0, 'silence for a staged draft — never cry wolf')
  assert.equal(r3.plan!.approvals.every((a) => a.state !== 'staged' && a.state !== 'pending'), true)
  // nudge fires: nothing left to propose
  const fire = reduce(r3.plan!, job('nudge:r2', now + 1_300), now + 1_300)
  assert.equal(fire.effects.length, 0)
  // contrast: once the draft is pending, an ack that empties it MUST notify
  const { plan: q2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const qa = reduce(q2, text(JO, 'yes 18:30 works for me', now + 5_000), now + 5_000)
  const qb = reduce(qa.plan!, text(SAM, 'yes 18:30 works for me', now + 6_000), now + 6_000)
  assert.ok(
    sends(qb.effects).some((s) => s.to === OWNER && /dropped that draft/.test(s.text)),
    'pending draft voided by acks: the owner is told',
  )
})

test('quiet-hours deferral gives the staged proposal a fresh approval window at nudge', () => {
  // change lands at 22:40 (quiet): the nudge defers to 08:00 — beyond the 10-minute TTL
  const late = Date.parse('2026-06-15T22:40:00+01:00')
  let plan = createPlan(OWNER, CHAT, late, 'Europe/London', DOMAIN)
  plan = reduce(plan, text(OWNER, 'Dinner at Olive at 19:30'), late).plan!
  plan = reduce(plan, text(SAM, `JOIN ${plan.code} Sam`), late + 1000).plan!
  const r1 = reduce(plan, email(booking('18:30'), change('18:30'), late + 2000), late + 2000)
  const nudge = schedules(r1.effects).find((s) => s.key.startsWith('nudge:'))!
  assert.match(new Date(nudge.at).toLocaleString('en-GB', { timeZone: 'Europe/London' }), /08:00:00/)
  // the staged approval's original TTL would have expired at 22:50 — long before the nudge
  const staged = r1.plan!.approvals.find((a) => a.state === 'staged')!
  assert.ok(staged.expiresAt < nudge.at)
  const fire = reduce(r1.plan!, job(nudge.key, nudge.at), nudge.at)
  const proposal = sends(fire.effects).find((s) => s.to === OWNER && /Shall I text Sam\?/.test(s.text))!
  assert.ok(proposal, 'the owner still gets the proposal at 08:00')
  const appr = fire.plan!.approvals.find((a) => a.state === 'pending')!
  assert.ok(appr.expiresAt >= nudge.at + 10 * 60_000, 'fresh approval window starts at the nudge')
  // and the owner can actually approve it
  const r2 = reduce(fire.plan!, text(OWNER, `yes ${appr.code}`, nudge.at + 60_000), nudge.at + 60_000)
  assert.ok(memberSends(r2.effects).length > 0)
})

test('applyChange never adopts a venue scanned out of an untrusted email', () => {
  const { plan, now } = setup()
  const r1 = reduce(plan, email('Your table at Aqua Bar at 18:30 is confirmed.', change('18:30'), now), now)
  assert.equal(r1.plan!.time, '18:30')
  assert.equal(r1.plan!.venue, 'Olive', 'venue from email is unverified — never applied')
  // owner/member texts remain free to move the venue
  const r2 = reduce(r1.plan!, text(OWNER, 'Dinner at Riva at 19:00', now + 10_000, { facts: change('19:00') }), now + 10_000)
  assert.equal(r2.plan!.venue, 'Riva')
})

test('bare yes after an owner-edited draft that omitted the time confirms nothing', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r = reduce(p2, text(OWNER, 'EDIT Bring a jacket, it might rain!', now + 5_000), now + 5_000)
  const fresh = r.plan!.approvals.find((a) => a.state === 'pending')!
  assert.equal(scanTime(fresh.draft), null, 'the edited draft never names the time')
  const ra = approve(r.plan!, now + 10_000)
  const apprId = ra.plan!.members[SAM].lastSentApprovalId!
  const rb = reduce(ra.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  assert.equal(rb.plan!.members[SAM].sent, '18:30')
  // Sam's bare yes answers the jacket note — it is not a confirmation of 18:30
  const rc = reduce(rb.plan!, text(SAM, 'yes', now + 20_000), now + 20_000)
  assert.equal(rc.plan!.members[SAM].acknowledged, null, 'no false confirmation off an ambiguous edit')
  assert.equal(rc.effects.length, 0)
  // control: when the accepted draft DOES name the time, a bare yes confirms it
  const { plan: q2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const qa = approve(q2, now + 10_000)
  const qId = qa.plan!.members[SAM].lastSentApprovalId!
  const qb = reduce(qa.plan!, receipt('accepted', SAM, qId, now + 11_000), now + 11_000)
  const qc = reduce(qb.plan!, text(SAM, 'yes', now + 20_000), now + 20_000)
  assert.equal(qc.plan!.members[SAM].acknowledged, '18:30')
})

// ---------- late / out-of-order receipts ----------

test('late receipts: delivered after ack is noise; failed after delivered is noise; reordered receipts stay honest', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const ack = reduce(ra.plan!, text(SAM, 'yes count me in', now + 12_000), now + 12_000)
  assert.equal(ack.plan!.members[SAM].acknowledged, '18:30')
  // late delivered receipt after the ack: pure noise
  const rd = reduce(ack.plan!, receipt('delivered', SAM, apprId, now + 13_000), now + 13_000)
  assert.equal(rd.effects.length, 0)
  assert.equal(rd.plan!.members[SAM].acknowledged, '18:30')
  // out-of-order path: delivered first, then a contradicting failed receipt
  const r1b = approve(p2, now + 10_000)
  const apprIdB = r1b.plan!.members[JO].lastSentApprovalId!
  const rb1 = reduce(r1b.plan!, receipt('accepted', JO, apprIdB, now + 11_000), now + 11_000)
  const rb2 = reduce(rb1.plan!, receipt('delivered', JO, apprIdB, now + 12_000), now + 12_000)
  assert.match(sends(rb2.effects)[0].text, /Delivered to Jo/)
  const rb3 = reduce(rb2.plan!, receipt('failed', JO, apprIdB, now + 13_000), now + 13_000)
  assert.equal(rb3.effects.length, 0, 'a failure after delivery never retriggers the alarm')
  assert.equal(rb3.plan!.members[JO].failed, null)
  // a receipt naming no approvalId falls back to the member's binding; a stranger's receipt is silence
  const rb4 = reduce(rb2.plan!, { kind: 'delivered', at: now + 14_000, from: '+447000009999', chatId: '', text: '' }, now + 14_000)
  assert.equal(rb4.effects.length, 0)
  // failed first, then a late delivered: the owner hears each state exactly once
  const rc1 = reduce(r1b.plan!, receipt('accepted', JO, apprIdB, now + 11_000), now + 11_000)
  const rc2 = reduce(rc1.plan!, receipt('failed', JO, apprIdB, now + 12_000), now + 12_000)
  assert.match(sends(rc2.effects)[0].text, /failed/)
  const rc3 = reduce(rc2.plan!, receipt('delivered', JO, apprIdB, now + 13_000), now + 13_000)
  assert.match(sends(rc3.effects)[0].text, /Delivered to Jo/, 'delivery after a failure is still worth one factual note')
})

// ---------- decline vs confirm: guest state correctness ----------

test('curly apostrophes: "I can’t make 18:30" is a decline, never a confirmation', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'I can’t make 18:30', now + 20_000), now + 20_000)
  assert.equal(r2.plan!.members[SAM].declined, '18:30')
  const ownerMsgs = sends(r2.effects).filter((s) => s.to === OWNER)
  assert.ok(ownerMsgs.some((s) => /can't make 18:30/.test(s.text)), 'owner told of the decline')
  assert.equal(ownerMsgs.filter((s) => /confirmed/i.test(s.text)).length, 0, 'never a false confirmation')
})

test('"I can’t make it" and a bare "no" are declines of the time they were sent, never confirmations', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'I can’t make it', now + 20_000), now + 20_000)
  assert.equal(r2.plan!.members[SAM].declined, '18:30')
  assert.ok(sends(r2.effects).some((s) => s.to === OWNER && /can't make 18:30/.test(s.text)))
  assert.equal(sends(r2.effects).filter((s) => /confirmed/i.test(s.text)).length, 0)
  // bare "no" after a correction was accepted: an explicit decline of that time
  const j1 = approve(p2, now + 10_000)
  const jId = j1.plan!.members[JO].lastSentApprovalId!
  const ja = reduce(j1.plan!, receipt('accepted', JO, jId, now + 11_000), now + 11_000)
  const j2 = reduce(ja.plan!, text(JO, 'no', now + 20_000), now + 20_000)
  assert.equal(j2.plan!.members[JO].declined, '18:30', 'a bare no declines the time they were sent')
  assert.ok(sends(j2.effects).some((s) => s.to === OWNER && /can't make 18:30/.test(s.text)))
})

test('"18:30 doesn’t work" is a decline of the current plan, reported once', () => {
  const { plan, now } = setup()
  const r1 = reduce(plan, email(booking('18:30'), change('18:30'), now), now)
  const r2 = reduce(r1.plan!, text(JO, '18:30 doesn’t work for me', now + 5_000), now + 5_000)
  assert.equal(r2.plan!.members[JO].declined, '18:30')
  assert.ok(sends(r2.effects).some((s) => s.to === OWNER && /can't make 18:30/.test(s.text)))
  assert.equal(sends(r2.effects).filter((s) => /confirmed/i.test(s.text)).length, 0)
  // a repeat of the same decline: no duplicated negative owner alert
  const r3 = reduce(r2.plan!, text(JO, '18:30 doesn’t work', now + 6_000), now + 6_000)
  assert.equal(sends(r3.effects).filter((s) => s.to === OWNER).length, 0, 'no duplicated negative alert')
})

test('a decline after a confirmation is a reversal: owner notified, never suppressed', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'yes 18:30 works', now + 20_000), now + 20_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, '18:30')
  assert.equal(r2.plan!.members[SAM].declined, null)
  assert.ok(sends(r2.effects).some((s) => s.to === OWNER && /Sam confirmed 18:30/.test(s.text)))
  // changed his mind: the decline must reach the owner even though he already acked 18:30
  const r3 = reduce(r2.plan!, text(SAM, "actually I can't make it", now + 30_000), now + 30_000)
  assert.equal(r3.plan!.members[SAM].declined, '18:30')
  assert.ok(sends(r3.effects).some((s) => s.to === OWNER && /now said they can't make it/.test(s.text)), 'reversal reaches the owner')
  assert.equal(sends(r3.effects).filter((s) => /confirmed 18:30\./.test(s.text)).length, 0)
  // and the reversal is not repeated
  const r4 = reduce(r3.plan!, text(SAM, "really can't make it", now + 31_000), now + 31_000)
  assert.equal(sends(r4.effects).filter((s) => s.to === OWNER).length, 0, 'no duplicated negative alert')
})

test('a confirmation after a decline is a reversal the owner hears about', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, "sorry can't make it", now + 20_000), now + 20_000)
  assert.equal(r2.plan!.members[SAM].declined, '18:30')
  const r3 = reduce(r2.plan!, text(SAM, 'good news — 18:30 works after all', now + 30_000), now + 30_000)
  assert.equal(r3.plan!.members[SAM].declined, null, 'decline reversed')
  assert.equal(r3.plan!.members[SAM].acknowledged, '18:30')
  assert.ok(sends(r3.effects).some((s) => s.to === OWNER && /can make 18:30 after all/.test(s.text)))
})

test('questions, hedges, trains and quotes never count as confirmations', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const unrelated = { kind: 'unrelated' as const, time: null, quote: 'x' }
  const notAcks = [
    'Does 18:30 work?',
    'maybe 18:30 works',
    'My train works at 18:30',
    'Jo said "18:30 works"',
    'Fwd: 18:30 works for me',
    'not 18:30',
    '18:30 or 19:00, either is fine',
  ]
  let p = ra.plan!
  for (const body of notAcks) {
    p = reduce(p, text(SAM, body, now + 20_000, { facts: unrelated }), now + 20_000).plan!
    assert.equal(p.members[SAM].acknowledged, null, `no confirmation invented from: ${body}`)
  }
})

test('an explicit change mixed with an ack is a change first, never a confirmation of the old time', () => {
  const { plan, now } = setupJoOnly()
  // Jo's text is ack-shaped ("See you there!") but announces a change
  const mover = text(JO, 'Dinner moved to 19:00 at Olive. See you there!', now, { facts: change('19:00') })
  const { plan: p2, fx } = proposeTo(plan, mover, now)
  assert.equal(p2.time, '19:00', 'the explicit change wins')
  assert.equal(p2.members[JO].acknowledged, '19:00', 'Jo knows the time she set — not a confirmation of 19:30')
  const proposal = sends(fx).find((s) => s.to === OWNER)!
  assert.match(proposal.text, /Jo moved dinner to 19:00/, 'owner gets the change proposal — extraction was not skipped')
  // a fresh plan where Jo NEVER sent the change: her ack shape must not confirm 19:30
  const { plan: fresh } = setupJoOnly()
  const r = reduce(fresh, text(JO, 'Dinner moved to 19:00 at Olive. See you there!', now), now)
  assert.equal(r.plan!.members[JO].acknowledged, null, 'no extracted change + change signal: never an ack')
  assert.equal(r.effects.length, 0, 'silence rather than a false confirmation')
})

test('owner yes/no mixed with a definite change applies the change and burns the old exact code', () => {
  for (const lead of ['Yes', 'No']) {
    const { plan, now } = setup()
    const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
    const oldCode = pendingCode(p2)
    assert.equal(p2.time, '18:30')
    const r = reduce(
      p2,
      text(OWNER, `${lead}, dinner moved to 19:15 at Olive`, now + 5_000, { facts: change('19:15') }),
      now + 5_000,
    )
    assert.equal(r.plan!.time, '19:15', `${lead}: the definite change wins`)
    assert.equal(r.plan!.revision, p2.revision + 1)
    assert.ok(
      !r.plan!.approvals.some((a) => a.code === oldCode && (a.state === 'pending' || a.state === 'staged')),
      'the old 18:30 draft is voided',
    )
    // the old exact code can no longer authorise a send of the old time
    const old = reduce(r.plan!, text(OWNER, `YES ${oldCode}`, now + 6_000), now + 6_000)
    assert.equal(memberSends(old.effects).length, 0, `${lead}: old code sends nothing`)
    assert.equal(sends(old.effects).filter((s) => s.to === OWNER && /Sending to/.test(s.text)).length, 0)
  }
})

test('member yes/no mixed with a definite change is a change, never a confirmation of the old time', () => {
  for (const lead of ['Yes', 'No']) {
    const { plan, now } = setup()
    const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
    const oldCode = pendingCode(p2)
    const r = reduce(
      p2,
      text(JO, `${lead}, dinner moved to 19:15 at Olive`, now + 5_000, { facts: change('19:15') }),
      now + 5_000,
    )
    assert.equal(r.plan!.time, '19:15', `${lead}: the definite change wins`)
    assert.equal(r.plan!.members[JO].acknowledged, '19:15', 'Jo knows the time she set')
    assert.ok(
      !r.plan!.approvals.some((a) => a.code === oldCode && (a.state === 'pending' || a.state === 'staged')),
      'the old 18:30 draft is voided',
    )
    const old = reduce(r.plan!, text(OWNER, `YES ${oldCode}`, now + 6_000), now + 6_000)
    assert.equal(memberSends(old.effects).length, 0, `${lead}: old code sends nothing`)
  }
})

test('yes/no mixed with an explicit cancellation pauses the dinner, never confirms or sends', () => {
  const cancelled: Extraction = { kind: 'cancelled', time: null, quote: 'dinner is cancelled' }
  for (const [from, lead] of [[OWNER, 'Yes'], [JO, 'Yes'], [JO, 'No']] as const) {
    const { plan, now } = setup()
    const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
    assert.ok(pendingCode(p2), 'an open draft exists before the cancellation')
    const r = reduce(
      p2,
      text(from, `${lead}, dinner is cancelled`, now + 5_000, { facts: cancelled }),
      now + 5_000,
    )
    assert.notEqual(r.plan!.pausedAt, null, `${lead} from ${from}: paused`)
    assert.equal(memberSends(r.effects).length, 0, 'nobody is texted about a cancellation')
    assert.equal(r.plan!.members[SAM].acknowledged, null, 'no invented confirmation')
    assert.equal(r.plan!.approvals.some((a) => a.state === 'pending'), false, 'draft voided by the pause')
  }
})

test('forwarded or attributed confirmations are never the member’s acknowledgement', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const pending = pendingCode(p2)
  const bodies = ['Forwarded message:\nJo: 18:30 works for me.', 'Jo: 18:30 works for me.']
  const ackFacts: Extraction = { kind: 'ack', time: '18:30', quote: '18:30 works for me.' }
  const uncertainFacts: Extraction = {
    kind: 'uncertain', time: null, quote: 'Forwarded message', reason: 'confirmation inside forwarded content',
  }
  for (const body of bodies) {
    for (const facts of [undefined, ackFacts, uncertainFacts] as (Extraction | undefined)[]) {
      const r = reduce(p2, text(SAM, body, now + 5_000, facts ? { facts } : {}), now + 5_000)
      assert.equal(r.plan!.members[SAM].acknowledged, null, `no confirmation from: ${body}`)
      assert.equal(r.plan!.members[SAM].declined, null, `no decline from: ${body}`)
      assert.equal(r.plan!.revision, p2.revision, 'the plan did not move')
      assert.equal(pendingCode(r.plan!), pending, 'the open draft survives')
      assert.equal(r.effects.length, 0, `silence for: ${body}`)
    }
  }
})

test('"I cannot confirm 18:30 yet" is uncertainty — neither confirmation nor decline', () => {
  const { plan, now } = setup()
  const ackFacts: Extraction = { kind: 'ack', time: '18:30', quote: '18:30' }
  for (const body of ['I cannot confirm 18:30 yet.', 'I can’t confirm 18:30 yet.']) {
    for (const facts of [undefined, ackFacts] as (Extraction | undefined)[]) {
      const r = reduce(plan, text(SAM, body, now + 5_000, facts ? { facts } : {}), now + 5_000)
      assert.equal(r.plan!.members[SAM].acknowledged, null, `no false confirmation from: ${body}`)
      assert.equal(r.plan!.members[SAM].declined, null, `not a decline either: ${body}`)
      assert.equal(r.effects.length, 0)
    }
  }
})

test('an older reply is stale: it never overwrites a newer decline, named or bare', () => {
  // a delayed positive naming the time after a newer explicit decline
  const a = setup()
  const { plan: pa } = proposeTo(a.plan, email(booking('18:30'), change('18:30'), a.now), a.now)
  const declined = reduce(pa, text(SAM, "I can't make 18:30", a.now + 5_000), a.now + 5_000)
  assert.equal(declined.plan!.members[SAM].declined, '18:30')
  const oldPositive = reduce(declined.plan!, text(SAM, '18:30 works for me', a.now - 1_000), a.now + 6_000)
  assert.equal(oldPositive.plan!.members[SAM].declined, '18:30', 'the newer decline stands')
  assert.equal(sends(oldPositive.effects).length, 0, 'no false reversal alert')

  // a delayed bare yes after a decline: the sent marker would otherwise make
  // it look like a genuine reversal, but its timestamp is older than the no
  const b = setup()
  const { plan: pb } = proposeTo(b.plan, email(booking('18:30'), change('18:30'), b.now), b.now)
  const approved = approve(pb, b.now + 10_000)
  const apprId = approved.plan!.members[SAM].lastSentApprovalId!
  const accepted = reduce(approved.plan!, receipt('accepted', SAM, apprId, b.now + 11_000), b.now + 11_000)
  assert.equal(accepted.plan!.members[SAM].sent, '18:30')
  const bareDecline = reduce(accepted.plan!, text(SAM, "can't make 18:30", b.now + 15_000), b.now + 15_000)
  assert.equal(bareDecline.plan!.members[SAM].declined, '18:30')
  const staleYes = reduce(bareDecline.plan!, text(SAM, 'yes', b.now + 14_000), b.now + 16_000)
  assert.equal(staleYes.plan!.members[SAM].declined, '18:30', 'the bare stale yes never reverses the decline')
  assert.equal(staleYes.plan!.members[SAM].acknowledged, '18:30')
  assert.equal(sends(staleYes.effects).length, 0)
})

test('a bare yes composed before the current revision cannot confirm the new time', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now + 5_000), now + 5_000)
  const approved = approve(p2, now + 7_000)
  const apprId = approved.plan!.members[SAM].lastSentApprovalId!
  const accepted = reduce(approved.plan!, receipt('accepted', SAM, apprId, now + 7_100), now + 7_100)
  assert.equal(accepted.plan!.members[SAM].sent, '18:30')
  // composed before the plan moved to 18:30: it cannot answer the new plan
  const stale = reduce(accepted.plan!, text(SAM, 'yes', now - 1_000), now + 8_000)
  assert.equal(stale.plan!.members[SAM].acknowledged, null)
  assert.equal(stale.effects.length, 0)
  // a fresh bare yes after the revision still confirms
  const fresh = reduce(accepted.plan!, text(SAM, 'yes', now + 9_000), now + 9_000)
  assert.equal(fresh.plan!.members[SAM].acknowledged, '18:30')
})

test('other events and attributed or forwarded replies never suppress a needed correction', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const unrelated = { kind: 'unrelated' as const, time: null, quote: 'x' }
  for (const body of ['The train at 18:30 works for me.', 'Jo says yes, see you there!', 'Fwd: yes 18:30 works for me']) {
    const r = reduce(ra.plan!, text(SAM, body, now + 20_000, { facts: unrelated }), now + 20_000)
    assert.equal(r.plan!.members[SAM].acknowledged, null, `no false ack from: ${body}`)
    assert.equal(r.effects.length, 0)
  }
  // without facts attached the same texts are still never acks
  const r2 = reduce(ra.plan!, text(SAM, 'The train at 18:30 works for me.', now + 21_000), now + 21_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, null)
  // Sam still needs telling — the correction remains open for him
  assert.ok(ra.plan!.approvals.find((a) => a.state === 'used')!.recipients.includes(SAM))
})

test('a genuine ahead-of-time ack still lands: change extraction runs, ack precedes the update', () => {
  const { plan, now } = setup()
  const r0 = reduce(plan, text(JO, 'yes 18:30 works for me', now), now)
  assert.equal(r0.plan!.members[JO].acknowledged, '18:30', 'genuine ack kept')
  const { plan: p2, fx } = proposeTo(r0.plan!, email(booking('18:30'), change('18:30'), now + 100), now + 100)
  assert.equal(p2.members[JO].acknowledged, '18:30')
  const proposal = sends(fx).find((s) => s.to === OWNER && /Shall I text/.test(s.text))!
  assert.match(proposal.text, /Shall I text Sam\?/, 'only Sam needs telling — Jo stays acknowledged')
})

test('valid confirmations still land: "18:30 works" and "Yes, see you at seven"', () => {
  const { plan, now } = setup()
  // change to 19:00 ("seven"): Jo answers in words
  const r1 = reduce(plan, email(booking('19:00'), change('19:00'), now), now)
  const r2 = reduce(r1.plan!, text(JO, 'Yes, see you at seven', now + 5_000), now + 5_000)
  assert.equal(r2.plan!.members[JO].acknowledged, '19:00', 'word-hour time in a positive reply resolves')
  assert.equal(r2.plan!.members[JO].declined, null)
  // staged draft, so no owner alert yet — but the state is right
  const staged = r2.plan!.approvals.find((a) => a.state === 'staged')
  assert.ok(!staged || !staged.recipients.includes(JO), 'Jo out of the correction set')
})

test('a declined member is never chased or misreported at check-in', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  // Sam declines outright; Jo confirms in her own words
  const rd = reduce(p2, text(SAM, "sorry can't make 18:30", now + 5_000), now + 5_000)
  const rj = reduce(rd.plan!, text(JO, 'yes 18:30 works for me', now + 6_000), now + 6_000)
  // both answered: the correction draft voided itself, nothing pending
  assert.equal(rj.plan!.approvals.every((a) => a.state !== 'pending'), true)
  const at = Date.parse('2026-06-15T16:30:00+01:00')
  const fire = reduce(rj.plan!, job('checkin:r2', at), at)
  const msg = sends(fire.effects).find((s) => s.to === OWNER)
  if (msg) {
    assert.doesNotMatch(msg.text, /Sam was told/, 'declined is not "told but hasn\'t replied"')
    assert.doesNotMatch(msg.text, /Sam hasn't been told/, 'declined is not "untold"')
    assert.doesNotMatch(msg.text, /chase Sam/, 'declined is never chased')
  }
  const chase = fire.plan!.approvals.find((a) => a.state === 'pending')
  assert.ok(!chase || !chase.recipients.includes(SAM), 'chase never targets someone who declined')
})

test('EDIT preserves the chase flag; voidAndReplace preserves it too', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const ra = approve(p2, now + 10_000)
  const apprId = ra.plan!.members[SAM].lastSentApprovalId!
  const rs = reduce(ra.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const at = Date.parse('2026-06-15T16:30:00+01:00')
  const fire = reduce(rs.plan!, job('checkin:r2', at), at)
  const chase = fire.plan!.approvals.find((a) => a.state === 'pending')!
  assert.equal(chase.chase, true)
  // EDIT replaces it: the chase property must survive
  const re = reduce(fire.plan!, text(OWNER, 'EDIT Still on for 18:30?', at + 1000), at + 1000)
  const fresh = re.plan!.approvals.find((a) => a.state === 'pending')!
  assert.equal(fresh.chase, true, 'EDIT preserves chase')
  // voidAndReplace keeps chase too: Jo confirming voids+replaces, Sam remains
  const rj = reduce(re.plan!, text(JO, 'yes 18:30 works for me', at + 1500), at + 1500)
  const replaced = rj.plan!.approvals.find((a) => a.state === 'pending')!
  assert.equal(replaced.chase, true, 'voidAndReplace preserves chase')
  assert.deepEqual(replaced.recipients, [SAM])
  // approving the edited chase still reaches Sam despite his sent marker
  const ry = reduce(rj.plan!, text(OWNER, `yes ${replaced.code}`, at + 2000), at + 2000)
  assert.equal(memberSends(ry.effects).length, 1)
  assert.equal(memberSends(ry.effects)[0].to, SAM)
})

// ---------- draft time-naming strictness and alert dedup ----------

test('bare yes never confirms 18:30 after an edited draft offering "18:30 or 19:00?"', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const re = reduce(p2, text(OWNER, "EDIT Dinner's at 18:30 or 19:00?", now + 5_000), now + 5_000)
  const fresh = re.plan!.approvals.find((a) => a.state === 'pending')!
  assert.deepEqual(normalizedTimes(fresh.draft).sort(), ['18:30', '19:00'], 'the draft juggles two times')
  const ra = reduce(re.plan!, text(OWNER, `yes ${fresh.code}`, now + 10_000), now + 10_000)
  const apprId = ra.plan!.members[SAM].lastSentApprovalId!
  const rb = reduce(ra.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  assert.equal(rb.plan!.members[SAM].sent, '18:30')
  const rc = reduce(rb.plan!, text(SAM, 'yes', now + 20_000), now + 20_000)
  assert.equal(rc.plan!.members[SAM].acknowledged, null, 'a bare yes picks no time out of an either/or draft')
  assert.equal(rc.effects.length, 0)
})

test('bare yes never confirms after an edited draft whose only time is negated ("not 18:30")', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const re = reduce(p2, text(OWNER, "EDIT Definitely not 18:30 any more — can you still come?", now + 5_000), now + 5_000)
  const fresh = re.plan!.approvals.find((a) => a.state === 'pending')!
  const ra = reduce(re.plan!, text(OWNER, `yes ${fresh.code}`, now + 10_000), now + 10_000)
  const apprId = ra.plan!.members[SAM].lastSentApprovalId!
  const rb = reduce(ra.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const rc = reduce(rb.plan!, text(SAM, 'yes', now + 20_000), now + 20_000)
  assert.equal(rc.plan!.members[SAM].acknowledged, null, 'never a confirmation of a time the draft ruled out')
  assert.equal(rc.effects.length, 0)
})

test('"yes, not 18:30" never falls back to confirming the sent time', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'yes, not 18:30', now + 20_000), now + 20_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, null, 'negating the only named time confirms nothing')
  assert.equal(r2.plan!.members[SAM].declined, null, 'and it is not a decline either — just unclear')
  assert.equal(sends(r2.effects).length, 0, 'no invented owner alert')
})

test('a single negative reply that voids a pending approval alerts the owner exactly once', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  // approval pending for Sam + Jo; Sam declines outright
  const r1 = reduce(p2, text(SAM, "sorry can't make 18:30", now + 5_000), now + 5_000)
  assert.equal(r1.plan!.members[SAM].declined, '18:30')
  const ownerMsgs = sends(r1.effects).filter((s) => s.to === OWNER)
  assert.equal(ownerMsgs.length, 1, 'one alert for one input — never the void notice AND a decline notice')
  assert.match(ownerMsgs[0].text, /can't make 18:30/)
  // the replacement draft for Jo still stands
  const fresh = r1.plan!.approvals.find((a) => a.state === 'pending')!
  assert.deepEqual(fresh.recipients, [JO])
})

test('mixed clock formats in an edited draft still count as naming the time', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  // same instant written two ways: one distinct normalized time, not ambiguity
  const re = reduce(p2, text(OWNER, "EDIT Dinner's at 18:30 (that's 6:30pm), still on?", now + 5_000), now + 5_000)
  const fresh = re.plan!.approvals.find((a) => a.state === 'pending')!
  const ra = reduce(re.plan!, text(OWNER, `yes ${fresh.code}`, now + 10_000), now + 10_000)
  const apprId = ra.plan!.members[SAM].lastSentApprovalId!
  const rb = reduce(ra.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const rc = reduce(rb.plan!, text(SAM, 'yes', now + 20_000), now + 20_000)
  assert.equal(rc.plan!.members[SAM].acknowledged, '18:30', 'unambiguous across formats: a bare yes confirms')
  assert.match(sends(rc.effects).find((s) => s.to === OWNER)!.text, /Sam confirmed 18:30/)
})

// ---------- unified clock normalisation (clock.ts) ----------

test('scanTime/normalizedTimes: equivalence across formats, ambiguity across times', () => {
  // 24h, am/pm and UK word times of the same instant are ONE time — never a false ambiguity
  assert.deepEqual(normalizedTimes("Dinner's at 18:30 (that's 6:30pm)"), ['18:30'])
  assert.deepEqual(normalizedTimes('half six or half past six, same thing'), ['18:30'])
  assert.equal(scanTime('quarter to eight'), '19:45')
  assert.equal(scanTime('quarter past six'), '18:15')
  // genuinely different times never collapse into one
  assert.deepEqual(normalizedTimes('18:30 or 7pm instead?').sort(), ['18:30', '19:00'])
  assert.deepEqual(normalizedTimes('18:30 or quarter to eight?').sort(), ['18:30', '19:45'])
  assert.equal(scanTime('18:30 or 7pm instead?'), null, 'ambiguous: scanTime refuses to pick one')
})

test('member replies juggling times never confirm: "yes 18:30 or 7pm"', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'yes 18:30 or 7pm', now + 20_000, { facts: { kind: 'unrelated', time: null, quote: 'x' } }), now + 20_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, null, 'two different times confirm neither')
  assert.equal(r2.plan!.members[SAM].declined, null)
})

test('"yes, not 6:30pm" never falls back to confirming the sent time', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'yes, not 6:30pm', now + 20_000), now + 20_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, null, 'negating the only named time confirms nothing')
  assert.equal(r2.plan!.members[SAM].declined, null, 'and it is not a decline either — just unclear')
  assert.equal(sends(r2.effects).length, 0, 'no invented owner alert')
})

test('"yes 18:30 tomorrow" never confirms tonight’s 18:30', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'yes 18:30 tomorrow', now + 20_000, { facts: { kind: 'unrelated', time: null, quote: 'x' } }), now + 20_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, null, 'a date-qualified time is not a confirmation')
  assert.equal(r2.plan!.members[SAM].declined, null)
})

test('explicit equivalence confirms: "yes 6:30pm" acknowledges 18:30', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  const apprId = r1.plan!.members[SAM].lastSentApprovalId!
  const ra = reduce(r1.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const r2 = reduce(ra.plan!, text(SAM, 'yes 6:30pm works', now + 20_000), now + 20_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, '18:30', '6:30pm IS 18:30')
  assert.ok(sends(r2.effects).some((s) => s.to === OWNER && /Sam confirmed 18:30/.test(s.text)))
})

test('bare yes never confirms after an edited draft offering "18:30 or quarter to eight?"', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const re = reduce(p2, text(OWNER, "EDIT Dinner's at 18:30 or quarter to eight?", now + 5_000), now + 5_000)
  const fresh = re.plan!.approvals.find((a) => a.state === 'pending')!
  const ra = reduce(re.plan!, text(OWNER, `yes ${fresh.code}`, now + 10_000), now + 10_000)
  const apprId = ra.plan!.members[SAM].lastSentApprovalId!
  const rb = reduce(ra.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const rc = reduce(rb.plan!, text(SAM, 'yes', now + 20_000), now + 20_000)
  assert.equal(rc.plan!.members[SAM].acknowledged, null, 'a bare yes picks no time out of an either/or word-time draft')
  assert.equal(rc.effects.length, 0)
})

test('bare yes after an edited draft with equivalent word time DOES confirm', () => {
  const { plan, now } = setup()
  // change to 18:45; the edited draft names it as "quarter to seven" — the same instant
  const { plan: p2 } = proposeTo(plan, email(booking('18:45'), change('18:45'), now), now)
  const re = reduce(p2, text(OWNER, "EDIT Dinner's at quarter to seven now, still on?", now + 5_000), now + 5_000)
  const fresh = re.plan!.approvals.find((a) => a.state === 'pending')!
  const ra = reduce(re.plan!, text(OWNER, `yes ${fresh.code}`, now + 10_000), now + 10_000)
  const apprId = ra.plan!.members[SAM].lastSentApprovalId!
  const rb = reduce(ra.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const rc = reduce(rb.plan!, text(SAM, 'yes', now + 20_000), now + 20_000)
  assert.equal(rc.plan!.members[SAM].acknowledged, '18:45', 'the draft unambiguously named the time in words')
})

test('check-in distinguishes sent vs confirmed and proposes a real chase approval', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  // Jo confirms in her own words; Sam gets the correction accepted but never replies
  const rj = reduce(p2, text(JO, 'yes 18:30 works for me', now + 5_000), now + 5_000)
  const ra = approve(rj.plan!, now + 10_000)
  const apprId = ra.plan!.members[SAM].lastSentApprovalId!
  const rs = reduce(ra.plan!, receipt('accepted', SAM, apprId, now + 11_000), now + 11_000)
  const at = Date.parse('2026-06-15T16:30:00+01:00') // 2h before 18:30
  const fire = reduce(rs.plan!, job('checkin:r2', at), at)
  const msg = sends(fire.effects).find((s) => s.to === OWNER)!
  assert.match(msg.text, /Still on for 18:30 at Olive/)
  assert.match(msg.text, /Sam was told but hasn't replied/, 'sent is not confirmed')
  assert.doesNotMatch(msg.text, /Jo was told/, 'Jo confirmed — not in the chase set')
  // the hanging "shall I chase?" is replaced by an answerable approval
  assert.match(msg.text, /Reply YES [A-Z2-9]{4} to chase Sam once/)
  const chase = fire.plan!.approvals.find((a) => a.state === 'pending')!
  assert.equal(chase.chase, true)
  assert.deepEqual(chase.recipients, [SAM])
  // approving it sends to Sam even though he already carries a sent marker
  const ry = reduce(fire.plan!, text(OWNER, `yes ${chase.code}`, at + 1000), at + 1000)
  const ms = memberSends(ry.effects)
  assert.equal(ms.length, 1)
  assert.equal(ms[0].to, SAM)
  assert.match(ms[0].text, /Quick check — dinner's at 18:30/)
})

// ---------- expiry regression: owner sends and post-meal permissions ----------

test('canSend suppresses a revision-stamped owner send dispatched at/after the meal — even the next day', () => {
  const { plan } = setup()
  // an owner-bound send caused by a scheduled task carries the revision it was validated against
  const ownerJob: Extract<Effect, { type: 'send' }> = {
    type: 'send', to: OWNER, text: `Still on for 19:30 at Olive.`, revision: 1,
  }
  // valid while the meal is still ahead that evening
  assert.equal(canSend(plan, ownerJob, Date.parse('2026-06-15T17:30:00+01:00')), true)
  // leased before the meal but dispatched after it: suppressed
  assert.equal(canSend(plan, ownerJob, Date.parse('2026-06-15T19:30:00+01:00')), false, 'at the meal instant')
  assert.equal(canSend(plan, ownerJob, Date.parse('2026-06-15T20:30:00+01:00')), false, 'after the meal')
  assert.equal(canSend(plan, ownerJob, Date.parse('2026-06-16T09:00:00+01:00')), false, 'even the next day')
  // contrast: legacy documents without mealAt keep the per-day reading
  const legacy = JSON.parse(JSON.stringify(plan)) as Plan
  delete legacy.mealAt
  assert.equal(canSend(legacy, ownerJob, Date.parse('2026-06-16T09:00:00+01:00')), true, 'old docs keep the legacy reading')
  // direct owner replies carry no revision and are never silenced
  const direct: Extract<Effect, { type: 'send' }> = { type: 'send', to: OWNER, text: 'Hi, it’s aurelia…' }
  assert.equal(canSend(plan, direct, Date.parse('2026-06-16T09:00:00+01:00')), true, 'direct replies unaffected')
})

test('YES after the meal is voided: nothing sent, approval never consumed', () => {
  const { plan } = setup()
  // 18:55: Jo moves dinner earlier, to 19:00 — Sam still needs telling
  const eve = Date.parse('2026-06-15T18:55:00+01:00')
  const { plan: p2 } = proposeTo(plan, text(JO, 'dinner at seven actually', eve, { facts: change('19:00') }), eve)
  const appr = p2.approvals.find((a) => a.state === 'pending')!
  assert.equal(appr.kind, 'correction')
  // the owner answers after the moved meal has already happened (inside the TTL)
  const yesAt = Date.parse('2026-06-15T19:01:00+01:00')
  const r = reduce(p2, text(OWNER, `yes ${appr.code}`, yesAt), yesAt)
  assert.equal(memberSends(r.effects).length, 0, 'no correction text is ever queued after the meal')
  assert.equal(r.plan!.members[SAM].lastSentApprovalId, null, 'no silent dispatch bound')
  assert.equal(r.plan!.approvals.find((a) => a.id === appr.id)!.state, 'void', 'consumed as void, never used')
  assert.match(sends(r.effects).find((s) => s.to === OWNER)!.text, /Too late — that meal has already happened/)
  assert.doesNotMatch(sends(r.effects).find((s) => s.to === OWNER)!.text, /Sending to/)
  // contrast: answering just before the meal still sends
  const beforeMeal = reduce(p2, text(OWNER, `yes ${appr.code}`, Date.parse('2026-06-15T18:59:00+01:00')), Date.parse('2026-06-15T18:59:00+01:00'))
  assert.ok(memberSends(beforeMeal.effects).length > 0, 'a timely YES still approves')
})

test('an explicit decline between YES and delivery suppresses the queued correction', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  // approved but not yet accepted by the network: the send to Sam is in flight
  assert.equal(r1.plan!.members[SAM].sent, null)
  assert.ok(r1.plan!.members[SAM].lastSentApprovalId)
  const correction = memberSends(r1.effects).find((s) => s.to === SAM)!
  // Sam declines before the network accepts/delivers — his words name no time
  const r2 = reduce(r1.plan!, text(SAM, "sorry, count me out tonight", now + 11_000), now + 11_000)
  assert.equal(r2.plan!.members[SAM].declined, '18:30', 'the decline is recorded, never dropped')
  assert.equal(r2.plan!.members[SAM].acknowledged, '18:30')
  assert.match(sends(r2.effects).find((s) => s.to === OWNER)!.text, /can't make 18:30/, 'the owner hears the dropout')
  assert.equal(canSend(r2.plan!, correction, now + 12_000), false, 'dispatch must refuse the declined send')
  // he is never chased for a time he declined
  assert.equal(r2.plan!.members[SAM].sent, null, 'still not marked sent')
})

test('a bare positive reply while a correction is in flight is never invented as a confirmation', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const r1 = approve(p2, now + 10_000)
  // no accepted receipt yet: a bare "yes" in the in-flight window confirms nothing
  const r2 = reduce(r1.plan!, text(SAM, 'yes', now + 11_000), now + 11_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, null, 'no invented confirmation before the correction is seen')
  assert.equal(r2.effects.length, 0, 'silence')
})

test('the too-late informational notice is voided — never marked used like an approved reminder', () => {
  const { plan } = setupJoOnly()
  const eve = Date.parse('2026-06-15T18:45:00+01:00') // 15 minutes before the moved meal
  const { plan: p2, fx } = proposeTo(plan, text(JO, 'can we do seven instead?', eve, { facts: change('19:00') }), eve)
  assert.match(sends(fx).find((s) => s.to === OWNER)!.text, /too close/)
  const appr = p2.approvals.find((a) => a.kind === 'reminder')!
  assert.equal(appr.state, 'void', 'informational only — never consumed as if approved')
})

// ---------- explicit dinner cancellation ----------

const cancelled = (quote = 'cancelled'): Extraction => ({ kind: 'cancelled', time: null, quote })

test('an explicit cancellation pauses the plan: owner-only notice, jobs cancelled, approvals voided, acks wiped', () => {
  const { plan, now } = setup()
  // Jo confirms first so the wipe is observable
  const acked = reduce(plan, text(JO, "yes I'll be there", now), now).plan!
  assert.equal(acked.members[JO].acknowledged, '19:30')
  const r = reduce(acked, text(OWNER, 'Dinner is cancelled', now + 1000, { facts: cancelled() }), now + 1000)
  const p = r.plan!
  assert.notEqual(p.pausedAt, null, 'paused, not deleted')
  assert.equal(p.time, '19:30', 'the old time is kept as record, never claimed')
  assert.equal(p.revision, 2, 'pause is a fresh revision — old jobs and approvals are superseded')
  assert.deepEqual(
    cancels(r.effects).map((c) => c.key).sort(),
    ['checkin:r1', 'nudge:r1', 'reminder:r1'],
    'scheduled check-in/nudge/reminder jobs are cancelled immediately',
  )
  assert.ok(!p.approvals.some((a) => a.state === 'staged' || a.state === 'pending'), 'open approvals voided')
  assert.equal(p.members[JO].acknowledged, null, 'acknowledgements wiped — the cancelled dinner counts for nothing')
  assert.equal(p.ownerAck, null)
  assert.ok(p.members[SAM].optedIn && p.members[JO].optedIn, 'opt-ins preserved')
  const ownerMsg = sends(r.effects).filter((s) => s.to === OWNER)
  assert.equal(ownerMsg.length, 1, 'exactly one short notice')
  assert.match(ownerMsg[0].text, /paused/)
  assert.equal(memberSends(r.effects).length, 0, 'nothing is ever sent to third parties')
})

test('a repeated cancellation is silent — never a duplicate notice', () => {
  const { plan, now } = setup()
  const p1 = reduce(plan, text(OWNER, 'cancel dinner', now, { facts: cancelled() }), now).plan!
  const first = sends(reduce(plan, text(OWNER, 'cancel dinner', now, { facts: cancelled() }), now).effects)
  assert.equal(first.length, 1)
  const r2 = reduce(p1, text(OWNER, 'seriously, cancel it', now + 1000, { facts: cancelled() }), now + 1000)
  assert.equal(r2.effects.length, 0, 'no duplicate notice, no further state effects')
  assert.equal(r2.plan!.revision, p1.revision, 'no extra revision')
  assert.equal(r2.plan!.pausedAt, p1.pausedAt, 'the original pause instant stands')
})

test('cancellation via a privately forwarded email pauses; strangers and opted-out members are ignored', () => {
  const { plan, now } = setup()
  const viaEmail = reduce(plan, email('Your booking has been cancelled.', cancelled(), now), now).plan!
  assert.notEqual(viaEmail.pausedAt, null, 'private email cancellation applies')
  assert.equal(memberSends(reduce(plan, email('Your booking has been cancelled.', cancelled(), now), now).effects).length, 0)
  // participant cancellation applies too
  const p2 = reduce(plan, text(SAM, 'cancel the dinner', now, { facts: cancelled() }), now).plan!
  assert.notEqual(p2.pausedAt, null)
  assert.match(sends(reduce(plan, text(SAM, 'cancel the dinner', now, { facts: cancelled() }), now).effects)[0].text, /paused/)
  // a stranger (never joined) cancelling is silent and changes nothing
  const stranger = reduce(plan, text('+447999999999', 'cancel the dinner', now, { facts: cancelled() }), now)
  assert.equal(stranger.plan!.pausedAt ?? null, null, 'no authority: not paused')
  assert.equal(stranger.effects.length, 0)
  // an opted-out member likewise has no authority
  const stopped = reduce(plan, text(SAM, 'STOP', now), now).plan!
  const out = reduce(stopped, text(SAM, 'cancel the dinner', now + 1000, { facts: cancelled() }), now + 1000)
  assert.equal(out.plan!.pausedAt ?? null, null, 'opted-out member cannot pause')
})

test('a paused dinner fires nothing: jobs at any revision, nudges, reminders — silence on dispatch too', () => {
  const { plan, now } = setup()
  const paused = reduce(plan, text(OWNER, 'cancel it', now, { facts: cancelled() }), now).plan!
  // a leftover job of the superseded revision: revision mismatch, silence
  assert.equal(reduce(paused, job('checkin:r1', now + 5000), now + 5000).effects.length, 0)
  // even a job claiming the CURRENT (paused) revision — e.g. re-enqueued for
  // quiet hours or re-driven after a restart — must stay silent
  assert.equal(reduce(paused, job(`checkin:r${paused.revision}`, now + 5000), now + 5000).effects.length, 0)
  assert.equal(reduce(paused, job(`nudge:r${paused.revision}`, now + 5000), now + 5000).effects.length, 0)
  assert.equal(reduce(paused, job(`reminder:r${paused.revision}`, now + 5000), now + 5000).effects.length, 0)
  // a revision-stamped owner send (the shape worker gives task-fired sends) is refused at dispatch
  assert.equal(
    canSend(paused, { type: 'send', to: OWNER, text: 'Still on for 19:30', revision: paused.revision }, now + 6000),
    false,
    'a leased scheduled send never dispatches while paused',
  )
  // direct owner replies are unaffected
  assert.equal(canSend(paused, { type: 'send', to: OWNER, text: 'noted' }, now + 6000), true)
})

test('a leased member correction is refused at dispatch once the plan is paused', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  const approved = approve(p2, now + 10_000)
  const correction = memberSends(approved.effects).find((s) => s.to === SAM)!
  assert.equal(canSend(approved.plan!, correction, now + 11_000), true, 'valid before the pause')
  const paused = reduce(approved.plan!, text(OWNER, 'dinner cancelled', now + 11_500, { facts: cancelled() }), now + 11_500).plan!
  assert.equal(canSend(paused, correction, now + 12_000), false, 'never dispatched after cancellation')
})

test('JOIN while paused never claims a time, never books a check-in', () => {
  const { plan, now } = setup()
  const paused = reduce(plan, text(OWNER, 'cancel dinner', now, { facts: cancelled() }), now).plan!
  const NEWCOMER = '+447000000009'
  const r = reduce(paused, text(NEWCOMER, `JOIN ${paused.code} Kim`, now + 1000), now + 1000)
  assert.equal(r.plan!.members[NEWCOMER].joinedAtTime, null, 'no time recorded at enrolment')
  assert.equal(schedules(r.effects).length, 0, 'no check-in scheduled for a paused dinner')
  const toNew = sends(r.effects).find((s) => s.to === NEWCOMER)!
  assert.match(toNew.text, /cancelled for now/)
  assert.ok(!toNew.text.includes('19:30'), 'the join message claims no time')
  // rejoining member gets the same honest copy
  const r2 = reduce(r.plan!, text(SAM, `JOIN ${paused.code} Sam`, now + 2000), now + 2000)
  assert.match(sends(r2.effects).find((s) => s.to === SAM)!.text, /cancelled for now/)
})

test('TRIAL on a paused dinner never schedules a check-in', () => {
  const { plan, now } = setup()
  const paused = reduce(plan, text(OWNER, 'cancel dinner', now, { facts: cancelled() }), now).plan!
  const r = reduce(paused, text(OWNER, 'TRIAL', now + 1000), now + 1000)
  assert.ok(r.plan!.trialUntil != null, 'trial mode itself still works')
  assert.equal(schedules(r.effects).length, 0, 'nothing fires for a cancelled dinner')
  assert.equal(cancels(r.effects).length, 0, 'no checkin key was ever touched')
})

test('the owner can reestablish a paused dinner explicitly — same time or different — with fresh approvals', () => {
  const { plan, now } = setup()
  const paused = reduce(plan, text(OWNER, 'cancel dinner', now, { facts: cancelled() }), now).plan!
  // same HH:mm as before the pause: still a real change because the dinner was off
  const r1 = reduce(paused, text(OWNER, 'Dinner at Olive at 19:30', now + 60_000, { facts: change('19:30') }), now + 60_000)
  assert.equal(r1.plan!.pausedAt ?? null, null, 'unpaused')
  assert.equal(r1.plan!.revision, 3, 'fresh revision')
  assert.ok(schedules(r1.effects).some((s) => s.key === 'checkin:r3'), 'check-in rearmed')
  assert.ok(schedules(r1.effects).some((s) => s.key === 'nudge:r3'), 'fresh approval proposed for the members')
  assert.equal(r1.plan!.members[SAM].acknowledged, null, 'nobody is treated as still confirmed')
  // a member re-confirming the reestablished time works normally again
  const r2 = reduce(r1.plan!, text(SAM, 'yes 19:30 works for me', now + 61_000), now + 61_000)
  assert.equal(r2.plan!.members[SAM].acknowledged, '19:30')
  // and reestablishing at a different time is the ordinary change path
  const paused2 = reduce(r2.plan!, text(OWNER, 'cancelled again', now + 62_000, { facts: cancelled() }), now + 62_000).plan!
  const r3 = reduce(paused2, text(OWNER, 'Dinner at Olive at 20:00', now + 63_000, { facts: change('20:00') }), now + 63_000)
  assert.equal(r3.plan!.time, '20:00')
  assert.equal(r3.plan!.pausedAt ?? null, null)
  // an explicit rebooking the extractor classified as ack (same-time case)
  // still reestablishes: it carries a definite owner time
  const paused3 = reduce(r3.plan!, text(OWNER, 'off again', now + 64_000, { facts: cancelled() }), now + 64_000).plan!
  const r4 = reduce(paused3, text(OWNER, 'Dinner at Olive at 20:00', now + 65_000, { facts: { kind: 'ack', time: '20:00', quote: '20:00' } }), now + 65_000)
  assert.equal(r4.plan!.pausedAt ?? null, null, 'ack-classified definite owner time rebooks')
  assert.equal(r4.plan!.time, '20:00')
  assert.equal(r4.plan!.revision, paused3.revision + 1, 'fresh revision')
})

test('a paused dinner reestablishes ONLY on a definite owner time — never stale participant or email reactivation', () => {
  const { plan, now } = setup()
  const paused = reduce(plan, text(OWNER, 'cancel dinner', now, { facts: cancelled() }), now).plan!
  // participant-originated change while paused: ignored entirely
  const r1 = reduce(paused, text(JO, 'dinner back on at seven!', now + 1000, { facts: change('19:00') }), now + 1000)
  assert.equal(r1.plan!.pausedAt, paused.pausedAt, 'participant change never reactivates')
  assert.equal(r1.plan!.time, '19:30', 'time untouched')
  assert.equal(r1.plan!.revision, paused.revision, 'no phantom revision')
  assert.equal(r1.effects.length, 0, 'silence')
  // a member ack of the old time while paused: ignored, not recorded
  const r2 = reduce(paused, text(SAM, 'yes 19:30 works for me', now + 2000), now + 2000)
  assert.equal(r2.plan!.pausedAt, paused.pausedAt)
  assert.equal(r2.plan!.members[SAM].acknowledged, null, 'no stale confirmation recorded while paused')
  assert.equal(r2.effects.length, 0)
  // a stale booking email arriving after the cancellation: ignored
  const r3 = reduce(paused, email(booking('19:00'), change('19:00'), now + 3000), now + 3000)
  assert.equal(r3.plan!.pausedAt, paused.pausedAt, 'email reactivation never reopens a cancelled dinner')
  assert.equal(r3.plan!.time, '19:30')
  assert.equal(r3.effects.length, 0)
  // owner plain yes / passive confirmation: nothing reestablishes without a definite time
  const r4 = reduce(paused, text(OWNER, 'yes', now + 4000), now + 4000)
  assert.equal(r4.plan!.pausedAt, paused.pausedAt, 'plain yes rebooks nothing')
  const r5 = reduce(paused, text(OWNER, 'sounds good', now + 5000), now + 5000)
  assert.equal(r5.plan!.pausedAt, paused.pausedAt, 'passive confirmation rebooks nothing')
})

test('a paused dinner with no time set reports honestly instead of pausing a phantom', () => {
  let plan = createPlan(OWNER, CHAT, T0, 'Europe/London', DOMAIN)
  const r = reduce(plan, text(OWNER, 'cancel the dinner', T0, { facts: cancelled() }), T0)
  assert.equal(r.plan!.pausedAt ?? null, null, 'nothing was on: nothing pauses')
  assert.equal(r.plan!.revision, 0, 'no phantom revision')
  assert.match(sends(r.effects)[0].text, /no dinner set to cancel/)
})

test('followup slides survive a cancellation; opt-ins and join code are preserved', () => {
  const { plan, now } = setup()
  const promised = reduce(plan, text(OWNER, 'I’ll send Jo the slides by five', now), now).plan!
  assert.ok(promised.followup, 'commitment recorded before the pause')
  const paused = reduce(promised, text(OWNER, 'dinner is cancelled', now + 1000, { facts: cancelled() }), now + 1000).plan!
  assert.ok(paused.followup, 'the private commitment is untouched by the pause')
  assert.equal(paused.code, promised.code)
  assert.ok(paused.members[SAM].optedIn && paused.members[JO].optedIn)
  // slides firing is not gated by the dinner pause
  const fireKey = `slides:${paused.followup!.id}`
  const nudgeAt = paused.followup!.nudgeAt!
  const fired = reduce(paused, job(fireKey, nudgeAt), nudgeAt)
  assert.ok(sends(fired.effects).some((s) => s.followupId === paused.followup!.id), 'slides still fire')
})

test('a malformed clock never confirms anything: bare yes to a broken draft or in a reply', () => {
  const { plan, now } = setup()
  const { plan: p2 } = proposeTo(plan, email(booking('18:30'), change('18:30'), now), now)
  // owner edits the draft into one with a broken clock — it names no time
  const code = pendingCode(p2)
  void code
  const edited = reduce(p2, text(OWNER, 'EDIT Dinner at 7:99, still good?', now + 5000), now + 5000).plan!
  const appr = edited.approvals.find((a) => a.state === 'pending')!
  assert.match(appr.draft, /7:99/)
  const approved = reduce(edited, text(OWNER, `YES ${appr.code}`, now + 6000), now + 6000).plan!
  // simulate the network accepting the correction
  const accepted = reduce(approved, receipt('accepted', SAM, appr.id, now + 7000), now + 7000).plan!
  assert.equal(accepted.members[SAM].sent, '18:30')
  // Sam's bare yes confirms nothing: the only correction he saw never named a valid time
  const r1 = reduce(accepted, text(SAM, 'yes', now + 8000), now + 8000)
  assert.equal(r1.plan!.members[SAM].acknowledged, null, 'a bare yes to a malformed-clock draft confirms nothing')
  // nor does a reply whose own clock is broken
  const r2 = reduce(accepted, text(SAM, 'yes, see you at 7:99', now + 8000), now + 8000)
  assert.equal(r2.plan!.members[SAM].acknowledged, null, '"yes ... 7:99" never falls back to the plan time')
  // a clean confirmation still works
  const r3 = reduce(accepted, text(SAM, 'yes 18:30 works for me', now + 8000), now + 8000)
  assert.equal(r3.plan!.members[SAM].acknowledged, '18:30')
})
