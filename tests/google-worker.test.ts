// Worker-level Google tests: one-time private links, owner previews, Gmail.
//
// Exercises processJob end to end against a memory store with a fake send,
// a fake extractor and synthetic Google endpoints. The clock is a simulated,
// near-future daytime instant (outside quiet hours). No network is used.
//
// Contract under test (wired by server/worker.ts + server/assistant.ts):
//   - the first private reply (casual hi, reminder, chat or START) introduces
//     lowercase aurelia and answers the request, with no link or Google pitch
//   - the second ordinary owner turn (a chat or reminder; never a command,
//     trial, dinner, preview, decline or disconnect) on a configured, unlinked
//     plan automatically offers Google ONCE with one short optional private
//     link (https://aurelia.amber.systems/google.html#<43 base64url>); later
//     ordinary turns stay quiet and an explicit decline turns the offer off
//   - the browser preview shows the destination phone before Google sign-in
//   - an explicit setup request (first turn, or later while no grant exists)
//     immediately issues one link; each later explicit request also issues a
//     fresh link and a newer link supersedes the previous one
//   - a redelivery or a send retry never duplicates the reply, the invitation
//     or the link
//   - only the first empty Gmail review sends a private heads-up
//   - POST /api/google/connect returns a Google URL and the usual cookie; no
//     phone or token appears in either URL
//   - the callback auto-links the grant to the originating owner chat, sends
//     exactly one "Google connected" confirmation, and never leaks the email
//     or credentials; a duplicate callback adds nothing
//   - a queued confirmation is suppressed by disconnect or STOP
//   - an existing grant is never replaced by another link or request
//   - a genuine link pasted back as text is never read, opened or echoed
//   - a natural "add <thing> to my tasks" on a connected plan yields ONE
//     owner-only preview with an exact Gxxxxxx code; no Google write yet
//   - the exact "YES Gxxxxxx" applies it once; a repeat can never apply twice
//   - a member, or the owner from another chat, can never approve it
//   - disconnecting before the approval is applied leaves Google untouched
//   - STOP tears the connection down, clears the pending preview and drops a
//     later YES
//   - guests never see a Google invite or setup link, and a guest cannot
//     smuggle a Google text into the owner context
//   - a first "connect my Google Calendar/Tasks" is setup: intro plus one
//     canonical link, no pairing
//   - an old 12-hex pairing code no longer pairs and never reaches a model
//   - 'gmail-message' jobs reach the owner only, ignore unrelated mail, skip
//     before reading when the connection is inactive, and send nothing when
//     the connection is disconnected while the mail is being read

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { DateTime } from 'luxon'
import { openStore, type Job, type Store } from '../server/store.ts'
import { processJob, type IO, type PlanState } from '../server/worker.ts'
import {
  disconnectGmail,
  gmailRouter,
  setGmailFetch,
  type GmailAccount,
} from '../server/gmail.ts'
import type { Extraction } from '../shared/contract.ts'
import type { LinqInput } from '../server/adapters.ts'
import type { Context } from '../server/conversation.ts'

// ---------------------------------------------------------------------------
// fixtures: near-future daytime clock, phones, plan keys
// ---------------------------------------------------------------------------

const OWNER = '+447000000001'
const SAM = '+447000000002'
const DOMAIN = 'in.aurelia.example'
const ORIGIN = 'https://aurelia.amber.systems'
const GOOGLE_PAGE = `${ORIGIN}/google.html`

/** Next daytime instant a few minutes ahead (08:00-22:00 London). */
const T0 = (() => {
  const now = DateTime.now().setZone('Europe/London')
  const ahead = now.startOf('minute').plus({ minutes: 5 })
  if (ahead.hour >= 8 && ahead.hour < 22) return ahead.toMillis()
  return now.plus({ days: 1 }).startOf('day').set({ hour: 10 }).toMillis()
})()

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const stopKey = (phone: string) => `stop:${sha256(phone)}`

let seq = 0
const nextId = (prefix = 'ev') => `${prefix}_${++seq}`

const linq = (from: string, body: string, at: number, chatId = `chat-${from}`): LinqInput => ({
  id: nextId('in'),
  at,
  kind: 'text',
  chatId,
  from,
  text: body,
  messageId: nextId('m'),
})

// ---------------------------------------------------------------------------
// synthetic Google endpoints (token, userinfo, revoke, gmail, tasks, calendar)
// ---------------------------------------------------------------------------

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/tasks',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ')

const TASKS = 'https://tasks.googleapis.com/tasks/v1'
const CALENDAR = 'https://www.googleapis.com/calendar/v3'

type Call = { url: string; method: string; body?: string }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function fakeGoogle() {
  const calls: Call[] = []
  const impl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined })
    if (url.startsWith('https://oauth2.googleapis.com/token'))
      return jsonResponse({ access_token: `at-${calls.length}`, refresh_token: 'rt-synthetic', scope: SCOPES })
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) return jsonResponse({}, 200)
    if (url.startsWith('https://openidconnect.googleapis.com/v1/userinfo'))
      return jsonResponse({ email: 'owner@example.com' })
    // empty inbox: polling never invents messages in these tests
    if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages'))
      return jsonResponse({ messages: [] })
    if (url.startsWith(TASKS)) return jsonResponse({ id: 'created-task' }, 200)
    if (url.startsWith(CALENDAR)) return jsonResponse({ id: 'created-event' }, 200)
    return jsonResponse({}, 404)
  }) as typeof fetch
  return { impl, calls }
}

/** Google writes only: token/revoke/userinfo/list are not mutations. */
const mutations = (calls: Call[]) =>
  calls.filter(
    (c) =>
      (c.method === 'POST' || c.method === 'PATCH') &&
      (c.url.startsWith(`${TASKS}/`) || c.url.startsWith(`${CALENDAR}/`)),
  )

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

type Sent = { chatId: string; text: string; key: string }

type Harness = {
  store: Store
  io: IO
  sent: Sent[]
  reads: Array<{ text: string; source: 'text' | 'email' }>
  calls: Call[]
  queue: (r: Extraction) => void
  /** optional hook fired while the worker is reading (outside any tx) */
  onRead: ((source: 'text' | 'email') => Promise<void>) | null
  req: (
    path: string,
    init?: { body?: unknown; cookie?: string },
  ) => Promise<Response>
  text: (from: string, body: string, at: number, chatId?: string) => Promise<void>
  gmailMessage: (planId: string, connectionId: string, id: string, at: number, text: string) => Promise<void>
  drain: (at: number) => Promise<void>
  plan: () => Promise<{ planId: string; state: PlanState } | null>
  close: () => Promise<void>
}

