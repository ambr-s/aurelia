import { expect, test, type Locator, type Page } from '@playwright/test'

// Browser journeys for the aurelia dinner replay. Runs on desktop
// (1440x900) and a 390x844 reduced-motion mobile project against the dev
// server started by playwright.config.ts — an isolated loopback port, an
// in-memory store and all credentials blanked.

function proposalCard(page: Page): Locator {
  return page.getByRole('article', { name: 'Assistant proposal' })
}

function statusCard(page: Page): Locator {
  return page.locator('article.card.status')
}

/** The page must never scroll sideways at any viewport. */
async function expectNoHorizontalOverflow(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    )
    .toBeLessThanOrEqual(1)
}

/** Open the "Change update" panel under the plan history. */
async function openChangePanel(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'change update' }).click()
  const panel = page.getByRole('group', { name: 'Change the update' })
  await expect(panel).toBeVisible()
  return panel
}

// Simulate the public line supplied in the page head. No messaging credentials
// are configured and the tests never follow an sms: link.
const FICTIONAL_LINE = '+15550100199'
// Natural first text — aurelia is LLM-powered, no magic word.
const TRY_TEXT = 'hey aurelia — remind me to check the oven in 10 minutes'
const FICTIONAL_SMS = `sms:+15550100199?&body=${encodeURIComponent(TRY_TEXT)}`
const FICTIONAL_DISPLAY = '+1 555 010 0199'

async function mockConfiguredLine(page: Page) {
  await page.route('/', async route => {
    const response = await route.fetch()
    const html = await response.text()
    await route.fulfill({
      response,
      body: html.replace('</head>', `<meta name="aurelia-line" content="${FICTIONAL_LINE}"></head>`),
    })
  })
}

/** Every locator must sit fully inside the viewport width — nothing clipped sideways. */
async function expectInsideViewportWidth(page: Page, locators: Locator[]) {
  const width = page.viewportSize()!.width
  for (const loc of locators) {
    const box = await loc.boundingBox()
    expect(box, 'expected element to render a box').not.toBeNull()
    expect(box!.x).toBeGreaterThanOrEqual(-1)
    expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1)
  }
}

async function openWithoutAutoReplay(page: Page) {
  await page.goto('/')
  await page.getByRole('status').filter({ hasText: 'replay starts' }).getByRole('button', { name: 'cancel' }).click()
  await expect(statusCard(page)).toContainText('watching for changes')
}

