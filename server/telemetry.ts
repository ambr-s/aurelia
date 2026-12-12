import { createHmac } from 'node:crypto'
import type { Tx } from './store.ts'

export async function trackEnrollment(tx: Tx, phone: string, now: number) {
  const { MS_INGEST_KEY, MS_HASH_SECRET, MS_PROJECT_ID, MS_TEST_NUMBERS } = process.env
  if (!MS_INGEST_KEY || !MS_HASH_SECRET || !MS_PROJECT_ID) return
  if (MS_TEST_NUMBERS?.split(',').some(n => n.trim() === phone)) return
  const person = 'u_' + createHmac('sha256', MS_HASH_SECRET).update(phone).digest('hex').slice(0, 24)
  if (await tx.insert(`reported:${person}`, true, now + 7 * 86_400_000)) {
    await tx.enqueue({ kind: 'contact', id: `report:${person}`, runAt: now + 5000, payload: person })
  }
}

export async function reportContact(person: unknown) {
  const { MS_PROJECT_ID, MS_INGEST_KEY } = process.env
  if (!MS_PROJECT_ID || !MS_INGEST_KEY || typeof person !== 'string' || !/^u_[0-9a-f]{24}$/.test(person)) return
  const response = await fetch('https://app.merryshipmas.com/api/v1/public/users', {
    method: 'POST', headers: { 'content-type': 'application/json', 'X-MS-Ingest-Key': MS_INGEST_KEY },
    body: JSON.stringify({ project_id: MS_PROJECT_ID, channel: 'linq', hashed_person_id: person }),
    signal: AbortSignal.timeout(2500), redirect: 'error',
  })
  if (!response.ok) throw new Error('Contact report unavailable')
}

// Rebuild the public snippet from its script URL and data attributes only.
// Nothing from the visitor, their replay, or the ingest credential goes into it.
export function visitorTag(snippet = process.env.MS_VISITOR_SCRIPT?.trim()) {
  if (!snippet) return ''
  const attrs = [...snippet.matchAll(/\s(src|data-[\w-]+)\s*=\s*(["'])(.*?)\2/gi)]
  const source = attrs.find(m => m[1].toLowerCase() === 'src')?.[3] ?? snippet
  const url = URL.parse(source.replaceAll('&amp;', '&'))
  if (!url || url.origin !== 'https://app.merryshipmas.com' || url.pathname !== '/u.js' || url.username || url.password) return ''
  // Reject misconfigured public tags that include a server-side credential.
  if ([process.env.MS_HASH_SECRET, process.env.MS_INGEST_KEY].some(secret => secret && snippet.includes(secret))) return ''
  const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const data = attrs.filter(m => /^data-/i.test(m[1])).map(m => ` ${m[1]}="${escape(m[3])}"`).join('')
  return `<script defer src="${escape(url.href)}"${data}></script>`
}
