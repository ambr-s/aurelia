import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import express from 'express'
import { once } from 'node:events'
import type { Job, Store } from '../server/store.ts'
import { openStore } from '../server/store.ts'
import {
  disconnectGmail,
  gmailRouter,
  googleAccount,
  googleToken,
  isGmailActive,
  issueGoogleLink,
  processGmailJob,
  setGmailFetch,
  type GmailAccount,
} from '../server/gmail.ts'

// ---------------------------------------------------------------------------
// harness: isolated express app, memory store, synthetic Google endpoints
// ---------------------------------------------------------------------------

const ENV = {
  GOOGLE_CLIENT_ID: 'test-client-id',
  GOOGLE_CLIENT_SECRET: 'test-client-secret',
  GMAIL_ENCRYPTION_KEY: 'a'.repeat(64),
  PUBLIC_BASE_URL: 'https://aurelia.amber.systems',
}

const OWNER = '+15555550111'
const PLAN_ID = 'plan-test-1'
const CHAT = 'owner-chat'
const CONNECTED = 'https://aurelia.amber.systems/google.html#connected'
const FAILED = 'https://aurelia.amber.systems/google.html#error'

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex')

type Call = { url: string; method: string; body?: string; auth?: string }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

// Synthetic Google endpoint. Handlers are keyed by URL prefix; `failing`
// forces a transport-level error for transient-retry tests.
function fakeGoogle(opts: {
  refreshToken?: string
  email?: string
  scope?: string // granular-consent subset echoed on token responses
  messages?: Array<{ id: string; internalDate: number; subject: string; snippet: string; category?: string }>
  failToken?: boolean
  revokeOk?: boolean
}) {
  const calls: Call[] = []
  const scope = opts.scope ?? [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/calendar.events.owned',
    'https://www.googleapis.com/auth/tasks',
    'https://www.googleapis.com/auth/userinfo.email',
  ].join(' ')
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? init.body : undefined
    calls.push({ url, method, body, auth: init?.headers ? (init.headers as Record<string, string>).authorization : undefined })
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      if (opts.failToken) throw new Error('network down')
      const params = new URLSearchParams(body)
      if (params.get('grant_type') === 'refresh_token' && params.get('refresh_token') !== (opts.refreshToken ?? 'rt-synthetic')) {
        return jsonResponse({ error: 'invalid_grant' }, 400)
      }
      return jsonResponse({ access_token: `at-${calls.length}`, refresh_token: params.get('grant_type') === 'authorization_code' ? (opts.refreshToken ?? 'rt-synthetic') : undefined, scope })
    }
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) {
      if (opts.revokeOk === false) throw new Error('network down')
      return jsonResponse({}, 200)
    }
    if (url.startsWith('https://openidconnect.googleapis.com/v1/userinfo')) {
      return jsonResponse({ email: opts.email ?? 'owner@example.com' })
    }
    if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages?')) {
      // list endpoint
      const after = Number(new URL(url).searchParams.get('q')!.match(/after:(\d+)/)![1])
      const ids = (opts.messages ?? [])
        .filter((m) => Math.floor(m.internalDate / 1000) >= after && m.category !== 'promotions' && m.category !== 'social')
        .map((m) => ({ id: m.id }))
      return jsonResponse({ messages: ids })
    }
    if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages/')) {
      const id = decodeURIComponent(url.split('/messages/')[1].split('?')[0])
      const m = (opts.messages ?? []).find((x) => x.id === id)
      if (!m) return jsonResponse({ error: 'not found' }, 404)
      return jsonResponse({
        id,
        internalDate: String(m.internalDate),
        snippet: m.snippet,
        payload: { headers: [{ name: 'Subject', value: m.subject }] },
      })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
  return { impl: impl as typeof fetch, calls }
}

async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const port = address.port
  const req = (path: string, init?: { body?: unknown; cookie?: string; headers?: Record<string, string>; redirect?: 'manual' | 'follow' }) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: init?.body === undefined ? 'GET' : 'POST',
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      headers: { ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }), cookie: init?.cookie ?? '', ...init?.headers },
      redirect: init?.redirect ?? 'manual',
    })
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  return { req, close }
}

function makeApp(store: Store) {
  const app = express()
  app.disable('x-powered-by')
  app.use('/api/google', gmailRouter(store))
  app.use((err: { status?: number; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message ?? 'internal' })
  })
  return app
}

