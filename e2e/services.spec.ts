import { test, expect } from '@playwright/test'

test('service links follow the computer and prefill the right private command', async ({ page }) => {
  await page.route('**/', async route => {
    const response = await route.fetch()
    const html = (await response.text()).replace('</head>', '<meta name="aurelia-line" content="+12025550123"></head>')
    await route.fulfill({ response, body: html })
  })
  await page.goto('/')
  const section = page.locator('.computer + .services')
  await expect(section.getByRole('heading', { level: 2 })).toHaveText('it connects to all your services.')
  for (const service of ['Google Messages (SMS)', 'Gmail', 'Google Tasks', 'Google Calendar']) {
    const row = section.getByRole('listitem').filter({ hasText: service })
    await expect(row.locator('blockquote')).toContainText('“')
    await expect(row.locator('strong')).toHaveText(/^aurelia .+/)
    const action = row.getByLabel(`link ${service} by text`, { exact: true })
    const command = service.includes('SMS') ? 'connect Google Messages' : 'connect Google'
    if (await action.getAttribute('href')) {
      expect(decodeURIComponent(await action.getAttribute('href') ?? '')).toContain('body=' + command)
    } else {
      await action.click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      expect(decodeURIComponent(await dialog.locator('a[href^="sms:"]').getAttribute('href') ?? '')).toContain('body=' + command)
      await page.keyboard.press('Escape')
    }
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
