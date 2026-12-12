// Provider adapters for Linq (iMessage/RCS/SMS).
//
// Scope: typed webhook verification + normalization, and a minimal send
// client. No routing, persistence or business logic lives here.
//
// Sources (read 2026-12-12):
// - https://docs.linqapp.com/channel/imessage/guides/webhooks/ — Standard
//   Webhooks headers (webhook-id/-timestamp/-signature), 5-minute tolerance,
//   raw-body verification, dedupe on event_id.
// - https://docs.linqapp.com/channel/imessage/guides/webhooks/events/ — event
//   envelope (`api_version: "v3"`, `webhook_version: "2025-01-01" |
//   "2026-02-03"`) and the 2026-02-03 message payload shape.
// - https://docs.linqapp.com/channel/imessage/guides/messaging/sending-messages/
//   — idempotency keys (max 255 chars).

import type { IncomingHttpHeaders } from 'node:http'
import { Webhook, WebhookVerificationError } from 'standardwebhooks'
import { LinqAPIV3 } from '@linqapp/sdk'

export class AdapterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AdapterError'
  }
}

/**
 * The delivery could not be authenticated: missing/malformed signature headers
 * or a signature that does not match the raw body (including stale timestamps
 * for Linq). Routes should answer 401/400 — never 200 — for these.
 */
export class SignatureError extends Error {
  constructor(message = 'invalid webhook signature') {
    super(message)
    this.name = 'SignatureError'
  }
}

// Normalized inbound event. `at` is epoch milliseconds. For kind 'text' all
// fields are populated; for delivery status events `from`/`text` may be empty
// but `messageId` always identifies the vendor message the event refers to.
export type LinqInput = {
  id: string
  at: number
  kind: 'text' | 'delivered' | 'failed'
  chatId: string
  from: string
  text: string
  messageId: string
}

const MAX_LING_TEXT = 10_000 // per-part limit; we truncate beyond this
const MAX_LING_URL = 512 // one bare link part; matches the link checker's own cap
const MAX_LING_PARTS = 32
const SEND_TIMEOUT_MS = 3_500

// server/http.ts truncates every ingress text at 2,000 chars before the worker
// sees it, so anything that only fits partially is dropped whole — a prefix of
// a URL is a different page, never something to browse.
const MAX_INGRESS_TEXT = 2_000
const URL_TOKEN = /https?:\/\/[^\s<>"'`]+/gi
const LINK_PART = /^https?:\/\/[^\s<>"'`\\]+$/i

/**
 * Normalize inbound message parts, or return null to fail closed.
 *
 * Only two part kinds are meaningful to us: plain `text` and a rich preview
 * whose `value` is the original URL. Preview values are kept as ordinary text
 * next to a genuine text part; a link-only message has no question and is
 * dropped, and any other part (media, attachment, reaction, malformed preview,
 * non-string value, over-long URL) rejects the whole event rather than being
 * quietly skipped. That keeps a malformed preview from becoming a command.
 */
function normalizeLinqParts(parts: unknown[]): string | null {
  if (parts.length > MAX_LING_PARTS) return null
  const values: string[] = []
  let hasText = false
  let hasLink = false
  for (const raw of parts) {
    const part = raw as { type?: unknown; value?: unknown } | null
    if (!part || typeof part.value !== 'string') return null
    if (part.type === 'text') {
      if (part.value.trim()) hasText = true
      values.push(part.value.slice(0, MAX_LING_TEXT))
      continue
    }
    if (part.type !== 'link' || hasLink || part.value.length === 0 ||
        part.value.length > MAX_LING_URL || !LINK_PART.test(part.value) ||
        !URL.canParse(part.value)) return null
    hasLink = true
    values.push(part.value)
  }
  if (hasLink && !hasText) return null
  const text = values.join('\n').slice(0, MAX_LING_TEXT)
  if (!text.trim()) return null
  // Refuse any URL whose characters straddle the ingress cap: the assistant
  // would otherwise extract a truncated address and check the wrong page.
  for (const m of text.matchAll(URL_TOKEN)) {
    const start = m.index ?? 0
    const end = start + m[0].replace(/[.,!?)\]]+$/, '').length
    if (start < MAX_INGRESS_TEXT && end > MAX_INGRESS_TEXT) return null
  }
  return text
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name.toLowerCase()]
  return Array.isArray(v) ? v[0] : v
}

