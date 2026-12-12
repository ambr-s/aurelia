import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DateTime } from 'luxon'
import { openStore, type Job, type Store } from '../server/store.ts'
import { processJob, MIRROR_SUMMARIES, type IO, type PlanState } from '../server/worker.ts'
import { localExtract } from '../server/extract.ts'
import type { Extraction, Turn } from '../shared/contract.ts'
import type { LinqInput } from '../server/adapters.ts'

// ---------- fixtures ----------

const OWNER = '+447000000001'
const SAM = '+447000000002'
const JO = '+447000000003'
const DOMAIN = 'in.aurelia.example'

// Simulated clock pinned at 10:00 London today (morning, outside quiet
// hours). Document expiry uses real Date.now(), simulated times only order events.
const T0 = DateTime.now().setZone('Europe/London').set({ hour: 10, minute: 0, second: 0, millisecond: 0 }).toMillis()
const HOUR = 3_600_000

let nextEventId = 0
const evId = () => `ev_${++nextEventId}`

const linq = (from: string, body: string, at: number): LinqInput => ({
  id: evId(), at, kind: 'text', chatId: `chat-${from}`, from, text: body, messageId: `m_${nextEventId}`,
})

type Sent = { chatId: string; text: string; key: string }

type Harness = {
  store: Store
  io: IO
  sent: Sent[]
  /** declare what the next extractions return */
  setRead: (r: Extraction | null) => void
  enqueue: (kind: string, payload: unknown, runAt: number) => Promise<void>
  pump: (at: number) => Promise<void>
  count: (key: string) => Promise<number>
  mirror: () => Promise<Turn[]>
  planState: () => Promise<PlanState | null>
  done: () => Promise<void>
}

const harness = async (): Promise<Harness> => {
  const store = await openStore('memory://')
  const sent: Sent[] = []
  let readResult: Extraction | null = null
  const io: IO = {
    async send(chatId, text, key) {
      sent.push({ chatId, text, key })
      return `vendor-${key.slice(0, 12)}`
    },
    async read() {
      if (!readResult) throw new Error('read not stubbed')
      return readResult
    },
    timezone: 'Europe/London',
    domain: DOMAIN,
  }
  const h: Harness = {
    store,
    io,
    sent,
    setRead: (r) => {
      readResult = r
    },
    async enqueue(kind, payload, runAt) {
      await store.transaction(async (tx) => {
        await tx.enqueue({ id: evId(), kind, payload, runAt })
      })
    },
    async pump(at) {
      for (let i = 0; i < 200; i++) {
        const job = await store.claim(at)
        if (!job) return
        try {
          await processJob(store, job, io, at)
          await store.finish(job.id)
        } catch {
          await store.retry(job.id, at) // immediate re-claim, bounded by the loop
        }
      }
      throw new Error('pump did not drain')
    },
    async count(key) {
      return store.transaction(async (tx) => tx.count(key))
    },
    async mirror() {
      return (await store.transaction(async (tx) => tx.get<Turn[]>('mirror'))) ?? []
    },
    async planState() {
      return store.transaction(async (tx) => {
        const contact = await tx.get<{ planId: string }>(`contact:${createHash('sha256').update(OWNER).digest('hex')}`)
        if (!contact) return null
        return tx.get<PlanState>(`plan:${contact.planId}`)
      })
    },
    done: () => store.close(),
  }
  return h
}

const ownerSends = (h: Harness) => h.sent.filter((s) => s.chatId === `chat-${OWNER}`).map((s) => s.text)

/** Full setup: owner START + plan, Sam and Jo joined. Returns the join code. */
const setup = async (h: Harness): Promise<string> => {
  await h.enqueue('linq', linq(OWNER, 'START', T0), T0)
  await h.pump(T0)
  // creation is backed by structured extraction facts — never scanTime alone
  h.setRead({ kind: 'change', time: '19:30', quote: '19:30' })
  await h.enqueue('linq', linq(OWNER, 'Dinner at Olive at 19:30', T0 + 1000), T0 + 1000)
  await h.pump(T0 + 1000)
  h.setRead(null)
  const code = /JOIN ([A-Z2-9]{8})/.exec(ownerSends(h)[0])![1]
  await h.enqueue('linq', linq(SAM, `JOIN ${code} Sam`, T0 + 2000), T0 + 2000)
  await h.pump(T0 + 2000)
  await h.enqueue('linq', linq(JO, `JOIN ${code} Jo`, T0 + 3000), T0 + 3000)
  await h.pump(T0 + 3000)
  return code
}

/** Move dinner to 18:30 via Jo, fire the nudge, return the YES code. */
const propose = async (h: Harness, at: number): Promise<string> => {
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.enqueue('linq', linq(JO, "I've moved dinner to 18:30", at), at)
  await h.pump(at)
  await h.pump(at + 5000) // coalescing delay elapsed: nudge fires
  h.setRead(null)
  const proposal = ownerSends(h).find((t) => t.includes('Reply YES'))
  assert.ok(proposal, 'owner gets the proactive proposal')
  return /Reply YES ([A-Z2-9]{4})/.exec(proposal)![1]
}

// ---------- tests ----------

test('a private commitment survives dinner revisions, prompts once and only drafts for its owner', async t => {
  const h = await harness()
  t.after(h.done)
  await setup(h)
  const at = T0 + 6 * HOUR + 50 * 60_000
  const promise = 'I’ll send Jo the slides by five'
  const text = async (from: string, body: string, time: number) => {
    await h.enqueue('linq', linq(from, body, time), time)
    await h.pump(time)
  }
  await text(JO, promise, T0 + 4000)
  assert.equal((await h.planState())!.plan.followup, undefined)
  await text(OWNER, promise, T0 + 5000)
  h.setRead({ kind: 'change', time: '20:30', quote: '20:30' })
  await text(OWNER, 'Dinner moved to 20:30', T0 + 6000)
  await h.pump(at - 1)
  assert.ok(!ownerSends(h).some(s => s.includes('DRAFT SLIDES')))
  const first = h.sent.length
  await h.pump(at)
  await h.pump(at + 1000)
  assert.equal(ownerSends(h).filter(s => s.includes('DRAFT SLIDES')).length, 1)
  assert.equal(await h.count('live.completed'), 1)
  await text(JO, 'DRAFT SLIDES', at + 2000)
  await text(OWNER, 'DRAFT SLIDES', at + 3000)
  assert.deepEqual(h.sent.slice(first).map(s => s.chatId), [`chat-${OWNER}`, `chat-${OWNER}`])
  assert.match(ownerSends(h).at(-1)!, /draft you can copy/)
  assert.equal((await h.planState())!.plan.time, '20:30')
  assert.doesNotMatch(JSON.stringify(await h.mirror()), /\bJo\b|slides/i)
})

test('fulfilment cancels a future nudge and revokes a leased one before dispatch', async t => {
  const h = await harness()
  t.after(h.done)
  const text = async (body: string, time: number) => {
    await h.enqueue('linq', linq(OWNER, body, time), time)
    await h.pump(time)
  }
  const at = T0 + 6 * HOUR + 50 * 60_000
  const promise = "I'll send Jo the slides by 17:00"
  await text('START', T0)
  await text(promise, T0 + 1000)
  await text('Slides sent', T0 + 2000)
  assert.deepEqual((await h.planState())!.tasks, {})
  await text(promise, T0 + 3000)
  const task = await h.store.claim(at)
  assert.equal(task?.kind, 'task')
  await processJob(h.store, task!, h.io, at)
  await h.store.finish(task!.id)
  const held = await h.store.claim(at)
  assert.equal(held?.kind, 'out')
  await text('I sent Jo the slides', at + 1000)
  await processJob(h.store, held!, h.io, at + 2000)
  await h.store.finish(held!.id)
  assert.equal((await h.planState())!.plan.followup, undefined)
  assert.ok(!ownerSends(h).some(s => s.includes('DRAFT SLIDES')))
  assert.equal(await h.count('live.completed'), 0)
})

test('owner creates a plan, members join via code with strong binding', async () => {
  const h = await harness()
  const code = await setup(h)
  assert.match(code, /^[A-Z2-9]{8}$/)
  assert.match(h.sent.filter((s) => s.chatId === `chat-${SAM}`)[0].text, /You're in\. Dinner's at Olive at 19:30/)
  assert.match(ownerSends(h).at(-1)!, /joined and is opted in/)
  const state = await h.planState()
  assert.equal(state!.plan.time, '19:30')
  assert.equal(state!.plan.revision, 1)

  // wrong chat for a known phone is dropped silently (identity binding)
  const before = h.sent.length
  const wrong = linq(OWNER, 'Dinner at Olive at 20:00', T0 + 4000)
  wrong.chatId = 'chat-intruder'
  await h.enqueue('linq', wrong, T0 + 4000)
  await h.pump(T0 + 4000)
  assert.equal(h.sent.length, before)
  assert.equal((await h.planState())!.plan.time, '19:30')
  await h.done()
})

test('a natural first dinner text processes the actual request exactly once', async t => {
  const h = await harness()
  t.after(h.done)
  h.setRead({ kind: 'change', time: '19:30', quote: '19:30' })
  const first = linq(OWNER, 'Dinner at Olive at 19:30', T0)
  await h.enqueue('linq', first, T0)
  await h.enqueue('linq', first, T0)
  await h.pump(T0)
  assert.equal(ownerSends(h).length, 1)
  assert.match(ownerSends(h)[0], /Olive at 19:30.*JOIN/)
  assert.doesNotMatch(ownerSends(h)[0], /START/)
  assert.equal((await h.planState())!.plan.revision, 1)
})

test('a first-text reminder survives a dinner change, fires privately and only once', async t => {
  const h = await harness()
  t.after(h.done)
  const request = linq(OWNER, 'Hey aurelia — remind me to check the oven in 10 minutes', T0)
  await h.enqueue('linq', request, T0)
  await h.pump(T0)
  assert.match(ownerSends(h)[0], /10:10.*check the oven/)
  assert.equal((await h.planState())!.plan.time, '')
  await h.enqueue('linq', request, T0 + 500)
  h.setRead({ kind: 'change', time: '19:30', quote: '19:30' })
  await h.enqueue('linq', linq(OWNER, 'Dinner at Olive at 19:30', T0 + 1000), T0 + 1000)
  await h.pump(T0 + 1000)
  const code = (await h.planState())!.plan.code
  await h.enqueue('linq', linq(SAM, `JOIN ${code} Sam`, T0 + 2000), T0 + 2000)
  await h.pump(T0 + 599_999)
  assert.equal(await h.count('live.completed'), 0)
  await h.pump(T0 + 600_000)
  await h.pump(T0 + 601_000)
  assert.equal(await h.count('live.completed'), 1)
  assert.deepEqual(h.sent.filter(s => /oven/.test(s.text)).map(s => s.chatId), [`chat-${OWNER}`, `chat-${OWNER}`])
  assert.equal(ownerSends(h).at(-1), 'Reminder: check the oven')
  assert.doesNotMatch(JSON.stringify(await h.mirror()), /oven/)
})

test('a follow-up resolves a time; list and done work without a dinner or a special keyword', async t => {
  const h = await harness()
  t.after(h.done)
  const say = async (text: string, delta: number) => {
    await h.enqueue('linq', linq(OWNER, text, T0 + delta), T0 + delta)
    await h.pump(T0 + delta)
    return ownerSends(h).at(-1)!
  }
  assert.match(await say('Hey aurelia, remind me to call Molly', 0), /when/i)
  assert.match(await say('in 10 minutes', 1000), /10:10.*call Molly/)
  assert.match(await say('show my reminders', 2000), /call Molly/)
  assert.match(await say('done', 3000), /won’t remind/)
  assert.match(await say('show my reminders', 4000), /no upcoming/)
  assert.match(await say('remind me to eat at 23:00', 5000), /quiet hours/)
  assert.deepEqual((await h.planState())!.tasks, {})
  await h.pump(T0 + 601_000)
  assert.equal(await h.count('live.completed'), 0)
})

test('private promises nudge ten minutes early; done, STOP and missed deadlines suppress pending sends', async t => {
  for (const action of ['send', 'done', 'STOP', 'late']) {
    const h = await harness()
    t.after(h.done)
    await h.enqueue('linq', linq(OWNER, 'I promised Kim the report by noon', T0), T0)
    await h.pump(T0)
    const due = T0 + 2 * HOUR
    const fire = due - 600_000
    assert.equal(await h.store.claim(fire - 1), null)
    await h.pump(fire - 1)
    const task = await h.store.claim(fire)
    assert.equal(task?.kind, 'task')
    await processJob(h.store, task!, h.io, fire)
    await h.store.finish(task!.id)
    const out = await h.store.claim(fire)
    assert.equal(out?.kind, 'out')
    if (action === 'done' || action === 'STOP') {
      await h.enqueue('linq', linq(OWNER, action, fire + 500), fire + 500)
      await h.pump(fire + 500)
    }
    await processJob(h.store, out!, h.io, action === 'late' ? due : fire + 1000)
    await h.store.finish(out!.id)
    assert.equal(await h.count('live.completed'), action === 'send' ? 1 : 0, action)
    if (action === 'send') assert.match(ownerSends(h).at(-1)!, /promised.*Kim the report.*12:00/)
    if (action === 'STOP') {
      await h.enqueue('linq', linq(OWNER, 'remind me to call back in 10 minutes', due), due)
      await h.pump(due)
      assert.equal(await h.planState(), null)
    }
  }
})