test('first visit: brand, evidence, auto scenario, Sam-only proposal, edit gate, approve, simulated reply', async ({
  page,
}) => {
  await page.goto('/')
  // First visit offers the labelled automatic scenario or an immediate run.
  // Check it before anything else: the 4s countdown may fire while slower
  // assertions run, so the banner must be caught (and cancelled) early.
  const autoBanner = page.getByRole('status').filter({ hasText: 'replay starts' })
  await expect(autoBanner).toBeVisible()
  await expect(autoBanner.getByText(/new booking email/)).toBeVisible()
  await autoBanner.getByRole('button', { name: 'run now' }).click()
  await expect(autoBanner).toBeHidden()
  await expectNoHorizontalOverflow(page)

  // Brand and the labelled scenario context.
  await expect(page.locator('.brand-word')).toHaveText('aurelia')
  await expect(page.getByRole('heading', { name: 'dinner at olive' })).toBeVisible()
  await expect(page.getByText('scenario replay')).toBeVisible()

  // Both the original booking and its correction come from Olive.
  const evidence = page.getByRole('region', { name: 'Source evidence' })
  await expect(evidence).toBeVisible()
  await expect(evidence.getByText('plan history')).toBeVisible()
  const bookings = evidence.getByRole('listitem').filter({ hasText: 'olive bookings' })
  await expect(bookings).toHaveCount(2)
  await expect(bookings.getByText('Your table at Olive is confirmed for 19:30 tonight.')).toBeVisible()
  await expect(bookings.getByText(/We’ve moved your table at Olive to 18:30/)).toBeVisible()
  await expect(evidence.getByText('19:30 works for me. See you at Olive!')).toBeVisible()
  await expect(evidence.getByText('19:30 at Olive? Count me in.')).toBeVisible()

  // Only Sam needs telling: Jo already acknowledged the new time.
  const card = proposalCard(page)
  await expect(card).toBeVisible()
  await expect(card.getByText(/dinner’s an hour earlier/)).toBeVisible()
  await expect(card.getByText(/sam last confirmed 19:30/)).toBeVisible()
  await expect(card.getByText(/shall i text sam\?/)).toBeVisible()
  await expect(card.getByText('jo knows.')).toBeVisible()
  await expect(card.getByText('draft to sam')).toBeVisible()
  await expect(card.locator('.draft-text')).toHaveText(
    'Hey Sam, dinner’s at 18:30 now. Still at Olive. Can you make it?',
  )
  await expect(card.getByRole('button', { name: /^text sam$/ })).toBeVisible()
  await expect(card.getByRole('button', { name: 'dismiss', exact: true })).toBeVisible()
  await expect(card.getByText('simulated delivery')).toBeVisible()
  await expect(card).not.toContainText('Local parser')
  await expectNoHorizontalOverflow(page)

  // Why? reveals the cited source excerpts.
  await card.getByRole('button', { name: /why\?/ }).click()
  const why = card.locator('.why-panel')
  await expect(why).toBeVisible()
  await expect(why.getByText('the booking and replies, newest first.')).toBeVisible()
  await expect(why.getByText(/Everything else stays the same/)).toBeVisible()
  await expect(why.getByText(/works for me/).first()).toBeVisible()

  // Editing blocks approval until the new wording is saved.
  await card.getByRole('button', { name: 'Edit the message draft' }).click()
  const draftInput = card.getByRole('textbox', { name: 'Message draft' })
  await expect(draftInput).toBeVisible()
  await expect(card.getByRole('button', { name: /^text sam$/ })).toBeDisabled()

  const editedDraft =
    'Hey Sam, dinner’s at 18:30 now — see you there. Still at Olive. Can you make it?'
  await draftInput.fill(editedDraft)
  await card.getByRole('button', { name: 'save draft' }).click()
  await expect(card.locator('.draft-text')).toHaveText(editedDraft)
  await expect(card.getByRole('button', { name: /^text sam$/ })).toBeEnabled()
  await expectNoHorizontalOverflow(page)

  // Approve once: the send is accepted and a simulated reply is pending.
  // The chip reads "delivered · simulated" — distinct from a real confirmation.
  await card.getByRole('button', { name: /^text sam$/ }).click()
  const status = statusCard(page)
  await expect(status).toBeVisible()
  await expect(status.getByText(/sent to sam:/)).toBeVisible()
  await expect(status.getByText('sam · delivered · simulated')).toBeVisible()
  await expect(status.getByText('waiting for reply…')).toBeVisible()
  await expect(card).toBeHidden()
  await expectNoHorizontalOverflow(page)

  // The simulated recipient reply lands and is reported as a confirmation,
  // distinct from the earlier delivered/sent state.
  await expect(status.getByText('sam · confirmed 18:30')).toBeVisible({ timeout: 20_000 })
  await expect(status.getByText('waiting for reply…')).toBeHidden()
  await expect(status.getByText(/sam confirmed 18:30/)).toBeVisible()
  await expect(status.getByText(/everyone now knows/)).toBeVisible()
  await expectNoHorizontalOverflow(page)
})

test('reset, change to a new time for Sam only, decline, then an unrelated update stays silent', async ({
  page,
}) => {
  await page.goto('/')
  const card = proposalCard(page)
  const status = statusCard(page)

  // Back to the pristine plan — the auto scenario must not re-arm.
  await page.getByRole('button', { name: 'Reset the demo to the original plan' }).click()
  await expect(status.getByText(/watching for changes/)).toBeVisible()
  await expect(card).toBeHidden()
  await expect(page.getByRole('button', { name: 'run now' })).toBeHidden()

  // A different change: move dinner to 20:15. Jo already acknowledged the
  // new time, so the proposal is for Sam only again.
  const panel = await openChangePanel(page)
  await panel.getByRole('button', { name: 'move to 20:15' }).click()
  await expect(panel.getByRole('checkbox', { name: 'Jo' })).toBeChecked()
  await expect(panel.getByRole('checkbox', { name: 'Sam' })).not.toBeChecked()
  await expect(panel.getByRole('textbox', { name: 'update text' })).toHaveValue(
    'We’ve moved your table at Olive to 20:15. Everything else stays the same.',
  )
  await panel.getByRole('button', { name: 'run update' }).click()
  await expect(card).toBeVisible()
  await expect(card.getByText(/dinner’s 45 minutes later/)).toBeVisible()
  await expect(card.getByText('draft to sam')).toBeVisible()
  await expect(card.locator('.draft-text')).toHaveText(
    'Hey Sam, dinner’s at 20:15 now. Still at Olive. Can you make it?',
  )
  await expect(card.getByRole('button', { name: /^text sam$/ })).toBeVisible()
  await expectNoHorizontalOverflow(page)

  // Decline: the proposal is dismissed and nothing is sent. Sam was never
  // told (still on the old time); Jo already knew the new one.
  await card.getByRole('button', { name: 'dismiss', exact: true }).click()
  await expect(card).toBeHidden()
  await expect(status.getByText('Proposal dismissed. Nothing was sent.')).toBeVisible()
  await expect(status.getByText('sam · last confirmed 19:30')).toBeVisible()
  await expect(status.getByText('jo · confirmed 20:15')).toBeVisible()

  // An unrelated update (a train reschedule) produces no action: the plan
  // stays put and no proposal appears.
  const panel2 = await openChangePanel(page)
  await panel2.getByRole('button', { name: 'train update (unrelated)' }).click()
  await expect(panel2.getByRole('textbox', { name: 'update text' })).toHaveValue(
    'Quick one — my train to the city now leaves at 18:40, not 18:15.',
  )
  await panel2.getByRole('button', { name: 'run update' }).click()

  await expect(status.getByText(/unrelated update/)).toBeVisible()
  await expect(status.getByText(/unchanged/)).toBeVisible()
  await expect(status.getByText(/nothing to do/)).toBeVisible()
  await expect(card).toBeHidden()
  await expect(status.getByText(/shall i text/i)).toBeHidden()
  await expectNoHorizontalOverflow(page)
})