const realFetch = globalThis.fetch

async function harness(opts: { google?: boolean } = {}): Promise<Harness> {
  if (opts.google !== false) {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id'
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret'
    process.env.GMAIL_ENCRYPTION_KEY = 'a'.repeat(64)
    process.env.PUBLIC_BASE_URL = ORIGIN
  }

  const store = await openStore('memory://')
  const google = fakeGoogle()
  globalThis.fetch = google.impl
  setGmailFetch(google.impl)

  const app = express()
  app.use('/api/google', gmailRouter(store))
  app.use((err: { status?: number; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message ?? 'internal' })
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`

  const h: Harness = {
    store,
    sent: [],
    reads: [],
    calls: google.calls,
    onRead: null,
    io: {
      async send(chatId, text, key) {
        h.sent.push({ chatId, text, key })
        return `vendor-${h.sent.length}`
      },
      async read(text, context) {
        h.reads.push({ text, source: context.source })
        if (h.onRead) await h.onRead(context.source)
        return pending.shift() ?? { kind: 'unrelated', time: null, quote: '' }
      },
      timezone: 'Europe/London',
      domain: DOMAIN,
    } as IO,
    queue: (r) => pending.push(r),
    async req(path, init) {
      const res = await realFetch(`${base}${path}`, {
        method: init?.body === undefined ? 'GET' : 'POST',
        body: init?.body === undefined ? undefined : JSON.stringify(init.body),
        headers: {
          ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }),
          cookie: init?.cookie ?? '',
        },
        redirect: 'manual',
      })
      return res
    },
    async text(from, body, at, chatId) {
      await store.transaction((tx) =>
        tx.enqueue({ id: nextId('job'), kind: 'linq', payload: linq(from, body, at, chatId), runAt: at }),
      )
      await h.drain(at)
    },
    async gmailMessage(planId, connectionId, id, at, text) {
      await store.transaction((tx) =>
        tx.enqueue({
          id: `gmail-msg:${connectionId}:${id}`,
          kind: 'gmail-message',
          payload: { planId, connectionId, id, at, text },
          runAt: at,
        }),
      )
    },
    async drain(at) {
      // Mirrors the durable worker: bounded retries, finished jobs never wedge.
      for (let i = 0; i < 100; i++) {
        const job: Job | null = await store.claim(at)
        if (!job) return
        try {
          await processJob(store, job, h.io, at)
          await store.finish(job.id)
        } catch {
          if (job.attempts >= 4) await store.finish(job.id)
          else await store.retry(job.id, at)
        }
      }
      throw new Error('drain did not settle')
    },
    plan: () =>
      store.transaction(async (tx) => {
        const contact = await tx.get<{ planId: string }>(`contact:${sha256(OWNER)}`)
        if (!contact) return null
        const state = await tx.get<PlanState>(`plan:${contact.planId}`)
        return state ? { planId: contact.planId, state } : null
      }),
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
      globalThis.fetch = realFetch
      setGmailFetch(null)
      delete process.env.GOOGLE_CLIENT_ID
      delete process.env.GOOGLE_CLIENT_SECRET
      delete process.env.GMAIL_ENCRYPTION_KEY
      delete process.env.PUBLIC_BASE_URL
    },
  }
  const pending: Extraction[] = []
  return h
}

const ownerTexts = (h: Harness) =>
  h.sent.filter((s) => s.chatId === `chat-${OWNER}`).map((s) => s.text)
const lastOwnerText = (h: Harness) => ownerTexts(h).at(-1) ?? ''
const phoneTexts = (h: Harness, phone: string) =>
  h.sent.filter((s) => s.chatId === `chat-${phone}`).map((s) => s.text)
const ownerOnly = (h: Harness) =>
  assert.equal(h.sent.filter((s) => s.chatId !== `chat-${OWNER}`).length, 0, 'owner-private reply')

// A private link is one-time and secret-shaped: google.html#<43 base64url>.
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/
const GOOGLE_LINK_RE = /https:\/\/aurelia\.amber\.systems\/google\.html#([A-Za-z0-9_-]{43})\b/g
type GoogleLink = { url: string; token: string }

const linksIn = (text: string): GoogleLink[] =>
  [...text.matchAll(GOOGLE_LINK_RE)].map((m) => ({ url: m[0], token: m[1] }))
const linkCount = (text: string) => linksIn(text).length
const URL_RE = /https?:\/\/[^\s<>"“”]+/g
const urls = (text: string) => text.match(URL_RE) ?? []
const urlCount = (text: string) => urls(text).length

/** A pairing code is a secret: never echoed, never stored, never replayed. */
function assertNoCode(text: string, code: string) {
  assert.ok(!text.includes(code), 'the legacy pairing code is never echoed back')
  assert.doesNotMatch(text, /\b[0-9A-F]{12}\b/i, 'no pairing-shaped secret in the reply')
}

/** Replies and captured IO must never carry provider credentials. */
function assertNoCredential(text: string) {
  assert.doesNotMatch(text, /test-client-secret|client_secret|refresh_token|access_token/i)
}

type ThinkCall = { text: string; context: Context }

/** Record every model thought, answering with a plain chat reply. */
function recordThink(h: Harness): ThinkCall[] {
  const calls: ThinkCall[] = []
  h.io.think = async (text, context) => {
    calls.push({ text, context: { ...context, reminders: [...context.reminders] } })
    return { kind: 'chat', reply: 'Noted — I’ll keep that in mind.' }
  }
  return calls
}

const mentions = (calls: ThinkCall[], secret: string) =>
  calls.some((c) => c.text.includes(secret) || JSON.stringify(c.context).includes(secret))

/** The first reply must name the assistant in lowercase, not just via a URL. */
function assertIntro(text: string) {
  const prose = text.replace(GOOGLE_LINK_RE, ' ')
  assert.match(prose, /\baurelia\b/, 'first reply introduces aurelia by name')
  assert.doesNotMatch(text, /Aurelia/, 'the name stays lowercase')
}

/** A later reply may mention aurelia, but it never introduces her a second time. */
function assertNoRepeatedIntro(text: string) {
  assert.doesNotMatch(
    text.replace(GOOGLE_LINK_RE, ' '),
    /I[’']m aurelia|it[’']s aurelia/i,
    'the introduction is a one-off',
  )
}

/**
 * A first reply (or an excluded turn) carries neither a private link nor a
 * Google pitch. A plain name mention such as “I won’t ask about Google” is fine
 * as long as it is not an invitation to connect.
 */
function assertNoGoogleOffer(text: string) {
  const prose = text.replace(GOOGLE_LINK_RE, ' ')
  assert.equal(linkCount(text), 0, 'no private Google link')
  assert.equal(urlCount(text), 0, 'no URL at all')
  assert.doesNotMatch(prose, /\boptional\b/i, 'no optional-connection pitch')
  assert.doesNotMatch(
    prose,
    /(?:connect|link|set\s+up).{0,40}(?:google|gmail|calendar|tasks)|(?:google|gmail|calendar|tasks).{0,40}(?:connect|link|set\s+up)/i,
    'no invitation to connect Google',
  )
}

/** The automatic second-turn offer: short, optional and exactly one link. */
function assertGoogleOffer(text: string) {
  const prose = text.replace(GOOGLE_LINK_RE, ' ')
  assert.equal(linkCount(text), 1, 'exactly one optional private link')
  assert.equal(urlCount(text), 1, 'one URL, not a wall of links')
  assert.match(prose, /(?:optional|if you(?:[’']d| would)?(?: ever)? like|if you(?: ever)? want|you can|happy to|feel free)/i, 'the connection is optional')
  assert.match(prose, /(?:google|gmail|calendar|tasks)/i, 'the offer names what can be connected')
  assertNoRepeatedIntro(text)
}

/** Requeue the same inbound provider event twice (redelivery, new job ids). */
async function deliverTwice(h: Harness, input: LinqInput, at: number) {
  await h.store.transaction(async (tx) => {
    await tx.enqueue({ id: `${input.id}-a`, kind: 'linq', payload: input, runAt: at })
    await tx.enqueue({ id: `${input.id}-b`, kind: 'linq', payload: input, runAt: at })
  })
  await h.drain(at)
}

// ---------------------------------------------------------------------------
// private-link browser endpoints
// ---------------------------------------------------------------------------

type PreviewBody = { available?: boolean; stage?: string; phone?: string }

/** Read-only preview: available, ready and the destination phone in E164. */
async function previewLink(h: Harness, token: string) {
  const res = await h.req('/api/google/preview', { body: { token } })
  const body = res.status === 200 ? (await res.json()) as PreviewBody : null
  return { res, body }
}

async function expectReady(h: Harness, token: string) {
  const { res, body } = await previewLink(h, token)
  assert.equal(res.status, 200, 'a live link previews')
  assert.equal(body?.available, true)
  assert.equal(body?.stage, 'ready')
  assert.equal(body?.phone, OWNER, 'the destination number is shown before sign-in')
}

/** POST /connect: Google consent URL plus the usual session cookie. */
async function openGoogle(h: Harness, link: GoogleLink) {
  const res = await h.req('/api/google/connect', { body: { token: link.token } })
  assert.equal(res.status, 200)
  const cookie = res.headers.get('set-cookie')!.split(';')[0]
  assert.match(cookie, /^aurelia_gmail=/)
  const { url } = (await res.json()) as { url: string }
  assert.match(url, /^https:\/\/accounts\.google\.com\//)
  assert.ok(!url.includes(link.token), 'no private token in the Google URL')
  assert.ok(!url.includes(OWNER) && !url.includes('447700000001'), 'no phone in the Google URL')
  const state = new URL(url).searchParams.get('state')!
  return { cookie, url, state }
}

const completeGoogle = (h: Harness, open: { cookie: string; state: string }) =>
  h.req(
    `/api/google/callback?state=${encodeURIComponent(open.state)}&code=fake-auth-code`,
    { cookie: open.cookie },
  )

const planConnection = (h: Harness) =>
  h.store.transaction(async (tx) => {
    const contact = await tx.get<{ planId: string }>(`contact:${sha256(OWNER)}`)
    if (!contact) return null
    return tx.get<string>(`gmail:plan:${contact.planId}`)
  })

/** One link in the text, or a useful assertion failure. */
function oneLink(text: string): GoogleLink {
  const links = linksIn(text)
  assert.equal(links.length, 1, `expected one private Google link, got ${links.length}`)
  assert.match(links[0].token, TOKEN_RE)
  assert.equal(links[0].url, `${GOOGLE_PAGE}#${links[0].token}`)
  return links[0]
}

/** Ask for a fresh link on an owner turn. */
async function requestLink(h: Harness, at: number): Promise<GoogleLink> {
  await h.text(OWNER, 'Can you connect my Google account?', at)
  return oneLink(lastOwnerText(h))
}

// ---------------------------------------------------------------------------
// flows
// ---------------------------------------------------------------------------

/** Owner START + one dinner, optionally with Sam joined. Returns the plan. */
async function startDinner(h: Harness, opts: { sam?: boolean } = {}) {
  await h.text(OWNER, 'START', T0)
  h.queue({ kind: 'change', time: '19:30', quote: '19:30' })
  await h.text(OWNER, 'Dinner at Olive at 19:30', T0 + 1000)
  const onboarding = ownerTexts(h).find((t) => /JOIN [A-Z2-9]{8}/.test(t))
  assert.ok(onboarding, 'onboarding carries a join code')
  const code = /JOIN ([A-Z2-9]{8})/.exec(onboarding!)![1]
  if (opts.sam) await h.text(SAM, `JOIN ${code} Sam`, T0 + 1500)
  return (await h.plan())!
}

/**
 * Owner asks for a link, browser signs in, callback auto-links, and the one
 * confirmation is dispatched. Returns the session and the linked plan.
 */
async function connectGoogle(h: Harness, at: number) {
  const link = await requestLink(h, at)
  const open = await openGoogle(h, link)
  const cb = await completeGoogle(h, open)
  assert.equal(cb.status, 302)
  assert.equal(cb.headers.get('location'), `${GOOGLE_PAGE}#connected`)

  const before = h.sent.length
  await h.drain(T0) // the single confirmation is durable, not inline
  const confirmations = h.sent.slice(before).filter((s) => /Google connected/i.test(s.text))
  assert.equal(confirmations.length, 1, 'exactly one connection confirmation')
  assert.equal(confirmations[0].chatId, `chat-${OWNER}`, 'the confirmation goes to the owner chat only')

  const plan = (await h.plan())!
  const connectionId = await planConnection(h)
  assert.ok(connectionId, 'plan is linked to the connection')
  return { cookie: open.cookie, open, link, planId: plan.planId, connectionId: connectionId! }
}

/** Ask for a preview; returns its exact code and text. */
async function makePreview(h: Harness, at: number, phrase = 'Add buy milk to my tasks') {
  await h.text(OWNER, phrase, at)
  const text = ownerTexts(h).find((t) => /YES G[0-9A-F]{6}/.test(t))
  assert.ok(text, `expected a preview, got: ${JSON.stringify(ownerTexts(h).slice(-2))}`)
  const code = /YES (G[0-9A-F]{6})/.exec(text!)![1]
  return { code, text: text! }
}

const mutationsBefore = (h: Harness, count: number) => assert.equal(mutations(h.calls).length, count)

// ---------------------------------------------------------------------------
// private links: first reply, preview, supersession, connection
// ---------------------------------------------------------------------------

test('first text introduces aurelia without a link; the second ordinary turn offers one', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  assert.equal(ownerTexts(h).length, 1, 'exactly one first reply')
  ownerOnly(h)
  const first = lastOwnerText(h)
  assertIntro(first)
  assert.match(first, /\?|good to hear|keep track|coming up|help/i, 'the greeting is answered, not just branded')
  assertNoGoogleOffer(first)
  assert.ok(await h.plan(), 'the private plan exists for the first text')

  await h.text(OWNER, 'What can you do?', T0 + 1000)
  assert.equal(ownerTexts(h).length, 2, 'one reply per text')
  ownerOnly(h)
  const second = lastOwnerText(h)
  assertGoogleOffer(second)

  const link = oneLink(second)
  await expectReady(h, link.token)
  assert.equal(h.calls.length, 0, 'the offer and the preview are read-only: no Google call')

  // an invalid and an expired-shaped token are gone, not redirectable
  const bad = await h.req('/api/google/preview', { body: { token: 'A'.repeat(43) } })
  assert.equal(bad.status, 410)
  const badConnect = await h.req('/api/google/connect', { body: { token: 'A'.repeat(43) } })
  assert.equal(badConnect.status, 410)
})

