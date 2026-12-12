import { createHash, randomBytes } from 'node:crypto'
import { Router, json } from 'express'
import { z } from 'zod'
import type { Plan } from './live.ts'
import type { Job, Store, Tx } from './store.ts'
import { cloudBrowser, frameInput, type BrowserSession, type Finding } from './browser-session.ts'

// The durable worker owns the browser. A visitor can leave without stopping it.
const results = new Map<string, Finding[]>()
const origin = 'https://aurelia.amber.systems'
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
type Invite = {
  owner: string; chat: string; revision: number; expires: number
  digest: string; phase: 'waiting' | 'human' | 'running'
  session?: string; tick?: string; opening?: boolean; version: number; message?: string; created: number
}
const key = (id: string) => 'handoff:' + id

export async function issueHandoff(tx: Tx, plan: Plan, now: number) {
  if (process.env.PUBLIC_BASE_URL?.replace(/\/+$/, '') !== origin) return null
  if (process.env.LUXOR_MODE !== 'live' || !process.env.LUXOR_API_KEY || !process.env.LUXOR_BROWSER_IMAGE) return null
  const current = await tx.get<Invite>(key(plan.id))
  const token = secret()
  const digest = hash(token)
  // A new invitation to an active browser pauses the agent and rotates the
  // viewer credential. It never extends the lifetime of the paired session.
  if (current?.session && await validHandoff(tx, plan.id, current.digest, now)) {
    await tx.remove('ticket:' + current.digest)
    await tx.put(key(plan.id), { ...current, phase: 'waiting', digest, version: current.version + 1 }, current.expires)
    await tx.put('ticket:' + digest, plan.id, current.expires)
    return { digest, url: origin + '/handoff.html#' + token, rejoin: true }
  }
  if (!await tx.insert('browser-budget:' + hash(plan.owner), true, now + 60_000)) return null
  const expires = now + 15 * 60_000
  const invite: Invite = { owner: hash(plan.owner), chat: hash(plan.ownerChatId),
    revision: plan.revision, created: now, version: 0, digest, expires, phase: 'waiting' }
  await tx.put(key(plan.id), invite, expires)
  await tx.put('ticket:' + digest, plan.id, expires)
  return { digest, url: origin + '/handoff.html#' + token, rejoin: false }
}

export async function validHandoff(tx: Tx, id: string, digest: string, now: number) {
  const doc = await tx.get<Invite>(key(id))
  if (!doc || doc.digest !== digest || doc.expires <= now) return null
  const plan = (await tx.get<{ plan: Plan }>('plan:' + id))?.plan
  if (!plan || doc.owner !== hash(plan.owner) || doc.chat !== hash(plan.ownerChatId) ||
      doc.revision !== plan.revision || await tx.get('stop:' + doc.owner) != null) return null
  if ((await tx.get<number>('resumed:' + doc.owner) ?? 0) > doc.created) return null
  const contact = await tx.get<{ planId: string; chatId: string }>('contact:' + doc.owner)
  if (contact?.planId !== id || contact.chatId !== plan.ownerChatId) return null
  return doc
}

type Tick = { id: string; session: string }
async function schedule(tx: Tx, payload: Tick, runAt: number) {
  const tick = 'browser:' + secret()
  await tx.enqueue({ id: tick, kind: 'browser', payload, runAt })
  return tick
}

// Reserve before paid I/O. A retry can reuse an existing session but never launch twice.
export async function prepareBrowser(store: Store, id: string, digest: string, browser = cloudBrowser) {
  const reservation = await store.transaction(async tx => {
    const doc = await validHandoff(tx, id, digest, Date.now())
    if (!doc || doc.phase !== 'waiting') return 'skip'
    if (doc.session) return browser.connected?.(doc.session) === false ? 'failed' : 'ready'
    if (doc.opening) return 'failed'
    const limit = Number(process.env.LUXOR_DAILY_LIMIT || 20)
    const count = await tx.count(`lab:${Math.floor(Date.now() / 86_400_000)}`, 1)
    if (!Number.isSafeInteger(limit) || count > limit) return 'failed'
    doc.opening = true
    await tx.put(key(id), doc, doc.expires)
    return 'open'
  })
  if (reservation !== 'open') return reservation
  const session = await browser.open().catch(() => null)
  const state = await store.transaction(async tx => {
    const doc = await validHandoff(tx, id, digest, Date.now())
    if (!doc) return 'skip'
    if (!session) return 'failed'
    doc.session = session
    // Also clear ephemeral evidence if the cleanup job stalls.
    setTimeout(() => results.delete(session), Math.max(0, doc.expires - Date.now())).unref()
    doc.tick = await schedule(tx, { id, session }, Date.now() + 15_000)
    await tx.put(key(id), doc, doc.expires)
    return 'ready'
  })
  if (session && state === 'skip') await browser.close(session)
  return state
}

