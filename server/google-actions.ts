// Owner-authorized Google Calendar + Tasks mutations over fixed HTTPS origins.
//
// prepareGoogleAction() performs NO writes: it validates the intent and
// resolves it to a GoogleAction carrying an exact human summary plus the
// target id and etag captured at read time, so the caller can show one exact
// preview before any mutation runs. executeGoogleAction() performs ONLY the
// resolved operation.
//
// Security: the token is a function argument only — never logged, never
// stored in a GoogleAction (which is serializable and credential-free).
// Redirects are refused, requests have a 10s timeout, and thrown
// GoogleActionError messages are user-safe: status codes only, never Google
// response bodies or error details.

import { createHash } from 'node:crypto'

export type GoogleIntent = {
  kind: 'event_create' | 'event_move' | 'task_add' | 'task_complete'
  title: string
  at?: number // requested start, epoch ms
  durationMinutes?: number
  dueDate?: string // YYYY-MM-DD
}

/**
 * Serializable, credential-free description of one approved mutation.
 * `.summary` is the complete exact preview the user confirms: resolved titles,
 * old/new times with dates and timezone, or the task due date.
 */
export type GoogleAction = GoogleIntent & {
  summary: string
  kind: GoogleIntent['kind']
  title: string // resolved (trimmed) title
  actionId?: string // caller-supplied id; seeds the deterministic event id
  calendarEventId?: string
  taskId?: string
  etag?: string // resource version captured at prepare time
  zone?: string // IANA zone used to render summary times
  durationMinutes?: number
  at?: number
}

export class GoogleActionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GoogleActionError'
  }
}

const CALENDAR = 'https://www.googleapis.com/calendar/v3'
// The Tasks API lives on its own origin: tasks.googleapis.com/tasks/v1.
// www.googleapis.com/tasks/v1 is NOT the correct base.
const TASKS = 'https://tasks.googleapis.com/tasks/v1'
const TIMEOUT_MS = 10_000
const MAX_PAGES = 10 // refuse truncated result sets rather than guess
const MAX_DURATION_MIN = 24 * 60
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const KINDS = new Set<GoogleIntent['kind']>([
  'event_create',
  'event_move',
  'task_add',
  'task_complete',
])

const normTitle = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()

// encodeURIComponent leaves ' ( ) * unescaped; resource ids can contain them.
const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

// Declared as a function (not a const arrow) so TS control-flow analysis
// treats calls as never-returning and keeps narrowing after validation.
function fail(msg: string): never {
  throw new GoogleActionError(msg)
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

// Strict YYYY-MM-DD that is also a real calendar date.
function validDate(s: string): boolean {
  const m = DATE_RE.exec(s)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const t = new Date(Date.UTC(y, mo - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
}

// Deterministic lowercase-hex event id (Google base32hex alphabet, no
// hyphens): calendar insert with this id is idempotent, so a retried execute
// cannot create a second event.
function deterministicEventId(actionId: string, at: number, title: string): string {
  return createHash('sha256')
    .update(`aurelia-google-action:${actionId}|${at}|${title}`)
    .digest('hex')
    .slice(0, 26)
}

const dt = (iso: unknown): number | undefined =>
  typeof iso === 'string' && iso ? Date.parse(iso) || undefined : undefined

// "Thu, Dec 17, 2026, 3:00 PM PST" — locale-pinned, zone-explicit rendering.
function fmt(ms: number, zone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZoneName: 'short',
    }).format(new Date(ms))
  } catch {
    return fail(`Unknown timezone "${zone}".`)
  }
}

// "Mon, Dec 14, 2026, 10:00 AM PST – 11:30 AM PST" — end omits the repeated
// date/zone when it lands on the same day in the same zone.
function fmtRange(start: number, end: number, zone: string): string {
  const s = fmt(start, zone)
  try {
    const sameDay =
      new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(start)) ===
      new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(end))
    if (sameDay) {
      const short = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
        timeZoneName: 'short',
      }).format(new Date(end))
      return `${s} – ${short}`
    }
  } catch {
    fail(`Unknown timezone "${zone}".`)
  }
  return `${s} – ${fmt(end, zone)}`
}