test('a configured conversational read gets owner context; approval and opt-out stay deterministic', async t => {
  const h = await harness()
  t.after(h.done)
  const contexts: string[][] = []
  h.io.think = async (_text, ctx) => {
    contexts.push(ctx.reminders)
    return contexts.length === 1 ? { kind: 'remind', title: 'feed the cat', at: ctx.now + HOUR } : { kind: 'list' }
  }
  for (const [i, text] of ['cat food later please', 'what have I got?', 'YES CODE', 'STOP'].entries()) {
    await h.enqueue('linq', linq(OWNER, text, T0 + i), T0 + i)
    await h.pump(T0 + i)
  }
  assert.deepEqual(contexts, [[], ['feed the cat']])
  assert.match(ownerSends(h)[1], /feed the cat/)
  assert.equal(await h.planState(), null)
})

test('completion and rescheduling revoke an already leased reminder before it can be sent', async t => {
  const due = T0 + 20 * 60_000
  for (const [request, reply, fire, offset] of [
    ['Remind me to call Mira in 20 minutes', 'Done with Mira', due, -200],
    ['Remind me to call Mira in 20 minutes', 'Done with Mira', due, 200],
    ['Remind me to call Mira in 20 minutes', 'Remind me to call Mira in 10 minutes', due, 200],
    ['I promised Jo the slides by five', 'I sent Jo the slides', T0 + 7 * HOUR - 600_000, 200],
    ["I'll send Jo the slides by five", 'Done', T0 + 7 * HOUR - 600_000, 200],
  ] as const) {
    const h = await harness()
    t.after(h.done)
    await h.enqueue('linq', linq(OWNER, request, T0), T0)
    await h.pump(T0)
    const task = await h.store.claim(fire)
    assert.equal(task?.kind, 'task', request)
    await processJob(h.store, task!, h.io, fire)
    await h.store.finish(task!.id)
    const held = await h.store.claim(fire)
    assert.equal(held?.kind, 'out')
    await h.enqueue('linq', linq(OWNER, reply, fire + offset), fire + 300)
    await h.pump(fire + 300)
    await processJob(h.store, held!, h.io, fire + 400)
    await h.store.finish(held!.id)
    assert.equal(await h.count('live.completed'), 0, reply)
    if (reply.startsWith('Remind')) {
      await h.pump(fire + 601_000)
      assert.equal(await h.count('live.completed'), 1)
      assert.equal(ownerSends(h).at(-1), 'Reminder: call Mira')
      assert.deepEqual((await h.planState())!.reminders, [])
    } else assert.match(ownerSends(h).at(-1)!, /won’t remind/)
  }
})

test('bare Done asks which commitment when slides and another reminder are both open', async t => {
  const h = await harness()
  t.after(h.done)
  for (const [i, text] of ["I'll send Jo the slides by five", 'Remind me to call Mira in 30 minutes', 'Done'].entries()) {
    await h.enqueue('linq', linq(OWNER, text, T0 + i), T0 + i)
    await h.pump(T0 + i)
  }
  assert.match(ownerSends(h).at(-1)!, /Which.*Mira.*slides/)
  assert.equal(Object.keys((await h.planState())!.tasks).length, 2)
})

test('an explicit owner link question stays private; no background navigation from guests or forwards', async t => {
  const h = await harness()
  t.after(h.done)
  const old = process.env.LUXOR_MODE
  process.env.LUXOR_MODE = 'simulated'
  t.after(() => { if (old == null) delete process.env.LUXOR_MODE; else process.env.LUXOR_MODE = old })
  const link = 'https://book.example/olive/17-00'
  const question = `What time does booking close?\n${link}`
  const request = linq(OWNER, question, T0)
  await h.enqueue('linq', request, T0)
  await h.pump(T0)
  assert.match(ownerSends(h)[0], /Simulated check.*17:00/)
  const code = (await h.planState())!.plan.code
  await h.enqueue('linq', linq(JO, `JOIN ${code} Jo`, T0 + 1), T0 + 1)
  await h.enqueue('linq', linq(JO, question, T0 + 2), T0 + 2)
  await h.enqueue('linq', linq(OWNER, `Fwd: ${question}`, T0 + 3), T0 + 3)
  await h.enqueue('linq', request, T0 + 4)
  await h.pump(T0 + 4)
  assert.equal(h.sent.filter(s => s.text.includes('Simulated check')).length, 1)
  // JOIN also notifies the owner. The two outbox jobs have the same run time.
  assert.equal(ownerSends(h).filter(text => text.includes('didn’t open')).length, 1)
  for (const [i, text] of ['This is the booking', 'Jo: Does it work?', 'Please don’t open this', 'Do not check this link'].entries()) {
    const at = T0 + 5 + i
    await h.enqueue('linq', linq(OWNER, `${text}\n${link}`, at), at)
    await h.pump(at)
    assert.match(ownerSends(h).at(-1)!, /didn’t open/)
  }
  assert.ok(h.sent.every(s => s.chatId === `chat-${OWNER}` || !/open|17:00/.test(s.text)))
  assert.doesNotMatch(JSON.stringify(await h.mirror()), /book.example|17:00/)
})

test('different Message-IDs cannot re-apply relative mail or roll back a newer time', async t => {
  const h = await harness()
  t.after(h.done)
  await setup(h)
  const alias = (await h.planState())!.plan.alias.split('@')[0]
  const reads: string[] = []
  h.io.read = async (text, ctx) => {
    reads.push(text)
    const time = /earlier/i.test(text) ? (ctx.time === '19:30' ? '18:30' : '17:30') : '20:00'
    return { kind: 'change', time, quote: text }
  }
  const mail = async (text: string, delta: number) => {
    await h.enqueue('email', { id: evId(), at: T0 + delta, alias, text }, T0 + delta)
    await h.pump(T0 + delta)
  }
  await mail('Your table is an hour earlier.', 4000)
  await mail('Fwd: YOUR TABLE\n is an hour earlier!', 4500)
  assert.equal((await h.planState())!.plan.time, '18:30')
  await mail('Your table moved to 20:00', 5000)
  await mail('Your table is an hour earlier.', 5500)
  assert.equal((await h.planState())!.plan.time, '20:00')
  assert.equal(reads.length, 2)
})

test('unknown JOIN code gets a helpful reply without leaking anything', async () => {
  const h = await harness()
  await setup(h)
  await h.enqueue('linq', linq('+447999999998', 'JOIN ZZZZZZZZ Sam', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  const reply = h.sent.filter((s) => s.chatId === 'chat-+447999999998').at(-1)!
  assert.match(reply.text, /don't know that code/)
  assert.ok(!reply.text.includes('Olive'), 'no plan details leak')
  assert.ok(!reply.text.includes('19:30'), 'no plan time leaks')
  await h.done()
})

test('full proposal -> YES <code> -> approved send -> accepted receipt marks sent', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000)
  const proposal = ownerSends(h).find((t) => t.includes('Reply YES'))!
  assert.match(proposal, /Shall I text Sam/)

  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 10 * 1000), T0 + 10 * 1000)
  await h.pump(T0 + 10 * 1000)

  const toSam = h.sent.filter((s) => s.chatId === `chat-${SAM}`).at(-1)!
  assert.match(toSam.text, /Hey Sam, dinner's at 18:30 now\. Still at Olive\./)
  assert.match(toSam.key, /^act:[0-9a-f]{48}$/)
  assert.equal(await h.count('live.completed'), 1, 'approved recipient send counted once accepted')

  const state = await h.planState()
  assert.equal(state!.plan.time, '18:30')
  assert.equal(state!.plan.members[SAM].sent, '18:30', 'sent marked only via the accepted receipt')
  assert.ok((await h.mirror()).some((t) => t.summary === 'Correction sent'))
  await h.done()
})

test('scheduled check-in fires at the right time and counts as dispatch', async () => {
  const h = await harness()
  await setup(h)
  const checkinAt = DateTime.fromMillis(T0).setZone('Europe/London').set({ hour: 17, minute: 30 }).toMillis() // 19:30 - 2h
  assert.equal(await h.count('live.completed'), 0)
  await h.pump(T0 + 2 * HOUR) // noon: the check-in must not fire early
  assert.ok(!ownerSends(h).some((t) => t.startsWith('Still on for')), 'no early check-in')
  await h.pump(checkinAt)
  assert.ok(ownerSends(h).some((t) => t.startsWith('Still on for 19:30 at Olive')), 'check-in dispatched')
  assert.equal(await h.count('live.completed'), 1, 'actual check-in dispatch counted')
  assert.ok((await h.mirror()).some((t) => t.summary === 'Check-in sent'))
  await h.done()
})

test('STOP gates outbound: stopped member is never proposed or sent; re-JOIN clears', async () => {
  const h = await harness()
  const code = await setup(h)
  await h.enqueue('linq', linq(SAM, 'STOP', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  assert.ok(ownerSends(h).some((t) => t.includes('opted out')))

  // Jo moves dinner: nobody else needs telling (Sam is stopped, Jo is the
  // changer) so the owner gets the owner-only reminder proposal instead
  const yesCode = await propose(h, T0 + 5000)
  const proposal = ownerSends(h).find((t) => t.includes('Reply YES'))!
  assert.match(proposal, /Jo moved dinner to 18:30\. Shall I remind you/)
  assert.ok(!proposal.includes('Shall I text'), 'no correction proposed while the only guest needing it is stopped')
  // a stray text does not clear the stop; an explicit newer JOIN does.
  // (ordering: these events must precede the big time jump to the reminder)
  h.setRead({ kind: 'unrelated', time: null, quote: '' })
  await h.enqueue('linq', linq(SAM, 'hello?', T0 + 11 * 1000), T0 + 11 * 1000)
  await h.pump(T0 + 11 * 1000)
  assert.equal((await h.planState())!.plan.members[SAM].optedIn, false, 'stray text never re-joins')
  h.setRead(null)
  await h.enqueue('linq', linq(SAM, `JOIN ${code} Sam`, T0 + 12 * 1000), T0 + 12 * 1000)
  await h.pump(T0 + 12 * 1000)
  assert.equal((await h.planState())!.plan.members[SAM].optedIn, true, 'explicit JOIN re-joins')

  await h.enqueue('linq', linq(OWNER, `YES ${yesCode}`, T0 + 13 * 1000), T0 + 13 * 1000)
  await h.pump(T0 + 13 * 1000)
  assert.ok(ownerSends(h).some((t) => t.includes("Set — I'll remind you")), 'reminder armed')
  // the armed reminder fires at 17:30 (one hour before 18:30)
  const reminderAt = DateTime.fromMillis(T0).setZone('Europe/London').set({ hour: 17, minute: 30 }).toMillis()
  await h.pump(reminderAt)
  assert.ok(ownerSends(h).some((t) => t.startsWith("Reminder — dinner's at 18:30")), 'reminder dispatched')
  // every 18:30 text Sam ever got came from his explicit re-join, never while stopped
  const stoppedWindow = h.sent
    .filter((s) => s.chatId === `chat-${SAM}`)
    .map((s) => s.text)
    .filter((t) => t.includes('18:30'))
  assert.ok(stoppedWindow.every((t) => t.startsWith("You're in.")), 'nothing pushed to a stopped contact')
  await h.done()
})

test('inbound processing is deduped by job.id; re-enqueue is a no-op', async () => {
  const h = await harness()
  const event = linq(OWNER, 'START', T0)
  const jobId = evId()
  await h.store.transaction(async (tx) => {
    assert.equal(await tx.enqueue({ id: jobId, kind: 'linq', payload: event, runAt: T0 }), true)
    assert.equal(await tx.enqueue({ id: jobId, kind: 'linq', payload: event, runAt: T0 }), false)
  })
  await h.pump(T0)
  const afterFirst = h.sent.length
  assert.ok(afterFirst > 0)
  // tombstone still dedups the same job id after finishing
  await h.store.transaction(async (tx) => {
    assert.equal(await tx.enqueue({ id: jobId, kind: 'linq', payload: event, runAt: T0 }), false)
  })
  await h.pump(T0)
  assert.equal(h.sent.length, afterFirst, 'no duplicate processing or duplicate welcome')
  await h.done()
})

test('outbox retries keep one idempotency key; terminal failure informs the owner', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000)

  // approve, driving jobs manually; the member-bound correction send always fails
  const failSend: IO['send'] = async (chatId, text, key) => {
    h.sent.push({ chatId, text, key })
    if (chatId === `chat-${SAM}`) throw new Error('linq: send failed (HTTP 500)')
    return 'vendor-ok'
  }
  h.io.send = failSend
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 10 * 1000), T0 + 10 * 1000)

  let corrJob: Job | null = null
  const keys: string[] = []
  for (let i = 0; i < 30; i++) {
    const t = T0 + 11 * 1000 + i * 31_000 // advance past the 30s lease each round
    const job = await h.store.claim(t)
    if (!job) break
    const isCorr = job.kind === 'out' && (job.payload as { chatId: string }).chatId === `chat-${SAM}`
    try {
      await processJob(h.store, job, h.io, t)
      if (isCorr) {
        assert.equal(job.attempts, 4, 'terminal attempt does not throw')
        corrJob = job
        await h.store.finish(job.id)
      } else await h.store.finish(job.id)
    } catch {
      if (isCorr) keys.push(h.sent.at(-1)!.key)
      await h.store.retry(job.id, t)
    }
  }
  assert.ok(corrJob, 'correction out job reached its 4th attempt')
  assert.equal(keys.length, 3, 'attempts 1-3 threw for retry')
  assert.equal(new Set(keys).size, 1, 'same deterministic idempotency key across retries')

  // terminal failure folded back into the plan: owner informed, state updated
  assert.ok(ownerSends(h).some((t) => t.includes('failed') && t.includes("couldn't send")))
  const state = await h.planState()
  assert.equal(state!.plan.members[SAM].failed, '18:30')
  assert.equal(state!.plan.members[SAM].sent, null, 'never marked sent without acceptance')
  assert.equal(await h.count('live.completed'), 0, 'failed sends are never counted')
  await h.done()
})

