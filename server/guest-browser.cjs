// Source passed to node -e inside the disposable Luxor VM only.
const { get } = require('node:https')
const { existsSync } = require('node:fs')
const { resolve } = require('node:path')
const target = new URL(process.argv[1])

// Desktop images may package Playwright with a CLI rather than in the
// workdir. Only look in the image; never install packages during a check.
const libs = [resolve(process.execPath, '../../lib'), '/usr/local/lib', '/usr/lib']
const paths = [process.cwd(), '/opt/hermes-agent', ...libs, ...libs.map(lib => `${lib}/node_modules/agent-browser`)]
const { chromium } = require(require.resolve('playwright-core', { paths }))
const executablePath = [chromium.executablePath(), '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome', '/opt/google/chrome/chrome'].find(path => existsSync(path))

// The VM's egress policy permits one HTTPS path. Read a bounded document
// without following redirects, cookies or any requests initiated by the page.
function documentResponse() {
  return new Promise((resolve, reject) => {
    const req = get(target, {
      // Luxor injects NODE_EXTRA_CA_CERTS. An explicit ca would override it.
      signal: AbortSignal.timeout(6500),
      headers: { accept: 'text/html,text/plain', 'accept-encoding': 'identity' },
    }, res => {
      const code = res.statusCode
      const mime = (res.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
      if (code !== 200 || !['text/html', 'text/plain'].includes(mime) || /attachment/i.test(res.headers['content-disposition'] || '')) {
        resolve({ code })
        res.destroy()
        return
      }
      const chunks = []
      let size = 0
      res.on('data', chunk => {
        if ((size += chunk.length) > 1024 * 1024) {
          resolve({ code })
          res.destroy()
        } else chunks.push(chunk)
      })
      res.on('error', reject)
      res.on('end', () => resolve({ code, mime, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
  })
}

async function inspect() {
  const report = { code: null, title: '', lines: [], password: false, rendered: false }
  const doc = await documentResponse().catch(() => null)
  if (!doc) return report
  report.code = doc.code
  if (!doc.body) return report
  const browser = await chromium.launch({ executablePath, headless: true, timeout: 5000 })
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: 'block', acceptDownloads: false })
    const page = await context.newPage()
    let loaded = false
    await context.route('**/*', route => {
      const request = route.request()
      if (loaded || request.url() !== target.href || request.resourceType() !== 'document') return route.abort()
      loaded = true
      return route.fulfill({ contentType: doc.mime, body: doc.body,
        headers: { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'" } })
    })
    await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 4000 })
    if (page.url() !== target.href || !loaded) return report
    report.title = (await page.title()).slice(0, 150)
    report.password = await page.locator('input[type=password]:visible').count() > 0
    const text = await page.locator('body').innerText({ timeout: 1500 })
    report.lines = text.slice(0, 6000).split(/\n+/).map(s => s.trim().slice(0, 280)).filter(Boolean).slice(0, 50)
    report.rendered = true
    return report
  } finally {
    await browser.close()
  }
}

inspect().then(data => process.stdout.write(JSON.stringify(data))).catch(() => { process.exitCode = 1 })