test('the entire replay works with all APIs blocked and saved drafts stay in this tab', async ({ page, context }) => {
  const requests: string[] = []
  await context.route('**/api/**', route => {
    requests.push(new URL(route.request().url()).pathname)
    return route.abort()
  })
  await openWithoutAutoReplay(page)
  const panel = await openChangePanel(page)
  const source = 'Dinner at Olive moved from 19:30 to 20:45.'
  await panel.getByRole('textbox', { name: 'update text' }).fill(source)
  await panel.getByRole('checkbox', { name: 'Jo' }).uncheck()
  await panel.getByRole('checkbox', { name: 'Sam' }).check()
  await panel.getByRole('button', { name: 'run update' }).click()

  const card = proposalCard(page)
  await expect(card.getByText('draft to jo')).toBeVisible()
  await card.getByRole('button', { name: 'Edit the message draft' }).click()
  const draft = 'Jo, does 20:45 still work for you?'
  await card.getByRole('textbox', { name: 'Message draft' }).fill(draft)
  await card.getByRole('button', { name: 'save draft' }).click()
  await expect(card.locator('.draft-text')).toHaveText(draft)

  const other = await context.newPage()
  await openWithoutAutoReplay(other)
  await expect(proposalCard(other)).toBeHidden()
  await expect(other.locator('#demo')).not.toContainText(draft)
  await other.close()
  await page.reload()
  await expect(card.locator('.draft-text')).toHaveText(draft)
  await card.getByRole('button', { name: /why\?/ }).click()
  await expect(card.locator('.why-panel')).toContainText(source)
  await card.getByRole('button', { name: 'text jo', exact: true }).click()
  await expect(statusCard(page)).toContainText('waiting for reply')
  await page.reload()
  await expect(statusCard(page)).toContainText('jo · confirmed 20:45')
  await expect(statusCard(page)).toContainText(draft)
  await expect(page.locator('.ev-list')).toContainText('Yes, 20:45 works for me!')

  await page.getByRole('button', { name: 'Reset the demo to the original plan' }).click()
  await expect(statusCard(page)).toContainText('watching for changes')
  await page.reload()
  await expect(page.getByRole('button', { name: 'run now' })).toBeVisible()
  await expect(page.locator('#demo')).not.toContainText(draft)
  expect((await context.cookies()).some(c => c.name === 'aurelia')).toBe(false)
  expect(requests).toEqual([])
})

test('blocked browser storage leaves the draft usable and reset cancels its pending reply', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', {
      get() { throw new DOMException('Storage blocked', 'SecurityError') },
    })
  })
  await page.clock.install()
  await page.goto('/#demo')
  await page.getByRole('button', { name: 'run now' }).click()
  const card = proposalCard(page)
  await card.getByRole('button', { name: 'text sam', exact: true }).click()
  await expect(statusCard(page)).toContainText('waiting for reply')
  await page.getByRole('button', { name: 'Reset the demo to the original plan' }).click()
  await page.clock.fastForward(5000)
  await expect(statusCard(page)).toContainText('watching for changes')
  await expect(page.locator('.ev-list .ev-row')).toHaveCount(3)
  await page.getByRole('button', { name: 'replay booking change' }).click()
  await card.getByRole('button', { name: 'dismiss', exact: true }).click()
  await expect(statusCard(page)).toContainText('nothing was sent')
})

