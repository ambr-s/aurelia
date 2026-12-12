// Generic transactional store for aurelia.
//
// Backends:
//   - postgres URL (or DATABASE_URL env) -> pg Pool
//   - memory://                            -> in-memory (tests)
//   - anything else / no URL               -> PGlite persisted at .data/db
//
// All timestamps are millisecond epochs.

import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type Job = {
  id: string
  kind: string
  payload: unknown
  runAt: number
  attempts: number
}

export interface Tx {
  /** Read a document; null when missing or expired. */
  get<T>(key: string): Promise<T | null>
  /** Insert or replace a document. */
  put(key: string, value: unknown, expiresAt?: number): Promise<void>
  /** Insert only when absent or expired. Returns true when inserted. */
  insert(key: string, value: unknown, expiresAt?: number): Promise<boolean>
  remove(key: string): Promise<void>
  /** Enqueue a job. Idempotent by job.id while the job row exists,
   * including its post-finish tombstone. Returns true when newly enqueued. */
  enqueue(job: Omit<Job, 'attempts'>): Promise<boolean>
  /** Remove a pending job (cancelling clears any tombstone too). */
  cancel(id: string): Promise<void>
  /** delta omitted -> read the count. delta given -> atomic upsert, returns new value. */
  count(key: string, delta?: number): Promise<number>
}

export interface Store {
  /** Serialized short transaction. fn must be pure computation + tx ops (no IO). */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>
  /** Claim the next due job (scheduled order). Reclaims expired leases. */
  claim(now: number): Promise<Job | null>
  /** Mark a claimed job finished; leaves a dedup tombstone until prune. */
  finish(id: string): Promise<void>
  /** Requeue a pending job to run at a later time (does not bump attempts). */
  retry(id: string, runAt: number): Promise<void>
  /** Delete expired documents and finished tombstones. */
  prune(now: number): Promise<void>
  close(): Promise<void>
}

/** How long a claimed job is leased before another worker may reclaim it. */
export const LEASE_MS = 30_000
/** How long a finished job id keeps deduplicating enqueue calls. */
export const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000

// ---------------------------------------------------------------------------
// SQL backend (pg Pool or PGlite)
// ---------------------------------------------------------------------------

type SqlClient = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>
  exec?: (sql: string) => Promise<unknown>
}

interface SqlBackend {
  client: SqlClient
  transaction<T>(fn: (q: SqlClient) => Promise<T>): Promise<T>
  exec(sql: string): Promise<unknown>
  close(): Promise<void>
}

function num(v: unknown): number {
  // pg returns bigint columns as strings; PGlite as numbers.
  return typeof v === 'number' ? v : Number(v)
}

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

async function runMigrations(backend: SqlBackend): Promise<void> {
  // Bootstrap the bookkeeping table before anything else.
  await backend.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at bigint NOT NULL)',
  )
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
  const { rows } = await backend.client.query('SELECT name FROM schema_migrations')
  const applied = new Set(rows.map((r) => r.name as string))
  for (const name of files) {
    if (applied.has(name)) continue
    const sql = readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8')
    // DDL is written idempotent (IF NOT EXISTS), so a crash mid-way is safe to rerun.
    await backend.exec(sql)
    await backend.client.query(
      'INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING',
      [name, Date.now()],
    )
  }
}

class SqlTx implements Tx {
  constructor(private readonly q: SqlClient) {}

  async get<T>(key: string): Promise<T | null> {
    const { rows } = await this.q.query(
      'SELECT value, expires_at FROM documents WHERE key = $1',
      [key],
    )
    if (rows.length === 0) return null
    const row = rows[0]
    if (row.expires_at !== null && num(row.expires_at) <= Date.now()) return null
    return row.value as T
  }

