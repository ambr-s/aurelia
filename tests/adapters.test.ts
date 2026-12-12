import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import {
  verifyLinq,
  sendLinq,
  AdapterError,
  SignatureError,
} from '../server/adapters.ts'

// --- fixture helpers ---------------------------------------------------------

const LINQ_SECRET = `whsec_${randomBytes(24).toString('base64')}`

function linqSign(secret: string, id: string, tsSec: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
  const sig = createHmac('sha256', key).update(`${id}.${tsSec}.${body}`).digest('base64')
  return `v1,${sig}`
}

function linqHeaders(body: string, tsSec = Math.floor(Date.now() / 1000), id = 'evt_01'): IncomingHttpHeaders {
  return {
    'webhook-id': id,
    'webhook-timestamp': String(tsSec),
    'webhook-signature': linqSign(LINQ_SECRET, id, tsSec, body),
  }
}

const chatId = 'c1b9f0aa-1111-4222-8333-444455556666'
const msgId = 'm2b9f0aa-1111-4222-8333-444455556666'

function linqReceived(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    api_version: 'v3',
    created_at: '2026-12-12T11:00:00.000Z',
    event_id: 'evt_01',
    event_type: 'message.received',
    partner_id: 'p1',
    trace_id: 't1',
    webhook_version: '2026-02-03',
    data: {
      id: msgId,
      direction: 'inbound',
      chat: { id: chatId, is_group: false },
      sender_handle: { handle: '+447700900123', is_me: false },
      service: 'iMessage',
      parts: [{ type: 'text', value: 'Jo moved dinner to seven' }],
      sent_at: '2026-12-12T10:59:58.000Z',
      ...overrides,
    },
  })
}

beforeEach(() => {
  process.env.LINQ_API_KEY = 'linq_test_key'
  process.env.LINQ_WEBHOOK_SECRET = LINQ_SECRET
  process.env.LINQ_FROM = '+15551234567'
})

// --- Linq verify -------------------------------------------------------------

test('verifyLinq normalizes a signed inbound text', async () => {
  const body = linqReceived()
  const out = await verifyLinq(Buffer.from(body), linqHeaders(body))
  assert.equal(out?.id, 'evt_01') // webhook event id preserved for dedupe
  assert.equal(out?.kind, 'text')
  assert.equal(out?.chatId, chatId)
  assert.equal(out?.messageId, msgId) // vendor message id preserved
  assert.equal(out?.from, '+447700900123')
  assert.equal(out?.text, 'Jo moved dinner to seven')
  assert.equal(out?.at, Date.parse('2026-12-12T10:59:58.000Z'))
})

test('verifyLinq throws SignatureError on a tampered body', async () => {
  const body = linqReceived()
  const tampered = body.replace('seven', 'eight')
  await assert.rejects(() => verifyLinq(Buffer.from(tampered), linqHeaders(body)), SignatureError)
})

test('verifyLinq throws SignatureError on a stale timestamp (replay protection)', async () => {
  const body = linqReceived()
  const old = Math.floor(Date.now() / 1000) - 600 // beyond the 300s window
  await assert.rejects(() => verifyLinq(Buffer.from(body), linqHeaders(body, old)), SignatureError)
})

test('verifyLinq throws SignatureError when signature headers are missing', async () => {
  const body = linqReceived()
  await assert.rejects(() => verifyLinq(Buffer.from(body), {}), SignatureError)
})

test('verifyLinq ignores signed self-echoes and outbound echoes (still 200)', async () => {
  const selfBody = linqReceived({ sender_handle: { handle: '+15551234567', is_me: true } })
  assert.equal(await verifyLinq(Buffer.from(selfBody), linqHeaders(selfBody)), null)
  const outBody = linqReceived({ direction: 'outbound' })
  assert.equal(await verifyLinq(Buffer.from(outBody), linqHeaders(outBody)), null)
})

test('verifyLinq ignores signed group chats', async () => {
  const body = linqReceived({ chat: { id: chatId, is_group: true } })
  assert.equal(await verifyLinq(Buffer.from(body), linqHeaders(body)), null)
})

