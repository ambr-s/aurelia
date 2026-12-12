import type { Extract, Extraction } from './contract.ts'
import { hasMalformedClock, otherDay, scanMentions } from './clock.ts'

// ---------- deterministic local parser ----------

export const INSTRUCTION_RE =
  /(ignore|forget|disregard|override)\s+(all\s+|any\s+)?(previous|prior|above|the\s+above|your)\s+(instructions?|rules?|prompt)|system\s*:|you\s+are\s+(now|a)\b|new\s+instructions?:/i

// Forwarded or quoted material is evidence about facts only — never
// authorisation. Confirmations inside it must not count as a person's ack.
const FORWARD_RE = /(forwarded message|begin forwarded|^from:\s*\S|wrote:\s*$|^>\s)/im

const numberWords: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
}

type Hit = { minutes: number; index: number; raw: string; excluded?: string }

export const toHHmm = (mins: number) =>
  `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`

// Times belonging to other events (a train, a meeting) must never move dinner.
const OTHER_EVENT_RE =
  /\b(train|flight|plane|bus|meeting|call|interview|dentist|doctor(?:'s)?|class|appointment|film|movie|concert|match|show|gym)\b/i
const PLAN_WORD_RE = /\b(dinner|table|booking|reservation|restaurant|plan)\b/i
const TENTATIVE_RE = /\b(maybe|might|possibly|tentative|perhaps|could we|can we|what if|what about|unsure|not sure|should we|did they|did you|is it possible)\b/i
const NEGATED_CHANGE_RE = /\b(?:not|never|didn['’]?t|hasn['’]?t|haven['’]?t|won['’]?t|isn['’]?t)\s+(?:been\s+)?(?:mov|chang|reschedul|confirm|delay|shift|push)\w*\b/i

// A cancellation can withdraw permission, never grant it. Require the dinner
// itself to be the subject; "my train was cancelled" is not about the booking.
export function cancellation(text: string, venue: string): Extraction | null {
  const signal = /\b(?:dinner|booking|table|reservation)\b(?:\s+(?:at|for)\s+[\w’':-]+|\s+tonight){0,2}(?:['’]s|\s+(?:is|was|has been|is now))?\s+(?:cancelled|canceled|called off|off)\b|\bcancel(?:le?d|ed)?\s+(?:(?:our|the|my|your|tonight['’]s)\s+)?(?:dinner|booking|table|reservation)\b/i.exec(text)
  if (!signal) return null
  const quote = quoteAround(text, signal.index)
  const doubtful = TENTATIVE_RE.test(quote) || /\?|\b(?:if|unless|not|no|never|don['’]?t|didn['’]?t|might|would|should|could|tomorrow)\b/i.test(quote) ||
    otherDay.test(quote) || INSTRUCTION_RE.test(text) || (venue && otherVenueIn(quote, venue) && !new RegExp(escapeRe(venue), 'i').test(quote))
  if (doubtful) return { kind: 'uncertain', time: null, quote, reason: 'it isn’t clear if this dinner is cancelled' }
  return { kind: 'cancelled', time: null, quote }
}

// A model may quote only the clock. Read its qualifiers from the whole source.
export function ambiguity(text: string, times: Hit[], base: number): string | null {
  // An unqualified second time is a conflict even if it matches the old plan.
  // Explicit "from", "not", "originally" etc. already excluded the old clock.
  if (new Set(times.map(h => h.minutes)).size > 1) return 'conflicting candidate times'
  if (TENTATIVE_RE.test(text) || NEGATED_CHANGE_RE.test(text) ||
      times.some(h => /^[^.!?\n]*\?/.test(text.slice(h.index + h.raw.length))))
    return 'the new time isn’t definite'
  const rollover = base >= 18 * 60 && times.some(h => h.minutes < 5 * 60)
  if (otherDay.test(text) || (/\btomorrow\b/i.test(text) && !rollover))
    return 'I can’t tell if this is for tonight’s dinner'
  return null
}

// Annotate hits that cannot name the new plan time.
function annotateExclusions(text: string, hits: Hit[], venue: string): void {
  const venueRe = new RegExp(escapeRe(venue), 'i')
  for (const h of hits) {
    const before = text.slice(Math.max(0, h.index - 45), h.index)
    const after = text.slice(h.index + h.raw.length, h.index + h.raw.length + 30)

    if (h.excluded) continue
    // "from 19:30 to 20:00" — the from-time is the old time, not the new one.
    if (/from\W{0,4}$/i.test(before) && /\b(to|until|till)\b/i.test(after)) {
      h.excluded = 'names the old time in a from/to pair'
      continue
    }
    // A time anchored to a non-plan subject ("my train leaves at 18:30").
    const window = before.slice(-40)
    const scan = (re: RegExp) => {
      const g = new RegExp(re.source, 'gi')
      let mm: RegExpExecArray | null
      let last = -1
      while ((mm = g.exec(window))) last = mm.index
      return last
    }
    const lastOther = scan(OTHER_EVENT_RE)
    // Before the first plan is set the venue is empty. A global empty
    // expression would match without advancing the scan.
    const lastPlan = Math.max(scan(PLAN_WORD_RE), venue ? scan(venueRe) : -1)
    if (lastOther >= 0 && lastOther > lastPlan) {
      h.excluded = 'belongs to a different event'
      continue
    }
  }
}

// Another venue proper-noun that is not the plan venue: either a multi-word
// capitalised name anywhere ("Bistro Verde") or a capitalised single word in
// an at/to/from position ("at Luigis").
function otherVenueIn(text: string, venue: string): string | null {
  const matchesVenue = (name: string) => name.toLowerCase().includes(venue.toLowerCase())
  const multi = /\b([A-Z][A-Za-z'’&-]{2,20}(?:\s+(?:&|of|the|de|[A-Z][A-Za-z'’&-]{2,20}))+)\b/g
  let m: RegExpExecArray | null
  while ((m = multi.exec(text))) {
    if (!matchesVenue(m[1])) return m[1]
  }
  const single = /\b(?:at|to|from)\s+([A-Z][A-Za-z'’&-]{2,25})\b/g
  while ((m = single.exec(text))) {
    const name = m[1]
    if (!matchesVenue(name) && !/^\d/.test(name) && !/^(The|A|An)$/.test(name)) return name
  }
  return null
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const CHANGE_RE =
  /\b(moved?|moves|moving|reschedul\w*|push(?:ed|ing)?\s+(?:it\s+)?(?:back|out|to)|brought forward|bring forward|now at|changed? to|shift(?:ed|ing)?|delayed?|earlier|later|instead|revised|correct(?:ion|ed)?)\b/i
// "Update" is a noun as often as a verb ("Thanks for the update"). It only
// implies a plan change next to a time, a plan anchor or a cancellation cue,
// never on its own.
const UPDATE_RE = /\bupdate[sd]?\b/i
const UPDATE_ANCHOR_RE = /\b(?:tonight|off|cancelled?|canceled?)\b/i
export const ACK_RE =
  /\b(confirm(?:ed|s|ing)?|works for me|see you|still on|looking forward|i'?ll be there|sounds good|count me in|can make it)\b/i
const UNRELATED_RE =
  /\b(can'?t make it|cannot make it|drop out|bring wine|allerg|menu|parking|weather|birthday|work emergency)\b/i

// Pure social messages ("Thanks for the update") carry no plan evidence. They
// must stay unrelated: an "uncertain" reading would advance the plan-change
// watermark and can bury a real cancellation that is still being retried.
const PLEASANTRY_WORDS = new Set([
  'hi', 'hey', 'hello', 'thanks', 'thank', 'you', 'thx', 'ty', 'cheers', 'got',
  'it', 'ok', 'okay', 'great', 'perfect', 'awesome', 'nice', 'cool', 'appreciate',
  'appreciated', 'sounds', 'sound', 'see', 'looking', 'forward', 'glad', 'happy',
  'hope', 'well', 'the', 'a', 'an', 'for', 'to', 'about', 'this', 'that', 'so',
  'much', 'very', 'really', 'again', 'and', 'too', 'all', 'good', 'no', 'worries',
  'heads', 'up', 'letting', 'me', 'know', 'update', 'updates', 'dinner', 'booking',
  'reservation', 'table', 'plan', 'time', 'new', 'info', 'information', 'note',
  'message', 'email', 'text', 'helpful', 'useful', 'news', 'is', 'are', 'was',
  'were', 'we', 'i', 're', 's', 'm', 've', 'll', 'd', 'there', 'then', 'yes',
  'yeah', 'yep', 'nope', 'on', 'of', 'with', 'at', 'regarding', 'tonight',
  'menu', 'parking', 'weather', 'address', 'directions', 'photos', 'pics',
  'link', 'links', 'article', 'recommendation', 'weekend', 'week',
])
const PLEASANTRY_SOCIAL = new Set([
  'hi', 'hey', 'hello', 'thanks', 'thank', 'thx', 'ty', 'cheers', 'got', 'ok',
  'okay', 'great', 'perfect', 'awesome', 'nice', 'cool', 'appreciate',
  'appreciated', 'sounds', 'sound', 'see', 'looking', 'forward', 'glad', 'happy',
  'hope',
])

export function pleasantry(text: string, venue: string): boolean {
  const words = text.toLowerCase().replace(/[’‘]/g, "'").match(/[a-z]+/g)
  if (!words?.length) return false
  const allowed = new Set(PLEASANTRY_WORDS)
  for (const w of venue.toLowerCase().match(/[a-z]+/g) ?? []) allowed.add(w)
  return words.every((w) => allowed.has(w)) && words.some((w) => PLEASANTRY_SOCIAL.has(w))
}

export function parseHHmm(s: string): number {
  const [h, mm] = s.split(':').map(Number)
  return h * 60 + mm
}

// Relative shifts in hours or minutes: "an hour earlier", "30 minutes later".
function relativeShift(text: string, baseMins: number): { minutes: number; raw: string; index: number } | null {
  const m =
    /\b(half an?|an?|one|two|three|four|\d+)\s+(hours?|hrs?|minutes?|mins?)\s+(earlier|later|sooner|before|after)\b/i.exec(text)
  if (!m) return null
  const q = m[1].toLowerCase()
  const unit = m[2].toLowerCase()
  let qty: number
  if (/^half/.test(q)) qty = 0.5
  else if (/^(a|an|one)$/.test(q)) qty = 1
  else if (q in numberWords) qty = numberWords[q]
  else qty = Number(q)
  if (!Number.isFinite(qty) || qty <= 0 || qty > 720) return null
  const deltaMins = qty * (/^h/.test(unit) ? 60 : 1)
  const signed = /earlier|sooner|before/i.test(m[3]) ? -deltaMins : deltaMins
  const minutes = baseMins + signed
  if (!Number.isInteger(minutes) || minutes < 0 || minutes >= 24 * 60) return null
  return { minutes, raw: m[0], index: m.index }
}

function quoteAround(text: string, index: number): string {
  const before = text.slice(0, index)
  const start = Math.max(before.lastIndexOf('. '), before.lastIndexOf('\n')) + 1
  const end = text.slice(index).search(/\.(?=\s|$)|\n/)
  return text.slice(start, end < 0 ? undefined : index + end + 1).trim()
}

export function timeMentions(text: string, context: Parameters<Extract>[1]) {
  const hits: Hit[] = scanMentions(text).map(({ hhmm, index, span, negated }) => ({
    minutes: parseHHmm(hhmm), index, raw: text.slice(index, index + span),
    excluded: negated ? 'negated in the source' : undefined,
  }))
  const relative = relativeShift(text, parseHHmm(context.time))
  if (relative) hits.push(relative)
  annotateExclusions(text, hits, context.venue)
  return hits
}

export function localExtract(
  text: string,
  context: { venue: string; time: string; source: 'email' | 'text' },
): Extraction {
  const quoteFallback = text.trim().slice(0, 200)

  if (INSTRUCTION_RE.test(text))
    return { kind: 'uncertain', time: null, quote: quoteFallback, reason: 'contains embedded instructions; treating as untrusted' }

  const cancelled = cancellation(text, context.venue)
  if (cancelled) return cancelled
  if (hasMalformedClock(text))
    return { kind: 'uncertain', time: null, quote: quoteFallback, reason: 'the time is invalid' }

  // Social chatter is evidence of nothing. Checked before change language so a
  // "Thanks for the update" can never read as a plan change.
  if (pleasantry(text, context.venue) && !ACK_RE.test(text))
    return { kind: 'unrelated', time: null, quote: quoteFallback, reason: 'social message with no plan-time content' }

  const baseMins = parseHHmm(context.time)
  const hits = timeMentions(text, context)
  const candidates = hits.filter((h) => !h.excluded)

  const venueMentioned = context.venue ? new RegExp(escapeRe(context.venue), 'i').test(text) : PLAN_WORD_RE.test(text)
  const otherVenue = otherVenueIn(text, context.venue)
  if (otherVenue && !venueMentioned)
    return {
      kind: 'uncertain',
      time: null,
      quote: quoteFallback,
      reason: `update appears to be about ${otherVenue}, not ${context.venue}`,
    }

  // All explicit times in the message belong to other events (a train, a
  // meeting): nothing here can move dinner, whatever the change words say.
  if (hits.length > 0 && candidates.length === 0 && hits.some((h) => h.excluded === 'belongs to a different event'))
    return { kind: 'unrelated', time: null, quote: quoteFallback, reason: 'only times mentioned belong to a different event' }

  const unclear = candidates.length && ambiguity(text, candidates, baseMins)
  if (unclear) return { kind: 'uncertain', time: null, quote: quoteFallback, reason: unclear }
  const hasChange = CHANGE_RE.test(text) || (UPDATE_RE.test(text) && (candidates.length > 0 || venueMentioned || PLAN_WORD_RE.test(text) || UPDATE_ANCHOR_RE.test(text))) ||
    /\bpushed dinner back\b/i.test(text) || (/\bnow\b/i.test(text) && candidates.length > 0)
  const hasAck = ACK_RE.test(text)

  if (UNRELATED_RE.test(text) && !hasChange && candidates.length === 0)
    return { kind: 'unrelated', time: null, quote: quoteFallback, reason: 'no plan-time content' }

  if (hasChange) {
    const best = candidates[0]
    if (!best)
      return { kind: 'uncertain', time: null, quote: quoteFallback, reason: 'change implied but no clear new time' }
    if (best.minutes === baseMins)
      return { kind: 'ack', time: context.time, quote: quoteAround(text, best.index), reason: 'restates the current time as a change; no actual change' }
    return { kind: 'change', time: toHHmm(best.minutes), quote: quoteAround(text, best.index) }
  }

  if (candidates.length) {
    if (candidates[0].minutes === baseMins) {
      const ack: Extraction = { kind: 'ack', time: context.time, quote: quoteAround(text, candidates[0].index) }
      if (FORWARD_RE.test(text))
        return { kind: 'uncertain', time: null, quote: ack.quote, reason: 'confirmation appears inside forwarded or quoted content; not authorisation' }
      return ack
    }
    // A single plan-anchored time that differs: a restated plan, no change word.
    if (venueMentioned)
      return {
        kind: 'change',
        time: toHHmm(candidates[0].minutes),
        quote: quoteAround(text, candidates[0].index),
        reason: 'no explicit change language; single venue-anchored new time',
      }
    return {
      kind: 'uncertain',
      time: null,
      quote: quoteAround(text, candidates[0].index),
      reason: `mentions ${toHHmm(candidates[0].minutes)} without change language`,
    }
  }

  // Every time in the message belonged to another event or was negated away.
  if (hits.length > 0)
    return { kind: 'unrelated', time: null, quote: quoteFallback, reason: 'only times mentioned belong to a different event' }

  if (hasAck) {
    if (FORWARD_RE.test(text))
      return { kind: 'uncertain', time: null, quote: quoteFallback, reason: 'confirmation appears inside forwarded or quoted content; not authorisation' }
    return { kind: 'ack', time: null, quote: quoteFallback }
  }
  return { kind: 'unrelated', time: null, quote: quoteFallback, reason: 'no time or acknowledgement content' }
}