test('late events are ignored; a redelivered email is silence', async () => {
  const h = await harness()
  await setup(h)
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  const alias = (await h.planState())!.plan.alias.split('@')[0]
  const mail = { id: '<m1@olive>', at: T0 + 4000, alias, text: 'We have moved your table at Olive to 18:30.' }
  await h.enqueue('email', mail, T0 + 4000)
  await h.pump(T0 + 4000)
  await h.pump(T0 + 9000)
  const proposals1 = ownerSends(h).filter((t) => t.includes('Reply YES')).length
  assert.equal(proposals1, 1, 'email-driven change proposes a correction')

  // same message-id re-delivered as a NEW job: dedup makes it silence
  await h.enqueue('email', mail, T0 + 5000)
  await h.pump(T0 + 5000)
  await h.pump(T0 + 10000)
  assert.equal(ownerSends(h).filter((t) => t.includes('Reply YES')).length, 1, 'redelivered email produces silence')
  assert.equal((await h.planState())!.plan.revision, 2)

  // a stale event older than the newest processed one is ignored entirely
  await h.enqueue('email', { ...mail, id: '<m0@olive>', at: T0 + 1000 }, T0 + 6000)
  await h.pump(T0 + 6000)
  assert.equal((await h.planState())!.plan.revision, 2, 'no rollback from a late event')
  await h.done()
})

test('receipts bind to the persisted vendor message; unrelated receipts are skipped', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000)
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 10 * 1000), T0 + 10 * 1000)
  await h.pump(T0 + 10 * 1000)
  const toSam = h.sent.filter((s) => s.chatId === `chat-${SAM}`).at(-1)!
  const vendorId = `vendor-${toSam.key.slice(0, 12)}` // what the stub returned

  const receipt = (messageId: string, chatId: string, at: number): LinqInput => ({
    id: evId(), at, kind: 'delivered', chatId, from: '', text: '', messageId,
  })
  const ownerCount = () => ownerSends(h).length

  // a receipt for an unknown vendor message id is skipped
  await h.enqueue('linq', receipt('vendor-bogus', `chat-${SAM}`, T0 + 11 * 1000), T0 + 11 * 1000)
  await h.pump(T0 + 11 * 1000)
  assert.equal((await h.planState())!.plan.members[SAM].delivered, null)
  assert.equal(ownerCount(), ownerSends(h).length, 'no owner notification from a bogus receipt')

  // the right message id in the WRONG chat is skipped (chat is verified too)
  await h.enqueue('linq', receipt(vendorId, `chat-${JO}`, T0 + 12 * 1000), T0 + 12 * 1000)
  await h.pump(T0 + 12 * 1000)
  assert.equal((await h.planState())!.plan.members[SAM].delivered, null)
  assert.equal((await h.planState())!.plan.members[JO].delivered, null, 'unrelated delivery in a chat never matches')

  // the exact vendor id + chat passes approvalId through and marks delivered
  await h.enqueue('linq', receipt(vendorId, `chat-${SAM}`, T0 + 13 * 1000), T0 + 13 * 1000)
  await h.pump(T0 + 13 * 1000)
  assert.equal((await h.planState())!.plan.members[SAM].delivered, '18:30')
  assert.ok(ownerSends(h).some((t) => t.startsWith('Delivered to Sam')))
  assert.ok((await h.mirror()).some((t) => t.summary === 'Correction delivered'))
  await h.done()
})

test('outbound keys are unique per triggering action: repeated START and re-enrol both deliver', async () => {
  const h = await harness()
  await h.enqueue('linq', linq(OWNER, 'START', T0), T0)
  await h.pump(T0)
  const first = h.sent.filter((s) => s.chatId === `chat-${OWNER}`).at(-1)!
  // a repeated START is a distinct user command: same text, but it must send
  await h.enqueue('linq', linq(OWNER, 'START', T0 + 500), T0 + 500)
  await h.pump(T0 + 500)
  const second = h.sent.filter((s) => s.chatId === `chat-${OWNER}`).at(-1)!
  assert.notEqual(first.key, second.key, 'identical welcome text on a later command is never suppressed')

  const code = await setup(h)
  await h.enqueue('linq', linq(SAM, 'STOP', T0 + 5000), T0 + 5000)
  await h.pump(T0 + 5000)
  await h.enqueue('linq', linq(SAM, `JOIN ${code} Sam`, T0 + 6000), T0 + 6000)
  await h.pump(T0 + 6000)
  assert.equal((await h.planState())!.plan.members[SAM].optedIn, true, 're-enrolled after opt-out')
  const welcomes = h.sent.filter((s) => s.chatId === `chat-${SAM}` && s.text.startsWith("You're in."))
  assert.equal(welcomes.length, 2, 'the re-enrolled guest gets the welcome again')
  assert.notEqual(welcomes[0].key, welcomes[1].key)
  await h.done()
})