test('a correction supersedes a saved draft and an unreadable snapshot starts fresh', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'run now' }).click()
  const card = proposalCard(page)
  await card.getByRole('button', { name: 'Edit the message draft' }).click()
  await card.getByRole('textbox', { name: 'Message draft' }).fill('See you at 18:30?')
  await card.getByRole('button', { name: 'save draft' }).click()
  const panel = await openChangePanel(page)
  await panel.getByRole('button', { name: 'move to 20:15' }).click()
  await panel.getByRole('button', { name: 'run update' }).click()
  await page.reload()
  await expect(card.locator('.draft-text')).toContainText('20:15')
  await expect(card.locator('.draft-text')).not.toContainText('18:30')
  await page.evaluate(() => sessionStorage.setItem('aurelia.replay.v1', '{"status":"proposed","proposal":{}}'))
  await page.reload()
  await expect(page.getByRole('button', { name: 'run now' })).toBeVisible()
  await expect(statusCard(page)).toContainText('watching for changes')
})

test('the replay shows sources and delivery status without model diagnostics', async ({ page }) => {
  await openWithoutAutoReplay(page)

  const diagnostics = /synthetic-router|tok\/s|1234\s*ms|local parser/i
  const panel = await openChangePanel(page)
  await panel.getByRole('button', { name: 'run update' }).click()
  const card = proposalCard(page)
  await expect(card).toBeVisible()

  await expect(card).not.toContainText(diagnostics)
  await expect(card.getByTitle(diagnostics)).toHaveCount(0)
  const delivery = card.getByText('simulated delivery')

  // Why?, Edit and Yes stay visible, enabled and inside the viewport width.
  const why = card.getByRole('button', { name: /why\?/ })
  const edit = card.getByRole('button', { name: 'Edit the message draft' })
  const yes = card.getByRole('button', { name: /^text sam$/ })
  const no = card.getByRole('button', { name: 'dismiss', exact: true })
  for (const loc of [delivery, why, edit, yes, no]) {
    await expect(loc).toBeVisible()
  }
  await expect(yes).toBeEnabled()
  await expect(edit).toBeEnabled()
  await expectInsideViewportWidth(page, [delivery, why, edit, yes, no])
  await expectNoHorizontalOverflow(page)

  // Why? still expands its cited sources without breaking layout.
  await why.click()
  const whyPanel = card.locator('.why-panel')
  await expect(whyPanel).toBeVisible()
  await expect(whyPanel.getByText('the booking and replies, newest first.')).toBeVisible()
  await expectInsideViewportWidth(page, [whyPanel])
  await expectNoHorizontalOverflow(page)

  await no.click()
  const status = statusCard(page)
  await expect(status).toBeVisible()
  await expect(status).not.toContainText(diagnostics)
  await expect(status.getByTitle(diagnostics)).toHaveCount(0)
})

test('an open replay proposal can still be approved after ten minutes', async ({ page }) => {
  await page.clock.install()
  await openWithoutAutoReplay(page)
  const panel = await openChangePanel(page)
  await panel.getByRole('button', { name: 'run update' }).click()
  const card = proposalCard(page)
  await expect(card).toBeVisible()
  await page.clock.fastForward(11 * 60_000)
  await expect(card.getByRole('button', { name: 'dismiss', exact: true })).toBeEnabled()
  await card.getByRole('button', { name: 'text sam', exact: true }).click()
  await expect(statusCard(page).getByText(/sent to sam:/)).toBeVisible()
  await expectNoHorizontalOverflow(page)
})

