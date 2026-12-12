// Mocked integration tests for the Google owner-approval module.
// Memory store, explicit fake clocks (now/at arguments), mocked fetch for
// both the token exchange (gmail.ts fetchImpl) and the Calendar/Tasks APIs.

import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { openStore, type Store } from '../server/store.ts'
import {
  googleRequest,
  googleDecision,
  validPreview,
  clearPreview,
  CONNECT_TEXT,
  type GooglePreview,
} from '../server/google-consent.ts'
import { setGmailFetch } from '../server/gmail.ts'

// --- environment + fixtures ---------------------------------------------------

const KEY = 'a'.repeat(64)
const KEY_BUF = Buffer.from(KEY, 'hex')
const OWNER = '+15551234567'
const PLAN = 'plan-1'
const CONN = '0123456789abcdef'
const ZONE = 'America/Los_Angeles'

// fake clock base, close to real time so memory-store row expiry behaves
const T0 = Date.now()
const PREVIEW_TTL = 10 * 60_000

const encryptRefresh = (plaintext: string): string => {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', KEY_BUF, iv)
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

async function seedPlan(store: Store, over: Record<string, unknown> = {}) {
  await store.transaction((tx) =>
    tx.put(`plan:${PLAN}`, {
      plan: {
        id: PLAN,
        ownerChatId: 'owner-chat',
        owner: OWNER,
        revision: 1,
        timezone: ZONE,
        pausedAt: null,
        ...over,
      },
    }),
  )
}

async function seedAccount(store: Store, services: string[] = ['gmail', 'calendar', 'tasks']) {
  await store.transaction(async (tx) => {
    const phoneHash = createHash('sha256').update(OWNER).digest('hex')
    await tx.put(`contact:${phoneHash}`, { planId: PLAN, chatId: 'owner-chat' })
    await tx.put('chat:owner-chat', OWNER)
    await tx.put(`gmail:plan:${PLAN}`, CONN)
    await tx.put(`gmail:account:${CONN}`, {
      connectionId: CONN,
      stage: 'connected',
      email: 'owner@example.com',
      services,
      refresh: encryptRefresh('refresh-token'),
      consentAt: T0 - 60_000,
      planId: PLAN,
      phoneHash,
      ownerChatId: 'owner-chat',
    })
  })
}

async function stopOwner(store: Store, at: number) {
  await store.transaction((tx) =>
    tx.put(`stop:${createHash('sha256').update(OWNER).digest('hex')}`, at),
  )
}

// --- fetch mocks ---------------------------------------------------------------

type Handler = (url: string, init: RequestInit) => { status?: number; body?: unknown } | undefined

let handler: Handler = () => undefined
const calls: { url: string; init: RequestInit }[] = []

const realFetch = globalThis.fetch
const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const merged = init ?? {}
  calls.push({ url, init: merged })
  const out = handler(url, merged)
  if (!out) return new Response('{}', { status: 404 })
  return new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200 })
}) as typeof fetch

const CAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'
const TASKS = 'https://tasks.googleapis.com/tasks/v1/lists/@default/tasks'

// token exchange + google APIs succeed by default
const defaultHandler: Handler = (url) => {
  if (url === 'https://oauth2.googleapis.com/token')
    return { body: { access_token: 'fresh-access-token' } }
  if (url.startsWith(CAL) || url.startsWith(TASKS)) return { body: { id: 'created' } }
  return undefined
}

let store: Store

beforeEach(async () => {
  process.env.GOOGLE_CLIENT_ID = 'cid'
  process.env.GOOGLE_CLIENT_SECRET = 'csecret'
  process.env.GMAIL_ENCRYPTION_KEY = KEY
  process.env.PUBLIC_BASE_URL = 'https://aurelia.amber.systems'
  calls.length = 0
  handler = defaultHandler
  globalThis.fetch = mockFetch
  setGmailFetch(mockFetch)
  store = await openStore('memory://')
  await seedPlan(store)
  await seedAccount(store)
})

