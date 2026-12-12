import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { once } from 'node:events'
import { openStore } from '../server/store.ts'
import { processJob, type IO } from '../server/worker.ts'
import { createHash } from 'node:crypto'
import { handoffRouter, validHandoff } from '../server/handoff.ts'
import { note, suggestion, readMessages } from '../server/messages.ts'
import type { BrowserSession } from '../server/browser-session.ts'

const origin = 'https://aurelia.amber.systems'
const owner = '+12025550123'
test('aurelia owns one window through join, repeated handoffs, viewer absence and STOP', async t => {
  const env = process.env
  process.env = { ...env, PUBLIC_BASE_URL: origin, LUXOR_MODE: 'live', LUXOR_API_KEY: 'test',
    LUXOR_BROWSER_IMAGE: 'test' }
  t.after(() => { process.env = env })
  const store = await openStore('memory://')
  t.after(() => store.close())
  const calls: string[] = []
  const browser: BrowserSession = {
    async open() { calls.push('open'); return 'same' },
    async view(id) { calls.push('view ' + id); return { site: 'https://messages.google.com', jpeg: 'test', revision: 1, count: 1, index: 0 } },
    async inspect(id) {
      calls.push('read ' + id)
      return [{ kind: 'plan', sender: 'group', body: 'lunch at noon', title: 'lunch', date: '', time: '' }]
    },
    async close(id) { calls.push('close ' + id) },
  }
  const server = express().use('/api/handoff', handoffRouter(store, browser)).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const post = (token: string, action: string, version = 0, site = origin) => fetch('http://127.0.0.1:' + addr.port + '/api/handoff', {
    method: 'POST', headers: { origin: site, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, action, version }),
  })
  const frame = (token: string, events: unknown[] = []) => fetch('http://127.0.0.1:' + addr.port + '/api/handoff/frame', {
    method: 'POST', headers: { origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, revision: 1, events }),
  })
  let sms = ''
  const io: IO = {
    browser, timezone: 'UTC', async read() { throw Error('unexpected dinner') },
    async think() { throw Error('unexpected inference') },
    async send(chat, text) { assert.equal(chat, 'private'); calls.push('invite'); sms = text; return 'test' },
  }
  let now = Date.now()
  async function drain() {
    for (let i = 0; i < 10; i++) {
      const job = await store.claim(now)
      if (!job) return
      await processJob(store, job, io, now)
      await store.finish(job.id)
    }
    assert.fail('queue not drained')
  }
  async function text(body: string) {
    const id = String(++now)
    const payload = { id, messageId: id, kind: 'text', text: body, at: now, from: owner, chatId: 'private' }
    await store.transaction(tx => tx.enqueue({ id, kind: 'linq', payload, runAt: now }))
    await drain()
  }
  await text('connect Google Messages')
  assert.deepEqual(calls, ['open', 'invite'])
  const link = sms.split('#')[1]
  assert.equal((await post(link, 'resume')).status, 410)
  assert.equal((await post(link, 'join', 0, 'https://wrong.test')).status, 403)
  assert.equal((await frame(link)).status, 410)
  const joined = await (await post(link, 'join')).json()
  assert.equal(joined.phase, 'human')
  const token = joined.next
  const digest = createHash('sha256').update(token).digest('hex')
  await store.transaction(async tx => {
    const id = await tx.get<string>('ticket:' + digest)
    assert.ok(id)
    assert.ok(await validHandoff(tx, id, digest, joined.expires - 1))
    assert.equal(await validHandoff(tx, id, digest, joined.expires), null)
  })
  assert.equal((await post(link, 'join')).status, 410)
  assert.equal((await frame(link)).status, 410)
  assert.equal((await frame(token, [{ type: 'navigate', url: 'https://example.test' }])).status, 400)
  assert.equal((await frame(token)).status, 200)
  assert.deepEqual(calls, ['open', 'invite', 'view same'])
  assert.equal((await post(token, 'resume')).status, 200)
  assert.equal((await post(token, 'resume')).status, 409)
  now = Date.now() + 200
  await drain()
  assert.equal(calls.at(-1), 'read same')
  const data = await (await post(token, 'status')).json()
  assert.equal(data.findings[0].sender, 'group')
  assert.equal((await post(token, 'pause', 1)).status, 200)
  assert.equal((await post(token, 'resume', 0)).status, 409)
  assert.equal((await post(token, 'resume', 2)).status, 200)
  await drain()
  assert.equal(calls.filter(x => x === 'read same').length, 2)
  await text('pair Google Messages')
  assert.match(sms, /same browser/)
  assert.equal((await post(token, 'status')).status, 410)
  const rejoined = await (await post(sms.split('#')[1], 'join')).json()
  assert.equal(rejoined.expires, joined.expires)
  assert.equal(calls.filter(x => x === 'open').length, 1)
  await text('STOP')
  assert.equal((await frame(rejoined.next)).status, 410)
  assert.equal((await post(rejoined.next, 'status')).status, 410)
  now += 20000
  await drain()
  assert.equal(calls.at(-1), 'close same')
  assert.equal(calls.filter(x => x === 'read same').length, 2)
})

test('calendar suggestions leave uncertain dates and conflicting times for review', () => {
  const draft = (body: string) => suggestion({ body, sender: '', precise: true })
  assert.deepEqual(draft('dentist appointment March 4, 2030 at 2:30 pm'), { title: 'dentist', date: '2030-03-04', time: '14:30' })
  assert.equal(draft('doctor tomorrow at 3pm').date, '')
  assert.equal(draft('meeting 2030-02-30 at 09:30').date, '')
  assert.equal(draft('meeting at 1pm or 3pm').time, '')
  assert.equal(note('dinner cancelled'), 'change')
  assert.equal(note('I’ll bring snacks'), 'to do')
  assert.equal(note('YES G123456'), null)
  assert.doesNotMatch(readMessages.toString(), /__name/)
})