test('the automatic Google offer is one-off; explicit requests still work afterwards', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  assertNoGoogleOffer(lastOwnerText(h))

  await h.text(OWNER, 'Thanks', T0 + 1000)
  const offered = lastOwnerText(h)
  assertGoogleOffer(offered)
  const automatic = oneLink(offered)
  await expectReady(h, automatic.token)

  // still unlinked, but the invitation already happened: no repeat, no pitch
  await h.text(OWNER, 'What can you do?', T0 + 2000)
  assert.equal(ownerTexts(h).length, 3)
  assertNoGoogleOffer(lastOwnerText(h))

  // an explicit request is always allowed and supersedes the automatic link
  const explicit = await requestLink(h, T0 + 3000)
  assert.notEqual(explicit.token, automatic.token, 'explicit setup issues a fresh link')
  assert.equal((await previewLink(h, automatic.token)).res.status, 410, 'the automatic link is superseded')
  await expectReady(h, explicit.token)
  assertNoRepeatedIntro(lastOwnerText(h))

  // and the automatic pitch never comes back on later ordinary turns
  await h.text(OWNER, 'Thanks again', T0 + 4000)
  assertNoGoogleOffer(lastOwnerText(h))
})

test('a dinner change is not an ordinary turn: no offer, then the next chat offers once', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  assertNoGoogleOffer(lastOwnerText(h))

  const beforeDinner = h.sent.length
  h.queue({ kind: 'change', time: '19:30', quote: '19:30' })
  await h.text(OWNER, 'Dinner at Olive at 19:30', T0 + 1000)
  const dinnerReplies = h.sent.slice(beforeDinner).map((s) => s.text)
  assert.ok(dinnerReplies.length >= 1, 'the dinner change is acknowledged')
  for (const reply of dinnerReplies) assertNoGoogleOffer(reply)

  // The dinner turn is excluded from the count, so this chat is the second
  // ordinary owner turn and carries the single optional invitation.
  await h.text(OWNER, 'What can you do?', T0 + 2000)
  assertGoogleOffer(lastOwnerText(h))
})

