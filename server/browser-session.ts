import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import type { Session } from '@luxorai/sandbox'
import { note, readMessages, suggestion } from './messages.ts'

const point = { x: z.int().min(0).max(1199), y: z.int().min(0).max(779) }
export const frameInput = z.strictObject({
  revision: z.int().nonnegative(),
  events: z.array(z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('click'), ...point }),
    z.strictObject({ type: z.literal('scroll'), ...point, dy: z.int().min(-1200).max(1200) }),
    z.strictObject({ type: z.literal('switch'), index: z.int().min(0).max(31) }),
    z.strictObject({ type: z.literal('text'), text: z.string().min(1).max(512) }),
    z.strictObject({ type: z.literal('key'), key: z.enum(['Enter', 'Tab', 'Shift+Tab', 'Backspace', 'Escape',
      'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Control+a']) }),
  ])).max(32),
})
const frame = z.object({ jpeg: z.string().max(1800000), revision: z.int(), site: z.string().max(100),
  index: z.int(), count: z.int() })
const rows = z.array(z.object({ sender: z.string().max(80), body: z.string().max(1500), precise: z.boolean() })).max(85)
export type Finding = { kind: string; sender: string; body: string; title: string; date: string; time: string }
export interface BrowserSession {
  connected?(id: string): boolean
  open(): Promise<string>
  view(id: string, input: z.infer<typeof frameInput>): Promise<z.infer<typeof frame>>
  inspect(id: string): Promise<Finding[] | null>
  close(id: string): Promise<void>
}

// One long-lived, private SDK stream per browser. No listening guest port.
// Serialize requests to keep each frame paired with the correct input batch.
export function guestChannel(proc: Pick<ReturnType<Session['run']>, 'stdin' | 'stdout' | 'stderr'>) {
  const writer = proc.stdin.getWriter()
  const reader = proc.stdout.getReader()
  void proc.stderr.pipeTo(new WritableStream({ write() {} })).catch(() => {})
  const decoder = new TextDecoder()
  let tail = Promise.resolve()
  let pending = 0
  let failed = false
  async function roundTrip(command: object) {
    await writer.write(new TextEncoder().encode(JSON.stringify(command) + '\n'))
    let line = ''
    while (line.length < 2_000_000) {
      const { value, done } = await reader.read()
      if (done) break
      line += decoder.decode(value, { stream: true })
      if (line.endsWith('\n')) return JSON.parse(line)
    }
    throw Error('Browser stream closed')
  }
  return async (command: object, timeout = 7000): Promise<unknown> => {
    if (failed || pending >= 3) throw Error('Browser unavailable')
    pending++
    const task = tail.then(async () => {
      if (failed) throw Error('Browser offline')
      let timer: NodeJS.Timeout | undefined
      try {
        return await Promise.race([roundTrip(command), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('Browser timed out')), timeout)
        })])
      } catch {
        failed = true
        throw Error('Browser stream failed')
      } finally { clearTimeout(timer) }
    })
    tail = task.then(() => {}, () => {})
    try {
      const response = await task
      if (response.failed) throw Error('Browser busy')
      return response.result
    } finally { pending-- }
  }
}

const sessions = new Map<string, { call: ReturnType<typeof guestChannel>; close(): Promise<void> }>()
function channel(id: string) {
  const session = sessions.get(id)
  if (!session) throw Error('Browser offline')
  return session.call
}

export async function closeBrowsers() {
  await Promise.allSettled([...sessions.values()].map(vm => vm.close()))
}

export const cloudBrowser: BrowserSession = {
  connected: id => sessions.has(id),
  async open() {
    const authToken = process.env.LUXOR_API_KEY?.trim()
    const image = process.env.LUXOR_BROWSER_IMAGE?.trim()
    if (!authToken || !image || process.env.LUXOR_MODE !== 'live') throw Error('Luxor unavailable')
    const script = await readFile(new URL('./guest-session.cjs', import.meta.url), 'utf8')
    const { LuxorSandbox } = await import('@luxorai/sandbox')
    const client = new LuxorSandbox({ authToken, timeoutMs: 12000, warningHandler: null })
    let session: Session | undefined
    let registered = false
    try {
      session = await client.create({
        image, waitReady: false, sticky: false, maxDurationMs: 900000, allowInbound: false,
        disableStorageDefaults: true, disableTailnet: true, allowOutbound: true, interceptHttps: false,
        allowDomains: ['messages.google.com', 'accounts.google.com', 'www.google.com',
          'ogs.google.com', 'apis.google.com', '**.gstatic.com', '**.googleapis.com', '**.googleusercontent.com'],
      })
      await session.waitReady(10000, AbortSignal.timeout(10000))
      const proc = session.run(['node', '-e', readMessages.toString() + '\n' + script], {
        streamOnly: true, withSecrets: false, timeoutMs: 900000,
      })
      const call = guestChannel(proc)
      const vm = session
      const close = async () => {
        if (!sessions.delete(vm.id)) return
        try { await vm.close() } finally { client.close() }
      }
      sessions.set(vm.id, { call, close })
      registered = true
      void Promise.resolve(proc).then(close, close).catch(() => {})
      if (await call({ type: 'ready' }, 15000) !== true) throw Error('Browser failed to start')
      return vm.id
    } catch {
      if (registered && session) await this.close(session.id).catch(() => {})
      else {
        await session?.close().catch(() => {})
        client.close()
      }
      throw Error('Luxor browser unavailable')
    }
  },
  async view(id, input) {
    return frame.parse(await channel(id)({ type: 'frame', ...input }))
  },
  async inspect(id) {
    const items = rows.nullable().parse(await channel(id)({ type: 'inspect' }))
    if (!items) return null
    const findings = new Map<string, Finding>()
    for (const row of items) {
      const kind = note(row.body)
      if (kind) findings.set(row.sender + '\n' + row.body, { kind, sender: row.sender,
        body: row.body.slice(0, 400), ...suggestion(row) })
    }
    return [...findings.values()].slice(-25)
  },
  async close(id) {
    await sessions.get(id)?.close()
  },
}