test('STOP and acknowledgements are never ignored behind newer events; stale changes still drop', async () => {
  const h = await harness()
  await setup(h)
  // Sam acknowledges the current time ahead of any change
  await h.enqueue('linq', linq(SAM, 'yes see you at 19:30', T0 + 3100), T0 + 3100)
  await h.pump(T0 + 3100)
  assert.equal((await h.planState())!.plan.members[SAM].acknowledged, '19:30')

  // Jo moves dinner; a nudge job fires AFTER these events and must not move
  // the watermark backwards/forwards such that commands are lost
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.enqueue('linq', linq(JO, 'dinner moved to 18:30', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  h.setRead(null)

  // Sam's STOP predates Jo's change (and the later nudge firing) but must still apply
  await h.enqueue('linq', linq(SAM, 'STOP', T0 + 3500), T0 + 5000)
  await h.pump(T0 + 5000)
  assert.equal((await h.planState())!.plan.members[SAM].optedIn, false, 'STOP is never ignored')
  assert.ok(ownerSends(h).some((t) => t.includes('opted out')))

  // a stale facts-carrying change (older than the watermark) is still dropped
  h.setRead({ kind: 'change', time: '20:00', quote: '20:00' })
  await h.enqueue('linq', linq(OWNER, 'Dinner at Olive at 20:00', T0 + 2500), T0 + 6000)
  await h.pump(T0 + 6000)
  h.setRead(null)
  assert.equal((await h.planState())!.plan.time, '18:30', 'late plan change rolled nothing back')

  // a fresher owner change after the dropped stale one still processes
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(OWNER, 'Actually 19:00', T0 + 7000), T0 + 7000)
  await h.pump(T0 + 7000)
  h.setRead(null)
  assert.equal((await h.planState())!.plan.time, '19:00')
  // the nudge for r2 fired along the way; it must not have blocked anything
  await h.pump(T0 + 9000)
  await h.done()
})

test('a superseded task job id is silenced even when still claimable', async () => {
  const h = await harness()
  await setup(h)
  const state = await h.planState()
  assert.ok(Object.keys(state!.tasks).length > 0)
  // a forged/leftover job with a valid key but an id the mapping never held
  const key = Object.keys(state!.tasks)[0]
  await h.enqueue('task', { planId: state!.plan.id, key }, T0 + 4000)
  await h.pump(T0 + 4000)
  const nudgeNoise = ownerSends(h).filter((t) => t.includes('Reply YES') || t.startsWith('Still on for'))
  assert.equal(nudgeNoise.length, 0, 'foreign task id produced silence')
  // the real active job is untouched and still fires exactly once
  await h.pump(DateTime.fromMillis(T0).setZone('Europe/London').set({ hour: 17, minute: 30 }).toMillis())
  assert.equal(ownerSends(h).filter((t) => t.startsWith('Still on for')).length, 1)
  await h.done()
})

test('terminal inference failure still processes the message and gives exactly one safe retry hint', async () => {
  const h = await harness()
  await setup(h)
  const original = h.io.read
  h.io.read = async () => {
    throw new Error('extract: model unavailable')
  }
  await h.enqueue('linq', linq(JO, 'moved dinner to half six', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000) // retries 1-3 throw, attempt 4 degrades to a safe uncertain state
  // exactly one owner hint: safe wording (never model/error text), stating
  // clearly that nothing changed
  const hints = ownerSends(h).filter((t) => t.includes("couldn't tell whether Jo meant to change the plan") && t.includes('The time is still 19:30'))
  assert.equal(hints.length, 1, 'one safe retry hint, not silence and not doubled')
  for (const t of ownerSends(h)) {
    assert.ok(!t.includes('model unavailable'), 'no internal/model error text ever reaches the owner')
  }
  // the message itself was not dropped: no silent loss of an unprocessed change
  assert.equal((await h.planState())!.plan.time, '19:30', 'no invented time from a failed read')
  h.io.read = original
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.enqueue('linq', linq(JO, 'dinner is at 18:30 now', T0 + 5000), T0 + 5000)
  await h.pump(T0 + 5000)
  assert.equal((await h.planState())!.plan.time, '18:30', 'a repeated human change applies normally')
  h.setRead(null)
  await h.done()
})

test('a repeated inbound event never reaches extraction again', async () => {
  const h = await harness()
  await setup(h)
  let reads = 0
  const inner = h.io.read
  h.io.read = async (text, ctx) => {
    reads++
    return inner(text, ctx)
  }
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  const event = linq(JO, 'dinner moved to 18:30', T0 + 4000)
  await h.enqueue('linq', event, T0 + 4000)
  await h.pump(T0 + 4000)
  assert.equal(reads, 1)
  // provider redelivers the exact same event as a brand-new job
  await h.enqueue('linq', event, T0 + 5000)
  await h.pump(T0 + 5000)
  assert.equal(reads, 1, 'repeats are rejected before any network call')
  assert.equal((await h.planState())!.plan.revision, 2, 'processed exactly once')
  await h.done()
})

test('a stale START never clears the STOP marker but a fresh exact START does', async () => {
  const h = await harness()
  await h.enqueue('linq', linq(OWNER, 'START', T0), T0)
  await h.pump(T0)
  assert.ok(ownerSends(h).length > 0, 'first welcome delivered')
  const welcomed = h.sent.length

  // owner deletes everything, then a START recorded BEFORE the stop arrives late
  await h.enqueue('linq', linq(OWNER, 'STOP', T0 + 1000), T0 + 1000)
  await h.pump(T0 + 1000)
  await h.enqueue('linq', linq(OWNER, 'START', T0 + 500), T0 + 2000) // at < marker: stale re-enrolment
  await h.pump(T0 + 2000)
  await h.pump(T0 + 3000) // let any welcome out-job dispatch
  assert.equal(h.sent.length, welcomed, 'a stale START must not revive a deleted plan')
  assert.equal(await h.planState(), null)

  // a fresh, exact START strictly after the marker is a valid re-enrolment
  await h.enqueue('linq', linq(OWNER, 'START', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  await h.pump(T0 + 5000)
  assert.ok(h.sent.length > welcomed, 'fresh START clears the marker and the welcome is delivered')
  const before = h.sent.length
  h.setRead({ kind: 'change', time: '19:30', quote: '19:30' })
  await h.enqueue('linq', linq(OWNER, 'Dinner at Olive at 19:30', T0 + 800), T0 + 6000)
  await h.enqueue('linq', linq(OWNER, 'remind me to call Mira in 20 minutes', T0 + 2500), T0 + 6001)
  await h.pump(T0 + 6001)
  assert.equal((await h.planState())!.plan.time, '')
  assert.deepEqual((await h.planState())!.tasks, {})
  assert.equal(h.sent.length, before, 'late arrivals from before consent was restored are ignored')
  await h.done()
})

test('an invalid JOIN never clears the STOP marker; a matching JOIN with active membership does', async () => {
  const h = await harness()
  const code = await setup(h)
  await h.enqueue('linq', linq(SAM, 'STOP', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  assert.equal((await h.planState())!.plan.members[SAM].optedIn, false)

  // invalid JOIN (no such code): routed as help, not a re-enrolment — the
  // marker must survive, so even the helpful reply is STOP-gated at dispatch
  await h.enqueue('linq', linq(SAM, 'JOIN ZZZZZZZZ Sam', T0 + 5000), T0 + 5000)
  await h.pump(T0 + 5000)
  assert.ok(
    !h.sent.some((s) => s.chatId === `chat-${SAM}` && /don't know that code/.test(s.text)),
    'invalid JOIN cleared nothing: even the help reply stays gated',
  )
  assert.equal((await h.planState())!.plan.members[SAM].optedIn, false, 'invalid JOIN never enrols')

  // valid JOIN matching the plan code re-enrols and clears the marker
  await h.enqueue('linq', linq(SAM, `JOIN ${code} Sam`, T0 + 6000), T0 + 6000)
  await h.pump(T0 + 6000)
  assert.equal((await h.planState())!.plan.members[SAM].optedIn, true)
  assert.ok(
    h.sent.some((s) => s.chatId === `chat-${SAM}` && s.text.startsWith("You're in.")),
    'valid re-enrolment delivers the welcome again',
  )
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.enqueue('linq', linq(SAM, 'Dinner moved to 18:30', T0 + 3900), T0 + 7000)
  await h.pump(T0 + 7000)
  assert.equal((await h.planState())!.plan.time, '19:30', 'rejoining does not restore old messages')
  await h.done()
})

test('a STOPped guest is dropped from the contact index and can never shadow a newer plan', async () => {
  const h = await harness()
  await setup(h)
  const contactFor = (phone: string) =>
    h.store.transaction(async (tx) =>
      tx.get<{ planId: string }>(`contact:${createHash('sha256').update(phone).digest('hex')}`),
    )
  assert.ok(await contactFor(SAM), 'indexed while active')

  // a job routed to plan 1 while Sam is indexed there, then parked inside
  // extraction — the dangerous interleave starts here
  h.setRead({ kind: 'unrelated', time: null, quote: '' })
  await h.enqueue('linq', linq(SAM, 'hmm what time was it again?', T0 + 3500), T0 + 3500)
  const staleJob = await h.store.claim(T0 + 3500)
  assert.ok(staleJob)
  let releaseRead!: () => void
  const readGate = new Promise<void>((r) => {
    releaseRead = r
  })
  const innerRead = h.io.read
  h.io.read = async (text, ctx) => {
    if (text.includes('what time was it')) await readGate
    return innerRead(text, ctx)
  }
  const staleRun = processJob(h.store, staleJob, h.io, T0 + 3500)
  await Promise.resolve() // let routing complete and extraction park

  // while it's parked: Sam stops plan 1
  await h.enqueue('linq', linq(SAM, 'STOP', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  assert.equal(await contactFor(SAM), null, 'STOP removes the guest from the routing index')

  // a stray message from the stopped guest routes as a stranger (help), and
  // even that reply is blocked by the STOP gate — never re-engaged
  const before = h.sent.length
  await h.enqueue('linq', linq(SAM, 'hello?', T0 + 5000), T0 + 5000)
  await h.pump(T0 + 5000)
  assert.equal(h.sent.length, before, 'no reply of any kind reaches the stopped guest')
  assert.equal((await h.planState())!.plan.members[SAM].optedIn, false, 'stray text never rejoins')

  // while it's parked: Sam enrols into a NEWER plan owned by someone else
  const OWNER2 = '+447000000009'
  await h.enqueue('linq', linq(OWNER2, 'START', T0 + 5000), T0 + 5000)
  await h.pump(T0 + 5000)
  h.setRead({ kind: 'change', time: '12:30', quote: '12:30' })
  await h.enqueue('linq', linq(OWNER2, 'Lunch at Rita at 12:30', T0 + 5100), T0 + 5100)
  await h.pump(T0 + 5100)
  h.setRead({ kind: 'unrelated', time: null, quote: '' }) // the parked read resolves as unrelated
  const owner2plan = await h.store.transaction(async (tx) => {
    const c = await tx.get<{ planId: string }>(`contact:${createHash('sha256').update(OWNER2).digest('hex')}`)
    return c ? tx.get<PlanState>(`plan:${c.planId}`) : null
  })
  const code2 = /JOIN ([A-Z2-9]{8})/.exec(h.sent.filter((s) => s.chatId === `chat-${OWNER2}`).map((s) => s.text).join('\n'))![1]
  await h.enqueue('linq', linq(SAM, `JOIN ${code2} Sam`, T0 + 6000), T0 + 6000)
  await h.pump(T0 + 6000)
  assert.equal((await contactFor(SAM))!.planId, owner2plan!.plan.id, 'indexed to the newer plan')

  // release the parked job: its apply must not steal or clear that routing
  releaseRead()
  await staleRun
  await h.store.finish(staleJob.id)
  h.io.read = innerRead
  h.setRead(null)
  assert.equal((await contactFor(SAM))!.planId, owner2plan!.plan.id, 'late old-plan event never steals the index')
  await h.done()
})

test('the same RFC Message-ID dedups per plan, not across plans (email dedup namespacing)', async () => {
  const h = await harness()
  await setup(h)
  const alias1 = (await h.planState())!.plan.alias.split('@')[0]

  const OWNER2 = '+447000000009'
  await h.enqueue('linq', linq(OWNER2, 'START', T0 + 3100), T0 + 3100)
  await h.pump(T0 + 3100)
  h.setRead({ kind: 'change', time: '12:30', quote: '12:30' })
  await h.enqueue('linq', linq(OWNER2, 'Lunch at Rita at 12:30', T0 + 3200), T0 + 3200)
  await h.pump(T0 + 3200)
  h.setRead(null)
  const plan2 = await h.store.transaction(async (tx) => {
    const c = await tx.get<{ planId: string }>(`contact:${createHash('sha256').update(OWNER2).digest('hex')}`)
    return c ? tx.get<PlanState>(`plan:${c.planId}`) : null
  })
  const alias2 = plan2!.plan.alias.split('@')[0]
  assert.notEqual(alias1, alias2)

  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  const mailId = '<same-message@olive>'
  await h.enqueue('email', { id: mailId, at: T0 + 4000, alias: alias1, text: 'We have moved your table at Olive to 18:30.' }, T0 + 4000)
  await h.pump(T0 + 4000)
  assert.equal((await h.planState())!.plan.revision, 2, 'plan 1 processed its copy')
  const rev2Before = (await h.store.transaction(async (tx) => tx.get<PlanState>(`plan:${plan2!.plan.id}`)))!.plan.revision
  await h.enqueue('email', { id: mailId, at: T0 + 4000, alias: alias2, text: 'We have moved your table at Olive to 18:30.' }, T0 + 5000)
  await h.pump(T0 + 5000)
  const rev2After = (await h.store.transaction(async (tx) => tx.get<PlanState>(`plan:${plan2!.plan.id}`)))!.plan.revision
  assert.equal(rev2After, rev2Before + 1, 'same Message-ID to another plan alias is a distinct event, not a collision')

  // a true redelivery (same alias + same id) is still silence
  await h.enqueue('email', { id: mailId, at: T0 + 4000, alias: alias1, text: 'We have moved your table at Olive to 18:30.' }, T0 + 6000)
  await h.pump(T0 + 6000)
  assert.equal((await h.planState())!.plan.revision, 2, 'redelivery to the same plan dedups')
  h.setRead(null)
  await h.done()
})

test('a retried out job after committed bookkeeping never double-sends or double-counts', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000)
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 10 * 1000), T0 + 10 * 1000)

  // drive jobs manually: process the correction send once, then simulate the
  // pre-finish crash by re-claiming the same job after its lease expires
  let corrJob: Job | null = null
  for (let i = 0; i < 40 && !corrJob; i++) {
    const job = await h.store.claim(T0 + 10 * 1000)
    if (!job) break
    if (job.kind === 'out' && (job.payload as { chatId: string }).chatId === `chat-${SAM}`) {
      await processJob(h.store, job, h.io, T0 + 10 * 1000)
      corrJob = job // bookkeeping committed, but finish() never ran
    } else {
      await processJob(h.store, job, h.io, T0 + 10 * 1000)
      await h.store.finish(job.id)
    }
  }
  assert.ok(corrJob, 'correction out job processed once')
  const sendsAfterFirst = h.sent.length
  assert.equal(await h.count('live.completed'), 1)

  // lease expires; the same job is claimed again (late duplicate handling)
  const again = await h.store.claim(T0 + 10 * 1000 + 31_000)
  assert.equal(again!.id, corrJob.id, 'same job re-claimed after the lease')
  await processJob(h.store, again!, h.io, T0 + 10 * 1000 + 31_000)
  await h.store.finish(again!.id)
  assert.equal(h.sent.length, sendsAfterFirst, 'pre-network done gate: no second provider send')
  assert.equal(await h.count('live.completed'), 1, 'counted exactly once')
  await h.done()
})

test('terminal email read failure invalidates the open proposal and gives one retry hint', async () => {
  const h = await harness()
  await setup(h)
  const yesCode = await propose(h, T0 + 4000) // pending correction proposal exists
  assert.ok((await h.planState())!.plan.approvals.some((a) => a.state === 'pending'))

  const alias = (await h.planState())!.plan.alias.split('@')[0]
  h.io.read = async () => {
    throw new Error('extract: upstream 500')
  }
  await h.enqueue('email', { id: '<m-fail@olive>', at: T0 + 8000, alias, text: 'Your booking has been amended.' }, T0 + 8000)
  await h.pump(T0 + 8000) // retries 1-3 throw, attempt 4 degrades to uncertain

  const ownerTexts = ownerSends(h)
  const emailHints = ownerTexts.filter((t) => t.includes("can't tell what changed") && t.includes('tell me the new time'))
  assert.equal(emailHints.length, 1, 'exactly one safe retry hint for the unreadable email')
  for (const t of ownerTexts) assert.ok(!t.includes('upstream 500'), 'no model/provider text leaks')

  // affected proposal invalidated: the old YES code no longer means anything
  await h.enqueue('linq', linq(OWNER, `YES ${yesCode}`, T0 + 9000), T0 + 9000)
  await h.pump(T0 + 9000)
  assert.ok(ownerSends(h).at(-1)!.includes("Yes to what?"), 'the superseded proposal cannot be approved')
  assert.equal((await h.planState())!.plan.time, '18:30', 'plan facts untouched by the failed read')
  await h.done()
})

test('a nudge prompt superseded before dispatch never reaches the owner', async () => {
  const h = await harness()
  await setup(h)
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.enqueue('linq', linq(JO, 'dinner moved to 18:30', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  h.setRead(null)

  // fire the coalescing nudge manually, then claim and HOLD the resulting
  // owner prompt out-job before anything else can run
  const first = await h.store.claim(T0 + 5200)
  assert.ok(first && first.kind === 'task', 'the nudge task is due')
  await processJob(h.store, first, h.io, T0 + 5200)
  await h.store.finish(first.id)
  const heldPrompt = await h.store.claim(T0 + 5200)
  assert.ok(heldPrompt && heldPrompt.kind === 'out', 'the owner prompt is enqueued')
  assert.ok(!ownerSends(h).some((t) => t.includes('Reply YES')), 'prompt claimed but not yet dispatched')

  // a newer plan change lands before the prompt dispatches: supersedes it
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'actually make it 19:00', T0 + 5300), T0 + 5300)
  await h.pump(T0 + 5300)
  h.setRead(null)
  assert.ok(!ownerSends(h).some((t) => t.includes("Dinner's at 18:30 now")), 'obsolete owner prompt never sent')
  assert.equal((await h.planState())!.plan.time, '19:00')
  // the held prompt's lease expires; when it finally runs, dispatch
  // revalidation sees the newer revision and silently refuses it
  await processJob(h.store, heldPrompt, h.io, T0 + 36_000)
  await h.store.finish(heldPrompt.id)
  assert.ok(!ownerSends(h).some((t) => t.includes("Dinner's at 18:30 now")), 'obsolete owner prompt never sent even when executed late')
  // the fresh revision gets its own nudge and prompt instead
  await h.pump(T0 + 40_000)
  assert.ok(ownerSends(h).some((t) => t.includes("Dinner's at 19:00 now")), 'current revision still proposes')
  await h.done()
})

test('member dispatch revalidation: correction text enqueued before acknowledgement is silently dropped', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000)
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 10 * 1000), T0 + 10 * 1000)

  // hold the Sam-bound correction send: process the YES but never its out jobs
  let held: Job | null = null
  for (let i = 0; i < 40 && !held; i++) {
    const job = await h.store.claim(T0 + 10 * 1000)
    if (!job) break
    if (job.kind === 'out' && (job.payload as { chatId: string }).chatId === `chat-${SAM}`) {
      held = job // still in the outbox, not yet dispatched
      continue
    }
    await processJob(h.store, job, h.io, T0 + 10 * 1000)
    await h.store.finish(job.id)
  }
  assert.ok(held, 'correction out job enqueued and held')

  // Sam confirms the new time himself BEFORE the send dispatches
  await h.enqueue('linq', linq(SAM, 'yes see you at 18:30', T0 + 11 * 1000), T0 + 11 * 1000)
  await h.pump(T0 + 11 * 1000)
  const beforeDispatch = h.sent.length
  await processJob(h.store, held, h.io, T0 + 12 * 1000)
  await h.store.finish(held.id)
  assert.equal(h.sent.length, beforeDispatch, 'stale correction silently dropped at dispatch — never sent')
  assert.equal(await h.count('live.completed'), 0, 'a superseded send is never counted')
  await h.done()
})

test('reminder dispatch revalidation: an armed reminder superseded before dispatch never fires', async () => {
  const h = await harness()
  await setup(h)
  // Sam stopped: Jo's change leaves nobody to text, so the owner-only reminder is proposed
  await h.enqueue('linq', linq(SAM, 'STOP', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  const yesCode = await propose(h, T0 + 5000)
  await h.enqueue('linq', linq(OWNER, `YES ${yesCode}`, T0 + 13 * 1000), T0 + 13 * 1000)
  await h.pump(T0 + 13 * 1000)
  assert.ok(ownerSends(h).some((t) => t.includes("Set — I'll remind you")), 'reminder armed')

  // fire the armed reminder task manually at 17:30, but HOLD its outbound text
  const reminderAt = DateTime.fromMillis(T0).setZone('Europe/London').set({ hour: 17, minute: 30 }).toMillis()
  let reminderTask: Job | null = null
  for (let i = 0; i < 20 && !reminderTask; i++) {
    const job = await h.store.claim(reminderAt)
    if (!job) break
    if (job.kind === 'task' && (job.payload as { key: string }).key.startsWith('reminder:')) reminderTask = job
    else {
      await processJob(h.store, job, h.io, reminderAt)
      await h.store.finish(job.id)
    }
  }
  assert.ok(reminderTask, 'armed reminder task due')
  await processJob(h.store, reminderTask, h.io, reminderAt)
  await h.store.finish(reminderTask.id)
  let heldOut: Job | null = null
  for (let i = 0; i < 20 && !heldOut; i++) {
    const job = await h.store.claim(reminderAt)
    if (!job) break
    if (job.kind === 'out' && (job.payload as { text: string }).text.startsWith('Reminder —')) heldOut = job
    else {
      await processJob(h.store, job, h.io, reminderAt)
      await h.store.finish(job.id)
    }
  }
  assert.ok(heldOut, 'reminder text enqueued and held')
  assert.ok(!ownerSends(h).some((t) => t.startsWith('Reminder —')), 'enqueued, not dispatched')

  // dinner moves again before the reminder dispatches: revision advances
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'actually 19:00', T0 + 14 * 1000), T0 + 14 * 1000)
  await h.pump(T0 + 14 * 1000)
  h.setRead(null)
  await processJob(h.store, heldOut, h.io, reminderAt + 1000)
  await h.store.finish(heldOut.id)
  assert.ok(
    !ownerSends(h).some((t) => t.startsWith("Reminder — dinner's at 18:30")),
    'obsolete reminder text refused at dispatch — the owner is never nudged about a dead time',
  )
  await h.done()
})

test('an owner STOP marker blocks member dispatch even if plan state survived', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000)
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 10 * 1000), T0 + 10 * 1000)
  // hold the Sam-bound correction send exactly like the previous test
  let held: Job | null = null
  for (let i = 0; i < 40 && !held; i++) {
    const job = await h.store.claim(T0 + 10 * 1000)
    if (!job) break
    if (job.kind === 'out' && (job.payload as { chatId: string }).chatId === `chat-${SAM}`) {
      held = job
      continue
    }
    await processJob(h.store, job, h.io, T0 + 10 * 1000)
    await h.store.finish(job.id)
  }
  assert.ok(held)
  // inconsistent residue: a stop marker exists for the owner even though the
  // plan state survived — dispatch must still refuse any member send
  await h.store.transaction(async (tx) => {
    await tx.put(`stop:${createHash('sha256').update(OWNER).digest('hex')}`, T0 + 10 * 1000, Date.now() + 7 * 24 * 3600 * 1000)
  })
  const beforeDispatch = h.sent.length
  await processJob(h.store, held, h.io, T0 + 12 * 1000)
  await h.store.finish(held.id)
  assert.equal(h.sent.length, beforeDispatch, 'owner STOP marker gates member dispatch before any network IO')
  await h.done()
})

