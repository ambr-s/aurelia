import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { DateTime } from 'luxon'
import { booking, type Extract } from '../shared/contract.ts'
import { localExtract } from '../server/extract.ts'
import { createApp } from '../server/http.ts'
import { openStore, type Store } from '../server/store.ts'
import { processJob, type IO } from '../server/worker.ts'

const local: Extract = async (text, context) => localExtract(text, context)

async function listen(store: Store) {
  const server = createApp(store).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const request = (path: string, body?: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: body === undefined ? 'GET' : 'POST', body,
      headers: { 'content-type': 'application/json', ...headers },
    })
  const close = async () => { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())) }
  return { close, request }
}

test('HTTP: retired replay endpoints cannot issue cookies, save drafts or queue sends', async t => {
  const store = await openStore('memory://')
  const app = await listen(store)
  t.after(async () => { await app.close(); await store.close() })
  const token = 'a'.repeat(43)
  for (const path of ['replay', 'brain', 'decision', 'reply', 'reset']) {
    const body = path === 'replay' ? undefined : JSON.stringify({ action: 'yes', id: 'demo', text: booking('18:30') })
    const response = await app.request('/api/' + path, body, { cookie: 'aurelia=' + token })
    assert.equal(response.status, 404, path)
    assert.equal(response.headers.get('set-cookie'), null)
  }
  assert.equal(await store.transaction(tx => tx.get('replay:' + token)), null)
  assert.equal(await store.transaction(tx => tx.count('demo.plays')), 0)
  assert.equal(await store.transaction(tx => tx.count('demo.approvals')), 0)
  assert.equal(await store.claim(Date.now() + 86_400_000), null)
})

test('signed HTTP ingress through durable worker: restart before trial, booking change, consent, mirror', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aurelia-test-'))
  const london = 'Europe/London'
  let clock = DateTime.now().setZone(london).plus({ days: 1 }).set({ hour: 11, minute: 0 }).toMillis()
  const key = randomBytes(24)
  const line = '+15555550100'
  const owner = '+15555550101'
  const guest = '+15555550102'
  Object.assign(process.env, {
    LINQ_API_KEY: 'fixture', LINQ_WEBHOOK_SECRET: `whsec_${key.toString('base64')}`, LINQ_FROM: line,
    MS_INGEST_KEY: '',
  })
  let store = await openStore(dir)
  let app = await listen(store)
  t.after(async () => { await app.close(); await store.close(); await rm(dir, { recursive: true, force: true }) })
  const sends: { chat: string; text: string; key: string }[] = []
  const io: IO = { timezone: london, read: local, send: async (chat, text, key) => {
    sends.push({ chat, text, key })
    return `vendor-${sends.length}`
  } }
  async function drain(ms = 0) {
    clock += ms
    for (let i = 0; i < 20; i++) {
      const job = await store.claim(clock)
      if (!job) return
      await processJob(store, job, io, clock)
      await store.finish(job.id)
    }
    assert.fail('unexpected job loop')
  }
  let seq = 0
  function text(from: string, value: string, to = line, id = `evt-${++seq}`) {
    const body = JSON.stringify({ event_id: id, event_type: 'message.received', data: {
      id: `msg-${id}`, direction: 'inbound', chat: { id: `chat-${from}`, is_group: false, owner_handle: { handle: to } },
      sender_handle: { handle: from, is_me: false }, parts: [{ type: 'text', value }], sent_at: new Date(clock).toISOString(),
    } })
    const stamp = Math.floor(Date.now() / 1000)
    const signature = createHmac('sha256', key).update(`${id}.${stamp}.${body}`).digest('base64')
    return app.request('/webhooks/linq', body, {
      'webhook-id': id, 'webhook-timestamp': String(stamp), 'webhook-signature': `v1,${signature}`,
    }).then(r => assert.equal(r.status, 200))
  }
  assert.equal((await app.request('/webhooks/linq', '{}')).status, 401)
  await text(owner, 'START', '+15555550999')
  assert.equal(await store.claim(clock), null)
  await text(owner, 'START', line, 'one')
  await text(owner, 'START', line, 'one')
  assert.equal(sends.length, 0)
  await drain()
  assert.equal(sends.length, 1)
  const code = /JOIN ([A-Z0-9]+)/.exec(sends[0].text)?.[1]
  assert.ok(code)
  assert.doesNotMatch(sends[0].text, /forward booking|@/i)
  await text(owner, 'Dinner at Olive at 19:30')
  await drain(1000)
  await text(owner, 'TRIAL')
  await drain(1000)
  const before = sends.length
  await app.close()
  await store.close()
  store = await openStore(dir)
  await drain(29_999)
  assert.equal(sends.length, before)
  await drain(1)
  assert.equal(sends.length, before + 1)
  assert.match(sends.at(-1)!.text, /19:30/)
  assert.equal(await store.transaction(tx => tx.count('live.completed')), 1)
  app = await listen(store)
  await text(guest, `JOIN ${code} Sam`)
  await drain(1000)
  const joined = sends.length
  assert.equal((await app.request('/webhooks/forwardemail', '{}')).status, 404)
  await text(owner, booking('18:30'), line, 'booking')
  await text(owner, booking('18:30'), line, 'booking')
  await drain(1000)
  await drain(5000)
  assert.equal(sends.length, joined + 1)
  const offer = sends.at(-1)!
  assert.equal(offer.chat, `chat-${owner}`)
  assert.match(offer.text, /18:30/)
  const approval = /YES [A-Z0-9]{4}/.exec(offer.text)?.[0]
  assert.ok(approval)
  await text(guest, approval)
  await drain(1000)
  assert.equal(sends.length, joined + 1)
  await text(owner, approval)
  await drain(1000)
  const corrections = sends.slice(joined).filter(s => s.chat === `chat-${guest}`)
  assert.equal(corrections.length, 1)
  assert.ok(offer.text.includes(corrections[0].text))
  const mirror = await (await app.request('/api/turns')).text()
  assert.equal(JSON.parse(mirror).turns.length, 5)
  assert.doesNotMatch(mirror, /\+1555|@|Sam|Olive|YES|18:30/)
  assert.equal(await store.transaction(tx => tx.count('live.completed')), 2)
  assert.equal(await store.transaction(tx => tx.count('demo.plays')), 0)
})
