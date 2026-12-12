import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  GoogleActionError,
  executeGoogleAction,
  prepareGoogleAction,
  type GoogleAction,
  type GoogleIntent,
} from '../server/google-actions.ts'

// --- fetch mock ---------------------------------------------------------------

type Handler = (url: string, init: RequestInit) => { status?: number; body?: unknown } | undefined

const realFetch = globalThis.fetch
let handler: Handler = () => undefined
const calls: { url: string; init: RequestInit }[] = []

const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const merged = init ?? {}
  calls.push({ url, init: merged })
  const out = handler(url, merged)
  if (!out) return new Response('{}', { status: 404 })
  return new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200 })
}) as typeof fetch

beforeEach(() => {
  calls.length = 0
  handler = () => undefined
  globalThis.fetch = mockFetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

const CAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'
const TASKS = 'https://tasks.googleapis.com/tasks/v1/lists/@default/tasks'

const jsonHeaders = (init: RequestInit) =>
  (init.headers ?? {}) as Record<string, string>

// --- fixtures -----------------------------------------------------------------

const ZONE = 'America/Los_Angeles'
const NOW = Date.parse('2026-12-12T20:00:00Z') // Sat Dec 12 2026, noon PST
const THU_3PM = Date.parse('2026-12-17T23:00:00Z') // Thu Dec 17, 3:00 PM PST

function calEvent(over: Record<string, unknown> = {}) {
  return {
    id: 'ev1',
    etag: '"cal-etag-1"',
    status: 'confirmed',
    summary: 'Dentist appointment',
    start: { dateTime: '2026-12-14T22:00:00Z', timeZone: ZONE }, // Mon 2 PM PST
    end: { dateTime: '2026-12-14T23:00:00Z', timeZone: ZONE },
    ...over,
  }
}

function taskItem(over: Record<string, unknown> = {}) {
  return {
    id: 'task1',
    etag: '"task-etag-1"',
    title: 'Buy book train tickets',
    status: 'needsAction',
    ...over,
  }
}

const intent = (over: Partial<GoogleIntent>): GoogleIntent => ({
  kind: 'event_create',
  title: 'Standup',
  ...over,
})

async function rejects(p: Promise<unknown>, match: RegExp | string) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof GoogleActionError, `expected GoogleActionError, got ${e}`)
    const m = e.message
    if (typeof match === 'string') assert.ok(m.includes(match), `"${m}" missing "${match}"`)
    else assert.ok(match.test(m), `"${m}" does not match ${match}`)
    return true
  })
}

// --- prepareGoogleAction ------------------------------------------------------

test('event_create resolves a summary with explicit zone start+end and defaults to 60min', async () => {
  const at = Date.parse('2026-12-14T18:00:00Z')
  const a = await prepareGoogleAction('tok', intent({ title: '  Dentist  follow-up ', at }), ZONE, NOW, 'act-1')
  assert.equal(a.kind, 'event_create')
  assert.equal(a.title, 'Dentist follow-up')
  assert.equal(a.at, at)
  assert.equal(a.durationMinutes, 60)
  assert.equal(a.actionId, 'act-1')
  assert.match(a.summary, /Create calendar event "Dentist follow-up"/)
  assert.match(a.summary, /Mon, Dec 14, 2026, 10:00 AM PST – 11:00 AM PST/)
  assert.equal(calls.length, 0) // prepare performs no network IO for creates
})

test('event_create validates inputs before any network call', async () => {
  await rejects(prepareGoogleAction('tok', intent({ title: '   ', at: NOW + 1 }), ZONE, NOW, 'a'), /title/i)
  await rejects(prepareGoogleAction('tok', intent({ title: 'x', at: NOW + 1, durationMinutes: 0 }), ZONE, NOW, 'a'), /Duration/)
  await rejects(prepareGoogleAction('tok', intent({ title: 'x', at: NOW + 1 }), 'Not/AZone', NOW, 'a'), /timezone/i)
  await rejects(prepareGoogleAction('tok', intent({ title: 'x' }), ZONE, NOW, 'a'), /start time/)
  assert.equal(calls.length, 0)
})

test('event_create requires a future start time like event_move', async () => {
  await rejects(
    prepareGoogleAction('tok', intent({ title: 'x', at: NOW - 1000 }), ZONE, NOW, 'a'),
    /future/,
  )
  await rejects(
    prepareGoogleAction('tok', intent({ title: 'x', at: NOW }), ZONE, NOW, 'a'),
    /future/,
  )
})