function parseMs(iso: unknown): number | null {
  if (typeof iso !== 'string') return null
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

// ---------------------------------------------------------------------------
// Linq

interface LinqEnvelope {
  api_version?: string
  webhook_version?: string
  event_id?: string
  event_type?: string
  created_at?: string
  data?: Record<string, unknown>
}

interface MessageEventV2Like {
  id?: string
  direction?: 'inbound' | 'outbound'
  chat?: { id?: string; is_group?: boolean | null; owner_handle?: { handle?: string } | null }
  sender_handle?: { handle?: string; is_me?: boolean | null }
  parts?: Array<{ type?: string; value?: string }>
  sent_at?: string | null
  delivered_at?: string | null
  reconciled_at?: string
}

function verifyLinqSignature(raw: Buffer, headers: IncomingHttpHeaders, secret: string): void {
  // Linq signs with the Standard Webhooks scheme (`webhook-*` headers, signed
  // content `id.timestamp.body`, HMAC-SHA256) and enforces a 300 s replay
  // window inside `verify`. Any failure is a SignatureError, never silent null.
  const id = header(headers, 'webhook-id')
  const timestamp = header(headers, 'webhook-timestamp')
  const signature = header(headers, 'webhook-signature')
  if (!id || !timestamp || !signature) throw new SignatureError('missing webhook signature headers')
  try {
    new Webhook(secret).verify(raw, {
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature': signature,
    })
  } catch (err) {
    if (err instanceof WebhookVerificationError) throw new SignatureError()
    throw new AdapterError('linq: malformed signing secret configuration')
  }
}

/**
 * Verify a Linq webhook delivery against its raw body and normalize it.
 * Throws SignatureError when the delivery cannot be authenticated. Returns
 * null for signed events we deliberately ignore: non-message events,
 * self/echo messages, group chats, reconciled (late-recovered) messages and
 * unsupported content — these must still get HTTP 200. Throws AdapterError
 * only for missing configuration.
 */
export async function verifyLinq(raw: Buffer, headers: IncomingHttpHeaders): Promise<LinqInput | null> {
  const secret = process.env.LINQ_WEBHOOK_SECRET
  if (!secret) throw new AdapterError('LINQ_WEBHOOK_SECRET is not configured')
  verifyLinqSignature(raw, headers, secret)

  let env: LinqEnvelope
  try {
    env = JSON.parse(raw.toString('utf8')) as LinqEnvelope
  } catch {
    return null
  }
  if (!env || typeof env.event_id !== 'string' || !env.event_id) return null
  const owner = (env.data as MessageEventV2Like | undefined)?.chat?.owner_handle?.handle
  if (process.env.LINQ_FROM && owner && owner !== process.env.LINQ_FROM) return null

  const type = env.event_type
  if (type === 'message.delivered' || type === 'message.failed') {
    const data = (env.data ?? {}) as MessageEventV2Like & { message_id?: string; chat_id?: string }
    const messageId = data.id ?? data.message_id
    const chatId = data.chat?.id ?? data.chat_id
    if (typeof messageId !== 'string' || typeof chatId !== 'string') return null
    const at =
      parseMs(data.delivered_at) ?? parseMs((data as { failed_at?: string }).failed_at) ??
      parseMs(env.created_at) ?? Date.now()
    return {
      id: env.event_id,
      at,
      kind: type === 'message.delivered' ? 'delivered' : 'failed',
      chatId,
      from: typeof data.sender_handle?.handle === 'string' ? data.sender_handle.handle : '',
      text: '',
      messageId,
    }
  }

  if (type !== 'message.received') return null
  const data = (env.data ?? {}) as MessageEventV2Like
  if (typeof data.id !== 'string' || typeof data.chat?.id !== 'string') return null
  // Ignore self-echoes, anything outbound, group chats and reconciled history.
  if (data.direction === 'outbound' || data.sender_handle?.is_me === true) return null
  if (data.chat.is_group === true) return null
  if (data.reconciled_at) return null
  const parts = Array.isArray(data.parts) ? data.parts : []
  const text = normalizeLinqParts(parts)
  if (!text) return null
  const at = parseMs(data.sent_at) ?? parseMs(env.created_at) ?? Date.now()
  return {
    id: env.event_id,
    at,
    kind: 'text',
    chatId: data.chat.id,
    from: typeof data.sender_handle?.handle === 'string' ? data.sender_handle.handle : '',
    text,
    messageId: data.id,
  }
}

/**
 * Send `text` into an existing Linq chat and return the vendor message id.
 * `key` is the stable idempotency key (one per action+recipient); reusing it
 * retries safely without a duplicate send. Uses the official @linqapp/sdk V3
 * client with a 3.5 s timeout and no retries.
 */
export async function sendLinq(chatId: string, text: string, key: string): Promise<string> {
  const apiKey = process.env.LINQ_API_KEY
  if (!apiKey) throw new AdapterError('LINQ_API_KEY is not configured')
  if (!chatId || !text.trim()) throw new AdapterError('chatId and text are required')
  if (!key || key.length > 255) throw new AdapterError('idempotency key must be 1-255 chars')
  const client = new LinqAPIV3({ apiKey, timeout: SEND_TIMEOUT_MS, maxRetries: 0 })
  try {
    const res = await client.chats.messages.send(chatId, {
      message: {
        idempotency_key: key,
        parts: [{ type: 'text', value: text.slice(0, MAX_LING_TEXT) }],
      },
    })
    if (!res?.message?.id) throw new AdapterError('linq: send accepted but no message id returned')
    return res.message.id
  } catch (err) {
    if (err instanceof AdapterError) throw err
    const status = (err as { status?: number }).status
    throw new AdapterError(`linq: send failed${status ? ` (HTTP ${status})` : ''}`)
  }
}