afterEach(async () => {
  globalThis.fetch = realFetch
  setGmailFetch(null)
  delete process.env.GOOGLE_CLIENT_ID
  delete process.env.GOOGLE_CLIENT_SECRET
  delete process.env.GMAIL_ENCRYPTION_KEY
  delete process.env.PUBLIC_BASE_URL
  await store.close()
})

const createIntent = (at: number) => ({ kind: 'event_create' as const, title: 'Dinner plan', at })
const FUTURE = T0 + 24 * 3600_000
// mutation calls to Google APIs — the OAuth token POST is not a mutation
const mutations = () =>
  calls.filter(
    (c) =>
      (c.init.method === 'POST' || c.init.method === 'PATCH') &&
      c.url !== 'https://oauth2.googleapis.com/token',
  )

async function makePreview(now = T0) {
  const res = await googleRequest(store, PLAN, OWNER, createIntent(FUTURE), now, now - 500)
  assert.ok(res.previewId, `expected a preview, got: ${res.text}`)
  return res
}

// --- request -------------------------------------------------------------------

test('googleRequest stores a single-use preview and returns exact text with code and expiry', async () => {
  const res = await googleRequest(store, PLAN, OWNER, createIntent(FUTURE), T0, T0 - 500)
  assert.ok(res.previewId)
  assert.match(res.previewId, /^G[0-9A-F]{6}$/)
  assert.ok(res.text.includes(res.previewId))
  assert.match(res.text, /YES G[0-9A-F]{6} within 10 minutes/)
  assert.match(res.text, /Create calendar event "Dinner plan"/)
  // event_create prepare is read-only: no mutations, token minted once
  assert.equal(mutations().length, 0)
  const doc = await store.transaction((tx) => tx.get<GooglePreview>(`google-preview:${PLAN}`))
  assert.equal(doc?.code, res.previewId)
  assert.equal(doc?.owner, OWNER)
  assert.equal(doc?.revision, 1)
  assert.equal(doc?.connectionId, CONN)
  assert.equal(doc?.expiresAt, T0 + PREVIEW_TTL)
  // credential-free serializable preview
  assert.ok(!JSON.stringify(doc).includes('fresh-access-token'))
  assert.ok(!JSON.stringify(doc).includes('refresh-token'))
})

test('googleRequest refuses non-owners, missing connection and missing service grant', async () => {
  const other = await googleRequest(store, PLAN, '+15559990000', createIntent(FUTURE), T0, T0 - 500)
  assert.match(other.text, /owner/)
  assert.equal(other.previewId, undefined)

  await store.transaction((tx) => tx.remove(`gmail:plan:${PLAN}`))
  const noConn = await googleRequest(store, PLAN, OWNER, createIntent(FUTURE), T0, T0 - 500)
  assert.equal(noConn.text, CONNECT_TEXT)
  assert.equal(noConn.setup, true)
  assert.doesNotMatch(noConn.text, /https?:/)

  await store.transaction((tx) => tx.put(`gmail:plan:${PLAN}`, CONN))
  await seedAccount(store, ['gmail', 'tasks']) // calendar not granted
  const noScope = await googleRequest(store, PLAN, OWNER, createIntent(FUTURE), T0, T0 - 500)
  assert.match(noScope.text, /Calendar access/)
  assert.match(noScope.text, /disconnect Google.*connect Google/)
  assert.equal(noScope.setup, undefined)
  assert.equal(mutations().length, 0)
})

test('googleRequest refuses when the owner has a STOP marker or the plan is paused', async () => {
  await stopOwner(store, T0 - 1000)
  const stopped = await googleRequest(store, PLAN, OWNER, createIntent(FUTURE), T0, T0 - 500)
  assert.match(stopped.text, /stopped/i)
  assert.equal(stopped.previewId, undefined)

  await seedPlan(store, { pausedAt: T0 - 100 })
  const paused = await googleRequest(store, PLAN, OWNER, createIntent(FUTURE), T0, T0 - 500)
  assert.match(paused.text, /paused/i)
  assert.equal(paused.previewId, undefined)
})

// --- decision: happy path + single-use -----------------------------------------

