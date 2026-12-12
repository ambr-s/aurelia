import { createHash } from 'node:crypto'
import express, { type ErrorRequestHandler } from 'express'
import { z } from 'zod'
import type { Turn } from '../shared/contract.ts'
import { AdapterError, SignatureError, verifyLinq } from './adapters.ts'
import { ServiceError } from './inference.ts'
import { inferenceMode } from './model.ts'
import type { Store } from './store.ts'
import { gmailRouter, googleConfigured } from './gmail.ts'
import { handoffRouter } from './handoff.ts'
import { labRouter } from './lab.ts'

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const week = 7 * 86_400_000

export function liveLine() {
  const { LINQ_FROM, LINQ_API_KEY, LINQ_WEBHOOK_SECRET } = process.env
  return LINQ_FROM && /^\+[1-9]\d{6,14}$/.test(LINQ_FROM) && LINQ_API_KEY && LINQ_WEBHOOK_SECRET ? LINQ_FROM : null
}

export function createApp(store: Store) {
  const app = express()
  app.disable('x-powered-by')
  if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1)
  app.use((_req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' })
    next()
  })
  app.get(['/health', '/api/health'], async (_req, res) => {
    await store.transaction(tx => tx.count('live.completed'))
    res.json({ ok: true, inference: inferenceMode(), textConfigured: !!liveLine(),
      mailConfigured: googleConfigured() })
  })
  app.get('/api/turns', async (_req, res) => {
    const turns = await store.transaction(tx => tx.get<Turn[]>('mirror'))
    res.json({ turns: turns?.slice(-5) ?? [] })
  })
  const raw = express.raw({ type: '*/*', limit: '1mb', inflate: false })
  app.post('/webhooks/linq', raw, async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new SignatureError()
    const event = await verifyLinq(req.body, req.headers)
    if (event) {
      const now = Date.now()
      const line = liveLine()
      if (!line) throw new ServiceError(503, 'Text line is not configured.')
      await store.transaction(async tx => {
        const unique = hash(event.id)
        if (!await tx.insert(`in:linq:${unique}`, true, now + week)) return
        if (event.kind === 'text') {
          if (!/^\+[1-9]\d{6,14}$/.test(event.from) || event.from === line || !event.chatId) return
          if (!await tx.insert(`message:${hash(event.messageId)}`, true, now + week)) return
          const sender = hash(event.from)
          if (/^(STOP|DELETE)\b/i.test(event.text.trim())) {
            const key = `stop:${sender}`
            await tx.put(key, Math.max(event.at, await tx.get<number>(key) ?? 0), now + week)
          } else {
            const key = `rate:${sender}:${Math.floor(now / 60_000)}`
            const n = (await tx.get<number>(key) ?? 0) + 1
            if (n > 18) return
            await tx.put(key, n, now + 65_000)
          }
        }
        event.text = event.text.slice(0, 2000)
        const seq = await tx.count('ingress', 1)
        await tx.enqueue({ kind: 'linq', id: `in:${String(seq).padStart(14, '0')}:${unique}`, payload: event, runAt: now })
      })
    }
    res.status(200).json({ ok: true })
  })
  app.get('/handoff.html', (_req, res, next) => {
    res.set({ 'X-Frame-Options': 'DENY', 'Cross-Origin-Opener-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; img-src data:; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" })
    next()
  })
  app.use('/api/handoff', handoffRouter(store))
  app.use('/api/google', gmailRouter(store))
  app.use('/api/sandbox', labRouter(store))
  app.use(['/api', '/webhooks'], (_req, res) => { res.status(404).json({ error: 'Unknown endpoint.' }) })
  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof SignatureError) res.status(401).json({ error: 'Invalid signature.' })
    else if (error instanceof AdapterError) res.status(503).json({ error: 'Webhook not configured.' })
    else if (error instanceof ServiceError) res.status(error.status).json({ error: error.message })
    else if (error instanceof z.ZodError || error?.status === 400) res.status(400).json({ error: 'Please check the time or message and try again.' })
    else if (error?.status === 413) res.status(413).json({ error: 'That message is too long.' })
    else {
      console.error('Request failed', error?.code ?? error?.name ?? 'internal')
      res.status(500).json({ error: 'Couldn’t save that. Try again.' })
    }
  }
  app.use(errorHandler)
  return app
}