  async put(key: string, value: unknown, expiresAt?: number): Promise<void> {
    await this.q.query(
      `INSERT INTO documents (key, value, expires_at) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
      [key, JSON.stringify(value ?? null), expiresAt ?? null],
    )
  }

  async insert(key: string, value: unknown, expiresAt?: number): Promise<boolean> {
    // Expired rows count as absent; clear them so the insert can succeed.
    await this.q.query(
      'DELETE FROM documents WHERE key = $1 AND expires_at IS NOT NULL AND expires_at <= $2',
      [key, Date.now()],
    )
    const res = await this.q.query(
      'INSERT INTO documents (key, value, expires_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (key) DO NOTHING RETURNING key',
      [key, JSON.stringify(value ?? null), expiresAt ?? null],
    )
    return res.rows.length > 0
  }

  async remove(key: string): Promise<void> {
    await this.q.query('DELETE FROM documents WHERE key = $1', [key])
  }

  async enqueue(job: Omit<Job, 'attempts'>): Promise<boolean> {
    const res = await this.q.query(
      `INSERT INTO jobs (id, kind, payload, run_at) VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [job.id, job.kind, JSON.stringify(job.payload ?? null), job.runAt],
    )
    return res.rows.length > 0
  }

  async cancel(id: string): Promise<void> {
    await this.q.query('DELETE FROM jobs WHERE id = $1', [id])
  }

  async count(key: string, delta?: number): Promise<number> {
    if (delta === undefined) {
      const { rows } = await this.q.query('SELECT value FROM counts WHERE key = $1', [key])
      return rows.length === 0 ? 0 : num(rows[0].value)
    }
    const { rows } = await this.q.query(
      `INSERT INTO counts (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = counts.value + EXCLUDED.value
       RETURNING value`,
      [key, delta],
    )
    return num(rows[0].value)
  }
}

class SqlStore implements Store {
  private closed = false

  constructor(private readonly backend: SqlBackend) {}

  private assertOpen() {
    if (this.closed) throw new Error('store is closed')
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.assertOpen()
    return this.backend.transaction(async (q) => {
      // Serialize all short transactions on the single lock row.
      await q.query('SELECT id FROM store_lock WHERE id = 1 FOR UPDATE')
      // Any throw propagates through backend.transaction, which rolls back.
      return fn(new SqlTx(q))
    })
  }

  async claim(now: number): Promise<Job | null> {
    this.assertOpen()
    return this.backend.transaction(async (q) => {
      await q.query('SELECT id FROM store_lock WHERE id = 1 FOR UPDATE')
      const { rows } = await q.query(
        `SELECT id, kind, payload, run_at, attempts FROM jobs
         WHERE finished_at IS NULL
           AND run_at <= $1
           AND (lease_until IS NULL OR lease_until <= $1)
         ORDER BY run_at, id
         LIMIT 1`,
        [now],
      )
      if (rows.length === 0) return null
      const row = rows[0]
      const attempts = num(row.attempts) + 1
      await q.query(
        'UPDATE jobs SET lease_until = $1, attempts = $2 WHERE id = $3',
        [now + LEASE_MS, attempts, row.id],
      )
      return {
        id: row.id as string,
        kind: row.kind as string,
        payload: row.payload,
        runAt: num(row.run_at),
        attempts,
      }
    })
  }

  async finish(id: string): Promise<void> {
    this.assertOpen()
    await this.backend.transaction(async (q) => {
      await q.query('SELECT id FROM store_lock WHERE id = 1 FOR UPDATE')
      await q.query(
        `UPDATE jobs SET finished_at = $1, lease_until = NULL, payload = 'null'::jsonb WHERE id = $2 AND finished_at IS NULL`,
        [Date.now(), id],
      )
    })
  }

  async retry(id: string, runAt: number): Promise<void> {
    this.assertOpen()
    await this.backend.transaction(async (q) => {
      await q.query('SELECT id FROM store_lock WHERE id = 1 FOR UPDATE')
      await q.query(
        'UPDATE jobs SET run_at = $1, lease_until = NULL WHERE id = $2 AND finished_at IS NULL',
        [runAt, id],
      )
    })
  }