test('valid approval executes exactly once, consumes the preview and reports the exact action', async () => {
  const res = await makePreview()
  calls.length = 0
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!.toLowerCase(), true, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /^Done — Create calendar event "Dinner plan"/)
  assert.equal(mutations().length, 1)
  assert.equal(mutations()[0].init.method, 'POST')
  assert.ok(mutations()[0].url.startsWith(CAL))
  // token never persisted; auth header is the fresh minted token
  const headers = mutations()[0].init.headers as Record<string, string>
  assert.equal(headers.authorization, 'Bearer fresh-access-token')
  // consumed
  const doc = await store.transaction((tx) => tx.get<GooglePreview>(`google-preview:${PLAN}`))
  assert.equal(doc, null)
})

test('duplicate YES can never mutate twice', async () => {
  const res = await makePreview()
  const first = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(first, /^Done/)
  calls.length = 0
  const second = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 61_000, T0 + 61_000)
  assert.match(second, /expired or was already used/)
  assert.equal(mutations().length, 0)
})

test('NO cancels without any mutation and consumes the preview', async () => {
  const res = await makePreview()
  calls.length = 0
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, false, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /Cancelled/)
  assert.match(reply, /haven’t changed anything/)
  assert.equal(mutations().length, 0)
  const doc = await store.transaction((tx) => tx.get<GooglePreview>(`google-preview:${PLAN}`))
  assert.equal(doc, null)
})

// --- decision: negative gates ---------------------------------------------------

test('wrong sender, wrong code and malformed code never mutate and never consume', async () => {
  const res = await makePreview()

  const wrongSender = await googleDecision(store, PLAN, '+15559990000', res.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(wrongSender, /owner/)
  const wrongCode = await googleDecision(store, PLAN, OWNER, 'GFFFFFF', true, T0 + 60_000, T0 + 60_000)
  assert.match(wrongCode, /doesn’t match/)
  const malformed = await googleDecision(store, PLAN, OWNER, 'G12', true, T0 + 60_000, T0 + 60_000)
  assert.match(malformed, /exact Gxxxxxx code/)
  assert.equal(mutations().length, 0)

  // the real preview is still alive for the owner
  const ok = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 62_000, T0 + 62_000)
  assert.match(ok, /^Done/)
  assert.equal(mutations().length, 1)
})

test('an approval that predates the preview is refused', async () => {
  const res = await makePreview()
  calls.length = 0
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 60_000, T0 - 1_000)
  assert.match(reply, /before this preview existed/)
  assert.equal(mutations().length, 0)
})

test('expired preview is refused and never mutates', async () => {
  const res = await makePreview()
  calls.length = 0
  const late = T0 + PREVIEW_TTL + 1
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, late, late)
  assert.match(reply, /expired/)
  assert.equal(mutations().length, 0)
  const valid = await store.transaction((tx) => validPreview(tx, PLAN, res.previewId!, late))
  assert.equal(valid, false)
})

test('a plan revision change after the preview voids and consumes it', async () => {
  const res = await makePreview()
  await seedPlan(store, { revision: 2 }) // plan changed since preview
  calls.length = 0
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /plan changed since that preview/i)
  assert.equal(mutations().length, 0)
  // consumed: even if the revision were restored the code stays dead
  await seedPlan(store, { revision: 1 })
  const again = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 61_000, T0 + 61_000)
  assert.match(again, /expired or was already used/)
})

test('revoked connection at decision time never mutates', async () => {
  const res = await makePreview()
  await store.transaction((tx) => tx.remove(`gmail:plan:${PLAN}`)) // disconnect
  calls.length = 0
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /Text “connect Google”/)
  assert.equal(mutations().length, 0)
})

test('revoked grant at token mint fails safely without mutating', async () => {
  const res = await makePreview()
  handler = (url) => {
    if (url === 'https://oauth2.googleapis.com/token')
      return { status: 400, body: { error: 'invalid_grant' } }
    return defaultHandler(url, {} as RequestInit)
  }
  calls.length = 0
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /nothing was changed/)
  assert.match(reply, /Text “connect Google”/)
  assert.equal(mutations().length, 0)
})

// --- mutation outcome honesty -----------------------------------------------------