test('correction awaiting retry: YES during backoff is held, the newer change wins, no member is sent', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000) // pending approval for 18:30

  // Jo's newer correction (19:00) fails extraction once and is retried after backoff
  const inner = h.io.read
  let reads = 0
  h.io.read = async (text, ctx) => {
    reads++
    if (reads === 1) throw new Error('extract: timeout')
    return inner(text, ctx)
  }
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'Dinner moved to 19:00 at Olive', T0 + 7000), T0 + 7000)
  const first = await h.store.claim(T0 + 7000)
  assert.ok(first && first.kind === 'linq')
  await assert.rejects(processJob(h.store, first, h.io, T0 + 7000), /timeout/)
  await h.store.retry(first!.id, T0 + 9000) // retry backoff
  assert.equal(reads, 1)

  // the owner answers the OLD proposal during the backoff: it must be held,
  // never approved, and nothing may be sent to members while unread
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 8500), T0 + 8500)
  await h.pump(T0 + 8500)
  assert.ok(ownerSends(h).some((t) => t.startsWith('Hold on')), 'owner told the YES is held pending the newer read')
  assert.ok(!h.sent.some((s) => s.chatId === `chat-${SAM}` && s.text.includes('18:30')), 'no stale correction reaches members')
  assert.equal(await h.count('live.completed'), 0)

  // retry completes: the newer change applies and supersedes the old draft
  await h.pump(T0 + 9000)
  assert.equal((await h.planState())!.plan.time, '19:00', 'the newer correction wins')
  assert.ok(
    !(await h.planState())!.plan.approvals.some((a) => a.code === code && a.state === 'pending'),
    'the old draft is superseded, not approvable'
  )
  // the fresh revision gets its own proposal; nobody was ever texted
  await h.pump(T0 + 12000)
  const proposals = ownerSends(h).filter((t) => t.includes('Reply YES') && t.includes('19:00'))
  assert.equal(proposals.length, 1)
  assert.ok(proposals[0].includes("Dinner's at 19:00 now"))
  assert.equal(await h.count('live.completed'), 0)
  assert.ok(
    !h.sent.some((s) => s.chatId === `chat-${SAM}` && s.text.includes('now. Still at Olive')),
    'no correction text ever reaches Sam (his JOIN welcome is the only send)'
  )

  // a repeat of the held YES after resolution is not an approval of anything
  const after = h.sent.length
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 13000), T0 + 13000)
  await h.pump(T0 + 13000)
  assert.ok(!h.sent.slice(after).some((s) => s.chatId === `chat-${SAM}`), 'the superseded code never sends')
  h.io.read = inner
  h.setRead(null)
  await h.done()
})

test('terminal read failure clears the barrier: voided draft cannot be approved', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000)
  h.io.read = async () => {
    throw new Error('extract: timeout')
  }
  await h.enqueue('linq', linq(JO, 'Dinner moved to 19:00 at Olive', T0 + 7000), T0 + 7000)
  await h.pump(T0 + 7000) // retries 1-3 throw, attempt 4 degrades terminally
  assert.ok(
    !(await h.planState())!.plan.approvals.some((a) => a.code === code && a.state === 'pending'),
    'unreadable newer message invalidates the open draft'
  )
  const hints = ownerSends(h).filter((t) => t.includes("couldn't tell whether Jo meant to change the plan"))
  assert.equal(hints.length, 1, 'exactly one safe retry hint')
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 9000), T0 + 9000)
  await h.pump(T0 + 9000)
  assert.ok(ownerSends(h).at(-1)!.includes('Yes to what?'), 'the voided draft cannot be approved')
  assert.ok(
    !h.sent.some((s) => s.chatId === `chat-${SAM}` && s.text.includes('now. Still at Olive')),
    'no correction text ever reaches Sam (his JOIN welcome is the only send)'
  )
  assert.equal((await h.planState())!.plan.time, '18:30', 'no invented time from the failed read — the plan keeps its last known time')
  await h.done()
})

test('STOP/delete pass during a pending-read barrier; the retried message is then dropped quietly', async () => {
  const h = await harness()
  await setup(h)
  const inner = h.io.read
  let reads = 0
  h.io.read = async (text, ctx) => {
    reads++
    if (reads === 1) throw new Error('extract: timeout')
    return inner(text, ctx)
  }
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'Dinner moved to 19:00 at Olive', T0 + 7000), T0 + 7000)
  const first = await h.store.claim(T0 + 7000)
  assert.ok(first)
  await assert.rejects(processJob(h.store, first!, h.io, T0 + 7000), /timeout/)
  await h.store.retry(first!.id, T0 + 9000)

  // the owner deletes the plan while the read is pending: STOP always flows
  await h.enqueue('linq', linq(OWNER, 'DELETE', T0 + 8000), T0 + 8000)
  await h.pump(T0 + 8000)
  assert.equal(await h.planState(), null, 'owner DELETE removes the plan even under a barrier')

  // when the retry eventually runs there is nothing to apply it to — silence
  await h.pump(T0 + 9000)
  assert.equal(await h.planState(), null)
  assert.equal(reads, 1, 'a deleted plan never re-reads the orphaned message')
  h.io.read = inner
  h.setRead(null)
  await h.done()
})

test('an already-queued member send is held at dispatch while the barrier is unresolved', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000)
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 10 * 1000), T0 + 10 * 1000)

  // hold the Sam-bound correction send in the outbox
  let held: Job | null = null
  for (let i = 0; i < 40 && !held; i++) {
    const job = await h.store.claim(T0 + 10 * 1000)
    if (!job) break
    if (job.kind === 'out' && (job.payload as { chatId: string }).chatId === `chat-${SAM}`) {
      held = job
      continue
    }
    await processJob(h.store, job, h.io, T0 + 10 * 1000)
    await h.store.finish(job.id)
  }
  assert.ok(held)
  await h.pump(T0 + 10 * 1000) // drain any residual owner-side jobs from the YES

  // an unread newer message lands while the send is queued
  const inner = h.io.read
  let reads = 0
  h.io.read = async (text, ctx) => {
    reads++
    if (reads === 1) throw new Error('extract: timeout')
    return inner(text, ctx)
  }
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'Dinner moved to 19:00 at Olive', T0 + 11 * 1000), T0 + 11 * 1000)
  const first = await h.store.claim(T0 + 11 * 1000)
  assert.ok(first && first.kind === 'linq')
  await assert.rejects(processJob(h.store, first!, h.io, T0 + 11 * 1000), /timeout/)
  await h.store.retry(first!.id, T0 + 13 * 1000)

  // dispatching the held send now must refuse network IO — held, not sent
  const beforeDispatch = h.sent.length
  await assert.rejects(processJob(h.store, held!, h.io, T0 + 12 * 1000), /pending read/)
  assert.equal(h.sent.length, beforeDispatch, 'nothing reaches the member while unresolved')
  await h.store.retry(held!.id, T0 + 13 * 1000)

  // resolve the read: the newer change applies, the superseded correction is
  // then silently refused at dispatch — the 18:30 draft never goes out
  await h.pump(T0 + 13 * 1000)
  assert.equal((await h.planState())!.plan.time, '19:00')
  assert.ok(
    !h.sent.some((s) => s.chatId === `chat-${SAM}` && s.text.includes('18:30')),
    'the superseded correction is never sent even after the barrier lifts'
  )
  assert.equal(await h.count('live.completed'), 0)
  h.io.read = inner
  h.setRead(null)
  await h.done()
})

test('email staleness respects SMTP arrival, not worker processing time', async () => {
  const h = await harness()
  await setup(h)
  // a member acknowledgement processed BEFORE the email must not move the
  // watermark — acknowledgements never advance plan-change time
  await h.enqueue('linq', linq(JO, 'yes 19:30 works for me', T0 + 1400), T0 + 1400)
  await h.pump(T0 + 1400)
  assert.equal((await h.planState())!.plan.members[JO].acknowledged, '19:30')

  // a booking email that arrived at T0+1250 but is only processed at T0+2000
  // (processing lag / retry) still applies: worker `now` must not become the
  // watermark and swallow it or later events
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  const alias = (await h.planState())!.plan.alias.split('@')[0]
  await h.enqueue('email', { id: '<m-lag@olive>', at: T0 + 1250, alias, text: 'We have moved your table at Olive to 18:30.' }, T0 + 2000)
  await h.pump(T0 + 2000)
  assert.equal((await h.planState())!.plan.time, '18:30', 'the lagging email is honoured')
  assert.equal((await h.planState())!.lastEventAt, T0 + 1250, 'watermark tracks SMTP arrival, not processing time')

  // a legitimate event after the email still applies — not swallowed by lag
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'actually make it 19:00', T0 + 1600), T0 + 2100)
  await h.pump(T0 + 2100)
  assert.equal((await h.planState())!.plan.time, '19:00')

  // and a genuinely stale change is still dropped
  h.setRead({ kind: 'change', time: '20:00', quote: '20:00' })
  await h.enqueue('linq', linq(JO, 'moved to 20:00', T0 + 1300), T0 + 2200)
  await h.pump(T0 + 2200)
  assert.equal((await h.planState())!.plan.time, '19:00', 'stale plan changes still drop')
  h.setRead(null)
  await h.done()
})

