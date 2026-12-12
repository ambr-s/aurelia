import 'dotenv/config'
import express from 'express'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { openStore } from './store.ts'
import { createApp, liveLine } from './http.ts'
import { reportContact, visitorTag } from './telemetry.ts'
import { inference, reserveModel } from './inference.ts'
import { understand, type Context } from './conversation.ts'
import { sendLinq } from './adapters.ts'
import { processJob } from './worker.ts'
import { closeBrowsers } from './browser-session.ts'
import { shutdownPostHog } from './posthog.ts'
import { log, shutdownLogs } from './logs.ts'

const store = await openStore()
const read = inference(store)
const app = createApp(store)
const server = createServer(app)
const port = Number(process.env.PORT || 3000)
const dev = process.argv.includes('--dev')
const vite = dev ? await (await import('vite')).createServer({ cacheDir: `node_modules/.vite-${port}`, server: {
  middlewareMode: true, hmr: { server }, fs: { deny: ['.env', '.env.*', '**/.git/**', '**/.data/**', '**/server/**', '**/tests/**'] },
} }) : null
// Only the public, validated E.164 line goes into the homepage. A standalone
// static build can run the entire replay without any server configuration.
const line = liveLine()
const visitor = dev ? null : visitorTag()
if (line || visitor) {
  const base = URL.parse(process.env.PUBLIC_BASE_URL || '')
  const built = dev ? null : await readFile('dist/index.html', 'utf8')
  app.get(['/', '/index.html'], async (req, res) => {
    const html = built ?? await vite!.transformIndexHtml(req.originalUrl, await readFile('index.html', 'utf8'))
    const lineTag = line ? `<meta name="aurelia-line" content="${line}">` : ''
    const visitorTemplate = visitor && req.secure && base?.protocol === 'https:' && req.hostname === base.hostname
      ? `<template id="aurelia-visitor">${visitor}</template>` : ''
    res.type('html').send(html.replace('</head>', () => `${lineTag}${visitorTemplate}</head>`))
  })
}
app.get('/google.html', (_req, res, next) => {
  res.set({
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': dev ? "frame-ancestors 'none'" :
      "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'",
  })
  next()
})
app.use(vite?.middlewares ?? express.static('dist'))
server.listen(port, process.env.HOST || '0.0.0.0', () => {
  console.log(`aurelia running at http://localhost:${port}`)
  log('info', 'server_started', { port, mode: dev ? 'dev' : 'production' })
})
const io = { read, send: sendLinq, timezone: process.env.PLAN_TIMEZONE || 'Europe/London',
  think: async (text: string, context: Context) => understand(text, context, await reserveModel(store)) }
let stopping = false
async function drain() {
  let pruneAt = 0
  while (!stopping) {
    try {
      if (Date.now() >= pruneAt) {
        await store.prune(Date.now())
        pruneAt = Date.now() + 900_000
      }
      const job = await store.claim(Date.now())
      if (!job) { await delay(240); continue }
      try {
        if (job.kind === 'contact') await reportContact(job.payload)
        else await processJob(store, job, io)
        await store.finish(job.id)
      } catch {
        console.warn('Worker attempt failed:', job.kind, job.attempts)
        log('warn', 'worker_job_attempt_failed', { job_kind: job.kind, attempts: job.attempts, gave_up: job.attempts >= 4 })
        if (job.attempts >= 4) {
          await store.transaction(tx => tx.count('jobs.failed', 1))
          await store.finish(job.id)
        } else await store.retry(job.id, Date.now() + 500 * 2 ** job.attempts)
      }
    } catch {
      console.error('Worker storage unavailable; retrying')
      log('error', 'worker_storage_unavailable')
      await delay(2000)
    }
  }
}
const worker = drain()
async function stop() {
  if (stopping) return
  stopping = true
  await Promise.all([worker, vite?.close(), new Promise<void>(resolve => server.close(() => resolve()))])
  await closeBrowsers()
  await store.close()
  log('info', 'server_stopped')
  await shutdownLogs()
  await shutdownPostHog()
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