test('titles with newlines or control characters are refused', async () => {
  for (const bad of ['a\nb', 'a\rb', 'a\tb\x07c']) {
    await rejects(
      prepareGoogleAction('tok', intent({ title: bad, at: NOW + 1 }), ZONE, NOW, 'a'),
      /single line/,
    )
    await rejects(
      prepareGoogleAction('tok', intent({ kind: 'task_add', title: bad }), ZONE, NOW, 'a'),
      /single line/,
    )
  }
})

test('event_move finds unique future event, preserves duration, shows old/new times', async () => {
  handler = (url) => {
    if (url.startsWith(`${CAL}?`)) return { body: { items: [calEvent()] } }
    return undefined
  }
  const a = await prepareGoogleAction(
    'tok',
    intent({ kind: 'event_move', title: 'dentist', at: THU_3PM }),
    ZONE,
    NOW,
    'act-2',
  )
  assert.equal(a.calendarEventId, 'ev1')
  assert.equal(a.etag, '"cal-etag-1"')
  assert.equal(a.title, 'Dentist appointment') // full resolved title
  assert.equal(a.durationMinutes, 60) // preserved from old event
  assert.match(
    a.summary,
    /Move "Dentist appointment" from Mon, Dec 14, 2026, 2:00 PM PST to Thu, Dec 17, 2026, 3:00 PM PST – 4:00 PM PST/,
  )
  assert.equal(calls.length, 1)
  // bounded server-side query: title q + timeMin + explicit fields
  assert.match(calls[0].url, /timeMin=2026-12-12T20%3A00%3A00/)
  assert.match(calls[0].url, /singleEvents=true/)
  assert.match(calls[0].url, /q=dentist/)
  assert.match(calls[0].url, /fields=/)
})

test('event_move matches partial title only when unambiguous', async () => {
  handler = (url) =>
    url.startsWith(`${CAL}?`)
      ? { body: { items: [calEvent({ id: 'a', summary: 'Dentist cleaning' })] } }
      : undefined
  const a = await prepareGoogleAction('tok', intent({ kind: 'event_move', title: 'dentist', at: THU_3PM }), ZONE, NOW, 'a')
  assert.equal(a.calendarEventId, 'a')
  assert.equal(a.title, 'Dentist cleaning')
})

test('event_move refuses ambiguous, missing, and non-unique results', async () => {
  handler = (url) =>
    url.startsWith(`${CAL}?`)
      ? {
          body: {
            items: [
              calEvent({ id: 'a', summary: 'Dentist A' }),
              calEvent({ id: 'b', summary: 'Dentist B', start: { dateTime: '2026-12-15T22:00:00Z' }, end: { dateTime: '2026-12-15T23:00:00Z' } }),
            ],
          },
        }
      : undefined
  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'event_move', title: 'dentist', at: THU_3PM }), ZONE, NOW, 'a'),
    /2 upcoming events match/,
  )

  // identical titles on different events are also non-unique
  handler = (url) =>
    url.startsWith(`${CAL}?`)
      ? {
          body: {
            items: [
              calEvent({ id: 'a', summary: 'Dentist' }),
              calEvent({ id: 'b', summary: 'dentist', start: { dateTime: '2026-12-15T22:00:00Z' }, end: { dateTime: '2026-12-15T23:00:00Z' } }),
            ],
          },
        }
      : undefined
  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'event_move', title: 'dentist', at: THU_3PM }), ZONE, NOW, 'a'),
    /2 upcoming events match/,
  )

  handler = () => ({ body: { items: [calEvent({ summary: 'Unrelated' })] } })
  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'event_move', title: 'dentist', at: THU_3PM }), ZONE, NOW, 'a'),
    /No upcoming calendar event/,
  )

  handler = () => ({ body: { items: [calEvent()] } })
  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'event_move', title: 'dentist', at: NOW - 1000 }), ZONE, NOW, 'a'),
    /future/,
  )
})

