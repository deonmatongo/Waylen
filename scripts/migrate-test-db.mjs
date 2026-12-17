/**
 * Apply migrations to the throwaway integration-test database, and nothing
 * else.
 *
 * Prisma Migrate reads DATABASE_URL / DIRECT_URL (falling back to .env), not
 * TEST_DATABASE_URL, so `TEST_DATABASE_URL=... npx prisma migrate deploy`
 * would migrate whatever .env points at — possibly production. This script
 * takes the URL from TEST_DATABASE_URL, refuses anything that is not a local
 * host with "test" in the database name (see test-db-guard.mjs for the
 * ?host= / socket bypasses it also blocks), and passes it to Prisma as both
 * DATABASE_URL and DIRECT_URL (explicit env always beats .env).
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waylen_test npm run db:migrate:test
 */
import { spawnSync } from 'node:child_process';
import { testDatabaseUrlProblem } from './test-db-guard.mjs';

const raw = process.env.TEST_DATABASE_URL;
const problem = testDatabaseUrlProblem(raw);
if (problem) {
  console.error(problem);
  process.exit(1);
}
const url = new URL(raw);
const dbName = url.pathname.replace(/^\//, '');

console.log(`Migrating test database ${url.hostname}/${dbName} ...`);
const result = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
  stdio: 'inherit',
  env: { ...process.env, DATABASE_URL: raw, DIRECT_URL: raw },
});
process.exit(result.status ?? 1);