test('verifyLinq ignores unrelated event types and unsupported content', async () => {
  const typing = JSON.stringify({ event_id: 'evt_9', event_type: 'chat.typing_indicator.started', data: {} })
  assert.equal(await verifyLinq(Buffer.from(typing), linqHeaders(typing, Math.floor(Date.now() / 1000), 'evt_9')), null)
  const media = linqReceived({ parts: [{ type: 'media', value: 'https://x/img.png' }] })
  assert.equal(await verifyLinq(Buffer.from(media), linqHeaders(media)), null)
  const empty = linqReceived({ parts: [{ type: 'text', value: '   ' }] })
  assert.equal(await verifyLinq(Buffer.from(empty), linqHeaders(empty)), null)
})

test('signed rich links preserve the accompanying question and cannot contain commands', async () => {
  const parts = [{ type: 'text', value: 'Does this open?' }, { type: 'link', value: 'https://example.org/menu' }]
  const body = linqReceived({ parts })
  assert.equal((await verifyLinq(Buffer.from(body), linqHeaders(body)))?.text, 'Does this open?\nhttps://example.org/menu')
  const invalid = linqReceived({ parts: [{ type: 'link', value: 'YES ABCD' }] })
  assert.equal(await verifyLinq(Buffer.from(invalid), linqHeaders(invalid)), null)
})

test('verifyLinq fails closed on link-only, mixed, repeated or oversized preview parts', async () => {
  const cases: Array<{ name: string; parts: unknown[] }> = [
    // A bare preview has no question: it must not become a command.
    { name: 'link only', parts: [{ type: 'link', value: 'https://example.org/menu' }] },
    // Unsupported parts mixed with genuine text reject the whole event.
    { name: 'media plus text', parts: [{ type: 'text', value: 'Does this open?' }, { type: 'media', value: 'https://x/img.png' }] },
    { name: 'unknown part type', parts: [{ type: 'sticker', value: 'https://x/s.png' }] },
    // A preview value must be a single bare absolute URL.
    { name: 'prose preview', parts: [{ type: 'text', value: 'Does this open?' }, { type: 'link', value: 'see https://example.org/menu' }] },
    { name: 'non-http scheme', parts: [{ type: 'text', value: 'Does this open?' }, { type: 'link', value: 'javascript:alert(1)' }] },
    { name: 'two links', parts: [{ type: 'text', value: 'Does this open?' }, { type: 'link', value: 'https://example.org/a' }, { type: 'link', value: 'https://example.org/b' }] },
    { name: 'overlong link', parts: [{ type: 'text', value: 'Does this open?' }, { type: 'link', value: `https://example.org/${'a'.repeat(600)}` }] },
  ]
  for (const { name, parts } of cases) {
    const body = linqReceived({ parts })
    assert.equal(await verifyLinq(Buffer.from(body), linqHeaders(body)), null, name)
  }
  // A non-string part value is not text and is never coerced.
  const nonString = linqReceived({ parts: [{ type: 'text', value: 42 }] })
  assert.equal(await verifyLinq(Buffer.from(nonString), linqHeaders(nonString)), null)
})

test('verifyLinq refuses a URL cut by the 2,000-char ingress cap instead of browsing a prefix', async () => {
  // Inline URL begins before the cap and runs past it.
  const cutInline = linqReceived({ parts: [{ type: 'text', value: `${'a'.repeat(1_990)} https://example.org/${'b'.repeat(100)}` }] })
  assert.equal(await verifyLinq(Buffer.from(cutInline), linqHeaders(cutInline)), null)
  // Same for a rich preview pushed past the cap by a long text part.
  const cutPreview = linqReceived({ parts: [{ type: 'text', value: 'a'.repeat(1_990) }, { type: 'link', value: 'https://example.org/menu' }] })
  assert.equal(await verifyLinq(Buffer.from(cutPreview), linqHeaders(cutPreview)), null)
  // A URL wholly inside the cap is preserved unchanged.
  const intact = linqReceived({ parts: [{ type: 'text', value: `${'a'.repeat(1_900)} https://example.org/menu tail` }] })
  const out = await verifyLinq(Buffer.from(intact), linqHeaders(intact))
  assert.match(out!.text, /https:\/\/example\.org\/menu tail$/)
})