test('event_move skips recurring, all-day, attendee, attendeesOmitted and past events', async () => {
  const past = { dateTime: '2026-12-10T22:00:00Z' }
  const items = [
    calEvent({ id: 'rec', summary: 'Dentist recurring', recurringEventId: 'master1', start: { dateTime: '2026-12-15T22:00:00Z' }, end: { dateTime: '2026-12-15T23:00:00Z' } }),
    calEvent({ id: 'allday', summary: 'Dentist all day', start: { date: '2026-12-15' }, end: { date: '2026-12-16' } }),
    calEvent({ id: 'guest', summary: 'Dentist with guest', attendees: [{ email: 'x@y.z' }], start: { dateTime: '2026-12-15T22:00:00Z' }, end: { dateTime: '2026-12-15T23:00:00Z' } }),
    calEvent({ id: 'omitted', summary: 'Dentist shared hidden', attendeesOmitted: true, start: { dateTime: '2026-12-15T22:00:00Z' }, end: { dateTime: '2026-12-15T23:00:00Z' } }),
    calEvent({ id: 'past', summary: 'Dentist past', start: past, end: { dateTime: '2026-12-10T23:00:00Z' } }),
    calEvent({ id: 'cancelled', summary: 'Dentist cancelled', status: 'cancelled', start: { dateTime: '2026-12-15T22:00:00Z' }, end: { dateTime: '2026-12-15T23:00:00Z' } }),
    calEvent({ id: 'ok', summary: 'Dentist real' }),
  ]
  handler = (url) => (url.startsWith(`${CAL}?`) ? { body: { items } } : undefined)
  const a = await prepareGoogleAction('tok', intent({ kind: 'event_move', title: 'dentist', at: THU_3PM }), ZONE, NOW, 'a')
  assert.equal(a.calendarEventId, 'ok')
})

test('event_move refuses when matches span multiple result pages', async () => {
  let n = 0
  handler = (url) => {
    if (!url.startsWith(`${CAL}?`)) return undefined
    n++
    // every page reports another page; the adapter must give up rather than guess
    return { body: { items: [], nextPageToken: `p${n}` } }
  }
  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'event_move', title: 'dentist', at: THU_3PM }), ZONE, NOW, 'a'),
    /Too many calendar events/,
  )
  assert.equal(calls.length, 10)
})

test('task_add resolves due-date semantics and validates the date', async () => {
  const a = await prepareGoogleAction(
    'tok',
    intent({ kind: 'task_add', title: 'Book train tickets', dueDate: '2026-12-20' }),
    ZONE,
    NOW,
    'act-3',
  )
  assert.equal(a.title, 'Book train tickets')
  assert.equal(a.dueDate, '2026-12-20')
  assert.match(a.summary, /due 2026-12-20/)
  assert.equal(calls.length, 0)

  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'task_add', title: 'x', dueDate: '2026-02-30' }), ZONE, NOW, 'a'),
    /YYYY-MM-DD/,
  )
  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'task_add', title: 'x', dueDate: '12/20/2026' }), ZONE, NOW, 'a'),
    /YYYY-MM-DD/,
  )
})

test('task_complete finds unique open task and captures etag + due date', async () => {
  handler = (url) =>
    url.startsWith(`${TASKS}?`)
      ? { body: { items: [taskItem({ due: '2026-12-20T00:00:00.000Z' })] } }
      : undefined
  const a = await prepareGoogleAction('tok', intent({ kind: 'task_complete', title: 'train tickets' }), ZONE, NOW, 'a')
  assert.equal(a.taskId, 'task1')
  assert.equal(a.etag, '"task-etag-1"')
  assert.equal(a.title, 'Buy book train tickets')
  assert.match(a.summary, /Complete task "Buy book train tickets" \(due 2026-12-20\)/)
  assert.match(calls[0].url, /showCompleted=false/)
  // tasks.list does not support q= — matching is client-side
  assert.ok(!/[?&]q=/.test(calls[0].url), 'tasks.list must not send q=')
  assert.match(calls[0].url, /fields=/)
})

test('task_complete skips completed/hidden tasks and refuses ambiguity and non-unique titles', async () => {
  handler = (url) =>
    url.startsWith(`${TASKS}?`)
      ? {
          body: {
            items: [
              taskItem({ id: 'done', title: 'Train tickets done', status: 'completed' }),
              taskItem({ id: 'hid', title: 'Train tickets hidden', hidden: true }),
              taskItem({ id: 'open', title: 'Train tickets' }),
            ],
          },
        }
      : undefined
  const a = await prepareGoogleAction('tok', intent({ kind: 'task_complete', title: 'train tickets' }), ZONE, NOW, 'a')
  assert.equal(a.taskId, 'open')

  handler = () => ({ body: { items: [taskItem({ id: 'a' }), taskItem({ id: 'b', title: 'Buy book train tickets now' })] } })
  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'task_complete', title: 'book train' }), ZONE, NOW, 'a'),
    /open tasks match/,
  )

  // identical titles on two open tasks are non-unique
  handler = () => ({ body: { items: [taskItem({ id: 'a' }), taskItem({ id: 'b' })] } })
  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'task_complete', title: 'Buy book train tickets' }), ZONE, NOW, 'a'),
    /2 open tasks match/,
  )

  handler = () => ({ body: { items: [] } })
  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'task_complete', title: 'nothing' }), ZONE, NOW, 'a'),
    /No open task/,
  )
})