test('each explicit request issues a fresh link and supersedes the old one', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  assertNoGoogleOffer(lastOwnerText(h))

  await h.text(OWNER, 'Can you connect my Google account?', T0 + 1000)
  const first = oneLink(lastOwnerText(h))
  await expectReady(h, first.token)
  assertNoRepeatedIntro(lastOwnerText(h))

  await h.text(OWNER, 'Please connect my Google account', T0 + 2000)
  const second = oneLink(lastOwnerText(h))
  assert.notEqual(second.token, first.token, 'a new link is issued')
  assertNoRepeatedIntro(lastOwnerText(h))

  await h.text(OWNER, 'Please connect my Google account', T0 + 3000)
  const third = oneLink(lastOwnerText(h))
  assert.notEqual(third.token, second.token)
  assert.equal((await previewLink(h, second.token)).res.status, 410, 'the previous link is superseded')
  await expectReady(h, third.token)
})

test('connect returns a Google URL and the callback auto-links with one confirmation', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  assertNoGoogleOffer(lastOwnerText(h))
  const link = await requestLink(h, T0 + 1000)
  await expectReady(h, link.token)

  const open = await openGoogle(h, link)
  const before = h.sent.length
  const cb = await completeGoogle(h, open)
  assert.equal(cb.status, 302)
  assert.equal(cb.headers.get('location'), `${GOOGLE_PAGE}#connected`)
  assert.ok(!cb.headers.get('location')!.includes('447700000001'), 'no phone in the redirect')

  await h.drain(T0)
  const confirmations = h.sent.slice(before).filter(s => /Google connected/i.test(s.text))
  assert.equal(confirmations.length, 1, 'one durable confirmation')
  assert.match(confirmations[0].text, /Google connected/i)
  assert.equal(confirmations[0].chatId, `chat-${OWNER}`, 'only the original chat')
  assertNoCredential(confirmations[0].text)
  assert.ok(!confirmations[0].text.includes('owner@example.com'), 'no email leak')

  const status = (await (await h.req('/api/google/status', { cookie: open.cookie })).json()) as {
    stage: string
    email?: string
    services?: string[]
  }
  assert.equal(status.stage, 'connected')
  assert.equal(status.email, 'owner@example.com')
  assert.deepEqual(new Set(status.services), new Set(['gmail', 'calendar', 'tasks']))
  assert.ok(await planConnection(h), 'the callback linked the plan')

  // the token was consumed: neither preview nor a second connect can reuse it
  assert.equal((await previewLink(h, link.token)).res.status, 410)
  assert.equal((await h.req('/api/google/connect', { body: { token: link.token } })).status, 410)

  // a duplicate callback is answered without confirming twice
  const beforeDuplicate = h.sent.length
  const duplicate = await completeGoogle(h, open)
  assert.equal(duplicate.status, 302)
  assert.match(duplicate.headers.get('location')!, new RegExp(`^${GOOGLE_PAGE}#(?:connected|error)$`))
  await h.drain(T0 + 1000)
  assert.equal(h.sent.length, beforeDuplicate, 'a duplicate callback confirms nothing new')
})

