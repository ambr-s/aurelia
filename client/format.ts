import { booking, exampleTime, initialTime, type Evidence, type Name, type Update, type Replay } from '../shared/contract.ts'

// Pure presentation helpers for the client. Kept free of React and DOM so
// they can be unit-tested under node:test.

export const NAMES: Name[] = ['Sam', 'Jo']

/** "19:30" in the viewer's locale, e.g. "7:30 pm". */
export function formatClock(hhmm: string, locale?: string): string {
  const [h, m] = hhmm.split(':').map(Number)
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm
  const d = new Date(2000, 0, 1, h, m)
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(d)
}

/** "18:30" → "6:30 pm" for a full timestamp, using the viewer's zone. */
export function formatWhen(at: number, locale?: string): string {
  if (!Number.isFinite(at)) return ''
  return new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
    day: 'numeric',
    month: 'short',
  }).format(new Date(at))
}

/** Short relative label: "just now", "12m ago", "2h ago", "3d ago". */
export function timeAgo(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.round(h / 24)
  if (d < 7) return `${d}d ago`
  return formatWhen(at)
}

/** Minutes between two HH:mm times (can be negative). */
export function minutesBetween(from: string, to: string): number {
  const parse = (t: string) => {
    const [h, m] = t.split(':').map(Number)
    return h * 60 + m
  }
  return parse(to) - parse(from)
}

/** "Dinner’s an hour earlier." / "Dinner’s an hour later." / "Dinner moved from 19:30 to 18:30." */
export function changeSentence(previous: string | null, time: string): string {
  const prev = previous ?? initialTime
  const delta = minutesBetween(prev, time)
  if (delta === -60) return 'Dinner’s an hour earlier.'
  if (delta === 60) return 'Dinner’s an hour later.'
  if (delta === 0) return `Still ${formatClock(time)}.`
  return `Dinner moved from ${formatClock(prev)} to ${formatClock(time)}.`
}

/**
 * The labelled first-visit scenario: Olive's booking email moves dinner to
 * 18:30 while Jo has already acknowledged the new time in a separate message.
 * Returns null for anything else so callers can fall back to free text.
 */
export function scenarioFor(time: string, acknowledged: Name[]): Update | null {
  if (!/^\d{2}:\d{2}$/.test(time)) return null
  // The replay records confirmations as separate text messages.
  return { text: booking(time), acknowledged }
}

/** The exact update the first-visit auto replay sends. */
export function autoScenario(): Update {
  return scenarioFor(exampleTime, ['Jo'])!
}

/**
 * A labelled unrelated update for the change panel's quick scenarios: a
 * train reschedule whose only time belongs to a different event, so it can
 * never move dinner. No acknowledgement — it is not a reply from anyone.
 */
export function scenarioUnrelated(): Update {
  return {
    text: 'Quick one — my train to the city now leaves at 18:40, not 18:15.',
    acknowledged: [],
  }
}

/**
 * sms: deep link that opens Messages addressed to the demo line with a
 * natural first message prefilled — aurelia is LLM-powered, so no magic
 * word is needed. Null when no live line is configured — callers show
 * honest fallback copy instead of a dead link.
 */
export const TRY_BY_TEXT = 'hey aurelia — remind me to check the oven in 10 minutes'

export function smsHref(line: string | null | undefined, body: string = TRY_BY_TEXT): string | null {
  const digits = lineDigits(line)
  if (!digits) return null
  return `sms:${digits}?&body=${encodeURIComponent(body)}`
}

/**
 * The link-checker deep link. Arriving on /#sandbox opens the lab panel —
 * the dinner replay must not also fire its staged auto scenario there.
 */
export function isSandboxHash(hash: string): boolean {
  return hash === '#sandbox'
}

/** Just the digits of a line, plus a leading + when present — the sms: target. */
export function lineDigits(line: string | null | undefined): string | null {
  if (!line) return null
  const digits = line.replace(/[^\d+]/g, '')
  return digits || null
}

/**
 * The line in a readable form for the text dialog, e.g. "+1 555 010 0199".
 * Falls back to the raw line when nothing dialable can be extracted.
 */
export function smsNumber(line: string): string {
  const digits = lineDigits(line)
  if (!digits) return line.trim()
  const hasPlus = digits.startsWith('+')
  const rest = digits.replace(/^\+/, '')
  // Everything before the last 10 digits is treated as the country prefix —
  // keeps national trunk digits (leading 0/1) out of the grouping.
  const cc = rest.length > 10 ? rest.slice(0, rest.length - 10) : rest.slice(0, 1)
  const local = rest.slice(cc.length)
  // Readable grouping in 3s, except a 4-digit tail is kept whole so a
  // 10-digit national subscriber reads 3-3-4 (2079460958 → 207 946 0958).
  const groups: string[] = []
  let tail = local
  while (tail.length > 4) {
    groups.push(tail.slice(0, 3))
    tail = tail.slice(3)
  }
  if (tail) groups.push(tail)
  // An international-length number without an explicit + is displayed with
  // one anyway — it is how people read dialable numbers.
  const plus = hasPlus || rest.length > 10 ? '+' : ''
  return [plus + cc, ...groups].filter(Boolean).join(' ')
}

export function initialPanelText(view: Pick<Replay, 'evidence' | 'time'>): string {
  const lastEmail = lastEmailEvidence(view.evidence)
  if (lastEmail?.id === 'e1') return booking(exampleTime)
  return lastEmail?.text ?? view.evidence.at(-1)?.text ?? ''
}

/** First names of proposal recipients for button copy, e.g. "Sam" or "Sam and Jo". */
export function recipientNames(view: Pick<Replay, 'proposal'>): string {
  const p = view.proposal
  if (!p || p.recipients.length === 0) return ''
  return p.recipients.join(' and ')
}

/**
 * The most recent email-channel evidence — what the change panel pre-fills
 * with, so the default update is the last booking email rather than the last
 * text message.
 */
export function lastEmailEvidence(evidence: Evidence[]): Evidence | null {
  for (let i = evidence.length - 1; i >= 0; i--) {
    if (evidence[i].via === 'email') return evidence[i]
  }
  return null
}

/** Only suggest a time when the source contains one unambiguous clock. */
export function scenarioAckTime(text: string): string | null {
  const times = text.match(/\b(?:[01]\d|2[0-3]):[0-5]\d\b/g)
  return times?.length === 1 ? times[0] : null
}

/** Map an evidence author to a roster name for avatar rendering. */
export function authorName(author: string): Name | null {
  return author === 'Sam' || author === 'Jo' ? author : null
}

export function isApiError(e: unknown): e is Error {
  return e instanceof Error
}