  async prune(now: number): Promise<void> {
    this.assertOpen()
    await this.backend.transaction(async (q) => {
      await q.query('SELECT id FROM store_lock WHERE id = 1 FOR UPDATE')
      await q.query(
        'DELETE FROM documents WHERE expires_at IS NOT NULL AND expires_at <= $1',
        [now],
      )
      await q.query(
        'DELETE FROM jobs WHERE finished_at IS NOT NULL AND finished_at + $1 <= $2',
        [TOMBSTONE_TTL_MS, now],
      )
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.backend.close()
  }
}

// ---------------------------------------------------------------------------
// In-memory backend (memory://, tests)
// ---------------------------------------------------------------------------

type MemoryDoc = { value: unknown; expiresAt: number | null }
type MemoryJob = Job & { leaseUntil: number | null; finishedAt: number | null }

class MemoryStore implements Store {
  private docs = new Map<string, MemoryDoc>()
  private jobs = new Map<string, MemoryJob>()
  private counts = new Map<string, number>()
  private chain: Promise<unknown> = Promise.resolve()
  private closed = false

  private assertOpen() {
    if (this.closed) throw new Error('store is closed')
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.assertOpen()
    return this.serialize(async () => {
      // Stage all mutations in overlays; apply to base only when fn succeeds,
      // mirroring the SQL backend's rollback-on-throw semantics.
      const docs = new Map<string, MemoryDoc | null>()
      const jobs = new Map<string, MemoryJob | null>()
      const counts = new Map<string, number>()

      const baseDocs = this.docs
      const baseJobs = this.jobs
      const baseCounts = this.counts

      const readDoc = (key: string): MemoryDoc | undefined => {
        if (docs.has(key)) return docs.get(key) ?? undefined
        const doc = baseDocs.get(key)
        if (doc && doc.expiresAt !== null && doc.expiresAt <= Date.now()) return undefined
        return doc
      }

      const tx: Tx = {
        async get<T2>(key: string): Promise<T2 | null> {
          const doc = readDoc(key)
          return doc ? (structuredClone(doc.value) as T2) : null
        },
        async put(key, value, expiresAt) {
          docs.set(key, { value: structuredClone(value ?? null), expiresAt: expiresAt ?? null })
        },
        async insert(key, value, expiresAt) {
          if (readDoc(key)) return false
          docs.set(key, { value: structuredClone(value ?? null), expiresAt: expiresAt ?? null })
          return true
        },
        async remove(key) {
          docs.set(key, null)
        },
        async enqueue(job) {
          if (jobs.has(job.id) ? jobs.get(job.id) !== null : baseJobs.has(job.id)) return false
          jobs.set(job.id, {
            ...structuredClone(job),
            payload: structuredClone(job.payload ?? null),
            attempts: 0,
            leaseUntil: null,
            finishedAt: null,
          })
          return true
        },
        async cancel(id) {
          jobs.set(id, null)
        },
        async count(key, delta) {
          const cur = counts.has(key) ? counts.get(key)! : (baseCounts.get(key) ?? 0)
          if (delta === undefined) return cur
          const next = cur + delta
          counts.set(key, next)
          return next
        },
      }
      const result = await fn(tx)

      // Commit overlays.
      for (const [key, doc] of docs) {
        if (doc === null) baseDocs.delete(key)
        else baseDocs.set(key, doc)
      }
      for (const [id, job] of jobs) {
        if (job === null) baseJobs.delete(id)
        else baseJobs.set(id, job)
      }
      for (const [key, value] of counts) baseCounts.set(key, value)

      if (result === undefined) return result
      return structuredClone(result)
    })
  }

  async claim(now: number): Promise<Job | null> {
    this.assertOpen()
    return this.serialize(async () => {
      let best: MemoryJob | null = null
      for (const job of this.jobs.values()) {
        if (job.finishedAt !== null) continue
        if (job.runAt > now) continue
        if (job.leaseUntil !== null && job.leaseUntil > now) continue
        if (
          best === null ||
          job.runAt < best.runAt ||
          (job.runAt === best.runAt && job.id < best.id)
        ) {
          best = job
        }
      }
      if (best === null) return null
      best.attempts += 1
      best.leaseUntil = now + LEASE_MS
      return structuredClone(best) as Job
    })
  }

  async finish(id: string): Promise<void> {
    this.assertOpen()
    await this.serialize(async () => {
      const job = this.jobs.get(id)
      if (job && job.finishedAt === null) {
        job.finishedAt = Date.now()
        job.leaseUntil = null
      }
    })
  }

  async retry(id: string, runAt: number): Promise<void> {
    this.assertOpen()
    await this.serialize(async () => {
      const job = this.jobs.get(id)
      if (job && job.finishedAt === null) {
        job.runAt = runAt
        job.leaseUntil = null
      }
    })
  }

  async prune(now: number): Promise<void> {
    this.assertOpen()
    await this.serialize(async () => {
      for (const [key, doc] of this.docs) {
        if (doc.expiresAt !== null && doc.expiresAt <= now) this.docs.delete(key)
      }
      for (const [id, job] of this.jobs) {
        if (job.finishedAt !== null && job.finishedAt + TOMBSTONE_TTL_MS <= now) this.jobs.delete(id)
      }
    })
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

// ---------------------------------------------------------------------------
// Backend construction
// ---------------------------------------------------------------------------

async function openPg(url: string): Promise<SqlBackend> {
  const { default: pg } = await import('pg')
  const pool = new pg.Pool({ connectionString: url, max: 10 })
  return {
    client: pool,
    async transaction(fn) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await fn(client)
        await client.query('COMMIT')
        return result
      } catch (err) {
        try {
          await client.query('ROLLBACK')
        } catch {
          // connection already broken; pool will discard it
        }
        throw err
      } finally {
        client.release()
      }
    },
    async exec(sql) {
      await pool.query(sql)
    },
    async close() {
      await pool.end()
    },
  }
}

async function openPglite(dataDir: string): Promise<SqlBackend> {
  const { PGlite } = await import('@electric-sql/pglite')
  mkdirSync(dataDir, { recursive: true })
  const db = new PGlite(dataDir)
  await db.waitReady
  const client: SqlClient = {
    async query(text, params) {
      return db.query<Record<string, unknown>>(text, params ?? [])
    },
    async exec(sql) {
      await db.exec(sql)
    },
  }
  return {
    client,
    async transaction(fn) {
      // PGlite.transaction opens a real transaction on the single connection
      // and rolls back on throw. Concurrent calls are queued by PGlite.
      return db.transaction(async (tx) => fn(tx as unknown as SqlClient))
    },
    async exec(sql) {
      await db.exec(sql)
    },
    async close() {
      await db.close()
    },
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

const DEFAULT_PGLITE_DIR = '.data/db'

/**
 * Open the store.
 *
 * Resolution order for `url`:
 *   1. explicit argument
 *   2. DATABASE_URL env var (postgres)
 *   3. PGlite persisted at .data/db
 *
 * `memory://` always yields the in-memory store (tests).
 * `pglite://path` forces PGlite at a custom directory.
 */
export async function openStore(url?: string): Promise<Store> {
  const target = url || process.env.DATABASE_URL || DEFAULT_PGLITE_DIR

  if (target.startsWith('memory://')) {
    return new MemoryStore()
  }

  let backend: SqlBackend
  if (target.startsWith('pglite://')) {
    backend = await openPglite(target.slice('pglite://'.length))
  } else if (target.startsWith('postgres://') || target.startsWith('postgresql://')) {
    backend = await openPg(target)
  } else {
    // Bare path or default: PGlite on disk.
    backend = await openPglite(target)
  }

  await runMigrations(backend)
  return new SqlStore(backend)
}