test('a queued connection confirmation is suppressed after disconnect', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  const open = await openGoogle(h, await requestLink(h, T0 + 1000))
  assert.equal((await completeGoogle(h, open)).status, 302)

  const before = h.sent.length
  const disconnect = await h.req('/api/google/disconnect', { body: {}, cookie: open.cookie })
  assert.equal(disconnect.status, 200)
  await h.drain(T0)
  assert.equal(h.sent.length, before, 'no confirmation after the connection was torn down')

  const status = (await (await h.req('/api/google/status', { cookie: open.cookie })).json()) as {
    stage: string
  }
  assert.equal(status.stage, 'idle')
})

test('a queued connection confirmation is suppressed after STOP', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  const open = await openGoogle(h, await requestLink(h, T0 + 1000))
  assert.equal((await completeGoogle(h, open)).status, 302)
  const before = h.sent.length

  // STOP arrives before the queued confirmation is dispatched
  const stoppedAt = Date.now() - 1000
  await h.store.transaction((tx) =>
    tx.enqueue({ id: 'stop-early', kind: 'linq', payload: linq(OWNER, 'STOP', stoppedAt), runAt: stoppedAt }),
  )
  await h.drain(T0)

  assert.equal(h.sent.length, before, 'no confirmation after STOP')
  assert.equal(await h.plan(), null, 'the plan is deleted')
  assert.notEqual(await h.store.transaction((tx) => tx.get<number>(stopKey(OWNER))), null)
  assert.ok(!h.sent.some((s) => /Google connected/i.test(s.text)))
})

test('an existing grant is not replaced by another link or request', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h)
  const connected = await connectGoogle(h, T0 + 2000)
  const linkBefore = await planConnection(h)
  const emailBefore = ((await (await h.req('/api/google/status', { cookie: connected.cookie })).json()) as {
    email?: string
  }).email

  const before = h.sent.length
  await h.text(OWNER, 'Can you connect my Google account?', T0 + 3000)
  const reply = lastOwnerText(h)
  assert.equal(linkCount(reply), 0, 'no new link while already connected')
  assert.ok(h.sent.length - before <= 1, 'at most one short reply')
  assert.equal(await planConnection(h), linkBefore, 'the existing link is untouched')
  assert.equal(
    ((await (await h.req('/api/google/status', { cookie: connected.cookie })).json()) as { email?: string }).email,
    emailBefore,
  )
  assert.ok(!h.sent.slice(before).some((s) => /Google connected/i.test(s.text)), 'no replacement confirmation')

  // a later ordinary turn also gets no automatic invitation: a grant exists
  const beforeChat = h.sent.length
  await h.text(OWNER, 'What can you do?', T0 + 4000)
  assert.equal(h.sent.length, beforeChat + 1)
  assert.equal(linkCount(lastOwnerText(h)), 0, 'no automatic offer while connected')
  assert.equal(await planConnection(h), linkBefore, 'still the same grant')
})

// ---------------------------------------------------------------------------
// private Google commands: a greeting never turns a secret into free text
// ---------------------------------------------------------------------------

test('a pasted private link is never read, opened or echoed', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())
  const think = recordThink(h)

  await h.text(OWNER, 'hi', T0)
  const link = await requestLink(h, T0 + 1000)
  const thinkBefore = think.length
  const readsBefore = h.reads.length
  const sentBefore = h.sent.length

  await h.text(OWNER, link.url, T0 + 2000)

  assert.equal(think.length, thinkBefore, 'a pasted private link never reaches io.think')
  assert.equal(h.reads.length, readsBefore, 'a pasted private link never reaches io.read')
  assert.ok(
    !h.sent.slice(sentBefore).some((s) => s.text.includes(link.token)),
    'the token is never echoed',
  )
  assert.equal(h.calls.filter((c) => c.url.includes('google.html')).length, 0, 'the page is never opened')
  assert.ok(
    !h.sent
      .slice(sentBefore)
      .some((s) => /Simulated check|Luxor browser|I didn’t open that|I couldn’t check that link/i.test(s.text)),
    'the private link is not routed through the public-link checker',
  )
  ownerOnly(h)
})

test('legacy 12-hex pairing code no longer pairs and never reaches a model', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())
  const think = recordThink(h)
  const legacy = '012345abcdef'

  await h.text(OWNER, `Hey aurelia, Connect my Google ${legacy}`, T0)

  assert.equal(think.length, 0, 'the greeted legacy command never reaches io.think')
  assert.equal(h.reads.length, 0, 'the greeted legacy command never reaches io.read')
  const reply = lastOwnerText(h)
  assertNoCode(reply, legacy)
  assert.doesNotMatch(reply, /paired/i)
  assertNoCredential(reply)
  const plan = await h.plan()
  assert.ok(plan, 'a private plan still exists')
  assert.equal(await planConnection(h), null, 'the old code did not pair anything')

  // the exact legacy text is still deterministic and still cannot pair
  await h.text(OWNER, `Connect my Google ${legacy}`, T0 + 1000)
  assert.equal(think.length, 0)
  assert.equal(h.reads.length, 0)
  assertNoCode(lastOwnerText(h), legacy)
  assert.doesNotMatch(lastOwnerText(h), /paired/i)
  assert.equal(await planConnection(h), null)
})

// ---------------------------------------------------------------------------
// a first setup request is setup: intro plus one canonical link
// ---------------------------------------------------------------------------

test('first "Connect my Google Calendar/Tasks" is setup with one link and an intro', { timeout: 30_000 }, async (t) => {
  for (const phrase of [
    'Connect my Google Calendar',
    'Connect my Google Tasks',
    'Hey aurelia, connect my Google Calendar',
  ]) {
    const h = await harness()
    t.after(() => h.close())
    const before = h.sent.length
    await h.text(OWNER, phrase, T0)

    const ownerNew = h.sent.slice(before).filter((s) => s.chatId === `chat-${OWNER}`)
    assert.equal(ownerNew.length, 1, `${phrase}: exactly one reply`)
    assert.equal(h.sent.slice(before).filter((s) => s.chatId !== `chat-${OWNER}`).length, 0)
    const reply = ownerNew[0].text
    assertIntro(reply)
    assert.equal(linkCount(reply), 1, `${phrase}: exactly one canonical link`)
    assert.equal(urlCount(reply), 1, `${phrase}: no second URL`)
    assert.ok(urls(reply)[0]?.startsWith(GOOGLE_PAGE), `${phrase}: the canonical Google link`)
    assert.doesNotMatch(reply, /exact pairing text/i, `${phrase}: not treated as a malformed code`)
    assert.doesNotMatch(reply, /paired/i)
    assertNoCredential(reply)

    const link = oneLink(reply)
    await expectReady(h, link.token)
    assert.equal(await planConnection(h), null, `${phrase}: setup never pairs`)
    const plan = (await h.plan())!
    assert.equal(plan.state.plan.owner, OWNER, `${phrase}: the owner plan exists`)
    const status = (await (await h.req('/api/google/status')).json()) as { stage: string }
    assert.equal(status.stage, 'idle', `${phrase}: no browser session yet`)
  }
})