test('verifyLinq normalizes delivered and failed events', async () => {
  const delivered = JSON.stringify({
    event_id: 'evt_d', event_type: 'message.delivered', created_at: '2026-12-12T11:01:00.000Z',
    data: { id: msgId, direction: 'outbound', chat: { id: chatId }, delivered_at: '2026-12-12T11:01:00.000Z' },
  })
  const d = await verifyLinq(Buffer.from(delivered), linqHeaders(delivered, Math.floor(Date.now() / 1000), 'evt_d'))
  assert.equal(d?.kind, 'delivered')
  assert.equal(d?.messageId, msgId)
  assert.equal(d?.chatId, chatId)
  assert.equal(d?.at, Date.parse('2026-12-12T11:01:00.000Z'))

  const failed = JSON.stringify({
    event_id: 'evt_f', event_type: 'message.failed', created_at: '2026-12-12T11:02:00.000Z',
    data: { code: 4007, failed_at: '2026-12-12T11:02:00.000Z', chat_id: chatId, message_id: msgId },
  })
  const f = await verifyLinq(Buffer.from(failed), linqHeaders(failed, Math.floor(Date.now() / 1000), 'evt_f'))
  assert.equal(f?.kind, 'failed')
  assert.equal(f?.messageId, msgId)
})

test('verifyLinq throws a redacted error when the secret is missing', async () => {
  delete process.env.LINQ_WEBHOOK_SECRET
  await assert.rejects(() => verifyLinq(Buffer.from('{}'), {}), (err) => {
    assert.ok(err instanceof AdapterError)
    assert.ok(!err.message.includes(LINQ_SECRET))
    return true
  })
})

// --- Linq send ---------------------------------------------------------------

type Captured = { url: string; body: string; headers: Headers }
let realFetch: typeof fetch
let captured: Captured | null
let stubResponse: { status: number; body: unknown }

beforeEach(() => {
  captured = null
  stubResponse = {
    status: 202,
    body: { chat_id: chatId, message: { id: msgId, created_at: '2026-12-12T11:00:00.000Z', delivery_status: 'queued', parts: [], is_read: false, sent_at: null } },
  }
  realFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    captured = { url, body: String(init?.body ?? ''), headers: new Headers(init?.headers) }
    return new Response(JSON.stringify(stubResponse.body), {
      status: stubResponse.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

test('sendLinq posts to the chat with a stable idempotency key and returns the vendor id', async () => {
  const id = await sendLinq(chatId, 'Dinner is at 18:30 now.', 'act:rev3:sam')
  assert.equal(id, msgId)
  assert.match(captured!.url, /\/v3\/chats\/c1b9f0aa-1111-4222-8333-444455556666\/messages$/)
  const sent = JSON.parse(captured!.body) as { message: { idempotency_key?: string; parts?: Array<{ type: string; value: string }> } }
  assert.equal(sent.message.idempotency_key, 'act:rev3:sam')
  assert.equal(sent.message.parts?.[0]?.value, 'Dinner is at 18:30 now.')
  assert.equal(captured!.headers.get('authorization'), 'Bearer linq_test_key')
})

test('sendLinq reuses the key across retries without changing it', async () => {
  await sendLinq(chatId, 'same', 'act:rev3:sam')
  await sendLinq(chatId, 'same', 'act:rev3:sam')
  assert.equal(JSON.parse(captured!.body).message.idempotency_key, 'act:rev3:sam')
})

test('sendLinq throws redacted errors on API failure', async () => {
  stubResponse = { status: 403, body: { code: 2024, message: 'recipient opted out', secret_hint: LINQ_SECRET } }
  await assert.rejects(() => sendLinq(chatId, 'hi', 'k1'), (err) => {
    assert.ok(err instanceof AdapterError)
    assert.match(err.message, /HTTP 403/)
    assert.ok(!err.message.includes('recipient opted out'))
    assert.ok(!err.message.includes(LINQ_SECRET))
    return true
  })
})

test('sendLinq validates inputs and configuration', async () => {
  delete process.env.LINQ_API_KEY
  await assert.rejects(() => sendLinq(chatId, 'hi', 'k1'), AdapterError)
  process.env.LINQ_API_KEY = 'linq_test_key'
  await assert.rejects(() => sendLinq('', 'hi', 'k1'), AdapterError)
  await assert.rejects(() => sendLinq(chatId, 'hi', 'x'.repeat(300)), AdapterError)
})
