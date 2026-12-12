import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { openStore, LEASE_MS, TOMBSTONE_TTL_MS, type Store } from '../server/store.ts'

const NOW = 1_800_000_000_000 // fixed ms epoch base for deterministic tests

async function eachStore(run: (name: string, open: () => Promise<Store>) => Promise<void>) {
  // In-memory backend.
  await run('memory', () => openStore('memory://'))
  // PGlite on a temp dir: exercises the real SQL dialect end to end.
  const dir = mkdtempSync(path.join(tmpdir(), 'store-test-'))
  try {
    let seq = 0
    // Fresh data dir per open() so a closed store is never reused.
    await run('pglite', () => openStore(`pglite://${dir}/db${seq++}`))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('documents: put/get roundtrip, typed values', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    await store.transaction(async (tx) => {
      await tx.put('session:1', { time: '19:30', people: ['Sam', 'Jo'] })
    })
    const value = await store.transaction((tx) => tx.get<{ time: string }>('session:1'))
    assert.equal(value?.time, '19:30')
    assert.equal(await store.transaction((tx) => tx.get('nope')), null)
    await store.close()
  })
})

test('documents: missing keys, remove, overwrite', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    await store.transaction(async (tx) => {
      assert.equal(await tx.get('k'), null)
      await tx.put('k', 1)
      assert.equal(await tx.get<number>('k'), 1)
      await tx.put('k', 2)
      assert.equal(await tx.get<number>('k'), 2)
      await tx.remove('k')
      assert.equal(await tx.get('k'), null)
    })
    await store.close()
  })
})

test('documents: expiry hides and prune deletes', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    const past = Date.now() - 1_000
    await store.transaction(async (tx) => {
      await tx.put('short', 'x', past)
    })
    assert.equal(await store.transaction((tx) => tx.get('short')), null)
    await store.prune(Date.now())
    // insert must succeed after prune / expiry (expired counts as absent)
    const inserted = await store.transaction((tx) => tx.insert('short', 'y'))
    assert.equal(inserted, true)
    await store.close()
  })
})

test('insert: exactly-once semantics for live keys', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    const first = await store.transaction((tx) => tx.insert('once', 'a'))
    const second = await store.transaction((tx) => tx.insert('once', 'b'))
    assert.equal(first, true)
    assert.equal(second, false)
    assert.equal(await store.transaction((tx) => tx.get('once')), 'a')
    await store.close()
  })
})

test('transactions: rollback on throw leaves no partial writes', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    await store.transaction(async (tx) => {
      await tx.put('stable', 0)
    })
    await assert.rejects(
      store.transaction(async (tx) => {
        await tx.put('stable', 99)
        await tx.put('extra', 'should vanish')
        throw new Error('boom')
      }),
      /boom/,
    )
    assert.equal(await store.transaction((tx) => tx.get<number>('stable')), 0)
    assert.equal(await store.transaction((tx) => tx.get('extra')), null)
    await store.close()
  })
})

test('transactions: concurrent calls serialize, counts never lost', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    const workers = Array.from({ length: 20 }, () =>
      store.transaction(async (tx) => {
        await tx.count('hits', 1)
      }),
    )
    await Promise.all(workers)
    assert.equal(await store.transaction((tx) => tx.count('hits')), 20)
    await store.close()
  })
})

test('count: read default zero, atomic upsert returns new value', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    await store.transaction(async (tx) => {
      assert.equal(await tx.count('fresh'), 0)
      assert.equal(await tx.count('fresh', 5), 5)
      assert.equal(await tx.count('fresh', -2), 3)
      assert.equal(await tx.count('fresh'), 3)
    })
    await store.close()
  })
})

test('jobs: enqueue dedups by id, scheduled order respected', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    const enqueued = await store.transaction(async (tx) => {
      const a = await tx.enqueue({ id: 'j-late', kind: 'send', payload: { n: 1 }, runAt: NOW + 500 })
      const b = await tx.enqueue({ id: 'j-early', kind: 'send', payload: { n: 2 }, runAt: NOW })
      const dup = await tx.enqueue({ id: 'j-early', kind: 'send', payload: { n: 3 }, runAt: NOW })
      return [a, b, dup]
    })
    assert.deepEqual(enqueued, [true, true, false])

    const first = await store.claim(NOW)
    assert.equal(first?.id, 'j-early')
    assert.equal(first?.attempts, 1)
    assert.deepEqual(first?.payload, { n: 2 })
    // j-late is not due yet; j-early is leased -> nothing to claim
    assert.equal(await store.claim(NOW), null)
    await store.close()
  })
})