test('a first setup text without credentials gets an intro and no link', { timeout: 30_000 }, async (t) => {
  const h = await harness({ google: false })
  t.after(() => h.close())

  await h.text(OWNER, 'Connect my Google Calendar', T0)
  assert.equal(ownerTexts(h).length, 1, 'exactly one reply')
  ownerOnly(h)
  const reply = lastOwnerText(h)
  assertIntro(reply)
  assert.equal(linkCount(reply), 0, 'no link without Google configuration')
  assert.equal(urlCount(reply), 0)
  assert.doesNotMatch(reply, /exact pairing text/i)
  assertNoCredential(reply)
})

// ---------------------------------------------------------------------------
// task preview approvals on a linked grant
// ---------------------------------------------------------------------------

test('connected grant: natural task -> exact preview -> YES once, never twice', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h)
  await connectGoogle(h, T0 + 2000)
  mutationsBefore(h, 0)

  const preview = await makePreview(h, T0 + 3000)
  assert.match(preview.text, /Add task "buy milk"/)
  assert.match(preview.text, /within 10 minutes/)
  mutationsBefore(h, 0) // preparing a preview never writes to Google

  for (const separator of ['\n', '\r\n', '\u2028', '\t']) {
    await h.text(OWNER, `YES${separator}${preview.code}`, T0 + 3500)
    assert.equal(mutations(h.calls).length, 0, 'only the exact single-line decision can authorize a write')
  }
  await h.text(OWNER, `YES ${preview.code}`, T0 + 4000)
  assert.match(lastOwnerText(h), /^Done — /)
  assert.match(lastOwnerText(h), /buy milk/)
  assert.equal(mutations(h.calls).length, 1)
  assert.ok(mutations(h.calls)[0].url.startsWith(`${TASKS}/`))
  assert.equal(mutations(h.calls)[0].method, 'POST')

  // same exact approval again: consumed, never applied twice
  await h.text(OWNER, `YES ${preview.code}`, T0 + 5000)
  assert.match(lastOwnerText(h), /already used|expired/i)
  assert.equal(mutations(h.calls).length, 1)
})

test('a member, or the owner from another chat, can never approve the preview', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h, { sam: true })
  await connectGoogle(h, T0 + 2500)
  const preview = await makePreview(h, T0 + 3500)
  mutationsBefore(h, 0)

  // Sam knows the code but is not the owner
  await h.text(SAM, `YES ${preview.code}`, T0 + 4000)
  assert.equal(mutations(h.calls).length, 0, 'a guest cannot approve')
  assert.ok(!ownerTexts(h).some((s) => /^Done — /.test(s)))

  // the owner's own phone, but from a different chat: identity binding drops it
  await h.text(OWNER, `YES ${preview.code}`, T0 + 4500, 'chat-elsewhere')
  assert.equal(mutations(h.calls).length, 0, 'wrong chat cannot approve')

  // the real owner chat still works: the code was not consumed by impostors
  await h.text(OWNER, `YES ${preview.code}`, T0 + 5000)
  assert.match(lastOwnerText(h), /^Done — /)
  assert.equal(mutations(h.calls).length, 1)
})

test('disconnecting before the approved send leaves Google untouched', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h)
  await connectGoogle(h, T0 + 2000)
  const preview = await makePreview(h, T0 + 3000)
  mutationsBefore(h, 0)

  await h.text(OWNER, 'disconnect google', T0 + 4000)
  assert.match(lastOwnerText(h), /disconnected/i)

  await h.text(OWNER, `YES ${preview.code}`, T0 + 5000)
  // disconnect either clears the preview ("already used") or leaves a stale
  // one with no connection ("connect your Google account"); never a write
  assert.match(lastOwnerText(h), /connect your Google account|expired or was already used/i)
  assert.equal(mutations(h.calls).length, 0, 'no Google write after disconnect')
})

test('STOP disconnects Gmail, clears the pending preview and drops a later YES', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h)
  const connected = await connectGoogle(h, T0 + 2000)
  const preview = await makePreview(h, T0 + 3000)

  const before = h.sent.length
  await h.text(OWNER, 'STOP', T0 + 4000)
  assert.equal(h.sent.length, before, 'STOP itself is silent')
  assert.equal(await h.plan(), null, 'plan deleted')
  assert.notEqual(await h.store.transaction((tx) => tx.get<number>(stopKey(OWNER))), null)

  // credentials are torn down (expired or already revoked and deleted)
  const account = await h.store.transaction((tx) =>
    tx.get<GmailAccount>(`gmail:account:${connected.connectionId}`),
  )
  if (account) {
    assert.notEqual(account.stage, 'connected')
    assert.equal(account.planId, undefined)
  }
  assert.equal(
    await h.store.transaction((tx) => tx.get<string>(`gmail:plan:${connected.planId}`)),
    null,
  )
  assert.equal(
    await h.store.transaction((tx) => tx.get(`google-preview:${connected.planId}`)),
    null,
    'pending preview cleared on STOP',
  )

  // a later YES is dropped by the STOP gate: no mutation, nothing sent
  const sentAfterStop = h.sent.length
  await h.text(OWNER, `YES ${preview.code}`, T0 + 5000)
  assert.equal(mutations(h.calls).length, 0)
  assert.equal(h.sent.length, sentAfterStop)
})

// ---------------------------------------------------------------------------
// first private reply: introduction, optional Google offer, decline, retries
// ---------------------------------------------------------------------------

test('an explicit decline turns the automatic offer off; explicit setup still works', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  assert.equal(ownerTexts(h).length, 1, 'exactly one first reply')
  ownerOnly(h)
  assertIntro(lastOwnerText(h))
  assertNoGoogleOffer(lastOwnerText(h))

  // The decline is the second owner turn but is explicitly excluded from the
  // automatic invitation: it must not trigger the one-time private link.
  await h.text(OWNER, 'no thanks, don’t ask about Google', T0 + 1000)
  const declineReply = lastOwnerText(h)
  assert.ok(declineReply, 'the decline is acknowledged')
  assertNoGoogleOffer(declineReply)

  // …and later ordinary turns stay quiet too.
  await h.text(OWNER, 'Thanks', T0 + 2000)
  assertNoGoogleOffer(lastOwnerText(h))

  // An explicit request is always the user's choice, so it still works.
  const link = await requestLink(h, T0 + 3000)
  await expectReady(h, link.token)
  assertNoRepeatedIntro(lastOwnerText(h))

  // The automatic pitch does not return after the explicit request either.
  await h.text(OWNER, 'Thanks again', T0 + 4000)
  assertNoGoogleOffer(lastOwnerText(h))
})

