/**
 * Decides whether a connection string is safe to migrate as the throwaway
 * integration-test database. Used by scripts/migrate-test-db.mjs.
 *
 * Checking the URL's hostname is not enough: Prisma/libpq honour `?host=`
 * and `?hostaddr=` query parameters, which override the authority part
 * (`postgresql://u@localhost/waylen_test?host=prod.example.com` connects to
 * prod). So only a short allow-list of query parameters is accepted, the
 * host must be a loopback name, and Unix-socket paths are refused outright
 * (a socket can be a tunnel to anywhere).
 */
export const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres']);
export const ALLOWED_PARAMS = new Set(['schema', 'sslmode', 'connection_limit', 'pgbouncer']);

/** Returns null when the URL is acceptable, otherwise the reason it is not. */
export function testDatabaseUrlProblem(raw) {
  if (!raw) return 'TEST_DATABASE_URL is not set. Refusing to guess a database.';

  let url;
  try {
    url = new URL(raw);
  } catch {
    return 'TEST_DATABASE_URL is not a valid URL.';
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    return `Refusing to migrate: unexpected scheme "${url.protocol}".`;
  }

  for (const key of url.searchParams.keys()) {
    if (!ALLOWED_PARAMS.has(key.toLowerCase())) {
      return `Refusing to migrate: query parameter "${key}" is not allowed (it could redirect the connection). Allowed: ${[...ALLOWED_PARAMS].join(', ')}.`;
    }
  }

  const host = decodeURIComponent(url.hostname).toLowerCase();
  if (!host) return 'Refusing to migrate: no host (Unix-socket connections are not allowed).';
  if (host.includes('/')) return `Refusing to migrate: "${host}" is a Unix-socket path, not allowed.`;
  if (!LOCAL_HOSTS.has(host)) return `Refusing to migrate: host "${host}" is not local.`;

  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!/test/i.test(dbName)) {
    return `Refusing to migrate: database "${dbName}" does not look like a test database (no "test" in its name).`;
  }
  return null;
}