test('jobs: finish tombstones dedup, cancel clears, prune reaps', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    await store.transaction((tx) => tx.enqueue({ id: 'j1', kind: 'k', payload: null, runAt: NOW }))
    const job = await store.claim(NOW)
    assert.equal(job?.id, 'j1')
    await store.finish('j1')

    // Tombstone: re-enqueue of the same id is ignored.
    const again = await store.transaction((tx) =>
      tx.enqueue({ id: 'j1', kind: 'k', payload: null, runAt: NOW }),
    )
    assert.equal(again, false)
    assert.equal(await store.claim(NOW + TOMBSTONE_TTL_MS + 1), null)

    // Prune before TTL keeps the tombstone.
    await store.prune(Date.now())
    assert.equal(
      await store.transaction((tx) => tx.enqueue({ id: 'j1', kind: 'k', payload: null, runAt: NOW })),
      false,
    )
    // Prune after TTL reaps it; the id can be reused.
    await store.prune(Date.now() + TOMBSTONE_TTL_MS + 1)
    assert.equal(
      await store.transaction((tx) => tx.enqueue({ id: 'j1', kind: 'k', payload: null, runAt: NOW })),
      true,
    )
    // Cancel removes a pending job.
    await store.transaction((tx) => tx.cancel('j1'))
    assert.equal(await store.claim(NOW), null)
    await store.close()
  })
})

test('jobs: lease expiry reclaims work after worker crash', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    await store.transaction((tx) => tx.enqueue({ id: 'j2', kind: 'k', payload: 'v', runAt: NOW }))
    const first = await store.claim(NOW)
    assert.equal(first?.attempts, 1)
    // Still leased: no reclaim.
    assert.equal(await store.claim(NOW + LEASE_MS - 1), null)
    // Lease expired (simulated restart/crash): same job comes back, attempts bumped.
    const second = await store.claim(NOW + LEASE_MS + 1)
    assert.equal(second?.id, 'j2')
    assert.equal(second?.attempts, 2)
    await store.close()
  })
})

test('jobs: retry requeues pending job and clears lease', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    await store.transaction((tx) => tx.enqueue({ id: 'j3', kind: 'k', payload: null, runAt: NOW }))
    await store.claim(NOW)
    await store.retry('j3', NOW + 10_000)
    assert.equal(await store.claim(NOW + 5_000), null)
    const job = await store.claim(NOW + 10_000)
    assert.equal(job?.id, 'j3')
    // retry after finish is a no-op
    await store.finish('j3')
    await store.retry('j3', NOW)
    assert.equal(await store.claim(NOW), null)
    await store.close()
  })
})

test('pglite: durability across close/reopen (restart recovery)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'store-durable-'))
  try {
    const dbDir = `${dir}/db`
    const s1 = await openStore(`pglite://${dbDir}`)
    await s1.transaction(async (tx) => {
      await tx.put('plan:1', { time: '18:30' })
      await tx.enqueue({ id: 'checkin:1', kind: 'checkin', payload: { plan: 1 }, runAt: NOW })
    })
    const claimed = await s1.claim(NOW)
    assert.equal(claimed?.id, 'checkin:1')
    await s1.close()

    // Simulate process restart: reopen on the same directory.
    const s2 = await openStore(`pglite://${dbDir}`)
    assert.equal((await s2.transaction((tx) => tx.get<{ time: string }>('plan:1')))?.time, '18:30')
    // The un-finished job survives with its lease; reclaimable after expiry.
    assert.equal(await s2.claim(NOW + 1), null)
    const recovered = await s2.claim(NOW + LEASE_MS + 1)
    assert.equal(recovered?.id, 'checkin:1')
    assert.equal(recovered?.attempts, 2)
    await s2.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('lifecycle: operations after close fail cleanly', async () => {
  await eachStore(async (_name, open) => {
    const store = await open()
    await store.close()
    await assert.rejects(store.transaction(async () => undefined), /closed/)
    await assert.rejects(store.claim(NOW), /closed/)
    await store.close() // double close is fine
  })
})
