import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ownerTurn, rememberConversation, type Personal } from '../server/assistant.ts'
import type { Context } from '../server/conversation.ts'
import { createPlan } from '../server/live.ts'
import { openStore } from '../server/store.ts'
import { processJob, type IO } from '../server/worker.ts'

test('ordinary texts carry the conversation across jobs and forget clears it', async t => {
  const store = await openStore('memory://')
  t.after(() => store.close())
  const contexts: Context[] = []
  const replies: string[] = []
  const io: IO = {
    timezone: 'UTC',
    async read() { throw Error('unexpected dinner extraction') },
    async think(_, ctx) {
      contexts.push(ctx)
      return { kind: 'chat', reply: contexts.length === 1 ? 'Text START to begin a plan' : 'sounds good.' }
    },
    async send(_, text, key) { replies.push(text); return key },
  }
  let at = Date.now()
  async function text(body: string) {
    at += 1000
    const id = String(at)
    const payload = { id, messageId: id, kind: 'text', text: body, at, from: '+447000000001', chatId: 'private' }
    await store.transaction(tx => tx.enqueue({ id, kind: 'linq', payload, runAt: at }))
    for (let i = 0; i < 20; i++) {
      const job = await store.claim(at)
      if (!job) return
      await processJob(store, job, io, at)
      await store.finish(job.id)
    }
    assert.fail('queue did not drain')
  }
  await text('hi')
  await text('Mina')
  await text('i prefer quiet places')
  await text('any weekend ideas?')
  assert.equal(replies[0], 'hey, i’m aurelia. what should i call you?')
  assert.equal(contexts[3].name, 'Mina')
  assert.equal(contexts[3].history?.at(-1)?.user, 'i prefer quiet places')
  await text('hey aurelia, please forget our chat')
  await text('what do you know about me?')
  assert.equal(contexts.length, 5)
  assert.equal(contexts[4].name, undefined)
  assert.equal(contexts[4].previous, undefined)
  assert.deepEqual(contexts[4].history ?? [], [])
  await text('STOP')
  const before = replies.length
  await text('hi')
  assert.equal(replies.length, before)
  assert.equal(contexts.length, 5)
})

test('name memory needs a direct introduction or an answer to a recent name question', () => {
  const state: Personal = {}
  rememberConversation(state, 'i’m tired', 'hey Kai, what should i call you?', 1)
  rememberConversation(state, 'no thanks', 'okay', 2)
  rememberConversation(state, 'Kai', 'hi', 3)
  assert.equal(state.name, undefined)
  rememberConversation(state, 'hey, you can call me Jo', 'hi', 4)
  assert.equal(state.name, 'Jo')
})

test('casual talk stays in chat with dinner on file, timing corrections still go to extraction', async t => {
  const store = await openStore('memory://')
  t.after(() => store.close())
  const at = Date.now()
  const plan = createPlan('+447000000001', 'private', at, 'UTC')
  plan.time = '19:30'
  const turn = (raw: string) => ownerTurn(store, async () => ({ kind: 'chat', reply: 'nice!' }), { plan }, raw, at, at, 'event')
  assert.equal((await turn('actually i prefer hiking'))?.kind, 'reply')
  assert.equal((await turn('talk later'))?.kind, 'reply')
  assert.equal(await turn('actually 7 instead'), null)
  assert.equal(await turn('make it earlier'), null)
})
