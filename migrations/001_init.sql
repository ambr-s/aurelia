-- aurelia store schema v1
-- All epochs are milliseconds since Unix epoch (bigint).

CREATE TABLE IF NOT EXISTS documents (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  expires_at bigint
);
-- Partial index keeps expired-document pruning cheap without indexing live rows.
CREATE INDEX IF NOT EXISTS documents_expires_at_idx
  ON documents (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS jobs (
  id          text PRIMARY KEY,
  kind        text NOT NULL,
  payload     jsonb NOT NULL,
  run_at      bigint NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  lease_until bigint,
  finished_at bigint
);
-- Due-job scan only ever touches unfinished rows; ordered for scheduled order.
CREATE INDEX IF NOT EXISTS jobs_due_idx
  ON jobs (run_at, id)
  WHERE finished_at IS NULL;
-- Tombstone pruning by finish time.
CREATE INDEX IF NOT EXISTS jobs_finished_at_idx
  ON jobs (finished_at)
  WHERE finished_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS counts (
  key   text PRIMARY KEY,
  value bigint NOT NULL DEFAULT 0
);

-- Single-row mutex: every transaction takes FOR UPDATE on row 1 so that
-- short critical sections serialize even across pool connections.
CREATE TABLE IF NOT EXISTS store_lock (
  id integer PRIMARY KEY
);
INSERT INTO store_lock (id) VALUES (1) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS schema_migrations (
  name       text PRIMARY KEY,
  applied_at bigint NOT NULL
);