test('mutation timeout is reported as uncertain and never retried', async () => {
  const res = await makePreview()
  const timeout = new Error('timed out')
  timeout.name = 'TimeoutError'
  // google-actions.ts uses the global fetch; gmail.ts token exchange uses
  // fetchImpl (mockFetch/handler), so this override only affects mutations.
  let mutationAttempts = 0
  globalThis.fetch = (async () => {
    mutationAttempts++
    throw timeout
  }) as typeof fetch
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /not sure whether that went through/)
  assert.match(reply, /won’t retry/)
  // exactly one mutation attempt, no retry — even when called again the
  // preview is consumed, so nothing further can ever fire
  assert.equal(mutationAttempts, 1)
  const again = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 61_000, T0 + 61_000)
  assert.match(again, /expired or was already used/)
})

test('definite Google refusal (412) reports nothing changed and never retries', async () => {
  const res = await makePreview()
  handler = (url) => {
    if (url.startsWith(CAL) || url.startsWith(TASKS)) return { status: 412, body: {} }
    return defaultHandler(url, {} as RequestInit)
  }
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /nothing was changed/)
  assert.match(reply, /changed since it was previewed/)
  assert.equal(mutations().length, 1) // exactly one attempt
})

// --- validPreview / clearPreview ---------------------------------------------------

test('validPreview gates the out dispatch; clearPreview kills a pending preview', async () => {
  const res = await makePreview()
  const ok = await store.transaction((tx) => validPreview(tx, PLAN, res.previewId!, T0 + 1_000))
  assert.equal(ok, true)
  const wrongId = await store.transaction((tx) => validPreview(tx, PLAN, 'GFFFFFF', T0 + 1_000))
  assert.equal(wrongId, false)
  const wrongPlan = await store.transaction((tx) => validPreview(tx, 'other-plan', res.previewId!, T0 + 1_000))
  assert.equal(wrongPlan, false)

  // STOP / disconnect path: clear the pending preview (idempotent)
  await store.transaction((tx) => clearPreview(tx, PLAN))
  await store.transaction((tx) => clearPreview(tx, PLAN))
  const after = await store.transaction((tx) => validPreview(tx, PLAN, res.previewId!, T0 + 1_000))
  assert.equal(after, false)
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /expired or was already used/)
  assert.equal(mutations().length, 0)
})

test('a newer request supersedes; a stale request never overwrites a newer preview', async () => {
  const first = await googleRequest(store, PLAN, OWNER, createIntent(FUTURE), T0, T0 - 500)
  assert.ok(first.previewId)
  const second = await googleRequest(store, PLAN, OWNER, createIntent(FUTURE + 3600_000), T0 + 1000, T0 + 500)
  assert.ok(second.previewId)
  assert.notEqual(first.previewId, second.previewId)
  const doc = await store.transaction((tx) => tx.get<GooglePreview>(`google-preview:${PLAN}`))
  assert.equal(doc?.code, second.previewId)
  // old code no longer matches
  const reply = await googleDecision(store, PLAN, OWNER, first.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /doesn’t match/)
  assert.equal(mutations().length, 0)
})

test('task actions require the tasks service and complete via the correct endpoint', async () => {
  await seedAccount(store, ['gmail', 'calendar']) // no tasks grant
  const blocked = await googleRequest(store, PLAN, OWNER, { kind: 'task_add', title: 'Buy tickets' }, T0, T0 - 500)
  assert.match(blocked.text, /Tasks access/)

  await seedAccount(store) // all grants
  handler = (url) => {
    if (url.startsWith(TASKS)) return { body: { id: 'newtask' } }
    return defaultHandler(url, {} as RequestInit)
  }
  const res = await googleRequest(store, PLAN, OWNER, { kind: 'task_add', title: 'Buy tickets', dueDate: '2026-12-20' }, T0, T0 - 500)
  assert.match(res.text, /Add task "Buy tickets" due 2026-12-20/)
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /^Done/)
  assert.equal(mutations().length, 1)
  assert.ok(mutations()[0].url.startsWith('https://tasks.googleapis.com/tasks/v1'))
  const body = JSON.parse(String(mutations()[0].init.body))
  assert.equal(body.due, '2026-12-20T00:00:00.000Z')
})

// --- validPreview: full rebinding, not just code + clock -------------------------