type Req = Awaited<ReturnType<typeof listen>>['req']
type OutPayload = {
  planId: string
  to: string
  chatId: string
  text: string
  googleConnectionId: string
}

async function seedPlan(store: Store, paused = false) {
  await store.transaction(async (tx) => {
    await tx.put(`plan:${PLAN_ID}`, {
      plan: { id: PLAN_ID, owner: OWNER, ownerChatId: CHAT, pausedAt: paused ? Date.now() : null },
      lastEventAt: 0,
      tasks: {},
    })
    await tx.put(`contact:${sha256hex(OWNER)}`, { planId: PLAN_ID, chatId: CHAT })
    await tx.put(`chat:${CHAT}`, OWNER)
  })
}

const issue = (store: Store, owner = OWNER, chatId = CHAT) =>
  store.transaction((tx) => issueGoogleLink(tx, PLAN_ID, owner, chatId))

async function invite(store: Store): Promise<string> {
  const url = await issue(store)
  assert.ok(url, 'a link is issued for the live plan')
  const parsed = new URL(url!)
  assert.equal(`${parsed.origin}${parsed.pathname}`, 'https://aurelia.amber.systems/google.html')
  assert.match(parsed.hash.slice(1), /^[A-Za-z0-9_-]{43}$/, '43-character base64url token')
  assert.ok(!url!.includes('5555550111'), 'the destination number never appears in the invite')
  return parsed.hash.slice(1)
}

async function connectWith(req: Req, token: string) {
  const connect = await req('/api/google/connect', { body: { token } })
  assert.equal(connect.status, 200)
  const setCookie = connect.headers.get('set-cookie')!
  assert.match(setCookie, /; Path=\/api\/google;/)
  assert.match(setCookie, /; HttpOnly;/)
  assert.match(setCookie, /; SameSite=Lax/)
  const cookie = setCookie.split(';')[0]
  assert.match(cookie, /^aurelia_gmail=/)
  const { url } = await connect.json() as { url: string }
  const parsed = new URL(url)
  assert.equal(parsed.origin + parsed.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  const qp = parsed.searchParams
  assert.equal(qp.get('client_id'), 'test-client-id')
  assert.equal(qp.get('redirect_uri'), 'https://aurelia.amber.systems/api/google/callback')
  assert.equal(qp.get('access_type'), 'offline')
  assert.equal(qp.get('prompt'), 'consent')
  assert.equal(qp.get('code_challenge_method'), 'S256')
  assert.match(qp.get('scope')!, /gmail\.readonly/)
  assert.match(qp.get('scope')!, /calendar\.events\.owned/)
  assert.match(qp.get('scope')!, /tasks/)
  assert.match(qp.get('scope')!, /userinfo\.email/)
  assert.ok(!url.includes('secret'))
  assert.ok(!url.includes('5555550111'), 'the destination number never reaches Google')
  return { cookie, url }
}

async function callback(req: Req, authUrl: string, cookie: string) {
  const state = new URL(authUrl).searchParams.get('state')!
  const query = new URLSearchParams({ state, code: '4/0A-synthetic_code.with-slash' })
  return req(`/api/google/callback?${query}`, { cookie })
}

async function currentConnection(store: Store): Promise<string> {
  const connId = await store.transaction((tx) => tx.get<string>(`gmail:plan:${PLAN_ID}`))
  assert.ok(connId, 'the plan is linked to a connection')
  return connId!
}

/** Connect + Google callback; returns the browser cookie and the single confirmation text. */
async function redeem(store: Store, req: Req, token?: string) {
  const inviteToken = token ?? await invite(store)
  const { cookie, url } = await connectWith(req, inviteToken)
  const cb = await callback(req, url, cookie)
  assert.equal(cb.status, 302)
  assert.equal(cb.headers.get('location'), CONNECTED)

  const out = await store.claim(Date.now())
  assert.ok(out, 'one confirmation text is enqueued')
  assert.equal(out!.kind, 'out')
  const payload = out!.payload as OutPayload
  assert.match(payload.googleConnectionId, /^[0-9a-f]{16}$/)
  assert.equal(payload.planId, PLAN_ID)
  assert.equal(payload.to, OWNER, 'the confirmation goes to the owner privately')
  assert.equal(payload.chatId, CHAT)
  assert.match(payload.text, /google/i)
  assert.equal(await currentConnection(store), payload.googleConnectionId)
  await store.finish(out!.id)
  return { cookie, connId: payload.googleConnectionId, token: inviteToken, text: payload.text }
}

async function account(store: Store, connId: string): Promise<GmailAccount | null> {
  return store.transaction((tx) => tx.get<GmailAccount>(`gmail:account:${connId}`))
}

async function status(req: Req, cookie = '') {
  return await (await req('/api/google/status', { cookie })).json() as Record<string, unknown>
}

function withEnv(t: { after: (fn: () => void) => void }) {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    setGmailFetch(null)
  })
}