test('unrelated chatter during retry backoff never swallows the pending change', async () => {
  const h = await harness()
  await setup(h)
  const inner = h.io.read
  let reads = 0
  h.io.read = async (text, ctx) => {
    reads++
    if (reads === 1) throw new Error('extract: timeout')
    return inner(text, ctx)
  }
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'Dinner moved to 19:00 at Olive', T0 + 7000), T0 + 7000)
  const first = await h.store.claim(T0 + 7000)
  assert.ok(first)
  await assert.rejects(processJob(h.store, first!, h.io, T0 + 7000), /timeout/)
  await h.store.retry(first!.id, T0 + 9000)

  // unrelated chatter processed between failure and retry must not advance
  // the watermark (it is not a plan change) — the pending change survives
  h.io.read = async () => ({ kind: 'unrelated', time: null, quote: '' })
  await h.enqueue('linq', linq(SAM, 'anyone know the parking situation?', T0 + 8000), T0 + 8000)
  await h.pump(T0 + 8000)
  assert.equal((await h.planState())!.lastEventAt, T0 + 1000, 'unrelated chatter never moves the watermark (creation was the last plan change)')

  h.io.read = inner
  await h.pump(T0 + 9000) // the retried correction applies
  assert.equal((await h.planState())!.plan.time, '19:00', 'the pending change is not swallowed')
  assert.equal(reads, 1)
  h.setRead(null)
  await h.done()
})

test('a real cancellation survives a read timeout and a guest thanking us for the update', async t => {
  const h = await harness()
  t.after(h.done)
  await setup(h)
  const code = await propose(h, T0 + 4000)
  const alias = (await h.planState())!.plan.alias.split('@')[0]
  const at = T0 + 10_000
  h.io.read = async () => { throw new Error('timeout') }
  await h.enqueue('email', { alias, at, text: 'Dinner at Olive was cancelled', id: evId() }, at)
  const job = await h.store.claim(at)
  assert.equal(job?.kind, 'email')
  await assert.rejects(processJob(h.store, job!, h.io, at), /timeout/)
  await h.store.retry(job!.id, at + 2000)
  h.io.read = async (text, context) => localExtract(text, context)
  await h.enqueue('linq', linq(JO, 'Thanks for the update', at + 500), at + 500)
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, at + 1000), at + 1000)
  await h.pump(at + 1000)
  assert.match(ownerSends(h).at(-1)!, /still reading/)
  await h.pump(at + 2000)
  assert.ok((await h.planState())!.plan.pausedAt)
  assert.equal(await h.count('live.completed'), 0)
})

test('a failed first-read never creates a plan from scanTime: one safe hint, repeat creates', async () => {
  const h = await harness()
  await h.enqueue('linq', linq(OWNER, 'START', T0), T0)
  await h.pump(T0)
  h.io.read = async () => {
    throw new Error('extract: model unavailable')
  }
  await h.enqueue('linq', linq(OWNER, 'Dinner at Olive at 19:30', T0 + 1000), T0 + 1000)
  await h.pump(T0 + 1000)
  assert.equal((await h.planState())!.plan.time, '', 'no silent creation after a failed read')
  assert.equal((await h.planState())!.plan.revision, 0, 'no invented revision')
  const hints = ownerSends(h).filter((t) => t.includes("couldn't pull a clear time out of that"))
  assert.equal(hints.length, 1, 'exactly one safe retry hint — not silence, not doubled')

  // the owner repeats it and extraction recovers: creation proceeds normally
  h.io.read = async () => ({ kind: 'change', time: '19:30', quote: '19:30' })
  await h.enqueue('linq', linq(OWNER, 'Dinner at Olive at 19:30', T0 + 2000), T0 + 2000)
  await h.pump(T0 + 2000)
  assert.equal((await h.planState())!.plan.time, '19:30')
  assert.equal((await h.planState())!.plan.revision, 1)
  await h.done()
})

test('overlapping pending reads: resolving one as unrelated never unblocks YES; approval only after ALL resolve', async () => {
  const h = await harness()
  await setup(h)
  const code1 = await propose(h, T0 + 4000) // pending approval for 18:30
  const alias = (await h.planState())!.plan.alias.split('@')[0]

  // two overlapping unread events: a booking email AND a text from Jo, both
  // with extraction failing transiently — two independent barriers coexist
  const inner = h.io.read
  let joCalls = 0
  h.io.read = async (text, ctx) => {
    if (text.includes('booking system')) throw new Error('extract: timeout')
    if (text.includes('Dinner moved to 19:00')) {
      joCalls++
      if (joCalls === 1) throw new Error('extract: timeout')
    }
    return inner(text, ctx)
  }
  await h.enqueue('email', { id: '<m-overlap@olive>', at: T0 + 5000, alias, text: 'booking system update for your table' }, T0 + 5000)
  await h.enqueue('linq', linq(JO, 'Dinner moved to 19:00 at Olive', T0 + 5500), T0 + 5500)

  const emailJob = await h.store.claim(T0 + 5000)
  assert.ok(emailJob && emailJob.kind === 'email')
  await assert.rejects(processJob(h.store, emailJob, h.io, T0 + 5000), /timeout/)
  await h.store.retry(emailJob.id, T0 + 8000) // email stays unread for a while

  const textJob = await h.store.claim(T0 + 5500)
  assert.ok(textJob && textJob.kind === 'linq')
  await assert.rejects(processJob(h.store, textJob, h.io, T0 + 5500), /timeout/)
  await h.store.retry(textJob.id, T0 + 6000)

  // the owner approves the 18:30 draft while BOTH reads are pending: held
  await h.enqueue('linq', linq(OWNER, `YES ${code1}`, T0 + 5800), T0 + 5800)
  await h.pump(T0 + 5800)
  assert.ok(ownerSends(h).some((t) => t.startsWith('Hold on')), 'YES held behind overlapping barriers')

  // the text retry resolves as UNRELATED — but the email is still unread, so a
  // fresh YES must still be held; resolving one of two is not resolution
  h.setRead({ kind: 'unrelated', time: null, quote: '' })
  await h.pump(T0 + 6000)
  assert.equal(joCalls, 2)
  h.setRead(null)
  await h.enqueue('linq', linq(OWNER, `YES ${code1}`, T0 + 6500), T0 + 6500)
  await h.pump(T0 + 6500)
  const holdOns = ownerSends(h).filter((t) => t.startsWith('Hold on'))
  assert.equal(holdOns.length, 2, 'the second YES is still held: the email barrier survives the unrelated text')
  assert.ok(!h.sent.some((s) => s.chatId === `chat-${SAM}` && s.text.includes('now. Still at Olive')), 'nothing sent to members')
  assert.equal(await h.count('live.completed'), 0)

  // the email read fails terminally: barrier clears, the open draft is voided
  await h.pump(T0 + 8000)
  assert.ok(
    !(await h.planState())!.plan.approvals.some((a) => a.code === code1 && a.state === 'pending'),
    'unreadable email voided the old draft',
  )

  // only now — every barrier resolved — can a fresh proposal be approved
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'Dinner moved to 19:00 at Olive', T0 + 9000), T0 + 9000)
  await h.pump(T0 + 9000)
  h.setRead(null)
  assert.equal((await h.planState())!.plan.time, '19:00')
  await h.pump(T0 + 11000) // nudge fires for the fresh revision
  const proposal = ownerSends(h).find((t) => t.includes('Reply YES') && t.includes('19:00'))
  assert.ok(proposal, 'fresh proposal after full resolution')
  const code2 = /Reply YES ([A-Z2-9]{4})/.exec(proposal)![1]
  await h.enqueue('linq', linq(OWNER, `YES ${code2}`, T0 + 12000), T0 + 12000)
  await h.pump(T0 + 12000)
  const toSam = h.sent.filter((s) => s.chatId === `chat-${SAM}`).at(-1)!
  assert.match(toSam.text, /dinner's at 19:00 now/)
  assert.equal(await h.count('live.completed'), 1, 'accepted exactly once, only after all barriers cleared')
  assert.equal(ownerSends(h).filter((t) => t.startsWith('Hold on')).length, 2, 'no spurious holds once clear')
  h.io.read = inner
  await h.done()
})

test('a strictly newer change supersedes an older unread email: approval proceeds and the late retry is silence', async () => {
  const h = await harness()
  await setup(h)
  const alias = (await h.planState())!.plan.alias.split('@')[0]

  // a booking email arrives and its read fails transiently: barrier installed
  const inner = h.io.read
  let emailReads = 0
  h.io.read = async (text, ctx) => {
    if (text.includes('booking system')) {
      emailReads++
      if (emailReads === 1) throw new Error('extract: timeout')
    }
    return inner(text, ctx)
  }
  await h.enqueue('email', { id: '<m-super@olive>', at: T0 + 5000, alias, text: 'booking system update for your table' }, T0 + 5000)
  const emailJob = await h.store.claim(T0 + 5000)
  assert.ok(emailJob && emailJob.kind === 'email')
  await assert.rejects(processJob(h.store, emailJob, h.io, T0 + 5000), /timeout/)
  await h.store.retry(emailJob.id, T0 + 9000) // retry pending — the email is still unread

  // a strictly newer change applies: it supersedes the older unread barrier
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'Dinner moved to 19:00 at Olive', T0 + 6000), T0 + 6000)
  await h.pump(T0 + 6000)
  h.setRead(null)
  assert.equal((await h.planState())!.plan.time, '19:00')
  assert.equal((await h.planState())!.plan.revision, 2)

  // the fresh revision is proposed and approved WITHOUT waiting for the email retry
  await h.pump(T0 + 8000) // nudge fires
  const proposal = ownerSends(h).find((t) => t.includes('Reply YES') && t.includes('19:00'))
  assert.ok(proposal, 'the newer change proposes despite the unread older email')
  const code = /Reply YES ([A-Z2-9]{4})/.exec(proposal)![1]
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 8500), T0 + 8500)
  await h.pump(T0 + 8500)
  assert.ok(
    h.sent.some((s) => s.chatId === `chat-${SAM}` && s.text.includes("dinner's at 19:00 now")),
    'approval accepted before the older unread email ever resolved',
  )
  assert.equal(await h.count('live.completed'), 1)
  assert.ok(!ownerSends(h).some((t) => t.startsWith('Hold on')), 'superseded barrier never holds the newer YES')

  // when the email retry finally runs, the event predates the watermark: silence
  const sentBefore = h.sent.length
  await h.pump(T0 + 9000)
  assert.equal(emailReads, 1, 'a stale retry never reaches extraction again')
  assert.equal((await h.planState())!.plan.time, '19:00', 'no rollback from the superseded email')
  assert.equal((await h.planState())!.plan.revision, 2)
  assert.equal(h.sent.length, sentBefore, 'the late retry produces silence')
  h.io.read = inner
  await h.done()
})

test('terminal read failure after YES suppresses the queued correction at dispatch', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000)
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 10 * 1000), T0 + 10 * 1000)

  // approval consumed; the Sam-bound correction is enqueued — hold it
  let held: Job | null = null
  for (let i = 0; i < 40 && !held; i++) {
    const job = await h.store.claim(T0 + 10 * 1000)
    if (!job) break
    if (job.kind === 'out' && (job.payload as { chatId: string }).chatId === `chat-${SAM}`) {
      held = job
      continue
    }
    await processJob(h.store, job, h.io, T0 + 10 * 1000)
    await h.store.finish(job.id)
  }
  assert.ok(held, 'correction out job enqueued and held')
  await h.pump(T0 + 10 * 1000) // drain residual owner-side jobs from the YES

  // inference fails terminally AFTER approval but BEFORE dispatch: the uncertain
  // state voids the consumed approval's dispatch binding
  h.io.read = async () => {
    throw new Error('extract: timeout')
  }
  await h.enqueue('linq', linq(JO, 'Dinner moved to 19:00 at Olive', T0 + 11 * 1000), T0 + 11 * 1000)
  await h.pump(T0 + 11 * 1000) // attempts 1-3 throw, attempt 4 degrades to uncertain
  const hints = ownerSends(h).filter((t) => t.includes("couldn't tell whether Jo meant to change the plan"))
  assert.equal(hints.length, 1, 'exactly one safe retry hint')
  for (const t of ownerSends(h)) assert.ok(!t.includes('timeout'), 'no model error text reaches the owner')

  // dispatching the held send now must be a silent refusal — never network IO
  const beforeDispatch = h.sent.length
  await processJob(h.store, held, h.io, T0 + 12 * 1000)
  await h.store.finish(held.id)
  assert.equal(h.sent.length, beforeDispatch, 'the uncertainty-suppressed correction is never sent')
  assert.ok(
    !h.sent.some((s) => s.chatId === `chat-${SAM}` && s.text.includes('now. Still at Olive')),
    'Sam is never texted the correction (his JOIN welcome is his only send)',
  )
  assert.equal(await h.count('live.completed'), 0, 'a suppressed send is never counted')
  await h.done()
})

