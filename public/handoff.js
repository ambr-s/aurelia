const el = selector => document.querySelector(selector)
const storage = 'aurelia.browser'
let token = location.hash.slice(1)
history.replaceState(null, '', location.pathname)
let version, phase, busy, timer, expiry, previous, queued
const error = el('#error')
const frame = el('#screen')
const keyboard = el('#keyboard')
const tabs = el('#tabs')
const events = []
let revision = 0, painting = false, ready = false, repaint

// Each batch belongs to the page that was visible when the owner typed it.
// Don't retry input after a timeout, reload, navigation or tab change.
async function paint() {
  if (!token || painting || document.hidden || !phase) return
  clearTimeout(repaint)
  painting = true
  try {
    const response = await fetch('/api/handoff/frame', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, revision, events: events.splice(0, 32) }),
      signal: AbortSignal.timeout(9000),
    })
    if (!token) return
    if (response.status === 410) return finish('this session is no longer active.')
    if (!response.ok) throw Error()
    const data = await response.json()
    if (!token) return
    if (revision !== data.revision) events.length = 0
    revision = data.revision
    ready = !!data.jpeg
    if (ready) frame.src = 'data:image/jpeg;base64,' + data.jpeg
    else frame.removeAttribute('src')
    el('#site').textContent = data.site || 'waiting for Google…'
    tabs.hidden = data.count < 2
    if (tabs.length !== data.count) {
      tabs.replaceChildren(...Array.from({ length: data.count }, (_, i) => new Option('tab ' + (i + 1), String(i))))
    }
    tabs.value = String(data.index)
  } catch {
    ready = false
    frame.removeAttribute('src')
    events.length = 0
    el('#site').textContent = 'view interrupted · reconnecting…'
  } finally {
    painting = false
    if (token) repaint = setTimeout(paint, events.length ? 0 : ready ? 180 : 1000)
  }
}
function send(event) {
  if (!token || (!ready && event.type !== 'switch') || events.length >= 32) return
  events.push(event)
  if (!painting) void paint()
}
function position(event) {
  const rect = frame.getBoundingClientRect()
  return {
    x: Math.min(1199, Math.max(0, Math.floor((event.clientX - rect.left) * 1200 / rect.width))),
    y: Math.min(779, Math.max(0, Math.floor((event.clientY - rect.top) * 780 / rect.height))),
  }
}
frame.onclick = event => {
  frame.focus({ preventScroll: true })
  send({ type: 'click', ...position(event) })
}
frame.onwheel = event => {
  if (event.ctrlKey) return
  event.preventDefault()
  send({ type: 'scroll', ...position(event), dy: Math.round(Math.max(-1200, Math.min(1200, event.deltaY))) })
}
let touch
frame.ontouchstart = event => { touch = event.touches[0] }
frame.ontouchend = event => {
  if (!touch) return
  const dy = Math.round(touch.clientY - event.changedTouches[0].clientY)
  if (Math.abs(dy) > 12) {
    event.preventDefault()
    send({ type: 'scroll', ...position(touch), dy: Math.sign(dy) * Math.min(1200, Math.abs(dy) * 2) })
  }
  touch = null
}
frame.onkeydown = keyboard.onkeydown = event => {
  if (event.isComposing || event.altKey) return
  const modifier = event.ctrlKey || event.metaKey
  if (modifier && event.key !== 'a') return
  let key = modifier ? 'Control+a' : event.key
  if (key === 'Tab' && event.shiftKey) key = 'Shift+Tab'
  if (['Enter', 'Tab', 'Shift+Tab', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft',
    'ArrowRight', 'Home', 'End', 'Control+a'].includes(key)) {
    event.preventDefault()
    send({ type: 'key', key })
  } else if (key === 'Escape') {
    el('#toggle').focus()
  } else if (key.length === 1 && event.target === frame) {
    event.preventDefault()
    send({ type: 'text', text: key })
  }
}
frame.onpaste = event => {
  event.preventDefault()
  const text = event.clipboardData.getData('text/plain')
  if (text && text.length <= 512) send({ type: 'text', text })
}
keyboard.oninput = event => {
  if (event.isComposing) return
  const text = keyboard.value
  keyboard.value = ''
  if (text && text.length <= 512) send({ type: 'text', text })
  else if (event.inputType === 'deleteContentBackward') send({ type: 'key', key: 'Backspace' })
}
tabs.onchange = () => send({ type: 'switch', index: Number(tabs.value) })
el('#full').onclick = () => document.fullscreenElement ? document.exitFullscreen() : el('#window').requestFullscreen()
el('#full').hidden = !document.fullscreenEnabled
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void paint()
  else events.length = 0
})