// ---------------------------------------------------------------------------
// private one-time link: preview -> connect -> autolink
// ---------------------------------------------------------------------------

test('gmail: a private link previews the number, then autolinks with one confirmation text', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  const fake = fakeGoogle({ refreshToken: 'rt-synthetic' })
  setGmailFetch(fake.impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)

  assert.deepEqual(await status(app.req), { available: true, stage: 'idle' })

  const token = await invite(store)
  const preview = await app.req('/api/google/preview', { body: { token } })
  assert.equal(preview.status, 200)
  assert.deepEqual(await preview.json(), { available: true, stage: 'ready', phone: OWNER })
  // preview is read-only: it can be repeated and the link still connects
  assert.equal((await app.req('/api/google/preview', { body: { token } })).status, 200)

  const { cookie, connId } = await redeem(store, app.req, token)
  assert.equal(connId, await currentConnection(store))
  for (const call of fake.calls) assert.ok(!call.url.includes('test-client-secret'), call.url)

  const st = await status(app.req, cookie)
  assert.equal(st.stage, 'connected')
  assert.equal(st.email, 'owner@example.com')
  assert.deepEqual(st.services, ['gmail', 'calendar', 'tasks'])
  assert.ok(!('refresh' in st) && !('connectionId' in st) && !('phoneHash' in st) && !('token' in st))
  assert.ok(!JSON.stringify(st).includes('rt-synthetic'))

  const acc = await account(store, connId)
  assert.equal(acc!.stage, 'connected')
  assert.ok(acc!.refresh && !acc!.refresh.includes('rt-synthetic'), 'refresh token encrypted at rest')
  assert.equal(acc!.email, 'owner@example.com')
  assert.ok(acc!.pollJobId && acc!.revokeJobId, 'poll and revoke scheduled after autolink')

  // the confirmation text is the only immediate job; the poll follows it
  const poll = await store.claim(Date.now() + 5_000)
  assert.equal(poll!.kind, 'gmail-poll')
  assert.equal((poll!.payload as { connectionId: string }).connectionId, connId)
  await store.finish(poll!.id)

  // integration surface
  assert.equal(await store.transaction((tx) => isGmailActive(tx, PLAN_ID, connId)), true)
  assert.equal(await store.transaction((tx) => isGmailActive(tx, 'other-plan', connId)), false)
  assert.deepEqual(await store.transaction((tx) => googleAccount(tx, PLAN_ID)), { connectionId: connId, services: ['gmail', 'calendar', 'tasks'] })
  assert.match(await googleToken(store, PLAN_ID, connId), /^at-/)
  assert.equal(await store.transaction((tx) => googleAccount(tx, 'other-plan')), null)

  // the invite is single-use: neither the preview nor a second connect works
  assert.equal((await app.req('/api/google/preview', { body: { token } })).status, 410)
  assert.equal((await app.req('/api/google/connect', { body: { token } })).status, 410)

  // cross-session isolation: another browser never sees this connection
  assert.equal((await status(app.req)).stage, 'idle')
  assert.equal((await app.req('/api/google/disconnect', { body: {} })).status, 401)
})