test('a held owner proposal notice is dropped once the recipient acknowledges', async () => {
  const h = await harness()
  await setup(h)
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.enqueue('linq', linq(JO, 'dinner moved to 18:30', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  h.setRead(null)

  // fire the nudge manually; claim and HOLD the owner proposal prompt
  const nudge = await h.store.claim(T0 + 5200)
  assert.ok(nudge && nudge.kind === 'task')
  await processJob(h.store, nudge, h.io, T0 + 5200)
  await h.store.finish(nudge.id)
  const heldNotice = await h.store.claim(T0 + 5200)
  assert.ok(heldNotice && heldNotice.kind === 'out', 'owner prompt enqueued')
  assert.ok((heldNotice.payload as { noticeId?: string }).noticeId, 'prompt is bound to the pending approval')
  assert.ok(!ownerSends(h).some((t) => t.includes('Reply YES')), 'prompt claimed but not yet dispatched')

  // Sam confirms 18:30 himself before the prompt dispatches: draft voided
  await h.enqueue('linq', linq(SAM, 'yes see you at 18:30', T0 + 5300), T0 + 5300)
  await h.pump(T0 + 5300)
  assert.ok(
    !(await h.planState())!.plan.approvals.some((a) => a.state === 'pending'),
    'the acknowledgement voided the open draft',
  )

  // the held notice dispatches late: stale, silently refused
  const beforeDispatch = h.sent.length
  await processJob(h.store, heldNotice, h.io, T0 + 5400)
  await h.store.finish(heldNotice.id)
  assert.equal(h.sent.length, beforeDispatch, 'stale proposal notice never dispatched')
  assert.ok(!ownerSends(h).some((t) => t.includes('Reply YES')), 'the owner is never shown a dead draft')
  await h.done()
})

test('a held owner proposal notice is dropped once the owner edits the draft', async () => {
  const h = await harness()
  await setup(h)
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.enqueue('linq', linq(JO, 'dinner moved to 18:30', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  h.setRead(null)

  const nudge = await h.store.claim(T0 + 5200)
  assert.ok(nudge && nudge.kind === 'task')
  await processJob(h.store, nudge, h.io, T0 + 5200)
  await h.store.finish(nudge.id)
  const heldNotice = await h.store.claim(T0 + 5200)
  assert.ok(heldNotice && heldNotice.kind === 'out')
  const noticeId = (heldNotice.payload as { noticeId?: string }).noticeId!
  const oldCode = (await h.planState())!.plan.approvals.find((a) => a.id === noticeId)!.code

  // the owner edits the draft before the original prompt ever dispatches:
  // the old approval is voided and replaced by a fresh one with a fresh code
  await h.enqueue('linq', linq(OWNER, 'EDIT Dinner at 18:30, bring a friend', T0 + 5300), T0 + 5300)
  await h.pump(T0 + 5300)
  const edited = ownerSends(h).find((t) => t.includes('Updated draft'))
  assert.ok(edited, 'the edit produced a fresh proposal')
  assert.ok(!edited.includes(oldCode), 'the fresh proposal carries a fresh code')
  assert.equal((await h.planState())!.plan.approvals.find((a) => a.id === noticeId)!.state, 'void')

  // the held pre-edit notice dispatches late: refused, never shown
  const beforeDispatch = h.sent.length
  await processJob(h.store, heldNotice, h.io, T0 + 5400)
  await h.store.finish(heldNotice.id)
  assert.equal(h.sent.length, beforeDispatch, 'pre-edit notice never dispatched')
  assert.ok(
    !ownerSends(h).some((t) => t.includes(`YES ${oldCode}`)),
    'the voided code never reaches the owner in any message',
  )
  await h.done()
})

test('MS enrolment telemetry only for valid new START/JOIN — never invalid, stale, duplicate or excluded numbers', async () => {
  const saved = {
    MS_INGEST_KEY: process.env.MS_INGEST_KEY,
    MS_HASH_SECRET: process.env.MS_HASH_SECRET,
    MS_PROJECT_ID: process.env.MS_PROJECT_ID,
    MS_TEST_NUMBERS: process.env.MS_TEST_NUMBERS,
  }
  process.env.MS_INGEST_KEY = 'test-ingest-key'
  process.env.MS_HASH_SECRET = 'test-hash-secret'
  process.env.MS_PROJECT_ID = 'proj-test'
  delete process.env.MS_TEST_NUMBERS
  try {
    const { createHmac } = await import('node:crypto')
    const person = (phone: string) => `u_${createHmac('sha256', 'test-hash-secret').update(phone).digest('hex').slice(0, 24)}`
    const reported = (h: Harness, phone: string) => h.store.transaction(async (tx) => tx.get(`reported:${person(phone)}`))

    const h = await harness()

    // invalid JOIN (no such code): routed as help, never an enrolment
    await h.enqueue('linq', linq(SAM, 'JOIN ZZZZZZZZ Sam', T0), T0)
    await h.pump(T0)
    assert.equal(await reported(h, SAM), null, 'an invalid JOIN reports nothing')

    // a START older than the sender's STOP marker: stale, never an enrolment
    const NEWBIE = '+447000000010'
    await h.store.transaction(async (tx) => {
      await tx.put(`stop:${createHash('sha256').update(NEWBIE).digest('hex')}`, T0 + 1000, Date.now() + 7 * 24 * 3600 * 1000)
    })
    await h.enqueue('linq', linq(NEWBIE, 'START', T0 + 500), T0 + 1500)
    await h.pump(T0 + 1500)
    assert.equal(await reported(h, NEWBIE), null, 'a stale START reports nothing')

    // valid new enrolments report exactly once each
    const code = await setup(h)
    assert.ok(await reported(h, OWNER), 'valid new owner START reported')
    assert.ok(await reported(h, SAM), 'valid new JOIN reported')
    assert.ok(await reported(h, JO), 'valid new JOIN reported')

    // duplicates: a repeated owner START and an already-member re-JOIN enrol nobody again
    await h.enqueue('linq', linq(OWNER, 'START', T0 + 4000), T0 + 4000)
    await h.pump(T0 + 4000)
    await h.enqueue('linq', linq(SAM, `JOIN ${code} Sam`, T0 + 4500), T0 + 4500)
    await h.pump(T0 + 4500)

    // drain every due job: exactly one report job per person, ever. 'contact'
    // jobs are unknown kinds to the worker loop — finishing them here is a
    // pure bookkeeping inspection, never a network call.
    const persons: string[] = []
    for (let i = 0; i < 100; i++) {
      const job = await h.store.claim(T0 + 20000)
      if (!job) break
      if (job.kind === 'contact') persons.push(job.payload as string)
      await h.store.finish(job.id)
    }
    assert.equal(persons.length, 3, 'exactly one report job per enrolment — duplicates never enqueued')
    assert.deepEqual(new Set(persons), new Set([person(OWNER), person(SAM), person(JO)]))
    await h.done()

    // excluded test numbers are never reported, even for a valid new START
    const h2 = await harness()
    const EXCLUDED = '+447000000020'
    process.env.MS_TEST_NUMBERS = EXCLUDED
    await h2.enqueue('linq', linq(EXCLUDED, 'START', T0), T0)
    await h2.pump(T0)
    assert.ok(ownerSends(h2).length > 0 || h2.sent.length > 0, 'the excluded user is still served normally')
    assert.equal(await reported(h2, EXCLUDED), null, 'test numbers are never reported')
    await h2.done()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('mirror holds the newest 5 sanitized turns only', async () => {
  const h = await harness()
  await setup(h)
  const m = await h.mirror()
  assert.ok(m.length > 0 && m.length <= 5)
  for (const t of m) {
    assert.ok(MIRROR_SUMMARIES.has(t.summary), `summary from allowlist: ${t.summary}`)
    assert.ok(!t.summary.includes('+44'), 'no phones')
    assert.ok(!/JOIN|Olive|Sam|Jo/.test(t.summary), 'no codes, venues or names')
  }
  await propose(h, T0 + 4000)
  const m2 = await h.mirror()
  assert.ok(m2.length <= 5, 'mirror bounded at 5')
  assert.ok(m2.some((t) => t.summary === 'Correction proposed'))
  await h.done()
})

// ---------- expiry regression: owner sends dispatched after the meal ----------

/** Claim and process the check-in task, then HOLD its owner-bound out job. */
const holdCheckinOut = async (h: Harness, checkinAt: number): Promise<Job> => {
  const task = await h.store.claim(checkinAt)
  assert.ok(task && task.kind === 'task', 'check-in task due')
  await processJob(h.store, task, h.io, checkinAt)
  await h.store.finish(task.id)
  const held = await h.store.claim(checkinAt)
  assert.ok(held && held.kind === 'out', 'check-in owner text enqueued')
  assert.ok((held.payload as { text: string }).text.startsWith('Still on for'), 'the check-in text itself')
  return held
}

test('a check-in send leased before the meal but dispatched after it never goes out or counts', async () => {
  const h = await harness()
  await setup(h)
  const checkinAt = DateTime.fromMillis(T0).setZone('Europe/London').set({ hour: 17, minute: 30 }).toMillis()
  const held = await holdCheckinOut(h, checkinAt)
  assert.ok(!ownerSends(h).some((t) => t.startsWith('Still on for')), 'enqueued, not dispatched')

  // the leased job only dispatches after the 19:30 meal has happened
  const afterMeal = DateTime.fromMillis(T0).setZone('Europe/London').set({ hour: 20, minute: 30 }).toMillis()
  const beforeDispatch = h.sent.length
  await processJob(h.store, held, h.io, afterMeal)
  await h.store.finish(held.id)
  assert.equal(h.sent.length, beforeDispatch, 'stale check-in silently refused at dispatch')
  assert.ok(!ownerSends(h).some((t) => t.startsWith('Still on for')), 'the owner is never nudged about a finished meal')
  assert.equal(await h.count('live.completed'), 0, 'a suppressed send is never counted')
  assert.ok(!(await h.mirror()).some((t) => t.summary === 'Check-in sent'), 'never mirrored as sent')
  await h.done()
})

test('a check-in send dispatched the next morning never goes out — even across midnight', async () => {
  const h = await harness()
  await setup(h)
  const checkinAt = DateTime.fromMillis(T0).setZone('Europe/London').set({ hour: 17, minute: 30 }).toMillis()
  const held = await holdCheckinOut(h, checkinAt)

  // worker down overnight: the leased send is only picked up the next morning
  const nextMorning = DateTime.fromMillis(T0).setZone('Europe/London').plus({ days: 1 }).set({ hour: 9, minute: 0 }).toMillis()
  const beforeDispatch = h.sent.length
  await processJob(h.store, held, h.io, nextMorning)
  await h.store.finish(held.id)
  assert.equal(h.sent.length, beforeDispatch, 'yesterday’s check-in never dispatches the next day')
  assert.equal(await h.count('live.completed'), 0)
  assert.ok(!(await h.mirror()).some((t) => t.summary === 'Check-in sent'))
  await h.done()
})

test('YES received after the meal: voided, honest, nothing queued or counted', async () => {
  const h = await harness()
  await setup(h)
  const eve = DateTime.fromMillis(T0).setZone('Europe/London').set({ hour: 18, minute: 55 }).toMillis()
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'dinner at seven actually', eve), eve)
  await h.pump(eve)
  await h.pump(eve + 5000) // nudge fires: correction for Sam is pending
  h.setRead(null)
  const proposal = ownerSends(h).find((t) => t.includes('Reply YES'))!
  const code = /Reply YES ([A-Z2-9]{4})/.exec(proposal)![1]

  // the owner answers after the moved 19:00 meal has already happened
  const yesAt = DateTime.fromMillis(T0).setZone('Europe/London').set({ hour: 19, minute: 1 }).toMillis()
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, yesAt), yesAt)
  await h.pump(yesAt)
  assert.ok(ownerSends(h).some((t) => t.includes('Too late — that meal has already happened')), 'honest refusal')
  assert.ok(!ownerSends(h).some((t) => t.includes('Sending to')), 'no send was ever claimed')
  assert.ok(
    !h.sent.some((s) => s.chatId === `chat-${SAM}` && s.text.includes('19:00')),
    'Sam is never texted after the meal',
  )
  assert.equal((await h.planState())!.plan.approvals.find((a) => a.kind === 'correction')!.state, 'void')
  assert.equal(await h.count('live.completed'), 0, 'nothing counted')
  assert.ok(!(await h.mirror()).some((t) => t.summary === 'Correction approved'), 'never mirrored as approved')
  assert.ok(!(await h.mirror()).some((t) => t.summary === 'Correction sent'), 'never mirrored as sent')
  await h.done()
})

test('an explicit decline between YES and delivery suppresses the queued correction at dispatch', async () => {
  const h = await harness()
  await setup(h)
  const code = await propose(h, T0 + 4000)
  await h.enqueue('linq', linq(OWNER, `YES ${code}`, T0 + 10 * 1000), T0 + 10 * 1000)

  // hold the Sam-bound correction send: process the YES but never its out jobs
  let held: Job | null = null
  for (let i = 0; i < 40 && !held; i++) {
    const job = await h.store.claim(T0 + 10 * 1000)
    if (!job) break
    if (job.kind === 'out' && (job.payload as { chatId: string }).chatId === `chat-${SAM}`) {
      held = job // still in the outbox, not yet dispatched
      continue
    }
    await processJob(h.store, job, h.io, T0 + 10 * 1000)
    await h.store.finish(job.id)
  }
  assert.ok(held, 'correction out job enqueued and held')

  // Sam explicitly declines BEFORE the network delivers — naming no time
  await h.enqueue('linq', linq(SAM, 'sorry, count me out tonight', T0 + 11 * 1000), T0 + 11 * 1000)
  await h.pump(T0 + 11 * 1000)
  assert.equal((await h.planState())!.plan.members[SAM].declined, '18:30', 'the decline is recorded, never dropped')
  assert.ok(ownerSends(h).some((t) => t.includes("can't make 18:30")), 'the owner hears the dropout')

  const beforeDispatch = h.sent.length
  await processJob(h.store, held, h.io, T0 + 12 * 1000)
  await h.store.finish(held.id)
  assert.equal(h.sent.length, beforeDispatch, 'the declined correction is silently dropped at dispatch')
  assert.equal(await h.count('live.completed'), 0, 'a refused send is never counted')
  await h.done()
})

test('a held owner proposal notice is dropped once the recipient declines the new time', async () => {
  const h = await harness()
  await setup(h)
  h.setRead({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.enqueue('linq', linq(JO, 'dinner moved to 18:30', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)
  h.setRead(null)

  // fire the nudge manually; claim and HOLD the owner proposal prompt
  const nudge = await h.store.claim(T0 + 5200)
  assert.ok(nudge && nudge.kind === 'task')
  await processJob(h.store, nudge, h.io, T0 + 5200)
  await h.store.finish(nudge.id)
  const heldNotice = await h.store.claim(T0 + 5200)
  assert.ok(heldNotice && heldNotice.kind === 'out', 'owner prompt enqueued')
  assert.ok((heldNotice.payload as { noticeId?: string }).noticeId, 'prompt is bound to the pending approval')
  assert.ok(!ownerSends(h).some((t) => t.includes('Reply YES')), 'prompt claimed but not yet dispatched')

  // Sam declines the new time in his own words before the prompt dispatches:
  // nothing left to correct — the draft is voided and the owner is told once
  await h.enqueue('linq', linq(SAM, "sorry, I can't make 18:30", T0 + 5300), T0 + 5300)
  await h.pump(T0 + 5300)
  assert.ok(
    !(await h.planState())!.plan.approvals.some((a) => a.state === 'pending'),
    'the decline voided the open draft — it is unnecessary now',
  )
  assert.ok(ownerSends(h).some((t) => t.includes('nothing left to send')), 'the owner hears the draft was dropped')

  // the held notice dispatches late: stale, silently refused
  const beforeDispatch = h.sent.length
  await processJob(h.store, heldNotice, h.io, T0 + 5400)
  await h.store.finish(heldNotice.id)
  assert.equal(h.sent.length, beforeDispatch, 'the dead proposal never reaches the owner')
  assert.ok(!ownerSends(h).some((t) => t.includes('Shall I text Sam')), 'the owner is never asked about a moot draft')
  await h.done()
})

test('the last-minute informational notice is never counted as a reminder set or sent', async () => {
  const h = await harness()
  await setup(h)
  // Sam stopped: Jo's change leaves nobody to text, so the owner-only reminder path applies
  await h.enqueue('linq', linq(SAM, 'STOP', T0 + 4000), T0 + 4000)
  await h.pump(T0 + 4000)

  // 18:45: Jo moves dinner to 19:00 — far too late to arm a reminder for 18:00
  const eve = DateTime.fromMillis(T0).setZone('Europe/London').set({ hour: 18, minute: 45 }).toMillis()
  h.setRead({ kind: 'change', time: '19:00', quote: '19:00' })
  await h.enqueue('linq', linq(JO, 'can we do seven instead?', eve), eve)
  await h.pump(eve)
  await h.pump(eve + 5000) // nudge fires the informational notice
  h.setRead(null)

  assert.ok(ownerSends(h).some((t) => t.includes('too close to set a reminder')), 'the owner is informed')
  assert.ok(!ownerSends(h).some((t) => t.includes('Shall I remind')), 'nothing to approve')
  const mirror = await h.mirror()
  assert.ok(!mirror.some((t) => t.summary === 'Reminder set'), 'informational is not approval evidence')
  assert.ok(!mirror.some((t) => t.summary === 'Reminder sent'), 'informational is never a reminder dispatch')
  assert.equal(await h.count('live.completed'), 0, 'informational notices never count as user-facing completions')
  assert.equal(
    (await h.planState())!.plan.approvals.find((a) => a.kind === 'reminder')!.state,
    'void',
    'consumed as void, never used',
  )
  await h.done()
})

// ---------- explicit dinner cancellation ----------

test('a cancellation pauses the plan: suppression persists across restart, dispatch and job firing', async t => {
  const h = await harness()
  t.after(h.done)
  const code = await setup(h)

  // Jo moves dinner; the owner approves. Process ONLY the YES inbound job so
  // the correction stays leased in the outbox, undispatched.
  const yes = await propose(h, T0 + 4000)
  await h.enqueue('linq', linq(OWNER, `YES ${yes}`, T0 + 10_000), T0 + 10_000)
  const yesJob = await h.store.claim(T0 + 10_000)
  assert.equal(yesJob!.kind, 'linq')
  await processJob(h.store, yesJob!, h.io, T0 + 10_000)
  await h.store.finish(yesJob!.id)
  const queuedAt = h.sent.length
  assert.ok(
    (await h.planState())!.plan.members[SAM].lastSentApprovalId,
    'approved correction is queued but not yet dispatched',
  )

  // lease the queued correction WITHOUT dispatching it (worker crash/restart
  // window): drain everything due except the Sam-bound out job, which stays
  // leased until after the pause
  let leased: Job | null = null
  for (let i = 0; i < 8; i++) {
    const j = await h.store.claim(T0 + 10_000)
    if (!j) break
    if (j.kind === 'out' && (j.payload as { to?: string }).to === SAM) {
      leased = j
      continue
    }
    await processJob(h.store, j, h.io, T0 + 10_000)
    await h.store.finish(j.id)
  }
  assert.ok(leased, 'the correction send is leased but undispatched')
  h.setRead({ kind: 'cancelled', time: null, quote: 'cancel dinner' })
  await h.enqueue('linq', linq(OWNER, 'cancel dinner', T0 + 11_000), T0 + 11_000)
  await h.pump(T0 + 11_000)
  h.setRead(null)

  const state = await h.planState()
  assert.notEqual(state!.plan.pausedAt ?? null, null, 'paused, not deleted')
  assert.ok(state!.plan.members[SAM].optedIn, 'opt-ins preserved')
  assert.deepEqual(state!.tasks, {}, 'every scheduled task job is cancelled')
  assert.ok(!state!.plan.approvals.some((a) => a.state === 'pending' || a.state === 'staged'), 'approvals voided')
  assert.ok(ownerSends(h).some((t2) => t2.includes('paused')), 'the owner hears one honest notice')
  assert.ok(
    !h.sent.slice(queuedAt).some((s) => s.chatId !== `chat-${OWNER}`),
    'nothing member-bound dispatched so far',
  )

  // the leased correction is finally processed AFTER the pause: dispatch refuses it
  await processJob(h.store, leased!, h.io, T0 + 12_000)
  await h.store.finish(leased!.id)
  assert.ok(
    !h.sent.some((s) => s.chatId === `chat-${SAM}` && s.text.includes("18:30")),
    'the leased correction never dispatches once the dinner is cancelled',
  )
  assert.equal(await h.count('live.completed'), 0, 'no correction was completed')

  // a task job claimed NOW for the current (paused) revision fires nothing —
  // this is the post-restart path: reduce() silences it before any effect
  await h.enqueue('task', { planId: state!.plan.id, key: `checkin:r${state!.plan.revision}` }, T0 + 12_000)
  const before = h.sent.length
  await h.pump(T0 + 12_000)
  assert.equal(h.sent.length, before, 'no check-in fires for a paused dinner')

  // a repeated cancellation produces no duplicate notice
  h.setRead({ kind: 'cancelled', time: null, quote: 'seriously cancel it' })
  await h.enqueue('linq', linq(OWNER, 'seriously, cancel it', T0 + 13_000), T0 + 13_000)
  await h.pump(T0 + 13_000)
  h.setRead(null)
  assert.equal(
    ownerSends(h).filter((t2) => t2.includes('paused')).length,
    1,
    'exactly one pause notice ever',
  )
})

test('a cancellation advances the plan-change watermark: an older change arriving after it is stale', async t => {
  const h = await harness()
  t.after(h.done)
  await setup(h)

  h.setRead({ kind: 'cancelled', time: null, quote: 'cancelled' })
  await h.enqueue('linq', linq(OWNER, 'dinner cancelled', T0 + 5000), T0 + 5000)
  await h.pump(T0 + 5000)

  // an older "change" event (sent before the cancellation, delivered after)
  // must be suppressed by the watermark and never resurrect the dinner
  h.setRead({ kind: 'change', time: '20:00', quote: '20:00' })
  await h.enqueue('linq', linq(OWNER, 'actually dinner at 20:00', T0 + 4500), T0 + 4500)
  await h.pump(T0 + 4500)
  h.setRead(null)

  const state = await h.planState()
  assert.notEqual(state!.plan.pausedAt ?? null, null, 'still paused')
  assert.equal(state!.plan.time, '19:30', 'the stale change never lands')
  assert.ok(!ownerSends(h).some((t2) => t2.includes('20:00')), 'nobody is told about 20:00')

  // a fresh, definite reestablishment strictly newer than the cancellation works
  h.setRead({ kind: 'change', time: '20:00', quote: '20:00' })
  await h.enqueue('linq', linq(OWNER, 'Dinner at Olive at 20:00', T0 + 6000), T0 + 6000)
  await h.pump(T0 + 6000)
  await h.pump(T0 + 11_000) // coalescing delay: the fresh proposal reaches the owner
  h.setRead(null)
  const after = await h.planState()
  assert.equal(after!.plan.pausedAt ?? null, null, 'reestablished explicitly')
  assert.equal(after!.plan.time, '20:00')
  assert.ok(ownerSends(h).some((t2) => t2.includes('Reply YES')), 'fresh approvals are proposed')
})

test('a cancellation email is one event per plan and private: no guest is ever told', async t => {
  const h = await harness()
  t.after(h.done)
  await setup(h)
  const alias = (await h.planState())!.plan.alias.split('@')[0]
  const afterSetup = h.sent.length
  await h.enqueue('email', {
    id: 'msg-cancel-1', alias, at: T0 + 5000, text: 'Your table booking has been cancelled.',
  }, T0 + 5000)
  h.setRead({ kind: 'cancelled', time: null, quote: 'cancelled' })
  await h.pump(T0 + 5000)
  h.setRead(null)
  const state = await h.planState()
  assert.notEqual(state!.plan.pausedAt ?? null, null, 'a private cancellation email pauses the plan')
  assert.ok(
    !h.sent.slice(afterSetup).some((s) => s.chatId === `chat-${SAM}` || s.chatId === `chat-${JO}`),
    'guests hear nothing after the cancellation',
  )
  assert.equal(ownerSends(h).filter((t2) => t2.includes('paused')).length, 1, 'owner told exactly once')

  // a redelivery of the same RFC Message-ID is deduped: no second notice
  await h.enqueue('email', {
    id: 'msg-cancel-1', alias, at: T0 + 6000, text: 'Your table booking has been cancelled.',
  }, T0 + 6000)
  h.setRead({ kind: 'cancelled', time: null, quote: 'cancelled' })
  await h.pump(T0 + 6000)
  h.setRead(null)
  assert.equal(ownerSends(h).filter((t2) => t2.includes('paused')).length, 1, 'no duplicate notice on redelivery')

  // joining the paused plan claims no time
  await h.enqueue('linq', linq('+447000000009', `JOIN ${state!.plan.code} Kim`, T0 + 7000), T0 + 7000)
  await h.pump(T0 + 7000)
  const joinMsg = h.sent.find((s) => s.chatId === 'chat-+447000000009')!
  assert.match(joinMsg.text, /cancelled for now/)
  assert.ok(!joinMsg.text.includes('19:30'), 'JOIN on a paused dinner claims no time')
})