test('validPreview rechecks plan, owner, revision, pause, connection, grant and STOP', async () => {
  const res = await makePreview()
  const id = res.previewId!
  const check = (now = T0 + 1_000) =>
    store.transaction((tx) => validPreview(tx, PLAN, id, now))

  // baseline: all bindings intact
  assert.equal(await check(), true)

  // plan missing
  await store.transaction((tx) => tx.remove(`plan:${PLAN}`))
  assert.equal(await check(), false)
  await seedPlan(store)

  // owner changed
  await seedPlan(store, { owner: '+15559990000' })
  assert.equal(await check(), false)
  await seedPlan(store)

  // revision moved on
  await seedPlan(store, { revision: 2 })
  assert.equal(await check(), false)
  await seedPlan(store)

  // paused plan
  await seedPlan(store, { pausedAt: T0 - 1 })
  assert.equal(await check(), false)
  await seedPlan(store)

  // connection revoked
  await store.transaction((tx) => tx.remove(`gmail:plan:${PLAN}`))
  assert.equal(await check(), false)
  await seedAccount(store)

  // connection replaced by a different id
  await store.transaction((tx) => tx.put(`gmail:plan:${PLAN}`, 'deadbeefdeadbeef'))
  assert.equal(await check(), false)
  await seedAccount(store)

  // service grant withdrawn
  await seedAccount(store, ['gmail', 'tasks'])
  assert.equal(await check(), false)
  await seedAccount(store)

  // expiry still gates
  assert.equal(await check(T0 + PREVIEW_TTL + 1), false)

  // STOP marker
  await stopOwner(store, T0 - 1)
  assert.equal(await check(), false)

  // dispatch-only validation never consumes the preview
  const doc = await store.transaction((tx) => tx.get<GooglePreview>(`google-preview:${PLAN}`))
  assert.equal(doc?.code, id)
})

test('a preview that expires during the token mint is not applied', async () => {
  const res = await makePreview(T0)
  calls.length = 0

  // Simulate a slow mint by advancing Date.now only for the elapsed-duration
  // measurement. The injected decision clock stays fixed, so this proves the
  // module adds real elapsed time to `now` instead of trusting it blindly.
  const realNow = Date.now
  const base = realNow()
  let skew = 0
  Date.now = () => base + skew
  handler = (url) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      skew = PREVIEW_TTL // mint took longer than the preview had left
      return { body: { access_token: 'fresh-access-token' } }
    }
    return defaultHandler(url, {} as RequestInit)
  }
  try {
    const now = T0 + PREVIEW_TTL - 1
    const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, now, now)
    assert.match(reply, /expired before I could apply it/)
    assert.match(reply, /nothing was changed/)
    assert.equal(mutations().length, 0)
  } finally {
    Date.now = realNow
  }
})

test('an event start that is no longer in the future is not applied', async () => {
  const start = T0 + 60_000
  const res = await googleRequest(
    store,
    PLAN,
    OWNER,
    { kind: 'event_create', title: 'Late dinner', at: start },
    T0,
    T0 - 500,
  )
  assert.ok(res.previewId)
  calls.length = 0
  // the owner answers exactly at the event start: too late to write it
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, start, start)
  assert.match(reply, /time has already passed/)
  assert.match(reply, /haven’t changed anything/)
  assert.equal(mutations().length, 0)
})

test('an ambiguous Google 5xx is reported as uncertain and never retried', async () => {
  const res = await makePreview()
  handler = (url) => {
    if (url.startsWith(CAL) || url.startsWith(TASKS)) return { status: 500, body: {} }
    return defaultHandler(url, {} as RequestInit)
  }
  calls.length = 0
  const reply = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 60_000, T0 + 60_000)
  assert.match(reply, /not sure whether that went through/)
  assert.match(reply, /won’t retry/)
  assert.equal(mutations().length, 1) // exactly one attempt

  // consumed: a replayed YES cannot cause a second attempt
  const again = await googleDecision(store, PLAN, OWNER, res.previewId!, true, T0 + 61_000, T0 + 61_000)
  assert.match(again, /expired or was already used/)
  assert.equal(mutations().length, 1)
})