test('gmail: invites are TTL-bounded, superseded by a newer one and tamper-proof', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  setGmailFetch(fakeGoogle({}).impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)

  // a newer invite invalidates the old one before it is ever opened
  const first = await invite(store)
  const second = await invite(store)
  assert.notEqual(first, second)
  assert.equal((await app.req('/api/google/preview', { body: { token: first } })).status, 410, 'superseded preview')
  assert.equal((await app.req('/api/google/connect', { body: { token: first } })).status, 410, 'superseded connect')
  assert.equal((await app.req('/api/google/preview', { body: { token: second } })).status, 200)

  // 15-minute wall-clock TTL: prune past the deadline, then it is dead
  await store.prune(Date.now() + 15 * 60_000 + 1)
  assert.equal((await app.req('/api/google/preview', { body: { token: second } })).status, 410, 'expired preview')
  assert.equal((await app.req('/api/google/connect', { body: { token: second } })).status, 410, 'expired connect')

  // tampered and unknown tokens are refused without touching Google
  const before = (await store.transaction((tx) => tx.get(`gmail:plan:${PLAN_ID}`)))
  assert.equal(before, null)
  const third = await invite(store)
  const tampered = third.slice(0, -1) + (third.endsWith('A') ? 'B' : 'A')
  assert.equal((await app.req('/api/google/preview', { body: { token: tampered } })).status, 410)
  assert.equal((await app.req('/api/google/connect', { body: { token: tampered } })).status, 410)

  // a fresh invite still works after the lapsed ones were pruned
  const { cookie } = await redeem(store, app.req, third)
  assert.equal((await status(app.req, cookie)).stage, 'connected')
})

test('gmail: link issuance refuses a mismatched owner, chat, STOP or an existing connection', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  setGmailFetch(fakeGoogle({}).impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)

  assert.equal(await issue(store, '+15555550999', CHAT), null, 'not the plan owner')
  assert.equal(await issue(store, OWNER, 'other-chat'), null, 'not the owner chat')

  // a chat index that points at someone else cannot receive the owner's link
  await store.transaction((tx) => tx.put(`chat:${CHAT}`, '+15555550999'))
  assert.equal(await issue(store), null, 'chat index mismatch')
  await store.transaction((tx) => tx.put(`chat:${CHAT}`, OWNER))

  // a contact index bound to another chat is stale and refused
  await store.transaction((tx) => tx.put(`contact:${sha256hex(OWNER)}`, { planId: PLAN_ID, chatId: 'other-chat' }))
  assert.equal(await issue(store), null, 'contact index mismatch')
  await store.transaction((tx) => tx.put(`contact:${sha256hex(OWNER)}`, { planId: PLAN_ID, chatId: CHAT }))

  // STOP wins over everything
  await store.transaction((tx) => tx.put(`stop:${sha256hex(OWNER)}`, true))
  assert.equal(await issue(store), null, 'owner has stopped messages')
  await store.transaction((tx) => tx.remove(`stop:${sha256hex(OWNER)}`))

  // no live plan, no link
  await store.transaction((tx) => tx.remove(`plan:${PLAN_ID}`))
  assert.equal(await issue(store), null, 'plan removed')
  await seedPlan(store)

  // one account per plan: while linked, no new invite; after disconnect, a new one
  await redeem(store, app.req)
  assert.equal(await issue(store), null, 'already linked')
  assert.equal(await store.transaction((tx) => disconnectGmail(tx, PLAN_ID)), true)
  assert.equal(typeof await issue(store), 'string', 'link available again after disconnect')
})

test('gmail: redemption re-checks the plan, owner, chat and STOP', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  setGmailFetch(fakeGoogle({}).impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })

  const refused = async (mutate: () => Promise<void>, restore?: () => Promise<void>) => {
    await seedPlan(store)
    const token = await invite(store)
    const { url, cookie } = await connectWith(app.req, token)
    await mutate()
    const cb = await callback(app.req, url, cookie)
    if (restore) await restore()
    assert.equal(cb.headers.get('location'), FAILED)
    assert.equal(await store.claim(Date.now()), null, 'no confirmation text for a failed link')
    assert.equal(await store.transaction((tx) => tx.get(`gmail:plan:${PLAN_ID}`)), null, 'no plan permission')
    assert.equal((await status(app.req, cookie)).stage, 'idle')
  }

  // plan deleted between invite and redemption
  await refused(() => store.transaction((tx) => tx.remove(`plan:${PLAN_ID}`)))

  // plan owner replaced between invite and redemption
  await refused(() => store.transaction(async (tx) => {
    const doc = (await tx.get<{ plan: Record<string, unknown> }>(`plan:${PLAN_ID}`))!
    doc.plan.owner = '+15555550999'
    await tx.put(`plan:${PLAN_ID}`, doc)
  }))

  // STOP arrives after the invite
  await refused(
    () => store.transaction((tx) => tx.put(`stop:${sha256hex(OWNER)}`, true)),
    () => store.transaction((tx) => tx.remove(`stop:${sha256hex(OWNER)}`)),
  )

  // the owner chat is reassigned to a different phone after the invite
  await refused(() => store.transaction((tx) => tx.put(`chat:${CHAT}`, '+15555550999')))
})

