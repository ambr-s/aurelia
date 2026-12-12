import { expect, test, type Locator, type Page } from '@playwright/test'

const PRIVACY_POLICY = 'https://amber.systems/legal/privacy'
const BUSINESS_TERMS = 'https://amber.systems/legal/business-terms'

function cookieChoices(page: Page): Locator {
  return page.getByRole('region', { name: 'Cookie choices' })
}

function footerSettings(page: Page): Locator {
  return page.getByRole('button', { name: 'Cookie settings' })
}

function choiceButton(page: Page, name: 'Accept' | 'Decline'): Locator {
  return cookieChoices(page).getByRole('button', { name: name.toLowerCase(), exact: true })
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

/** Activate a control with the keyboard alone: focus it, then press Space. */
async function activateFromKeyboard(page: Page, control: Locator) {
  await control.focus()
  await page.keyboard.press('Space')
}

test('cookies: exact links, no answer across reload, decline persists, keyboard reversal', async ({
  page,
}) => {
  await page.goto('/')
  const choices = cookieChoices(page)

  const footer = page.getByRole('contentinfo', { name: 'Privacy and terms' })
  await expect(choices).toBeVisible()
  await expect(choices.getByRole('heading')).toHaveText('a little insight helps')
  await expect(choices.locator('p')).toHaveText('we use analytics cookies to improve your experience.')
  await expect(choices.getByRole('link')).toHaveAccessibleName('analytics cookies')
  await expect(choices.getByRole('link')).toHaveAttribute('href', `${PRIVACY_POLICY}#12-cookies-and-similar-technologies`)
  await expect(choiceButton(page, 'Accept')).toBeVisible()
  await expect(choiceButton(page, 'Decline')).toBeVisible()
  await expect(footer.getByRole('link', { name: 'privacy policy', exact: true })).toHaveAttribute(
    'href',
    PRIVACY_POLICY,
  )
  await expect(footer.getByRole('link', { name: 'business terms', exact: true })).toHaveAttribute(
    'href',
    BUSINESS_TERMS,
  )
  await expectNoHorizontalOverflow(page)

  // No answer is not a choice: the banner is back after a reload.
  await choices.getByRole('button', { name: 'Close cookie choices' }).click()
  await expect(choices).toBeHidden()
  expect(await page.evaluate(() => localStorage.getItem('aurelia_analytics'))).toBeNull()
  await page.reload()
  await expect(choices).toBeVisible()

  // Declining is remembered.
  await choiceButton(page, 'Decline').click()
  await expect(choices).toBeHidden()
  await page.reload()
  await expect(choices).toBeHidden()

  // The footer reopens the same banner, and the choice flips by keyboard.
  await expect(footerSettings(page)).toBeVisible()
  await footerSettings(page).focus()
  await page.keyboard.press('Enter')
  await expect(choices).toBeVisible()
  await expect(choiceButton(page, 'Decline')).toHaveAttribute('aria-pressed', 'true')

  await activateFromKeyboard(page, choiceButton(page, 'Accept'))
  await expect(choices).toBeHidden()
  await page.reload()
  await expect(choices).toBeHidden()

  // And the choice can be reversed again, still remembered.
  await footerSettings(page).click()
  await expect(choices).toBeVisible()
  await expect(choiceButton(page, 'Accept')).toHaveAttribute('aria-pressed', 'true')
  await choiceButton(page, 'Decline').click()
  await expect(choices).toBeHidden()
  await page.reload()
  await expect(choices).toBeHidden()
  await footerSettings(page).click()
  await expect(choiceButton(page, 'Decline')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(footerSettings(page)).toBeFocused()
  await expectNoHorizontalOverflow(page)
})

test('cookies: non-modal region leaves the replay usable', async ({ page }) => {
  await page.goto('/')
  const choices = cookieChoices(page)
  await expect(choices).toBeVisible()

  // It is a region, not a dialog, and nothing behind it is blocked.
  await expect(page.getByRole('dialog', { name: 'Cookie choices' })).toHaveCount(0)
  await expect(choices).not.toHaveAttribute('aria-modal', 'true')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()

  // The page keeps working with the banner up: the demo still opens.
  await page.getByRole('link', { name: 'try the demo' }).click()
  await expect(page.getByRole('heading', { name: 'Dinner at Olive' })).toBeInViewport()
  await expect(choices).toBeVisible()
  await expectNoHorizontalOverflow(page)
})
