/**
 * Sessions, signed into a single cookie rather than kept server-side.
 *
 * The database (Supabase Postgres) is shared and persistent, so a
 * server-side session store is possible now, unlike the old SQLite-on-
 * ephemeral-disk setup this replaced — a signed cookie is still used
 * deliberately, though: it needs no DB round-trip per request and carries
 * no session-store cleanup/expiry job of its own.
 *
 * This started out on the `cookie-session` package, which signs via a
 * second `<name>.sig` cookie (the `cookies`/Keygrip convention). On Vercel
 * that produced *intermittent* verification failures under real traffic —
 * confirmed not to be a bug in the signing logic itself (two independent
 * local processes cross-verified each other's cookies over the same
 * secret without issue), which points at the two-cookie split not
 * surviving Vercel's HTTP/2 edge → Node bridge consistently on every
 * request. Folding the signature into the *same* cookie value removes
 * that dependency entirely — there is now exactly one cookie to receive
 * intact, not two that both need to arrive paired.
 *
 * Only signed (HMAC via SESSION_SECRET), not encrypted — nothing sensitive
 * (passwords, tokens) belongs in session data, only the fields already
 * used here.
 */
import crypto from 'node:crypto';
import { parse as parseCookie, serialize as serializeCookie } from 'cookie';
import onHeaders from 'on-headers';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { UserRole } from '@prisma/client';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import type { FormState } from '../utils/formState.js';

export interface SessionData {
  userId?: string;
  role?: UserRole;
  fullName?: string;
  /** Set after email verification so guarded routes can check cheaply. */
  emailVerified?: boolean;
  /**
   * Epoch ms this login was established. Compared against
   * User.passwordChangedAt on every request (see loadCurrentUser) so a
   * password reset/change invalidates every session issued before it at once.
   */
  issuedAt?: number;
  /**
   * Id of the server-side Session row (prisma/schema.prisma) for *this*
   * login. Unlike issuedAt/passwordChangedAt above (which invalidate every
   * session at once), loadCurrentUser checks this id's row individually, so
   * logout can revoke just this one session without touching the user's
   * other devices. A cookie from before this field existed has none, and is
   * treated as already revoked.
   */
  sessionId?: string;
  /** Where to send the user after a successful login. */
  returnTo?: string;
  flash?: { type: 'success' | 'error' | 'info' | 'warning'; message: string }[];
  /** A rejected form's field errors + safe values, shown once (utils/formState.ts). */
  formState?: FormState;
}

const COOKIE_NAME = 'waylen.sid';

function sign(payload: string): string {
  return crypto.createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
}

function encode(data: SessionData): string {
  const payload = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
  return `${payload}.${sign(payload)}`;
}

/** Returns null for anything missing, malformed, or tampered with. */
function decode(cookieValue: string): SessionData | null {
  const separator = cookieValue.lastIndexOf('.');
  if (separator < 0) return null;

  const payload = cookieValue.slice(0, separator);
  const signature = cookieValue.slice(separator + 1);
  const expected = sign(payload);

  const actualBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }

  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as SessionData;
  } catch {
    return null;
  }
}

/**
 * Browsers silently drop a Set-Cookie over ~4096 bytes (name, value and
 * attributes together), which would sign the user out and lose whatever the
 * cookie carried. Stay well under it.
 */
export const MAX_SESSION_COOKIE_BYTES = 3800;

const GENERIC_FLASH = {
  type: 'error' as const,
  message: 'Some of the details provided are not valid. Please check the form and try again.',
};

/**
 * Serialises the session cookie, shedding the disposable one-shot parts
 * (form values, then field errors, then flash text) until it fits. Login
 * state is never dropped. Returns the header and what, if anything, was shed.
 */
export function serializeSessionCookie(
  session: SessionData,
  attributes: Parameters<typeof serializeCookie>[2],
): { header: string; shed: string[] } {
  const data: SessionData = structuredClone(session);
  const shed: string[] = [];
  const build = () => serializeCookie(COOKIE_NAME, encode(data), attributes);
  const fits = (header: string) => Buffer.byteLength(header, 'utf8') <= MAX_SESSION_COOKIE_BYTES;

  let header = build();
  const steps: Array<[string, () => boolean]> = [
    ['formState.values', () => {
      if (!data.formState || !Object.keys(data.formState.values).length) return false;
      data.formState.values = {};
      return true;
    }],
    ['formState', () => {
      if (!data.formState) return false;
      delete data.formState;
      return true;
    }],
    ['flash (replaced by a generic error)', () => {
      if (!data.flash?.length) return false;
      const hadError = data.flash.some((f) => f.type === 'error');
      data.flash = hadError ? [GENERIC_FLASH] : [];
      return true;
    }],
    ['flash', () => {
      if (!data.flash) return false;
      delete data.flash;
      return true;
    }],
  ];
  for (const [label, step] of steps) {
    if (fits(header)) break;
    if (step()) {
      shed.push(label);
      header = build();
    }
  }
  return { header, shed };
}

export function sessionMiddleware(): RequestHandler {
  const maxAge = env.SESSION_TTL_HOURS * 60 * 60 * 1000;

  return (req: Request, res: Response, next: NextFunction): void => {
    const cookies = parseCookie(req.headers.cookie ?? '');
    const raw = cookies[COOKIE_NAME];
    req.session = raw ? decode(raw) : {};
    if (req.session === null) req.session = {};
    const before = JSON.stringify(req.session);

    // Deferred to just before headers flush, so it sees whatever the route
    // handler left in req.session, however late that happens.
    onHeaders(res, () => {
      if (req.session === null) {
        res.appendHeader(
          'Set-Cookie',
          serializeCookie(COOKIE_NAME, '', { path: '/', maxAge: 0 }),
        );
        return;
      }

      if (JSON.stringify(req.session) === before) return;

      const { header, shed } = serializeSessionCookie(req.session, {
        path: '/',
        maxAge: maxAge / 1000,
        httpOnly: true,
        secure: env.isProduction,
        sameSite: 'lax',
      });
      if (shed.length) {
        logger.warn(
          { shed, bytes: Buffer.byteLength(header, 'utf8'), path: req.path },
          'Session cookie over the size cap; dropped one-shot data so the browser keeps it',
        );
      }
      res.appendHeader('Set-Cookie', header);
    });

    next();
  };
}