// --- executeGoogleAction ------------------------------------------------------

test('execute event_create POSTs insert with deterministic hex id and explicit zone times', async () => {
  handler = () => ({ status: 200, body: { id: 'x' } })
  const at = Date.parse('2026-12-14T18:00:00Z')
  const a: GoogleAction = {
    kind: 'event_create',
    actionId: 'act-9',
    title: 'Dentist',
    at,
    durationMinutes: 90,
    zone: ZONE,
    summary: 's',
  }
  await executeGoogleAction('tok', a)
  assert.equal(calls.length, 1)
  const { url, init } = calls[0]
  assert.ok(url.startsWith(`${CAL}?sendUpdates=none`))
  assert.equal(init.method, 'POST')
  const headers = jsonHeaders(init)
  assert.equal(headers.authorization, 'Bearer tok')
  const body = JSON.parse(String(init.body))
  // Google event ids: lowercase base32hex, no hyphens
  assert.match(body.id, /^[0-9a-v]{26}$/)
  assert.equal(body.summary, 'Dentist')
  assert.equal(body.start.dateTime, new Date(at).toISOString())
  assert.equal(body.start.timeZone, ZONE)
  assert.equal(body.end.dateTime, new Date(at + 90 * 60_000).toISOString())
  assert.equal(body.end.timeZone, ZONE)
  assert.equal(body.attendees, undefined)
  assert.equal(body.guestsCanInviteOthers, undefined)

  // same actionId -> same deterministic id (retry cannot duplicate)
  calls.length = 0
  await executeGoogleAction('tok', a)
  const again = JSON.parse(String(calls[0].init.body))
  assert.equal(again.id, body.id)
})

test('execute event_move PATCHes start/end preserving duration with quoted If-Match etag', async () => {
  handler = () => ({ status: 200, body: { id: 'ev1' } })
  const a: GoogleAction = {
    kind: 'event_move',
    actionId: 'act-2',
    title: 'Dentist appointment',
    at: THU_3PM,
    durationMinutes: 45,
    zone: ZONE,
    calendarEventId: 'ev1',
    etag: '"cal-etag-1"',
    summary: 's',
  }
  await executeGoogleAction('tok', a)
  assert.equal(calls.length, 1)
  const { url, init } = calls[0]
  assert.equal(init.method, 'PATCH')
  assert.ok(url.startsWith(`${CAL}/ev1?sendUpdates=none`))
  // quotes preserved verbatim in If-Match
  assert.equal(jsonHeaders(init)['if-match'], '"cal-etag-1"')
  const body = JSON.parse(String(init.body))
  assert.equal(body.start.dateTime, new Date(THU_3PM).toISOString())
  assert.equal(body.end.dateTime, new Date(THU_3PM + 45 * 60_000).toISOString())
  assert.equal(body.summary, undefined) // no title/description rewrite
})

test('execute refuses stale etag (412), missing ids and missing etags', async () => {
  handler = () => ({ status: 412, body: { error: { message: 'Precondition Failed' } } })
  const move: GoogleAction = {
    kind: 'event_move', actionId: 'a', title: 't', at: THU_3PM, durationMinutes: 60,
    zone: ZONE, calendarEventId: 'ev1', etag: '"old"', summary: 's',
  }
  await rejects(executeGoogleAction('tok', move), /changed since it was previewed/)

  handler = () => ({ status: 200, body: {} })
  await rejects(
    executeGoogleAction('tok', { kind: 'event_move', actionId: 'a', title: 't', at: THU_3PM, summary: 's' }),
    /event id/,
  )
  // PATCH kinds require an etag at execute time too
  await rejects(
    executeGoogleAction('tok', {
      kind: 'event_move', actionId: 'a', title: 't', at: THU_3PM, durationMinutes: 60,
      zone: ZONE, calendarEventId: 'ev1', summary: 's',
    }),
    /version/,
  )
  await rejects(
    executeGoogleAction('tok', { kind: 'task_complete', actionId: 'a', title: 't', taskId: 'task1', summary: 's' }),
    /version/,
  )
  assert.equal(calls.length, 1) // only the 412 attempt reached the network
})