test('gmail: callback rejects replay, foreign browsers, stale states and failed exchange', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  const fake = fakeGoogle({})
  setGmailFetch(fake.impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)

  // error param from Google consumes the state
  const one = await invite(store)
  const first = await connectWith(app.req, one)
  const stateOne = new URL(first.url).searchParams.get('state')!
  let cb = await app.req(`/api/google/callback?state=${encodeURIComponent(stateOne)}&error=access_denied`, { cookie: first.cookie })
  assert.equal(cb.headers.get('location'), FAILED)
  cb = await app.req(`/api/google/callback?state=${encodeURIComponent(stateOne)}&code=fake-auth-code`, { cookie: first.cookie })
  assert.equal(cb.headers.get('location'), FAILED, 'state is single-use')

  // the callback is bound to the browser that started the connect
  const two = await invite(store)
  const second = await connectWith(app.req, two)
  cb = await callback(app.req, second.url, '')
  assert.equal(cb.headers.get('location'), FAILED, 'foreign browser')

  // an oauth state that lapsed past its 10-minute window is dead
  await store.transaction((tx) =>
    tx.put(`gmail:oauth:stale-state`, { verifier: 'x', session: 'nope', createdAt: Date.now() - 11 * 60_000 }),
  )
  cb = await app.req('/api/google/callback?state=stale-state&code=fake-auth-code', { cookie: second.cookie })
  assert.equal(cb.headers.get('location'), FAILED)

  // a failed token exchange never links or announces anything
  setGmailFetch(fakeGoogle({ failToken: true }).impl)
  const three = await invite(store)
  const third = await connectWith(app.req, three)
  cb = await callback(app.req, third.url, third.cookie)
  assert.equal(cb.headers.get('location'), FAILED)
  assert.equal(await store.claim(Date.now()), null)
  assert.equal((await status(app.req, third.cookie)).stage, 'idle')

  // replaying a completed callback fails and leaves the live connection intact
  setGmailFetch(fakeGoogle({}).impl)
  const four = await invite(store)
  const { cookie, url } = await connectWith(app.req, four)
  assert.equal((await callback(app.req, url, cookie)).headers.get('location'), CONNECTED)
  const out = await store.claim(Date.now())
  assert.ok(out)
  await store.finish(out!.id)
  const connId = await currentConnection(store)
  assert.equal((await callback(app.req, url, cookie)).headers.get('location'), FAILED, 'replayed state')
  assert.equal(await currentConnection(store), connId)
  assert.equal((await status(app.req, cookie)).stage, 'connected')
})