test('a first reminder keeps its answer: intro, no link; the second reminder offers once', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'Remind me to check the oven in 10 minutes', T0)
  assert.equal(ownerTexts(h).length, 1, 'exactly one first reply')
  ownerOnly(h)
  const first = lastOwnerText(h)
  assertIntro(first)
  assertNoGoogleOffer(first)
  assert.match(first, /\bremind\b/i, 'the reminder is still acknowledged')
  assert.match(first, /check the oven/i, 'the request itself is preserved')

  await h.text(OWNER, 'Remind me to call Molly in 20 minutes', T0 + 1000)
  const second = lastOwnerText(h)
  assert.match(second, /call Molly/i, 'the second reminder is acknowledged')
  assertGoogleOffer(second)

  // the offer is one-off: a third reminder is answered without a link
  await h.text(OWNER, 'Remind me to water the plants in 30 minutes', T0 + 2000)
  assert.match(lastOwnerText(h), /water the plants/i)
  assertNoGoogleOffer(lastOwnerText(h))
})

test('a model chat reply keeps its answer; intro first, offer on the second chat', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())
  h.io.think = async () => ({ kind: 'chat', reply: 'Noted — I’ll keep that in mind.' })

  await h.text(OWNER, 'I am planning a picnic', T0)
  assert.equal(ownerTexts(h).length, 1)
  ownerOnly(h)
  const first = lastOwnerText(h)
  assert.match(first, /keep that in mind/, 'the chat answer is preserved')
  assertIntro(first)
  assertNoGoogleOffer(first)

  await h.text(OWNER, 'Thanks', T0 + 1000)
  assert.equal(ownerTexts(h).length, 2)
  const second = lastOwnerText(h)
  assert.match(second, /keep that in mind/, 'later chat answers still work')
  assertGoogleOffer(second)

  await h.text(OWNER, 'Thanks again', T0 + 2000)
  assert.match(lastOwnerText(h), /keep that in mind/, 'later chat answers still work')
  assertNoGoogleOffer(lastOwnerText(h))
})

test('a redelivered first text yields one intro reply and no link', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  const input = linq(OWNER, 'hi', T0)
  await deliverTwice(h, input, T0)

  assert.equal(h.sent.length, 1, 'a duplicate provider event never sends twice')
  ownerOnly(h)
  const reply = h.sent[0].text
  assertIntro(reply)
  assertNoGoogleOffer(reply)
})

test('a redelivered second text yields one reply and one optional link', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  const input = linq(OWNER, 'Thanks', T0 + 1000)
  await deliverTwice(h, input, T0 + 1000)

  assert.equal(h.sent.length, 2, 'the first reply plus exactly one second reply')
  ownerOnly(h)
  const reply = lastOwnerText(h)
  assertGoogleOffer(reply)
  assert.equal(linksIn(ownerTexts(h).join('\n')).length, 1, 'the duplicate never issues a second link')
})

test('a provider retry on the automatic offer yields one reply and one link', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  assert.equal(h.sent.length, 1)

  const send = h.io.send
  let failed = false
  h.io.send = async (chatId, text, key) => {
    if (!failed) {
      failed = true
      throw new Error('provider timeout')
    }
    return send(chatId, text, key)
  }

  await h.text(OWNER, 'Thanks', T0 + 1000)
  assert.equal(h.sent.length, 2, 'the retry does not duplicate the reply')
  ownerOnly(h)
  const reply = lastOwnerText(h)
  assertGoogleOffer(reply)
  assert.equal(linksIn(ownerTexts(h).join('\n')).length, 1, 'the retry does not duplicate the link')
})

test('without Google configuration no turn carries a link', { timeout: 30_000 }, async (t) => {
  const h = await harness({ google: false })
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  assert.equal(ownerTexts(h).length, 1)
  ownerOnly(h)
  const reply = lastOwnerText(h)
  assertIntro(reply)
  assertNoGoogleOffer(reply)

  await h.text(OWNER, 'Thanks', T0 + 1000)
  assert.equal(ownerTexts(h).length, 2)
  assertNoGoogleOffer(lastOwnerText(h))
})

test('STOP then START re-enrols with one fresh intro and no automatic link', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'hi', T0)
  assert.equal(ownerTexts(h).length, 1)
  const afterIntro = h.sent.length

  await h.text(OWNER, 'STOP', T0 + 1000)
  assert.equal(h.sent.length, afterIntro, 'STOP itself is silent')
  assert.equal(await h.plan(), null, 'STOP deletes the plan')

  // a bare greeting while stopped is not an invitation to re-enrol
  await h.text(OWNER, 'hi', T0 + 2000)
  assert.equal(h.sent.length, afterIntro, 'a stopped contact stays silent')

  await h.text(OWNER, 'START', T0 + 3000)
  assert.equal(ownerTexts(h).length, 2, 'START sends exactly one fresh welcome')
  const reply = lastOwnerText(h)
  assertIntro(reply)
  assertNoGoogleOffer(reply)
  assert.notEqual(await h.plan(), null, 'START restores the private plan')

  // START introduces but never pitches; an explicit request still gets a link.
  const link = await requestLink(h, T0 + 4000)
  await expectReady(h, link.token)
  assertNoRepeatedIntro(lastOwnerText(h))
})

test('a joining guest is never invited to connect Google', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h, { sam: true })
  const guest = phoneTexts(h, SAM)
  assert.ok(guest.length >= 1, 'the guest is welcomed')
  for (const text of guest) {
    assert.equal(linkCount(text), 0, 'no Google link to a guest')
    assert.doesNotMatch(text.replace(GOOGLE_LINK_RE, ' '), /\baurelia\b/, 'no owner-style intro to a guest')
    assert.doesNotMatch(text, /connect\s+(?:your\s+)?google/i, 'no Google invite to a guest')
  }

  // a guest pasting the owner's private link, or asking to connect, is dropped
  const ownerLink = await requestLink(h, T0 + 2000)
  await expectReady(h, ownerLink.token)
  const sentBefore = h.sent.length
  const readsBefore = h.reads.length
  await h.text(SAM, ownerLink.url, T0 + 3000)
  await h.text(SAM, 'Connect my Google account', T0 + 3100)
  assert.equal(h.sent.length, sentBefore, 'the guest gets no reply')
  assert.equal(h.reads.length, readsBefore, 'the guest link never reaches the extractor')
  assert.equal(
    h.sent.slice(sentBefore).filter((s) => s.chatId !== `chat-${OWNER}`).length,
    0,
    'nothing is routed to a guest',
  )
})