// ---------------------------------------------------------------------------
// transport: fixed Google origins only, bearer token arg, no redirects,
// 10s timeout, user-safe errors (no response bodies)
// ---------------------------------------------------------------------------

async function api(
  token: string,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  body?: unknown,
  ifMatch?: string,
): Promise<{ status: number; json: unknown }> {
  const res = await (async () => {
    try {
      return await fetch(url, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(ifMatch ? { 'if-match': ifMatch } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    } catch (e) {
      const name = e instanceof Error ? e.name : ''
      fail(
        name === 'TimeoutError' || name === 'AbortError'
          ? 'Google request timed out.'
          : 'Could not reach Google.',
      )
    }
  })()
  const text = await res.text().catch(() => '')
  let json: unknown = {}
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    json = {}
  }
  if (!res.ok) {
    // Deliberately generic: Google error payloads can echo request data and
    // must never surface in user-facing messages.
    const what =
      res.status === 401 || res.status === 403
        ? 'Google authorization failed.'
        : res.status === 404
          ? 'The Google item was not found or has changed.'
          : res.status === 412
            ? 'That Google item changed since it was previewed.'
            : `Google request failed (HTTP ${res.status}).`
    fail(what)
  }
  return { status: res.status, json }
}

// ---------------------------------------------------------------------------
// resource shapes (only the fields we read)
// ---------------------------------------------------------------------------

type CalEvent = {
  id: string
  etag?: string
  status?: string
  recurringEventId?: string
  recurrence?: unknown[]
  attendees?: unknown[]
  attendeesOmitted?: boolean
  summary?: string
  start?: { dateTime?: string; date?: string; timeZone?: string }
  end?: { dateTime?: string; date?: string; timeZone?: string }
}

type TaskItem = {
  id: string
  etag?: string
  title?: string
  status?: string
  completed?: string
  hidden?: boolean
  due?: string
}

// A movable event must be standalone (not a recurring instance/master),
// confirmed, time-bounded (dateTime on both ends), personal (no attendees —
// events.owned scope cannot see shared calendars anyway, but we also refuse
// anything carrying guests or attendeesOmitted), and still in the future.
function movableEvent(e: CalEvent, now: number): { start: number; end: number } | null {
  if (e.recurringEventId || e.recurrence || e.status !== 'confirmed') return null
  if (e.attendeesOmitted || (e.attendees && e.attendees.length > 0)) return null
  const s = e.start
  const en = e.end
  if (!s?.dateTime || !en?.dateTime || s.date || en.date) return null
  const start = dt(s.dateTime)
  const end = dt(en.dateTime)
  if (start === undefined || end === undefined || end <= start) return null
  if (start <= now) return null
  return { start, end }
}

function matchEvent(e: CalEvent, wanted: string): boolean {
  const t = normTitle(e.summary ?? '')
  if (!t) return false
  return t === wanted || t.includes(wanted)
}

function matchTask(t: TaskItem, wanted: string): boolean {
  const title = normTitle(t.title ?? '')
  if (!title) return false
  return title === wanted || title.includes(wanted)
}

function openTask(t: TaskItem): boolean {
  if (t.hidden) return false
  return t.status !== 'completed' && t.completed === undefined
}

// ---------------------------------------------------------------------------
// prepare: read-only resolution to an exact GoogleAction
// ---------------------------------------------------------------------------

export async function prepareGoogleAction(
  token: string,
  intent: GoogleIntent,
  zone: string,
  now: number,
  actionId: string,
): Promise<GoogleAction> {
  if (!isObj(intent) || !KINDS.has(intent.kind)) fail('Unsupported Google action.')
  // Reject newlines/control chars on the RAW title before whitespace
  // collapsing would hide them.
  if (typeof intent.title === 'string' && /[\r\n\p{Cc}]/u.test(intent.title))
    fail('Title must be a single line of plain text.')
  const title = (intent.title ?? '').trim().replace(/\s+/g, ' ')
  if (!title) fail('A title is required.')
  if (title.length > 1024) fail('Title is too long.')
  if (!zone || typeof zone !== 'string') fail('A timezone is required.')
  fmt(now, zone) // validates the IANA zone up front, before any network call
  if (!Number.isFinite(now)) fail('Invalid clock.')
  if (!actionId || typeof actionId !== 'string') fail('An action id is required.')

  const kind = intent.kind

  if (kind === 'event_create' || kind === 'event_move') {
    if (intent.at === undefined || !Number.isFinite(intent.at))
      fail('A start time is required.')
    const at: number = intent.at
    let duration = intent.durationMinutes ?? 60
    if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_DURATION_MIN)
      fail('Duration must be between 1 minute and 24 hours.')
    duration = Math.round(duration)
    if (at <= now) fail('The start time must be in the future.')

    if (kind === 'event_create') {
      const end = at + duration * 60_000
      return {
        kind,
        actionId,
        title,
        at,
        durationMinutes: duration,
        zone,
        summary: `Create calendar event "${title}" ${fmtRange(at, end, zone)}.`,
      }
    }

    // event_move: locate a unique matching future event in primary calendar.
    // q= bounds the server-side search to the requested title so we never
    // page through the whole calendar; results are still title-matched
    // client-side because q also hits descriptions and attendees.
    const wanted = normTitle(title)
    const items: CalEvent[] = []
    let pageToken: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({
        q: title,
        timeMin: new Date(now).toISOString(),
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '250',
        fields:
          'nextPageToken,items(id,etag,status,recurringEventId,recurrence,attendees,attendeesOmitted,summary,start,end)',
      })
      if (pageToken) q.set('pageToken', pageToken)
      const { json } = await api(
        token,
        'GET',
        `${CALENDAR}/calendars/primary/events?${q.toString()}`,
      )
      if (isObj(json) && Array.isArray(json.items)) {
        for (const it of json.items) if (isObj(it)) items.push(it as CalEvent)
      }
      pageToken = isObj(json) && typeof json.nextPageToken === 'string' ? json.nextPageToken : undefined
      if (!pageToken) break
      if (page === MAX_PAGES - 1)
        fail('Too many calendar events to search safely; narrow the request.')
    }

    const matches = items.filter((e) => {
      if (!matchEvent(e, wanted)) return false
      return movableEvent(e, now) !== null
    })
    // Exact (case-normalized) matches win; otherwise a unique conservative
    // partial match is accepted. Ambiguity at either level refuses.
    const exact = matches.filter((e) => normTitle(e.summary ?? '') === wanted)
    const pool = exact.length ? exact : matches
    if (pool.length === 0)
      fail(`No upcoming calendar event matching "${title}" was found.`)
    if (pool.length > 1)
      fail(
        `${pool.length} upcoming events match "${title}"; use a more specific title.`,
      )
    const ev = pool[0]
    const span = movableEvent(ev, now)!
    const oldZone = ev.start!.timeZone || zone
    const durMin = Math.round((span.end - span.start) / 60_000)
    const newEnd = at + durMin * 60_000
    return {
      kind,
      actionId,
      title: ev.summary!.trim(), // show the FULL resolved title
      at,
      durationMinutes: durMin,
      zone,
      calendarEventId: ev.id,
      etag: ev.etag,
      summary: `Move "${ev.summary!.trim()}" from ${fmt(span.start, oldZone)} to ${fmtRange(at, newEnd, zone)}.`,
    }
  }

  if (kind === 'task_add') {
    if (intent.dueDate !== undefined && !validDate(intent.dueDate))
      fail('Due date must be a real YYYY-MM-DD date.')
    return {
      kind,
      actionId,
      title,
      dueDate: intent.dueDate,
      summary: `Add task "${title}"${intent.dueDate ? ` due ${intent.dueDate}` : ''} to Google Tasks.`,
    }
  }

  // task_complete: unique open task in @default. tasks.list does NOT support
  // the q parameter (unlike events.list), so matching is entirely client-side
  // over a bounded page walk of open tasks.
  const wanted = normTitle(title)
  const items: TaskItem[] = []
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({
      showCompleted: 'false',
      maxResults: '100',
      fields: 'nextPageToken,items(id,etag,title,status,completed,hidden,due)',
    })
    if (pageToken) q.set('pageToken', pageToken)
    const { json } = await api(
      token,
      'GET',
      `${TASKS}/lists/@default/tasks?${q.toString()}`,
    )
    if (isObj(json) && Array.isArray(json.items)) {
      for (const it of json.items) if (isObj(it)) items.push(it as TaskItem)
    }
    pageToken = isObj(json) && typeof json.nextPageToken === 'string' ? json.nextPageToken : undefined
    if (!pageToken) break
    if (page === MAX_PAGES - 1)
      fail('Too many tasks to search safely; narrow the request.')
  }
  const matches = items.filter((t) => openTask(t) && matchTask(t, wanted))
  const exact = matches.filter((t) => normTitle(t.title ?? '') === wanted)
  const pool = exact.length ? exact : matches
  if (pool.length === 0) fail(`No open task matching "${title}" was found.`)
  if (pool.length > 1)
    fail(`${pool.length} open tasks match "${title}"; use a more specific title.`)
  const task = pool[0]
  return {
    kind,
    actionId,
    title: task.title!.trim(),
    taskId: task.id,
    etag: task.etag,
    dueDate: task.due,
    summary: `Complete task "${task.title!.trim()}"${task.due ? ` (due ${task.due.slice(0, 10)})` : ''} in Google Tasks.`,
  }
}

