import { expect, test } from '@playwright/test'
import { readMessages } from '../server/messages.ts'

test('the live window survives pause and resume without exposing its link in page navigation', async ({ page }) => {
  const secret = 'x'.repeat(43)
  let phase = 'human'
  let version = 0
  const actions: string[] = []
  let typed = ''
  let tab = 0
  const jpeg = (await page.screenshot({ type: 'jpeg' })).toString('base64')
  await page.route('**/api/handoff/frame', route => {
    const { token, events } = route.request().postDataJSON()
    expect(token).toBe('y'.repeat(43))
    for (const event of events) {
      if (event.type === 'text') typed += event.text
      if (event.type === 'switch') tab = event.index
    }
    return route.fulfill({ json: { site: 'https://messages.google.com', jpeg, revision: 1, index: tab, count: 2 } })
  })
  await page.route('**/api/handoff', route => {
    const { action, token } = route.request().postDataJSON()
    expect(token).toBe(action === 'join' ? secret : 'y'.repeat(43))
    actions.push(action)
    if (action === 'resume' || action === 'pause') {
      phase = action === 'resume' ? 'running' : 'human'
      version++
    }
    return route.fulfill({ json: {
      phase, version, expires: Date.now() + 60000, ended: action === 'end',
      ...(action === 'join' ? { next: 'y'.repeat(43) } : {}),
      findings: phase === 'human' ? [] : [{ kind: 'appointment', body: '<b>dentist</b>', sender: 'group',
        title: 'dentist', date: '2035-04-06', time: '13:00' }],
    } })
  })
  await page.goto('/handoff.html#' + secret)
  await expect(page).toHaveURL(/handoff\.html$/)
  expect(actions).toEqual([])
  await page.locator('#join').click()
  const input = page.locator('#screen')
  await expect(page.locator('#site')).toHaveText('https://messages.google.com')
  await input.click()
  await input.pressSequentially('same window')
  await expect.poll(() => typed).toBe('same window')
  await page.locator('#tabs').selectOption('1')
  await expect.poll(() => tab).toBe(1)
  await page.locator('#toggle').click()
  await expect(page.locator('#state')).toHaveText('aurelia is working')
  await expect(page.locator('article p').first()).toHaveText('<b>dentist</b>')
  await page.locator('summary').click()
  await expect(page.getByLabel('date', { exact: true })).toHaveValue('2035-04-06')
  await expect(input).toBeVisible()
  expect(tab).toBe(1)
  await page.locator('#toggle').click()
  await expect(page.locator('#state')).toHaveText('paused for you')
  await expect(input).toBeVisible()
  expect(tab).toBe(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.locator('#end').click()
  await expect(input).not.toBeVisible()
  expect(actions.filter(action => action !== 'status')).toEqual(['join', 'resume', 'pause', 'end'])
})

test('only read rendered Google Messages evidence, never a login or composer', async ({ page }) => {
  await page.route('https://messages.google.com/**', route => route.fulfill({ contentType: 'text/html', body: `
    <mws-message-wrapper><span class="sender-name">Sam</span><span class="text-msg">dentist 2035-04-06 at 13:00</span></mws-message-wrapper>
    <mws-message-wrapper><span class="text-msg">verification code 123456</span></mws-message-wrapper>
    <mws-conversation-list-item><h3>Book club</h3><span class="snippet">bring snacks</span></mws-conversation-list-item>
    <textarea>unsent draft</textarea>` }))
  await page.goto('https://messages.google.com/web/authentication')
  expect(await page.evaluate(readMessages, 'chat')).toBeNull()
  await page.goto('https://messages.google.com/web/conversations/42')
  expect((await page.evaluate(readMessages, 'chat'))?.texts).toEqual([
    { sender: 'Sam', body: 'dentist 2035-04-06 at 13:00', precise: true },
  ])
  expect((await page.evaluate(readMessages, 'previews'))?.texts).toEqual([
    { sender: 'Book club', body: 'bring snacks', precise: true },
  ])
})

test('guest stream drives the same Chromium tab and rejects input for old pages', async () => {
  const { spawn } = await import('node:child_process')
  const { Readable, Writable } = await import('node:stream')
  const { readFile } = await import('node:fs/promises')
  const { guestChannel } = await import('../server/browser-session.ts')
  const source = await readFile('server/guest-session.cjs', 'utf8')
  // Intercept every URL before navigation. No network or real sign-in.
  const body = `<input style="width:300px;height:80px" oninput="document.querySelector('.text-msg').textContent=this.value">
    <mws-message-wrapper><span class="text-msg">empty</span></mws-message-wrapper>`
  const setup = `await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: ${JSON.stringify(body)} }))`
  const code = readMessages.toString() + '\n' + source
    .replace('const page = await context.newPage()', setup + '\nconst page = await context.newPage()')
    .replace("goto('https://messages.google.com/web/'", "goto('https://messages.google.com/web/conversations/1'")
    .replace('executablePath, headless: true', "args: ['--host-resolver-rules=MAP * ~NOTFOUND'], headless: true")
  const proc = spawn(process.execPath, ['-e', code], { env: { PATH: process.env.PATH, HOME: process.env.HOME } })
  const call = guestChannel({
    stdin: Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
    stdout: Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(proc.stderr) as ReadableStream<Uint8Array>,
  })
  try {
    expect(await call({ type: 'ready' })).toBe(true)
    const first = await call({ type: 'frame', events: [] }) as { jpeg: string; revision: number }
    expect(first.jpeg.length).toBeGreaterThan(100)
    const events = [{ type: 'click', x: 40, y: 30 }, { type: 'text', text: 'dentist 14:00' }]
    await call({ type: 'frame', events, revision: first.revision })
    await call({ type: 'frame', events, revision: first.revision - 1 })
    expect(await call({ type: 'inspect' })).toEqual([{ sender: '', body: 'dentist 14:00', precise: true }])
  } finally { proc.stdin.end() }
})