test('gmail: POST endpoints are JSON-only and reject cross-site', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  setGmailFetch(fakeGoogle({}).impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })

  const crossSite = await app.req('/api/google/connect', { body: { token: 'x'.repeat(43) }, headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(crossSite.status, 403)
  const raw = await app.req('/api/google/connect', { body: { token: 'x'.repeat(43) }, headers: { 'content-type': 'text/plain' } })
  assert.equal(raw.status, 403)
  const preview = await app.req('/api/google/preview', { body: { token: 'x'.repeat(43) }, headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(preview.status, 403)
})

test('gmail: granular consent — subset services, no gmail means no polling', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  const scope = [
    'https://www.googleapis.com/auth/calendar.events.owned',
    'https://www.googleapis.com/auth/userinfo.email',
  ].join(' ')
  setGmailFetch(fakeGoogle({ scope }).impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)

  const { cookie, connId } = await redeem(store, app.req)
  const st = await status(app.req, cookie)
  assert.equal(st.stage, 'connected')
  assert.deepEqual(st.services, ['calendar'])

  const acc = await account(store, connId)
  assert.equal(acc!.stage, 'connected')
  assert.ok(!acc!.pollJobId, 'no inbox polling without the gmail scope')
  assert.ok(acc!.revokeJobId, 'grant revalidation still scheduled')
  assert.equal(await store.transaction((tx) => isGmailActive(tx, PLAN_ID, connId)), false)
  assert.deepEqual(await store.transaction((tx) => googleAccount(tx, PLAN_ID)), { connectionId: connId, services: ['calendar'] })
  assert.match(await googleToken(store, PLAN_ID, connId), /^at-/)

  // no usable service at all: the callback fails, links nothing and stays silent
  const store2 = await openStore('memory://')
  setGmailFetch(fakeGoogle({ scope: 'https://www.googleapis.com/auth/userinfo.email' }).impl)
  const app2 = await listen(makeApp(store2))
  t.after(async () => { await app2.close(); await store2.close() })
  await seedPlan(store2)
  const token = await invite(store2)
  const { cookie: cookie2, url } = await connectWith(app2.req, token)
  const cb = await callback(app2.req, url, cookie2)
  assert.equal(cb.headers.get('location'), FAILED)
  assert.equal(await store2.claim(Date.now()), null)
  assert.equal((await status(app2.req, cookie2)).stage, 'idle')
})

// ---------------------------------------------------------------------------
// polling / ingestion
// ---------------------------------------------------------------------------

test('gmail: poll ingests only new post-consent inbox mail, deduped and bounded', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  const now0 = Date.now()
  const consent = now0
  const fake = fakeGoogle({
    refreshToken: 'rt-synthetic',
    messages: [
      { id: 'm-old', internalDate: consent - 60_000, subject: 'Before consent', snippet: 'must never sync' },
      { id: 'm-promo', internalDate: consent + 10_000, subject: '50% off', snippet: 'sale', category: 'promotions' },
      { id: 'm-1', internalDate: consent + 20_000, subject: 'Dinner booking', snippet: 'Your table at Olive 19:30' },
      { id: 'm-2', internalDate: consent + 30_000, subject: 'Train  times', snippet: 'Depart 18:05  platform 3' },
    ],
  })
  setGmailFetch(fake.impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)
  const { connId } = await redeem(store, app.req)

  // metadata format only: no bodies/attachments requested
  const claimNow = now0 + 5_000
  const job = (await store.claim(claimNow))!
  assert.equal(job.kind, 'gmail-poll')
  await processGmailJob(store, job, claimNow)
  await store.finish(job.id)

  // exactly the two real inbox messages became gmail-message jobs
  const seen: Array<{ id: string; text: string; at: number; planId: string; connectionId: string }> = []
  for (let i = 0; i < 2; i++) {
    const mj = (await store.claim(claimNow))!
    assert.equal(mj.kind, 'gmail-message')
    seen.push(mj.payload as never)
    await store.finish(mj.id)
  }
  assert.deepEqual(seen.map((s) => s.id).sort(), ['m-1', 'm-2'])
  assert.equal(seen[0].planId, PLAN_ID)
  assert.equal(seen[0].connectionId, connId)
  assert.ok(seen.every((s) => s.text.length <= 800))
  assert.match(seen.find((s) => s.id === 'm-2')!.text, /^Train times — Depart 18:05 platform 3$/) // whitespace collapsed
  assert.ok(!fake.calls.some((c) => c.url.includes('format=full')), 'never fetch bodies')

  // watermark advanced past both; nothing else is due now
  assert.ok((await account(store, connId))!.watermark! >= consent + 30_000)
  assert.equal(await store.claim(claimNow), null, 'nothing else due now')
})

test('gmail: poll dedups redelivery across rounds and survives transient failures', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  const now0 = Date.now()
  const fake = fakeGoogle({
    refreshToken: 'rt-synthetic',
    messages: [{ id: 'm-1', internalDate: now0 + 10_000, subject: 'One', snippet: 'first' }],
  })
  setGmailFetch(fake.impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)
  await redeem(store, app.req)

  const n1 = now0 + 5_000
  const job = (await store.claim(n1))!
  assert.equal(job.kind, 'gmail-poll')
  await processGmailJob(store, job, n1)
  await store.finish(job.id)
  const first = (await store.claim(n1))!
  assert.equal(first.kind, 'gmail-message')
  await store.finish(first.id)

  // second round: same listing — nothing new is enqueued
  const poll2 = (await store.claim(n1 + 200_000))!
  assert.equal(poll2.kind, 'gmail-poll')
  await processGmailJob(store, poll2, n1 + 200_000)
  await store.finish(poll2.id)
  assert.equal(await store.claim(n1 + 200_000), null, 'no duplicate gmail-message')

  // transient failure before 4 attempts: throws, caller retries
  fake.impl = async (...args) => {
    const url = String(args[0])
    if (url.startsWith('https://oauth2.googleapis.com/token')) throw new Error('network down')
    return fakeGoogle({ refreshToken: 'rt-synthetic', messages: [] }).impl(...args)
  }
  setGmailFetch(fake.impl)
  const poll3 = (await store.claim(n1 + 500_000))!
  assert.equal(poll3.kind, 'gmail-poll')
  await assert.rejects(processGmailJob(store, poll3, n1 + 500_000))
  await store.finish(poll3.id)

  // terminal (attempts >= 4): reschedules instead of throwing
  await assert.doesNotReject(processGmailJob(store, { ...poll3, attempts: 4 }, n1 + 500_000))
  assert.equal(await store.claim(n1 + 500_000), null) // pushed into the future, not stuck
})

