// Runs in the remote browser. Return only bounded rendered text, never inputs or cookies.
export type Row = { sender: string; body: string; precise: boolean }
export function readMessages(scope: string) {
  if (location.origin !== 'https://messages.google.com' ||
      !/^\/web\/(?:u\/\d+\/)?conversations(?:\/|$)/.test(location.pathname)) return null
  const path = location.pathname
  const inbox = scope === 'previews'
  if (!inbox && !/\/conversations\/[^/]+\/?$/.test(path)) return null
  const { clean } = {
    clean(node: Element | null) { return (node as HTMLElement | null)?.innerText?.replace(/\s+/g, ' ').trim() || '' },
  }
  const rows = [...document.querySelectorAll(inbox
    ? 'mws-conversation-list-item'
    : 'mws-message-wrapper')]
    .filter(row => row.getClientRects().length)
  const texts = []
  for (const row of inbox ? rows.slice(0, 25) : rows.slice(-60)) {
    const sender = clean(row.querySelector(inbox
      ? '.name, .conversation-name, .title, h3'
      : '.sender-name, .participant-name, mws-message-sender'))
    const bubble = row.querySelector(inbox
      ? '.snippet, .conversation-snippet, .latest-message, .preview'
      : '.text-msg, mws-text-message-part, .message-text, [data-message-text]')
    // Fall back to the rendered row if Google changes the inner markup.
    const body = clean(bubble) || clean(row)
    if (body && body.length <= 1500 && !/\b(?:otp|pin|passcode|verification code|security code|one.time|login code|\d{4,8})\b/i.test(body.replace(/\b20\d\d\b/g, ''))) {
      texts.push({ sender: sender.slice(0, 80), body, precise: !!clean(bubble) })
    }
  }
  return { texts, found: rows.length > 0 }
}

export function note(body: string) {
  if (/\b(cancel(?:led|ed)?|called off|postponed|rescheduled|moved|instead|no longer)\b/i.test(body)) return 'change'
  if (/\b(appointment|appt|dentist|doctor|clinic|check[- ]?up|consultation|vaccination|reminder)\b/i.test(body)) return 'appointment or reminder'
  if (/\b(i['’]ll|i will|bring|please|don['’]t forget|pick up|due|need to|send me|remember)\b/i.test(body)) return 'to do'
  if (/\b(meet|meeting|dinner|lunch|brunch|booked|reservation|venue|address|location|gate|flight|train|tonight|tomorrow|\w+day|\d{1,2}:\d\d|\d{1,2}\s?[ap]m)\b/i.test(body)) return 'plan'
  return null
}

// Never infer a relative date from the time of the scan. Leave ambiguous fields editable.
export function suggestion({ body, precise }: Row) {
  const kind = note(body)
  const title = body.match(/\b(dentist|doctor|clinic|consultation|vaccination|meeting|dinner|lunch|brunch|flight|train)\b/i)?.[0]
    || (/\b(appt|appointment)\b/i.test(body) ? 'Appointment' : '')
  const empty = { title, date: '', time: '' }
  if (!precise || kind === 'change' || /\b(not|or|except|was|from|tomorrow|today|tonight)\b/i.test(body)) return empty
  const dates = [...body.matchAll(/\b(20\d\d-\d\d-\d\d)\b/g)]
  const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ')
  const month = '(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)'
  const named = new RegExp('\\b(?:(\\d{1,2}) ' + month + '|' + month + ' (\\d{1,2})),? (20\\d\\d)\\b', 'gi')
  const candidates = dates.map(m => m[1])
  for (const m of body.matchAll(named)) {
    const n = months.indexOf((m[2] || m[3]).toLowerCase().slice(0, 3)) + 1
    candidates.push([m[5], pad(n), pad(m[1] || m[4])].join('-'))
  }
  const date = candidates[0]
  const times = [...body.matchAll(/(?<![:\d])\b(\d{1,2})(?::(\d\d))?\s*([ap]m)\b|(?<![:\d])\b(\d{1,2}):(\d\d)\b/gi)]
  let time = ''
  if (times.length === 1) {
    const [, h, m, suffix, hh, mm] = times[0]
    const hour = suffix ? (+h % 12) + (suffix.toLowerCase() === 'pm' ? 12 : 0) : +hh
    const minute = +(m || mm || 0)
    if ((!suffix || (+h > 0 && +h <= 12)) && hour < 24 && minute < 60) time = pad(hour) + ':' + pad(minute)
  }
  return { title, time, date: candidates.length === 1 && validDate(date) ? date : '' }
}

const pad = (n: number | string) => String(n).padStart(2, '0')
function validDate(date: string) {
  const ms = Date.parse(date + 'T00:00:00Z')
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date
}