test('configured line on desktop: Try by text opens the QR dialog with copy and steps', async ({
  page,
  isMobile,
}) => {
  test.skip(!!isMobile, 'desktop project only — phones get the direct sms: link')
  await mockConfiguredLine(page)
  await page.goto('/')
  await expect(statusCard(page)).toContainText('watching for changes', {
    timeout: 20_000,
  })
  await expectNoHorizontalOverflow(page)

  // Desktop has no native sms: handler: the header control is a button that
  // opens an accessible dialog — never a dead link. ("Try by text" also
  // appears in the hero; scope to the topbar.)
  const trigger = page.locator('.topbar').getByRole('button', { name: 'try by text' })
  await expect(trigger).toBeVisible()
  await expect(page.locator('.topbar').getByRole('link', { name: 'try by text' })).toHaveCount(0)
  await trigger.click()

  const dialog = page.getByRole('dialog', { name: 'try by text' })
  await expect(dialog).toBeVisible()

  // Locally rendered QR for the sms: link — nothing remote. The QR payload
  // itself is path data, so the accessible title carries the description and
  // the real sms: href below carries the exact URI.
  const qr = dialog.getByRole('img', {
    name: 'QR code that opens a text to aurelia',
  })
  await expect(qr).toBeVisible()
  const qrMarkup = await qr.evaluate((el) => el.outerHTML)
  expect(qrMarkup).toContain('QR code that opens a text to aurelia')
  expect(qrMarkup).not.toContain('http')

  // Readable number, copy feedback, and the real sms: fallback link.
  await expect(dialog.locator('.dialog-line code')).toHaveText(FICTIONAL_DISPLAY)
  const copyBtn = dialog.getByRole('button', { name: 'copy number' })
  await expect(copyBtn).toBeVisible()
  await page.evaluate(() => {
    // Grant-free clipboard stub: the component falls back to execCommand,
    // but give it a working API so the copied state is deterministic.
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async () => {} },
      configurable: true,
    })
  })
  await copyBtn.click()
  await expect(dialog.getByRole('button', { name: 'copied' })).toBeVisible()
  const smsLink = dialog.getByRole('link', { name: 'open Messages with the text' })
  await expect(smsLink).toHaveAttribute('href', FICTIONAL_SMS)

  // Very short solo-flow steps — natural language, no magic word.
  await expect(dialog.getByText('just text aurelia. no setup word needed.')).toBeVisible()
  await expect(
    dialog.getByText('try “remind me to check the oven in 10 minutes”.'),
  ).toBeVisible()
  await expect(dialog.getByText(/asks before it sends/)).toBeVisible()
  await expect(dialog.getByText('text stop to opt out.')).toBeVisible()

  // Close affordances: X button, Escape and backdrop all dismiss.
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toBeHidden()

  await page.getByRole('main').getByRole('button', { name: 'try by text' }).click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  await trigger.click()
  await expect(dialog).toBeVisible()
  await dialog.click({ position: { x: 4, y: 4 } })
  await expect(dialog).toBeHidden()

  // The footer reports the configured line.
  await expect(page.locator('.foot-line')).toHaveText(
    `text line: ${FICTIONAL_LINE}`,
  )
  await expectNoHorizontalOverflow(page)
})

test('configured line on mobile: Try by text stays a direct sms: link', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'mobile project only — desktops get the QR dialog')
  await mockConfiguredLine(page)
  await page.goto('/')
  await expect(statusCard(page)).toContainText('watching for changes', {
    timeout: 20_000,
  })
  await expectNoHorizontalOverflow(page)

  // One tap straight into Messages — no intermediate dialog. Both the
  // topbar and the hero offer the direct link on phones; scope to topbar.
  const link = page.locator('.topbar').getByRole('link', { name: 'try by text' })
  await expect(link).toBeVisible()
  await expect(page.getByRole('main').getByRole('link', { name: 'try by text' })).toHaveAttribute('href', FICTIONAL_SMS)
  await expect(link).toHaveAttribute('href', FICTIONAL_SMS)
  await expect(page.locator('.topbar').getByRole('button', { name: 'try by text' })).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)

  // No QR dialog on the direct-link path, and the configured line shows
  // in the footer.
  await expect(page.locator('.foot-line')).toHaveText(
    `text line: ${FICTIONAL_LINE}`,
  )
})

