import { expect, test, type Locator, type Page } from '@playwright/test'

const EXAMPLES = ['gmail', 'calendar', 'tasks', 'promises', 'reminders'] as const

function examplesRegion(page: Page): Locator {
  return page.getByRole('region', { name: 'Example conversations' })
}

async function expectSelection(region: Locator, active: string) {
  const choices = region.getByRole('group', { name: 'Choose an example' })
  await expect(choices.getByRole('button')).toHaveCount(EXAMPLES.length)
  const selected = choices.getByRole('button', { pressed: true })
  await expect(selected).toHaveCount(1)
  await expect(selected).toHaveAccessibleName(active)
  await expect(choices.getByRole('button', { pressed: false })).toHaveCount(EXAMPLES.length - 1)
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

test('examples: gmail by default, connected examples by keyboard, dinner link', async ({
  page,
}) => {
  await page.goto('/')
  const region = examplesRegion(page)
  await expect(page.getByRole('heading', { level: 1 })).toHaveAccessibleName('the AI that texts you first.')
  await expect(page.locator('#sandbox, a[href="#sandbox"]')).toHaveCount(0)

  // gmail is the default: an olive email moves the table, aurelia asks about sam.
  await expectSelection(region, 'gmail')
  const inbox = region.getByRole('article', { name: 'received email' })
  await expect(inbox).toContainText('olive')
  await expect(inbox).toContainText('6:30 pm')
  await expect(region.getByText(/sam still has 7:30.*want me to text him/)).toBeVisible()
  await expect(region).not.toContainText('oven')
  await expectNoHorizontalOverflow(page)

  // A booking creates an event and a reminder, with no manual entry.
  await region.getByRole('button', { name: 'calendar' }).press('Enter')
  await expectSelection(region, 'calendar')
  await expect(inbox).toContainText('thursday, 8–9 am')
  await expect(region).toContainText('added your swim to your calendar')
  const calendar = region.getByRole('button', { name: 'see calendar entry' })
  await calendar.press('Enter')
  await expect(region.getByText('google calendar')).toBeVisible()
  await expect(region.getByText('swim at park lido')).toBeVisible()
  await expect(region.getByText('thursday, 8–9 am', { exact: true })).toBeVisible()
  await expect(region.getByText('7:30 am · pack a swim cap')).toBeVisible()
  await expect(region).not.toContainText('train tickets')
  await expectNoHorizontalOverflow(page)

  // tasks: a matching google Task, awaiting completion.
  await region.getByRole('button', { name: 'calendar' }).focus()
  await page.keyboard.press('Tab')
  await expect(region.getByRole('button', { name: 'tasks' })).toBeFocused()
  await page.keyboard.press('Space')
  await expectSelection(region, 'tasks')
  await expect(inbox).toContainText('tickets to york')
  await expect(region).toContainText('want me to tick that off your list?')
  await region.getByRole('button', { name: 'see matching task' }).click()
  await expect(region.getByText('google tasks')).toBeVisible()
  await expect(region.getByText('Book train tickets to york')).toBeVisible()
  await expect(region.getByText(/friday/)).toBeVisible()
  await expect(region).not.toContainText('Swim at the lido')
  await expectNoHorizontalOverflow(page)

  // promises: the private draft still opens and closes by keyboard.
  await region.getByRole('button', { name: 'promises' }).press('Enter')
  await expectSelection(region, 'promises')
  await expect(region.getByRole('article', { name: 'sent email' })).toContainText('slides by five')
  await expect(region.getByText('4:50 pm')).toBeVisible()
  const file = region.getByRole('link', { name: 'today’s talk.pptx demo · 4 slides' })
  await expect(file).toHaveCount(0)
  await region.getByRole('button', { name: 'See private draft' }).press('Enter')
  await expect(region.getByText('Not sent')).toBeVisible()
  await expect(region.getByText(/hey jo/)).toBeVisible()
  await expectNoHorizontalOverflow(page)
  const download = page.waitForEvent('download')
  await file.click()
  const slides = await download
  expect(slides.suggestedFilename()).toBe('todays-talk.pptx')
  expect(await slides.failure()).toBeNull()
  await region.getByRole('button', { name: 'Back to message' }).click()
  await expect(file).toHaveCount(0)
  await expect(region.getByText(/i wrote you a draft/)).toBeVisible()
  await expectNoHorizontalOverflow(page)

  // The email cutoff and order number carry through to the text and calendar.
  await region.getByRole('button', { name: 'reminders' }).press('Space')
  await expectSelection(region, 'reminders')
  await expect(inbox).toContainText('by 6 pm')
  await expect(region.getByText('5:30 pm')).toBeVisible()
  await expect(region).toContainText('ask for order 42')
  await calendar.click()
  await expect(region.getByText('google calendar')).toBeVisible()
  await expect(region).toContainText('5:30 pm · 30 minutes before pickup')
  await expect(region).not.toContainText('slides')
  await expectNoHorizontalOverflow(page)

  // The demo link belongs to the hero, not to aurelia’s text.
  await region.getByRole('button', { name: 'gmail' }).press('Enter')
  await expectSelection(region, 'gmail')
  await expect(region.getByText(/sam still has 7:30.*want me to text him/)).toBeVisible()
  await expect(region).not.toContainText('oven')
  await expect(region.getByRole('link')).toHaveCount(0)
  await page.getByRole('link', { name: 'try the demo' }).click()
  await expect(page.getByRole('heading', { name: 'Dinner at olive' })).toBeInViewport()
  await expectNoHorizontalOverflow(page)
})

test('examples: switching never discards the running replay’s sam proposal', async ({ page }) => {
  await page.goto('/#demo')
  await expect(page.getByRole('heading', { name: 'Dinner at olive' })).toBeInViewport()
  await expect(page.getByRole('heading', { level: 1 })).not.toBeInViewport()
  const banner = page.getByRole('status').filter({ hasText: 'Replay starts' })
  await expect(banner).toBeVisible()
  await banner.getByRole('button', { name: 'Run now' }).click()
  await expect(banner).toBeHidden()

  // The proposal keeps its established role and name.
  const card = page.getByRole('article', { name: 'Assistant proposal' })
  await expect(card).toBeVisible()
  const yes = card.getByRole('button', { name: /^text sam$/ })
  await expect(yes).toBeVisible()
  await expect(yes).toBeEnabled()

  // Keeping Why open detects an accidental card remount. The edited wording
  // also proves that switching examples didn't regenerate the proposal.
  const draft = 'Sam, can you make it for 18:30?'
  await card.getByRole('button', { name: 'Edit the message draft' }).click()
  await card.getByRole('textbox', { name: 'Message draft' }).fill(draft)
  await card.getByRole('button', { name: 'save draft' }).click()
  const why = card.getByRole('button', { name: /why\?/ })
  await why.click()
  const region = examplesRegion(page)
  await expectSelection(region, 'gmail')
  for (const label of EXAMPLES) {
    await region.getByRole('button', { name: label }).click()
    await expectSelection(region, label)
    await expect(card).toBeVisible()
    await expect(card).toContainText(draft)
    await expect(why).toHaveAttribute('aria-expanded', 'true')
    await expect(yes).toBeEnabled()
    await expectNoHorizontalOverflow(page)
  }

  await page.getByRole('button', { name: 'Reset the demo to the original plan' }).click()
  await expect(card).toBeHidden()
  // Resetting the demo leaves the visitor's chosen example selected.
  await expectSelection(region, 'reminders')
  await expect(page.getByRole('button', { name: 'Replay booking change' })).toBeVisible()
})
