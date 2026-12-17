/**
 * Shared cookie-jar / CSRF / login helpers for integration tests.
 *
 * Same behaviour as the inline helpers in auth.test.ts and the scoping tests,
 * with one difference: when a page carries no CSRF token, the error says what
 * the page actually returned (status + location). A form page that 500s
 * because the database is unreachable otherwise surfaces as the misleading
 * "No CSRF token found on page".
 */
import request from 'supertest';
import type { Server } from 'node:http';
import type { Express } from 'express';

/** An app, or (preferably) a server from tests/support/loopback.ts. */
type App = Express | Server;

export const TEST_PASSWORD = 'Str0ngPassw0rd!';

function toPairs(cookieHeader: string): Map<string, string> {
  if (!cookieHeader) return new Map();
  return new Map(
    cookieHeader
      .split('; ')
      .filter(Boolean)
      .map((pair) => [pair.split('=')[0]!, pair]),
  );
}

/** Merges a response's Set-Cookie headers into a `Cookie:` header value. */
export function mergeCookies(existing: string, res: request.Response): string {
  const setCookie = res.headers['set-cookie'] as unknown as string[] | undefined;
  if (!setCookie) return existing;
  const pairs = toPairs(existing);
  for (const raw of setCookie) {
    const pair = raw.split(';')[0]!;
    pairs.set(pair.split('=')[0]!, pair);
  }
  return [...pairs.values()].join('; ');
}

/** Pulls the `_csrf` hidden field out of a rendered page, or explains why not. */
export function extractCsrfToken(res: request.Response, path = ''): string {
  const match = res.text.match(/name="_csrf" value="([^"]+)"/);
  if (!match) {
    const where = res.headers.location ? ` -> ${String(res.headers.location)}` : '';
    throw new Error(
      `No CSRF token found on ${path || 'page'} (HTTP ${res.status}${where}). ` +
        (res.status >= 500 ? 'The page errored — is the test database reachable and migrated?' : ''),
    );
  }
  return match[1]!;
}

/** GETs `path` with `cookies` and returns the merged jar plus that page's token. */
export async function freshCsrf(
  app: App,
  cookies: string,
  path: string,
): Promise<{ cookies: string; csrfToken: string }> {
  const res = await request(app).get(path).set('Cookie', cookies);
  return { cookies: mergeCookies(cookies, res), csrfToken: extractCsrfToken(res, path) };
}

/** Signs in through the real /login form and returns the session cookie jar. */
export async function loginAs(app: App, email: string, password = TEST_PASSWORD): Promise<string> {
  const form = await request(app).get('/login');
  let cookies = mergeCookies('', form);
  const token = extractCsrfToken(form, '/login');

  const res = await request(app)
    .post('/login')
    .set('Cookie', cookies)
    .type('form')
    .send({ email, password, _csrf: token });
  if (res.status !== 302 && res.status !== 303) {
    throw new Error(`Login for ${email} failed: HTTP ${res.status}`);
  }
  cookies = mergeCookies(cookies, res);
  return cookies;
}