test('disconnect reply carries no extra Google link', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await h.text(OWNER, 'START', T0)
  const connected = await connectGoogle(h, T0 + 1000)

  const beforeDisconnect = h.sent.length
  await h.text(OWNER, 'disconnect google', T0 + 2000)
  assert.equal(h.sent.length, beforeDisconnect + 1, 'one disconnect reply')
  const disconnected = lastOwnerText(h)
  assert.match(disconnected, /disconnect/i)
  assert.equal(linkCount(disconnected), 0, 'disconnect carries no extra link')
  // a text disconnect revokes the grant; the dead browser session may report
  // 'expired' before it is cleared, never 'connected'
  const stage = ((await (await h.req('/api/google/status', { cookie: connected.cookie })).json()) as {
    stage: string
  }).stage
  assert.match(stage, /^(idle|expired)$/)
})

// ---------------------------------------------------------------------------
// gmail-message jobs
// ---------------------------------------------------------------------------

const bookingMail = (at: number, time = '18:30'): { at: number; text: string } => ({
  at,
  text: `We’ve moved your table at Olive to ${time}. Everything else stays the same.`,
})

test('gmail-message: a relevant change reaches the owner only', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h, { sam: true })
  const { planId, connectionId } = await connectGoogle(h, T0 + 2000)

  const mail = bookingMail(T0 + 3000)
  h.queue({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.gmailMessage(planId, connectionId, 'mail-1', mail.at, mail.text)

  const sentBefore = h.sent.length
  await h.drain(T0 + 4000) // read + apply; the owner alert is coalesced
  await h.drain(T0 + 6000) // alerts/nudges fire

  assert.ok(h.reads.some((r) => r.source === 'email'), 'mail was read as email evidence')
  const ownerNew = h.sent.slice(sentBefore).filter((s) => s.chatId === `chat-${OWNER}`).map((s) => s.text)
  assert.ok(ownerNew.length >= 1, 'the owner hears about a real change')
  assert.ok(ownerNew.some((s) => s.includes('18:30')), 'the owner message names the new time')
  assert.equal(
    h.sent.slice(sentBefore).filter((s) => s.chatId === `chat-${SAM}`).length,
    0,
    'guests never hear about the email directly',
  )
  const after = (await h.plan())!
  assert.equal(after.state.plan.time, '18:30', 'the plan reflects the booking change')
  assert.equal(mutations(h.calls).length, 0, 'ingesting mail writes nothing to Google')
})

test('gmail-message: unrelated mail is ignored silently', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h, { sam: true })
  const { planId, connectionId } = await connectGoogle(h, T0 + 2000)

  h.queue({ kind: 'unrelated', time: null, quote: '' })
  await h.gmailMessage(planId, connectionId, 'mail-2', T0 + 3000, 'Your parcel is ready for collection.')

  const sentBefore = h.sent.length
  await h.drain(T0 + 4000)
  await h.drain(T0 + 6000)

  assert.equal(h.sent.length, sentBefore, 'no owner or guest message for unrelated mail')
  const after = (await h.plan())!
  assert.equal(after.state.plan.time, '19:30', 'the plan is unchanged')
  assert.equal(mutations(h.calls).length, 0)
})

test('gmail-message: an inactive connection is skipped before any read', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h, { sam: true })
  const { planId, connectionId } = await connectGoogle(h, T0 + 2000)

  // owner disconnects Google before the queued mail job is processed
  await h.store.transaction((tx) => disconnectGmail(tx, planId))

  const readsBefore = h.reads.length
  const sentBefore = h.sent.length
  h.queue({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.gmailMessage(planId, connectionId, 'mail-3', T0 + 4000, bookingMail(T0 + 4000).text)
  await h.drain(T0 + 5000)

  assert.equal(
    h.reads.slice(readsBefore).filter((r) => r.source === 'email').length,
    0,
    'inactive connection is gated before the extractor runs',
  )
  assert.equal(h.sent.length, sentBefore, 'nothing is sent')
  const after = (await h.plan())!
  assert.equal(after.state.plan.time, '19:30')
})

test('gmail-message: disconnecting while the mail is read sends nothing', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h, { sam: true })
  const { planId, connectionId } = await connectGoogle(h, T0 + 2000)

  // the owner disconnects Google while the assistant is reading the mail;
  // the dispatch-time recheck must find the connection gone
  h.onRead = async (source) => {
    if (source === 'email') await h.store.transaction((tx) => disconnectGmail(tx, planId))
  }
  h.queue({ kind: 'change', time: '18:30', quote: '18:30' })
  await h.gmailMessage(planId, connectionId, 'mail-4', T0 + 4000, bookingMail(T0 + 4000).text)

  const sentBefore = h.sent.length
  await h.drain(T0 + 5000)
  await h.drain(T0 + 7000)

  assert.equal(h.sent.length, sentBefore, 'no owner or guest message after disconnect')
  assert.equal(mutations(h.calls).length, 0)
})

test('an empty first review sends one private heads-up and later polls stay silent', { timeout: 30_000 }, async (t) => {
  const h = await harness()
  t.after(() => h.close())

  await startDinner(h)
  const link = await requestLink(h, T0 + 2000)
  const open = await openGoogle(h, link)

  const sentBefore = h.sent.length
  const emailReadsBefore = h.reads.filter((r) => r.source === 'email').length
  assert.equal((await completeGoogle(h, open)).status, 302)

  await h.drain(T0 + 3500)
  await h.drain(T0 + 350_000)

  const newSends = h.sent.slice(sentBefore)
  assert.equal(newSends.length, 2)
  assert.match(newSends[0].text, /Google connected/i)
  assert.equal(newSends[1].chatId, `chat-${OWNER}`)
  assert.equal(newSends[1].text, 'I didn’t spot anything that needs your attention. I’ll keep an eye out and let you know if that changes.')
  assert.equal(
    h.reads.filter((r) => r.source === 'email').length,
    emailReadsBefore,
    'an empty inbox never reaches the extractor',
  )
  assert.ok(
    h.calls.some((c) => c.url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages')),
    'the inbox really was polled',
  )
  assert.equal(mutations(h.calls).length, 0, 'polling never writes to Google')
})
