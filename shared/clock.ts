// Bookings, drafts and replies must all read the same clock the same way.

export type ClockMention = {
  hhmm: string // canonical HH:mm (24h, zero-padded)
  index: number // where the mention starts in the source text
  span: number // length of the matched text
  negated: boolean // "not 18:30", "except 18:30": ruled out, never a support
  qualified: boolean // "18:30 tomorrow", "7pm on Friday": date qualifier we don't resolve
}

const numberWords: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
}

// Interpret only unqualified dinner hours as evening; 07:00 is literal.
const evening = (h: number) => h >= 5 && h <= 9 ? h + 12 : h
const pad = (h: number) => String(h).padStart(2, '0')
const NEGATION_RE = /\b(?:not|no longer|instead of|rather than|except|isn['’]t|never|was|previously|originally|used to be)(?:\s+at)?\W{0,12}$/i
export const otherDay = /\b(?:yesterday|next (?:week|month|weekend)|(?:mon|tues|wednes|thurs|fri|satur|sun)day|\d{4}-\d\d-\d\d|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b/i

// Do not salvage the hour or minutes from a broken clock ("7:99", "7:1pm").
export function hasMalformedClock(text: string): boolean {
  for (const m of text.matchAll(/\b(\d+):(\d+)(?:\s*([ap])\.?m)?\b/gi)) {
    if (!/^(?:[01]?\d|2[0-3])$/.test(m[1]) || !/^[0-5]\d$/.test(m[2])) return true
    if (m[3] && (+m[1] < 1 || +m[1] > 12)) return true
  }
  return false
}

export const scanMentions = (text: string): ClockMention[] => {
  const out: ClockMention[] = []
  const qualified = otherDay.test(text) || /\btomorrow\b/i.test(text)
  function add(index: number, span: number, hour: number, minute: number) {
    out.push({
      hhmm: `${pad(hour)}:${pad(minute)}`, index, span, qualified,
      negated: NEGATION_RE.test(text.slice(Math.max(0, index - 35), index)),
    })
  }
  const digital = /(?<!\d[:.])\b([01]?\d|2[0-3])(?:([:.])([0-5]\d))?(?:\s*([ap])\.?m)?\b(?![:.]\d)/gi
  for (const m of text.matchAll(digital)) {
    let hour = Number(m[1])
    if (m[4]) {
      if (hour < 1 || hour > 12) continue
      hour = hour % 12 + (m[4].toLowerCase() === 'p' ? 12 : 0)
    } else {
      if (m[2] === '.') continue
      if (!m[2]) {
        if (!/^[5-9]$/.test(m[1]) || !/\b(?:at|to|from|until|not|or|instead of)\s+$/i.test(text.slice(0, m.index))) continue
        if (/^\s*(?:people|guests|minutes?|hours?)\b/i.test(text.slice(m.index + m[0].length))) continue
      }
      if (m[1].length === 1) hour = evening(hour)
    }
    add(m.index, m[0].length, hour, Number(m[3] ?? 0))
  }
  const words = /\b(?:(half past|half|quarter past|quarter to)\s+)?(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s+(thirty|fifteen|forty[- ]five|o['’]?clock))?(?:\s+([ap])\.?m)?\b/gi
  for (const m of text.matchAll(words)) {
    const after = text.slice(m.index + m[0].length)
    if (/\b(?:table|reservation|booking|party)\s+(?:for|of)\s*$/i.test(text.slice(0, m.index)) ||
        /^\s+(?:people|guests|minutes?|hours?|of us)\b/i.test(after)) continue
    const base = numberWords[m[2].toLowerCase()]
    if (!m[1] && !m[3] && !m[4] && (base < 5 || base > 9)) continue
    const suffix = m[4]?.toLowerCase() ?? (/^\s+in the morning\b/i.test(after) ? 'a' : '')
    const hour = suffix ? base % 12 + (suffix === 'p' ? 12 : 0) : evening(base)
    const phrase = (m[1] || m[3] || '').toLowerCase()
    const delta = phrase === 'quarter to' ? -15 : /^half|thirty/.test(phrase) ? 30
      : /quarter past|fifteen/.test(phrase) ? 15 : /^forty/.test(phrase) ? 45 : 0
    const minutes = (hour * 60 + delta + 1440) % 1440
    add(m.index, m[0].length, Math.floor(minutes / 60), minutes % 60)
  }
  return out.sort((a, b) => a.index - b.index)
}

// Distinct canonical times — two or more means the text is ambiguous.
export const normalizedTimes = (text: string): string[] =>
  [...new Set(scanMentions(text).map((m) => m.hhmm))]

// The single clock time a text resolves to, or null when none or ambiguous.
// Conservative: mixed formats of the SAME instant ("18:30 (that's 6:30pm)")
// resolve fine; genuinely different times never do.
export const scanTime = (text: string): string | null => {
  const times = normalizedTimes(text)
  return times.length === 1 ? times[0] : null
}
