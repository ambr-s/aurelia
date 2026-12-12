// Executed only in the disposable Luxor guest. readMessages is prepended by the host.
const { createInterface } = require('node:readline')
const { existsSync } = require('node:fs')
const { resolve } = require('node:path')
const libs = [resolve(process.execPath, '../../lib'), '/usr/local/lib', '/usr/lib']
const paths = [process.cwd(), '/opt/hermes-agent', ...libs, ...libs.map(lib => lib + '/node_modules/agent-browser')]
const { chromium } = require(require.resolve('playwright-core', { paths }))
const executablePath = [chromium.executablePath(), '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome', '/opt/google/chrome/chrome'].find(path => existsSync(path))

// No general navigation, code execution, file transfer or credential export commands.
const allowed = new Set(['https://messages.google.com', 'https://accounts.google.com'])
function origin(page) {
  return new URL(page.url()).origin
}
async function run() {
  const browser = await chromium.launch({ executablePath, headless: true, timeout: 6000 })
  try {
    const context = await browser.newContext({ acceptDownloads: false, viewport: { width: 1200, height: 780 } })
    context.setDefaultTimeout(3500)
    let active
    let revision = 0
    context.on('page', page => {
      active = page
      revision++
      page.on('framenavigated', frame => { if (frame === page.mainFrame()) revision++ })
      page.on('close', () => {
        if (active === page) active = context.pages().filter(p => !p.isClosed()).at(-1)
        revision++
      })
    })
    const page = await context.newPage()
    await page.goto('https://messages.google.com/web/', { waitUntil: 'commit', timeout: 7500 })
    const lines = createInterface({ input: process.stdin, terminal: false })
    for await (const line of lines) {
      try {
        const request = JSON.parse(line)
        let result
        if (request.type === 'ready') {
          result = true
        } else if (request.type === 'inspect') {
          result = null
          if (active && origin(active) === 'https://messages.google.com') {
            const start = revision
            const previews = await active.evaluate(readMessages, 'previews')
            const chat = await active.evaluate(readMessages, 'chat')
            if (revision === start && (chat?.found || previews?.found)) {
              result = [...(previews?.texts || []), ...(chat?.texts || [])]
            }
          }
        } else if (request.type === 'frame') {
          for (const event of request.events) {
            if (revision !== request.revision) break
            if (event.type === 'switch') {
              const target = context.pages()[event.index]
              if (target) {
                await target.bringToFront()
                active = target
                revision++
              }
              break
            }
            if (!active || !allowed.has(origin(active))) break
            if (event.type === 'click') await active.mouse.click(event.x, event.y)
            if (event.type === 'scroll') {
              await active.mouse.move(event.x, event.y)
              await active.mouse.wheel(0, event.dy)
            }
            if (event.type === 'key') await active.keyboard.press(event.key)
            if (event.type === 'text') await active.keyboard.insertText(event.text)
          }
          if (!active) throw Error()
          const start = revision
          const site = origin(active)
          const jpeg = allowed.has(site) ? (await active.screenshot({ type: 'jpeg', quality: 74 })).toString('base64') : ''
          result = { jpeg: revision === start ? jpeg : '', revision, site: allowed.has(site) ? site : '',
            index: context.pages().indexOf(active), count: context.pages().length }
        }
        process.stdout.write(JSON.stringify({ result }) + '\n')
      } catch {
        process.stdout.write('{"failed":true}\n')
      }
    }
  } finally { await browser.close() }
}
run().catch(() => process.exit(1))