test('unconfigured line still opens the honest unavailable dialog', async ({
  page,
}) => {
  await page.goto('/')
  await expect(statusCard(page)).toContainText('watching for changes', {
    timeout: 20_000,
  })

  await page.locator('.topbar').getByRole('button', { name: 'try by text' }).click()
  const dialog = page.getByRole('dialog', { name: 'try by text' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('live line isn’t connected yet')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('main').getByRole('button', { name: 'try by text' }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('just text aurelia. no setup word needed.')).toBeVisible()
  await expect(dialog.getByRole('img')).toHaveCount(0)
  await expect(dialog.getByRole('link')).toHaveCount(0)
  await expect(page.locator('.foot-line-dim')).toHaveText(
    'no live text line configured yet',
  )
  await dialog.getByRole('button', { name: 'back to aurelia' }).click()
  await expect(dialog).toBeHidden()
  await page.getByRole('link', { name: 'try the demo' }).click()
  await expect(page.getByRole('heading', { name: 'dinner at olive' })).toBeInViewport()
  await expect(page).toHaveURL(/#demo$/)
  await expectNoHorizontalOverflow(page)
})

/* ---------- Google one-time link (mocked /api/google/* — no real Google) ---------- */

// A private text link carries a 43-character base64url token in the fragment.
// The same token is the only thing the page may ever send, and only as a JSON
// body to the read-only preview or the connect call.
const GOOGLE_TOKEN = 'Ab3_-'.repeat(9).slice(0, 43)
const GOOGLE_PHONE = '+15550100199'
const GOOGLE_EMAIL = 'sam@example.com'
const GOOGLE_SERVICES = ['gmail', 'calendar', 'tasks']
const GOOGLE_AUTH_URL =
  'https://accounts.google.com/o/oauth2/v2/auth?client_id=synthetic-client&state=synthetic-state'

type GoogleReply = { status: number; body: Record<string, unknown> }
type GooglePost = {
  path: string
  url: string
  body: string
  contentType: string
  authorization: string | null
}

/**
 * Mock the whole /api/google/* surface. The page must never call a live
 * Google endpoint: `preview` names the destination number, `connect` returns
 * a synthetic accounts.google.com URL, and status/disconnect stay local.
 */
async function mockGoogleLinkApi(
  page: Page,
  opts: {
    preview?: () => GoogleReply
    connect?: () => GoogleReply
    status?: () => GoogleReply
    disconnect?: () => GoogleReply
  } = {},
): Promise<GooglePost[]> {
  const posts: GooglePost[] = []
  await page.route('**/api/google/**', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    const json = (reply: GoogleReply) =>
      route.fulfill({
        status: reply.status,
        contentType: 'application/json',
        body: JSON.stringify(reply.body),
      })
    if (req.method() === 'POST') {
      posts.push({
        path,
        url: req.url(),
        body: req.postData() ?? '',
        contentType: req.headers()['content-type'] ?? '',
        authorization: req.headers()['authorization'] ?? null,
      })
      if (path === '/api/google/preview')
        return json(
          opts.preview?.() ?? {
            status: 200,
            body: { available: true, stage: 'ready', phone: GOOGLE_PHONE },
          },
        )
      if (path === '/api/google/connect')
        return json(opts.connect?.() ?? { status: 200, body: { url: GOOGLE_AUTH_URL } })
      if (path === '/api/google/disconnect')
        return json(opts.disconnect?.() ?? { status: 200, body: { ok: true } })
      return json({ status: 404, body: {} })
    }
    if (req.method() === 'GET' && path === '/api/google/status')
      return json(opts.status?.() ?? { status: 200, body: { available: true, stage: 'idle' } })
    return json({ status: 404, body: {} })
  })
  return posts
}

/**
 * Watch every request for a token escape. The fragment never travels in an
 * HTTP request; after load the token may only appear in the JSON body of the
 * read-only preview and the connect call. Anywhere else is a leak.
 */
function watchTokenLeaks(page: Page, token: string): string[] {
  const leaks: string[] = []
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname
    if (req.url().includes(token)) leaks.push(`url:${path}`)
    const body = req.postData() ?? ''
    if (body.includes(token) && path !== '/api/google/preview' && path !== '/api/google/connect')
      leaks.push(`body:${path}`)
  })
  return leaks
}

/** Record the two journeys the private page must not start on its own. */
function googleCalls(page: Page): { replay: string[]; google: string[] } {
  const calls = { replay: [] as string[], google: [] as string[] }
  page.on('request', (req) => {
    const url = new URL(req.url())
    if (url.pathname === '/client/replay.ts' || url.pathname === '/api/replay') calls.replay.push(req.url())
    if (url.hostname === 'accounts.google.com') calls.google.push(req.url())
  })
  return calls
}

async function expectGooglePageText(page: Page, pattern: RegExp) {
  await expect.poll(() => page.locator('body').innerText()).toMatch(pattern)
}