// ---------------------------------------------------------------------------
// execute: perform exactly the resolved operation, nothing else
// ---------------------------------------------------------------------------

export async function executeGoogleAction(
  token: string,
  action: GoogleAction,
): Promise<void> {
  if (!isObj(action) || !KINDS.has(action.kind)) fail('Unsupported Google action.')
  const title = (action.title ?? '').trim().replace(/\s+/g, ' ')
  if (!title) fail('Action is missing a title.')

  if (action.kind === 'event_create') {
    if (action.at === undefined || !Number.isFinite(action.at)) fail('Action is missing a start time.')
    const at: number = action.at
    const duration = action.durationMinutes ?? 60
    if (!Number.isFinite(duration) || duration <= 0) fail('Action has an invalid duration.')
    const zone = action.zone || 'UTC'
    const end = at + Math.round(duration) * 60_000
    // Deterministic lowercase-hex id: retrying the same approved action
    // cannot duplicate.
    await api(token, 'POST', `${CALENDAR}/calendars/primary/events?sendUpdates=none`, {
      id: deterministicEventId(`${action.actionId ?? ''}`, at, title),
      summary: title,
      start: { dateTime: new Date(at).toISOString(), timeZone: zone },
      end: { dateTime: new Date(end).toISOString(), timeZone: zone },
    })
    return
  }

  if (action.kind === 'event_move') {
    if (!action.calendarEventId) fail('Action is missing the event id.')
    const eventId: string = action.calendarEventId
    if (!action.etag) fail('Action is missing the event version.')
    if (action.at === undefined || !Number.isFinite(action.at)) fail('Action is missing a start time.')
    const at: number = action.at
    const duration = action.durationMinutes ?? 60
    if (!Number.isFinite(duration) || duration <= 0) fail('Action has an invalid duration.')
    const zone = action.zone || 'UTC'
    const end = at + Math.round(duration) * 60_000
    // Preserve the event's duration; move only the start instant.
    await api(
      token,
      'PATCH',
      `${CALENDAR}/calendars/primary/events/${enc(eventId)}?sendUpdates=none`,
      {
        start: { dateTime: new Date(at).toISOString(), timeZone: zone },
        end: { dateTime: new Date(end).toISOString(), timeZone: zone },
      },
      action.etag,
    )
    return
  }

  if (action.kind === 'task_add') {
    if (action.dueDate !== undefined && !validDate(action.dueDate))
      fail('Action has an invalid due date.')
    // tasks.insert is not idempotent — exactly one attempt, no retries.
    await api(token, 'POST', `${TASKS}/lists/@default/tasks`, {
      title,
      ...(action.dueDate ? { due: `${action.dueDate}T00:00:00.000Z` } : {}),
    })
    return
  }

  // task_complete
  if (!action.taskId) fail('Action is missing the task id.')
  if (!action.etag) fail('Action is missing the task version.')
  const taskId: string = action.taskId
  await api(
    token,
    'PATCH',
    `${TASKS}/lists/@default/tasks/${enc(taskId)}`,
    { status: 'completed' },
    action.etag,
  )
}