function finish(message) {
  clearTimeout(repaint)
  events.length = 0
  clearInterval(timer)
  clearTimeout(expiry)
  token = ''
  sessionStorage.removeItem(storage)
  frame.removeAttribute('src')
  el('#notes').replaceChildren()
  el('main').hidden = el('nav').hidden = el('#intro').hidden = true
  el('#state').textContent = 'session closed'
  error.textContent = message
}

function node(tag, text) {
  const item = document.createElement(tag)
  item.textContent = text
  return item
}

function card(row) {
  const article = node('article', '')
  article.append(node('strong', [row.sender, row.kind].filter(Boolean).join(' · ')), node('p', row.body))
  if (row.kind === 'change') return article
  const details = node('details', '')
  details.append(node('summary', 'review calendar draft'))
  const fields = ['title', 'date', 'time'].map(key => {
    const label = node('label', key)
    const input = document.createElement('input')
    input.type = key === 'title' ? 'text' : key
    input.value = row[key]
    input.required = true
    input.maxLength = 120
    label.append(input)
    details.append(label)
    return input
  })
  const open = node('button', 'open in Google Calendar')
  open.className = 'primary'
  details.append(node('p', 'one hour · ' + Intl.DateTimeFormat().resolvedOptions().timeZone +
    '. check for later changes. only the title and times go to Google. save there to confirm.'), open)
  open.onclick = () => {
    if (!fields.every(input => input.reportValidity())) return
    const [title, date, time] = fields.map(field => field.value.trim())
    const start = new Date(date + 'T' + time)
    if (!title || !(start > new Date()) || start.toTimeString().slice(0, 5) !== time) {
      error.textContent = 'enter a title and a valid future time.'
      return
    }
    const stamp = d => d.toISOString().replace(/[-:]/g, '').replace('.000', '')
    const dates = stamp(start) + '/' + stamp(new Date(+start + 3600000))
    window.open('https://calendar.google.com/calendar/render?' +
      new URLSearchParams({ action: 'TEMPLATE', text: title, dates }), '_blank', 'noopener,noreferrer')
  }
  article.append(details)
  return article
}

async function request(action) {
  if (!token) return
  if (busy) {
    if (action !== 'status') queued = action
    return
  }
  busy = true
  const controls = document.querySelectorAll('header button, #join')
  if (action !== 'status') controls.forEach(button => { button.disabled = true })
  try {
    const response = await fetch('/api/handoff', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, token, version }), signal: AbortSignal.timeout(10000),
    })
    if (response.status === 410) return finish('this link is used, expired or no longer active. text “connect Google Messages” for another.')
    if (!response.ok) throw Error()
    const data = await response.json()
    if (!token) return
    if (data.ended) return finish('aurelia has stopped processing and requested browser shutdown.')
    if (data.next) {
      token = data.next
      sessionStorage.setItem(storage, token)
    }
    version = data.version
    phase = data.phase
    const paused = phase === 'human'
    if (action === 'join' || action === 'view') void paint()
    if (action !== 'status') error.textContent = ''
    el('#intro').hidden = true
    el('main').hidden = el('nav').hidden = false
    el('#state').textContent = paused ? 'paused for you' : 'aurelia is working'
    el('#toggle').textContent = paused ? 'hand back to aurelia' : 'pause aurelia'
    el('#help').textContent = data.message || 'sign in and pair your phone here. open a chat, then hand back when ready. i’ll check the open chat and recent previews.'
    el('#deadline').textContent = 'ends at ' + new Date(data.expires).toLocaleTimeString() + ' even if you leave.'
    const snapshot = JSON.stringify(data.findings)
    if (snapshot !== previous) {
      previous = snapshot
      el('#notes').replaceChildren(...data.findings.map(card))
    }
    timer ??= setInterval(() => request('status'), 3500)
    expiry ??= setTimeout(() => finish('this session has expired.'), Math.max(0, data.expires - Date.now()))
  } catch {
    error.textContent = 'couldn’t confirm the browser state. reconnect or try again.'
  } finally {
    busy = false
    controls.forEach(button => { button.disabled = false })
    if (queued) {
      const action = queued
      queued = null
      void request(action)
    }
  }
}

el('#join').onclick = () => request('join')
el('#refresh').onclick = () => request('view')
el('#toggle').onclick = () => request(phase === 'human' ? 'resume' : 'pause')
el('#end').onclick = () => request('end')
if (!token) {
  token = sessionStorage.getItem(storage)
  if (token) request('view')
  else finish('text “connect Google Messages” to aurelia for a private link.')
}