test('execute task_add POSTs title + RFC3339 due date to the tasks v1 endpoint', async () => {
  handler = () => ({ status: 200, body: { id: 'newtask' } })
  const a: GoogleAction = {
    kind: 'task_add', actionId: 'a', title: 'Buy book train tickets',
    dueDate: '2026-12-20', summary: 's',
  }
  await executeGoogleAction('tok', a)
  assert.equal(calls.length, 1)
  const { url, init } = calls[0]
  assert.ok(url.startsWith(`${TASKS}?`) || url === TASKS)
  assert.equal(init.method, 'POST')
  const body = JSON.parse(String(init.body))
  assert.equal(body.title, 'Buy book train tickets')
  assert.equal(body.due, '2026-12-20T00:00:00.000Z')
})

test('execute task_complete PATCHes status with quoted If-Match etag', async () => {
  handler = () => ({ status: 200, body: {} })
  const a: GoogleAction = {
    kind: 'task_complete', actionId: 'a', title: 'Buy book train tickets',
    taskId: 'task1', etag: '"task-etag-1"', summary: 's',
  }
  await executeGoogleAction('tok', a)
  assert.equal(calls.length, 1)
  const { url, init } = calls[0]
  assert.ok(url.startsWith(`${TASKS}/task1`))
  assert.equal(init.method, 'PATCH')
  assert.equal(jsonHeaders(init)['if-match'], '"task-etag-1"')
  assert.deepEqual(JSON.parse(String(init.body)), { status: 'completed' })
})

test('network failure and HTTP errors become user-safe GoogleActionError without Google details', async () => {
  globalThis.fetch = (async () => {
    throw new Error('socket hangup with token tok SECRET')
  }) as typeof fetch
  await rejects(
    executeGoogleAction('tok', { kind: 'task_add', actionId: 'a', title: 'x', summary: 's' }),
    /Could not reach Google/,
  )

  globalThis.fetch = mockFetch // restore mock for handler path
  handler = () => ({ status: 500, body: { error: { message: 'backend exploded tok SECRET' } } })
  await assert.rejects(
    executeGoogleAction('tok', { kind: 'task_add', actionId: 'a', title: 'x', summary: 's' }),
    (e: unknown) => {
      assert.ok(e instanceof GoogleActionError)
      assert.match(e.message, /HTTP 500/)
      assert.ok(!e.message.includes('backend exploded'), 'must not leak Google error detail')
      assert.ok(!e.message.includes('tok'), 'must not leak token')
      return true
    },
  )
})

test('timeouts are reported without leaking internals', async () => {
  const timeout = new Error('timed out')
  timeout.name = 'TimeoutError'
  globalThis.fetch = (async () => {
    throw timeout
  }) as typeof fetch
  await rejects(
    prepareGoogleAction('tok', intent({ kind: 'event_move', title: 'x', at: THU_3PM }), ZONE, NOW, 'a'),
    /timed out/i,
  )
})

test('GoogleAction stays serializable and credential-free', async () => {
  handler = (url) =>
    url.startsWith(`${CAL}?`)
      ? { body: { items: [calEvent()] } }
      : url.startsWith(`${TASKS}?`)
        ? { body: { items: [taskItem({ due: '2026-12-20T00:00:00.000Z' })] } }
        : undefined
  const move = await prepareGoogleAction('tok', intent({ kind: 'event_move', title: 'dentist', at: THU_3PM }), ZONE, NOW, 'a')
  const done = await prepareGoogleAction('tok', intent({ kind: 'task_complete', title: 'train' }), ZONE, NOW, 'a')
  assert.equal(done.dueDate, '2026-12-20T00:00:00.000Z')
  for (const a of [move, done]) {
    const round = JSON.parse(JSON.stringify(a)) as GoogleAction
    assert.deepEqual(round, a)
    assert.ok(!('token' in a) && !('accessToken' in a))
    assert.equal(typeof a.summary, 'string')
    assert.ok(a.summary.length > 10)
  }
})