test('gmail: expired authorization clears the permission; poll stops cleanly', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  const now0 = Date.now()
  const fake = fakeGoogle({ refreshToken: 'rt-synthetic' })
  setGmailFetch(fake.impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)
  const { cookie, connId } = await redeem(store, app.req)

  // grant revoked at Google: refresh now answers invalid_grant
  setGmailFetch(fakeGoogle({ refreshToken: 'different-token' }).impl)
  const job = (await store.claim(now0 + 5_000))!
  assert.equal(job.kind, 'gmail-poll')
  await processGmailJob(store, job, now0 + 5_000)
  await store.finish(job.id)

  const after = await store.transaction(async (tx) => ({
    acc: await tx.get<GmailAccount>(`gmail:account:${connId}`),
    link: await tx.get<string>(`gmail:plan:${PLAN_ID}`),
  }))
  assert.equal(after.acc!.stage, 'expired')
  assert.ok(!after.acc!.refresh, 'dead grant deleted')
  assert.equal(after.link, null, 'plan permission cleared')
  assert.equal(await store.transaction((tx) => isGmailActive(tx, PLAN_ID, connId)), false)
  await assert.rejects(googleToken(store, PLAN_ID, connId), /not active/)

  const st = await status(app.req, cookie)
  assert.equal(st.stage, 'expired')
  assert.ok(!('code' in st) && !('refresh' in st))
})

test('gmail: no syncing on paused or removed owner plan', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  const now0 = Date.now()
  const fake = fakeGoogle({
    refreshToken: 'rt-synthetic',
    messages: [{ id: 'm-1', internalDate: now0 + 10_000, subject: 'Hi', snippet: 'there' }],
  })
  setGmailFetch(fake.impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)
  const { connId } = await redeem(store, app.req) // the link happens before the pause

  await store.transaction(async (tx) => {
    const doc = (await tx.get<{ plan: { pausedAt: number | null } }>(`plan:${PLAN_ID}`))!
    doc.plan.pausedAt = Date.now()
    await tx.put(`plan:${PLAN_ID}`, doc)
  })
  const before = fake.calls.length
  const job = (await store.claim(now0 + 5_000))!
  assert.equal(job.kind, 'gmail-poll')
  await processGmailJob(store, job, now0 + 5_000)
  await store.finish(job.id)
  assert.equal(fake.calls.length, before, 'no network traffic while paused')
  assert.equal(await store.claim(now0 + 5_000), null, 'no gmail-message enqueued')

  // plan removed entirely: the dispatch gate is false and polling is a no-op
  await store.transaction((tx) => tx.remove(`plan:${PLAN_ID}`))
  assert.equal(await store.transaction((tx) => isGmailActive(tx, PLAN_ID, connId)), false)
})

// ---------------------------------------------------------------------------
// disconnect / revocation
// ---------------------------------------------------------------------------

test('gmail: disconnect revokes asynchronously and deletes credentials', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  const now0 = Date.now()
  const fake = fakeGoogle({ refreshToken: 'rt-synthetic' })
  setGmailFetch(fake.impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)
  const { cookie, connId } = await redeem(store, app.req)

  // browser disconnect
  const dc = await app.req('/api/google/disconnect', { body: {}, cookie })
  assert.equal(dc.status, 200)
  assert.match(dc.headers.get('set-cookie')!, /^aurelia_gmail=; Path=\/api\/google;/)
  assert.equal((await status(app.req, cookie)).stage, 'idle')
  assert.equal(await store.transaction((tx) => tx.get<string>(`gmail:plan:${PLAN_ID}`)), null)
  assert.equal(await store.transaction((tx) => googleAccount(tx, PLAN_ID)), null)

  // the durable gmail-revoke job calls Google's revocation endpoint and
  // deletes the credentials doc
  const revoke = (await store.claim(now0 + 5_000))!
  assert.equal(revoke.kind, 'gmail-revoke')
  await processGmailJob(store, revoke, now0 + 5_000)
  await store.finish(revoke.id)
  const revokeCall = fake.calls.find((c) => c.url.startsWith('https://oauth2.googleapis.com/revoke'))
  assert.ok(revokeCall, 'revocation called')
  assert.equal(new URLSearchParams(revokeCall!.body).get('token'), 'rt-synthetic')
  assert.equal(await account(store, connId), null, 'creds deleted')

  // no raw gmail data anywhere public
  assert.ok(!JSON.stringify(await status(app.req)).includes('rt-synthetic'))
})

