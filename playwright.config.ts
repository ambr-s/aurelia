import { defineConfig } from '@playwright/test'

// aurelia browser journey tests.
// The webServer boots the real app through Vite dev middleware on an isolated
// loopback port with an in-memory store and every credential blanked, so the
// suite can never touch a database, dotenv file or external service.
const PORT = Number(process.env.AURELIA_E2E_PORT || 4173)
const BASE_URL = `http://127.0.0.1:${PORT}`

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'dot' : 'list',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'desktop',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'mobile',
      use: {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        reducedMotion: 'reduce',
      },
    },
  ],
  webServer: {
    command: 'node --import tsx server/index.ts --dev',
    url: BASE_URL,
    timeout: 120_000,
    reuseExistingServer: false,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      // Isolated local listener only — never the default 0.0.0.0:3000.
      HOST: '127.0.0.1',
      PORT: String(PORT),
      // In-memory store: no .data/db, no Postgres, fresh state per run.
      DATABASE_URL: 'memory://',
      // Do not let server/index.ts load the repo's .env.
      DOTENV_CONFIG_PATH: '/dev/null',
      // Blank every credential and integration switch: the app must run on
      // the deterministic local parser with simulated delivery only.
      INFERENCE_API_KEY: '',
      INFERENCE_BASE_URL: '',
      INFERENCE_MODEL_ID: '',
      INFERENCE_DAILY_LIMIT: '',
      NEBIUS_API_KEY: '',
      NEBIUS_BASE_URL: '',
      NEBIUS_MODEL_ID: '',
      NEBIUS_MODEL: '',
      NEBIUS_DAILY_LIMIT: '',
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      GMAIL_ENCRYPTION_KEY: '',
      LUXOR_MODE: 'simulated',
      LUXOR_API_KEY: '',
      LUXOR_BROWSER_IMAGE: '',
      LUXOR_ALLOWED_HOSTS: '',
      LINQ_API_KEY: '',
      LINQ_FROM: '',
      LINQ_WEBHOOK_SECRET: '',
      MS_PROJECT_ID: '',
      MS_INGEST_KEY: '',
      MS_HASH_SECRET: '',
      MS_VISITOR_SCRIPT: '',
      PUBLIC_BASE_URL: '',
      TRUST_PROXY: '',
      PLAN_TIMEZONE: 'Europe/London',
    },
  },
})