export async function browserTick(store: Store, job: Job, browser = cloudBrowser) {
  const { id, session } = job.payload as Tick
  const current = async (tx: Tx) => {
    const doc = await tx.get<Invite>(key(id))
    return doc?.session === session ? validHandoff(tx, id, doc.digest, Date.now()) : null
  }
  const before = await store.transaction(current)
  if (before && before.tick !== job.id) return
  if (browser.connected?.(session) === false) {
    await store.transaction(async tx => {
      const doc = await current(tx)
      if (!doc) return
      await tx.remove('ticket:' + doc.digest)
      await tx.remove(key(id))
    })
    results.delete(session)
    return
  }
  const findings = before?.phase === 'running' ? await browser.inspect(session).catch(() => null) : undefined
  const active = await store.transaction(async tx => {
    const doc = await current(tx)
    if (!doc) return false
    if (doc.tick !== job.id) return true
    if (findings !== undefined && doc.version === before?.version && doc.phase === 'running') {
      if (findings === null) {
        results.delete(session)
        doc.phase = 'human'
        doc.version++
        doc.message = 'I couldn’t read Google Messages. Check pairing and leave a conversation open, then hand back again.'
      } else {
        results.set(session, findings)
        doc.message = findings.length ? 'Watching for changes.' : 'No plans spotted yet. I’m still watching.'
      }
    }
    doc.tick = await schedule(tx, { id, session }, Math.min(doc.expires, Date.now() + 15_000))
    await tx.put(key(id), doc, doc.expires)
    return true
  })
  if (!active) {
    results.delete(session)
    await browser.close(session)
  }
}

const input = z.strictObject({
  token: z.string().regex(/^[\w-]{43}$/),
  action: z.enum(['join', 'view', 'status', 'pause', 'resume', 'end']),
  version: z.number().int().nonnegative().optional(),
})

export function handoffRouter(store: Store, browser: BrowserSession = cloudBrowser) {
  const router = Router()
  // Frame traffic is never queued or logged. Validate control before and after VM I/O.
  const controls = frameInput.extend({ token: z.string().regex(/^[\w-]{43}$/) })
  router.post('/frame', json({ limit: '8kb', inflate: false }), async (req, res) => {
    if (req.get('origin') !== origin) return res.sendStatus(403)
    const parsed = controls.safeParse(req.body)
    if (!parsed.success) return res.sendStatus(400)
    const { token, ...batch } = parsed.data
    const digest = hash(token)
    const authorized = () => store.transaction(async tx => {
      const id = await tx.get<string>('ticket:' + digest)
      if (!id) return
      const doc = await validHandoff(tx, id, digest, Date.now())
      if (doc && doc.phase !== 'waiting') return doc.session
    })
    const session = await authorized()
    if (!session || browser.connected?.(session) === false) return res.sendStatus(410)
    const frame = await browser.view(session, batch).catch(() => null)
    if (!frame) return res.sendStatus(503)
    if (await authorized() !== session) return res.sendStatus(410)
    res.json(frame)
  })
  router.post('/', json({ limit: '1kb', inflate: false }), async (req, res) => {
    if (req.get('origin') !== origin) return res.sendStatus(403)
    const { token, action, version } = input.parse(req.body)
    const result = await store.transaction(async tx => {
      const digest = hash(token)
      const id = await tx.get<string>('ticket:' + digest)
      if (!id) return
      const doc = await validHandoff(tx, id, digest, Date.now())
      if (!doc?.session || (action === 'join') !== (doc.phase === 'waiting')) return
      const session = doc.session
      let next: string | undefined
      if (action === 'join') {
        await tx.remove('ticket:' + digest)
        next = secret()
        doc.digest = hash(next)
        doc.phase = 'human'
        doc.message = undefined
        await tx.put('ticket:' + doc.digest, id, doc.expires)
      } else if (action === 'end') {
        await tx.remove('ticket:' + digest)
        await tx.remove(key(id))
        results.delete(session)
        if (doc.tick) await tx.cancel(doc.tick)
        await schedule(tx, { id, session }, Date.now())
        return { ended: true } as const
      } else if (action !== 'status' && action !== 'view') {
        if (version !== doc.version || (action === 'pause') !== (doc.phase === 'running')) return { stale: true } as const
        doc.phase = action === 'pause' ? 'human' : 'running'
        doc.version++
        doc.message = action === 'resume' ? 'Checking the open chat and recent previews…' : undefined
        results.delete(session)
        if (action === 'resume') {
          if (doc.tick) await tx.cancel(doc.tick)
          doc.tick = await schedule(tx, { id, session }, Date.now())
        }
      }
      if (action !== 'status') await tx.put(key(id), doc, doc.expires)
      return { next, phase: doc.phase, version: doc.version, expires: doc.expires,
        message: doc.message, findings: results.get(session) ?? [] }
    })
    if (!result) return res.sendStatus(410)
    if ('stale' in result) return res.sendStatus(409)
    res.json(result)
  })
  return router
}
