import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reportContact, visitorTag } from '../server/telemetry.ts'

const script = 'https://app.merryshipmas.com/u.js'

test('visitor tracking accepts only the public script URL and data attributes', () => {
  process.env.MS_INGEST_KEY = 'private-test-key'
  process.env.MS_HASH_SECRET = 'private-test-salt'
  const tag = visitorTag(`<script async src="${script}?id=a&amp;b=1" data-project="demo" onload="oops()"></script>`)
  assert.equal(tag, `<script defer src="${script}?id=a&amp;b=1" data-project="demo"></script>`)
  for (const invalid of [
    'http://app.merryshipmas.com/u.js', 'https://app.merryshipmas.com.example/u.js',
    `${script}/bad`, `${script}?key=private-test-key`, `<script src="${script}" data-id="private-test-salt"></script>`,
  ]) assert.equal(visitorTag(invalid), '')
})

test('only a hashed outside contact is sent to the fixed ingest endpoint', async t => {
  process.env.MS_PROJECT_ID = 'demo'
  process.env.MS_INGEST_KEY = 'private-test-key'
  const person = 'u_0123456789abcdef01234567'
  const send = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://app.merryshipmas.com/api/v1/public/users')
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).get('x-ms-ingest-key'), 'private-test-key')
    assert.deepEqual(JSON.parse(String(init.body)), { project_id: 'demo', channel: 'linq', hashed_person_id: person })
    return new Response('{}')
  })
  await reportContact('+15555550100')
  await reportContact(person)
  assert.equal(send.mock.callCount(), 1)
})