test('gmail: text-side disconnectGmail tears down once', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  setGmailFetch(fakeGoogle({ refreshToken: 'rt-synthetic' }).impl)
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  await seedPlan(store)
  await redeem(store, app.req)

  assert.equal(await store.transaction((tx) => disconnectGmail(tx, PLAN_ID)), true)
  assert.equal(await store.transaction((tx) => disconnectGmail(tx, PLAN_ID)), false, 'idempotent')
  assert.equal(await store.transaction((tx) => disconnectGmail(tx, 'never-existed')), false)
  assert.equal(typeof await issue(store), 'string', 'a fresh link can be sent after teardown')
})

test('gmail: revoking a stale grant never unlinks a newer browser session', async (t) => {
  withEnv(t)
  const store = await openStore('memory://')
  const fake = fakeGoogle({ refreshToken: 'rt-old' })
  setGmailFetch(fake.impl)
  t.after(async () => { await store.close() })

  const oldConn = 'a'.repeat(16)
  const newConn = 'b'.repeat(16)
  const sessionHash = createHash('sha256').update('new-browser-token').digest('hex')
  // mirror the at-rest format: base64(iv | tag | cipher)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from('a'.repeat(64), 'hex'), iv)
  const data = Buffer.concat([cipher.update('rt-old', 'utf8'), cipher.final()])
  const refresh = Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')

  await store.transaction(async (tx) => {
    await tx.put(`gmail:account:${oldConn}`, {
      connectionId: oldConn,
      stage: 'expired',
      email: 'owner@example.com',
      services: ['gmail'],
      refresh,
      consentAt: Date.now(),
      sessionHash,
      revokeJobId: 'gmail-revoke:stale',
    })
    // the same browser-session key now belongs to a newer connection
    await tx.put(`gmail:session:${sessionHash}`, newConn)
  })

  const job = {
    id: 'gmail-revoke:stale',
    kind: 'gmail-revoke',
    payload: { connectionId: oldConn },
    runAt: 0,
    attempts: 1,
  } as Job
  await processGmailJob(store, job, Date.now())
  assert.equal(await store.transaction((tx) => tx.get(`gmail:account:${oldConn}`)), null)
  assert.equal(
    await store.transaction((tx) => tx.get<string>(`gmail:session:${sessionHash}`)),
    newConn,
    'newer session mapping survives',
  )
  assert.ok(fake.calls.some((c) => c.url.startsWith('https://oauth2.googleapis.com/revoke')))
})

test('gmail: unconfigured env reports unavailable and refuses connect', async (t) => {
  const saved = { ...process.env }
  for (const k of Object.keys(ENV)) delete process.env[k]
  t.after(() => {
    for (const k of Object.keys(ENV)) delete process.env[k]
    Object.assign(process.env, saved)
    setGmailFetch(null)
  })
  const store = await openStore('memory://')
  const app = await listen(makeApp(store))
  t.after(async () => { await app.close(); await store.close() })
  assert.deepEqual(await status(app.req), { available: false, stage: 'idle' })
  assert.equal((await app.req('/api/google/connect', { body: { token: 'x'.repeat(43) } })).status, 503)
  // jobs are inert when unconfigured
  await assert.doesNotReject(processGmailJob(store, {
    kind: 'gmail-poll',
    payload: { connectionId: '0'.repeat(16) },
    id: 'j',
    runAt: 0,
    attempts: 1,
  } as Job, Date.now()))
  await assert.doesNotReject(processGmailJob(store, { kind: 'other', payload: {}, id: 'j2', runAt: 0, attempts: 1 } as Job, Date.now()))
})

