/**
 * Apply migrations to the throwaway integration-test database, and nothing
 * else.
 *
 * Prisma Migrate reads DATABASE_URL / DIRECT_URL (falling back to .env), not
 * TEST_DATABASE_URL, so `TEST_DATABASE_URL=... npx prisma migrate deploy`
 * would migrate whatever .env points at — possibly production. This script
 * takes the URL from TEST_DATABASE_URL, refuses anything that is not a local
 * host with "test" in the database name, and passes it to Prisma as both
 * DATABASE_URL and DIRECT_URL (explicit env always beats .env).
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waylen_test npm run db:migrate:test
 */
import { spawnSync } from 'node:child_process';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres']);

const raw = process.env.TEST_DATABASE_URL;
if (!raw) {
  console.error('TEST_DATABASE_URL is not set. Refusing to guess a database.');
  process.exit(1);
}

let url;
try {
  url = new URL(raw);
} catch {
  console.error('TEST_DATABASE_URL is not a valid URL.');
  process.exit(1);
}

const dbName = url.pathname.replace(/^\//, '');
if (!LOCAL_HOSTS.has(url.hostname)) {
  console.error(`Refusing to migrate: host "${url.hostname}" is not local.`);
  process.exit(1);
}
if (!/test/i.test(dbName)) {
  console.error(`Refusing to migrate: database "${dbName}" does not look like a test database (no "test" in its name).`);
  process.exit(1);
}

console.log(`Migrating test database ${url.hostname}/${dbName} ...`);
const result = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
  stdio: 'inherit',
  env: { ...process.env, DATABASE_URL: raw, DIRECT_URL: raw },
});
process.exit(result.status ?? 1);