test('google setup link: private page names the E164 destination, strips the token and offers one sign-in step', async ({
  page,
}) => {
  const posts = await mockGoogleLinkApi(page)
  const calls = googleCalls(page)
  const leaks = watchTokenLeaks(page, GOOGLE_TOKEN)

  await page.goto(`/google.html#${GOOGLE_TOKEN}`)

  await expect(page.getByRole('heading', { name: 'Connect Google' })).toBeVisible()
  await expect(page.getByText(GOOGLE_PHONE, { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/')

  // The exact destination is shown before Google; the token is only ever the
  // JSON preview body. Nothing is sent to Google until the owner continues.
  await expect
    .poll(() => posts.filter((p) => p.path === '/api/google/preview').length)
    .toBeGreaterThanOrEqual(1)
  const preview = posts.find((p) => p.path === '/api/google/preview')!
  expect(preview.contentType).toContain('application/json')
  expect(preview.authorization).toBeNull()
  expect(JSON.parse(preview.body)).toEqual({ token: GOOGLE_TOKEN })
  expect(preview.url).not.toContain(GOOGLE_PHONE)
  expect(preview.body).not.toContain(GOOGLE_PHONE)
  expect(posts.some((p) => p.path === '/api/google/connect')).toBe(false)
  expect(calls.google).toHaveLength(0)
  expect(calls.replay).toHaveLength(0)

  // One explicit button: no pairing code, QR or sms: fallback on the page.
  await expect(page.locator('a[href^="sms:"]')).toHaveCount(0)
  await expect(page.getByRole('img', { name: /qr|pair|code/i })).toHaveCount(0)
  await expect(page.getByText(/Connect my Google/)).toHaveCount(0)

  // The fragment is scrubbed from the URL immediately and never persists in
  // history state, storage or the rendered DOM.
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('')
  expect(page.url()).not.toContain(GOOGLE_TOKEN)
  const persisted = await page.evaluate(() =>
    JSON.stringify({
      href: location.href,
      state: history.state,
      local: { ...localStorage },
      session: { ...sessionStorage },
    }),
  )
  expect(persisted).not.toContain(GOOGLE_TOKEN)
  expect(await page.content()).not.toContain(GOOGLE_TOKEN)
  expect(leaks).toEqual([])
  await expectNoHorizontalOverflow(page)
})

test('google setup link: Continue goes straight to Google, never carrying the number or a secret', async ({
  page,
}) => {
  const posts = await mockGoogleLinkApi(page)
  const calls = googleCalls(page)
  // Mock Google's consent screen too, so no test can navigate to real Google.
  await page.route('https://accounts.google.com/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Google sign-in</title><p>Synthetic Google consent</p>',
    }),
  )

  await page.goto(`/google.html#${GOOGLE_TOKEN}`)
  const continueButton = page.getByRole('button', { name: 'Continue with Google' })
  await expect(continueButton).toBeEnabled()
  expect(calls.google).toHaveLength(0)
  await continueButton.click()

  await expect.poll(() => posts.filter((p) => p.path === '/api/google/connect').length).toBe(1)
  const connect = posts.find((p) => p.path === '/api/google/connect')!
  expect(connect.contentType).toContain('application/json')
  expect(connect.authorization).toBeNull()
  expect(JSON.parse(connect.body)).toEqual({ token: GOOGLE_TOKEN })
  expect(connect.url).not.toContain(GOOGLE_TOKEN)
  expect(connect.url).not.toContain(GOOGLE_PHONE)

  await expect.poll(() => new URL(page.url()).hostname).toBe('accounts.google.com')
  const authUrl = page.url()
  expect(authUrl).toContain('accounts.google.com/o/oauth2')
  expect(authUrl).not.toContain(GOOGLE_PHONE)
  expect(authUrl).not.toContain(encodeURIComponent(GOOGLE_PHONE))
  expect(authUrl).not.toContain(GOOGLE_TOKEN)
  expect(authUrl).not.toContain('client_secret')
  // Only the public client id and an opaque state cross into Google.
  expect(authUrl).toContain('client_id=synthetic-client')
})

test('google callback: connected page shows the account and services, and disconnect confirms', async ({
  page,
}) => {
  let account: Record<string, unknown> | null = {
    available: true,
    stage: 'connected',
    email: GOOGLE_EMAIL,
    services: GOOGLE_SERVICES,
  }
  const posts = await mockGoogleLinkApi(page, {
    status: () => ({ status: 200, body: account ?? { available: true, stage: 'idle' } }),
    disconnect: () => {
      account = null
      return { status: 200, body: { ok: true } }
    },
  })

  await page.goto('/google.html#connected')
  await expectGooglePageText(page, /google connected/)
  await expect.poll(() => page.locator('body').innerText()).toContain(GOOGLE_EMAIL)
  const connectedText = await page.locator('body').innerText()
  expect(connectedText).toMatch(/gmail/)
  expect(connectedText).toMatch(/calendar/)
  expect(connectedText).toMatch(/tasks/)

  const disconnect = page.getByRole('button', { name: 'Disconnect Google' })
  await expect(disconnect).toBeVisible()
  await disconnect.click()
  await expect
    .poll(() => posts.filter((p) => p.path === '/api/google/disconnect').length)
    .toBe(1)
  expect(JSON.parse(posts.find((p) => p.path === '/api/google/disconnect')!.body)).toEqual({})
  await expectGooglePageText(page, /google disconnected/)
  await expect(page.getByRole('button', { name: 'Disconnect Google' })).toHaveCount(0)
  await expectNoHorizontalOverflow(page)
})

test('google callback error: explains the failed sign-in and recovers by texting “connect Google”', async ({
  page,
}) => {
  const posts = await mockGoogleLinkApi(page)
  const calls = googleCalls(page)

  await page.goto('/google.html#error')
  await expectGooglePageText(page, /google sign-in didn[’']t finish/)
  expect(await page.locator('body').innerText()).toMatch(/connect Google/i)
  expect(posts.some((p) => p.path === '/api/google/connect')).toBe(false)
  expect(calls.google).toHaveLength(0)
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0)
})

test('google setup link: a 410 preview shows an expired link and the text recovery', async ({
  page,
}) => {
  const posts = await mockGoogleLinkApi(page, {
    preview: () => ({ status: 410, body: { error: 'This link has expired.' } }),
  })
  const leaks = watchTokenLeaks(page, GOOGLE_TOKEN)

  await page.goto(`/google.html#${GOOGLE_TOKEN}`)
  await expectGooglePageText(page, /expired/i)
  expect(await page.locator('body').innerText()).toMatch(/connect Google/i)
  expect(posts.some((p) => p.path === '/api/google/connect')).toBe(false)
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('')
  expect(page.url()).not.toContain(GOOGLE_TOKEN)
  expect(leaks).toEqual([])
})

test('google setup link: a token revoked mid-flow cannot fall through to Google', async ({
  page,
}) => {
  const posts = await mockGoogleLinkApi(page, {
    connect: () => ({ status: 410, body: { error: 'This link has expired.' } }),
  })
  const calls = googleCalls(page)

  await page.goto(`/google.html#${GOOGLE_TOKEN}`)
  await page.getByRole('button', { name: 'Continue with Google' }).click()

  await expect.poll(() => posts.filter((p) => p.path === '/api/google/connect').length).toBe(1)
  await expectGooglePageText(page, /expired|didn[’']t finish/i)
  expect(await page.locator('body').innerText()).toMatch(/connect Google/i)
  expect(calls.google).toHaveLength(0)
  expect(page.url()).not.toContain(GOOGLE_TOKEN)
})

test('google aliases: #gmail and #google show connection status, error hashes show the failure', async ({
  page,
}) => {
  const posts = await mockGoogleLinkApi(page, {
    status: () => ({
      status: 200,
      body: {
        available: true,
        stage: 'connected',
        email: GOOGLE_EMAIL,
        services: GOOGLE_SERVICES,
      },
    }),
  })

  // Status-only aliases land on the standalone page; they never start OAuth.
  for (const hash of ['#gmail', '#google']) {
    await page.goto(`/${hash}`)
    await expect(page).toHaveURL(/\/google\.html(?:#connected)?$/)
    await expectGooglePageText(page, /google connected/)
  }
  for (const hash of ['#gmail-error', '#google-error']) {
    await page.goto(`/${hash}`)
    await expect(page).toHaveURL(/\/google\.html(?:#error)?$/)
    await expectGooglePageText(page, /google sign-in didn[’']t finish/)
  }
  expect(
    posts.some((p) => p.path === '/api/google/preview' || p.path === '/api/google/connect'),
  ).toBe(false)
})

test('plain /google.html cannot start OAuth', async ({ page }) => {
  const posts = await mockGoogleLinkApi(page)
  const calls = googleCalls(page)

  await page.goto('/google.html')
  // Without the fragment token the page can only explain the text recovery.
  await expectGooglePageText(page, /connect Google/i)
  expect(
    posts.some((p) => p.path === '/api/google/preview' || p.path === '/api/google/connect'),
  ).toBe(false)
  expect(calls.google).toHaveLength(0)
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0)
})

test('homepage: no Google setup entry point and no status polling', async ({ page }) => {
  const statusCalls: string[] = []
  const calls = googleCalls(page)
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/google/status') statusCalls.push(req.url())
  })
  await mockGoogleLinkApi(page, {
    status: () => ({ status: 200, body: { available: true, stage: 'idle' } }),
  })

  await page.goto('/')
  await expect(statusCard(page)).toContainText('watching for changes', {
    timeout: 20_000,
  })

  // Setup lives only in the private first text: the homepage exposes no card,
  // button, dialog or link, and never asks for Google status.
  await expect(page.locator('.gcard')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Connect Google' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Connect Google' })).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'Connect Google' })).toHaveCount(0)
  expect(statusCalls).toHaveLength(0)
  expect(calls.google).toHaveLength(0)
  await expectNoHorizontalOverflow(page)
})
