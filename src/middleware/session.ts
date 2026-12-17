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

      res.appendHeader(
        'Set-Cookie',
        serializeCookie(COOKIE_NAME, encode(req.session), {
          path: '/',
          maxAge: maxAge / 1000,
          httpOnly: true,
          secure: env.isProduction,
          sameSite: 'lax',
        }),
      );
    });

    next();
  };
}
