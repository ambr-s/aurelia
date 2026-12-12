// CLI: apply pending migrations to the configured database.
//
//   npm run migrate
//   npx tsx server/migrate.ts [url]
//
// Reads .env (dotenv) for DATABASE_URL. Without a URL, migrates the local
// PGlite database at .data/db. openStore() auto-migrates too; this CLI exists
// for explicit deploy-time migration and verification.

import 'dotenv/config'
import { openStore } from './store.ts'

const url = process.argv[2] ?? process.env.DATABASE_URL

try {
  const store = await openStore(url)
  await store.close()
  console.log('migrations applied')
} catch {
  console.error('Migration failed. Check database access and migration files.')
  process.exit(1)
}
