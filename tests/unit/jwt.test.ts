/**
 * verifyToken must accept only HS256 tokens signed with JWT_SECRET; the token
 * header must never be able to pick the algorithm.
 */
import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { signToken, verifyToken, JWT_ALGORITHM } from '../../src/utils/jwt.js';
import { env } from '../../src/config/env.js';

const payload = { sub: 'user-1', email: 'a@example.com', name: 'A', role: 'STUDENT' };
const claims = { audience: 'waylen-mobile', issuer: 'waylen-api', expiresIn: '5m' } as const;

function b64url(value: object | string): string {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
}

/** Hand-built JWT with an arbitrary header, signed (or not) by `signer`. */
function forge(header: object, signer: (input: string) => string): string {
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, aud: 'waylen-mobile', iss: 'waylen-api', iat: now, exp: now + 300 };
  const input = `${b64url(header)}.${b64url(body)}`;
  return `${input}.${signer(input)}`;
}

describe('jwt', () => {
  it('signs with HS256 and verifies its own tokens', () => {
    const token = signToken(payload);
    const header = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString()) as { alg: string };
    expect(header.alg).toBe('HS256');
    expect(JWT_ALGORITHM).toBe('HS256');
    expect(verifyToken(token).sub).toBe('user-1');
  });

  it('rejects an unsigned alg=none token', () => {
    const token = forge({ alg: 'none', typ: 'JWT' }, () => '');
    expect(() => verifyToken(token)).toThrow();
  });

  it('rejects an alg=none token even with a trailing signature', () => {
    const token = forge({ alg: 'none', typ: 'JWT' }, () => 'c2lnbmF0dXJl');
    expect(() => verifyToken(token)).toThrow();
  });

  it('rejects a token signed with the right secret but another HMAC alg (HS512)', () => {
    const token = jwt.sign(payload, env.JWT_SECRET, { ...claims, algorithm: 'HS512' });
    expect(() => verifyToken(token)).toThrow(/invalid algorithm/);
  });

  it('rejects a token signed with the right secret but HS384', () => {
    const token = jwt.sign(payload, env.JWT_SECRET, { ...claims, algorithm: 'HS384' });
    expect(() => verifyToken(token)).toThrow(/invalid algorithm/);
  });

  it('rejects an RS256 token', () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const token = jwt.sign(payload, privateKey, { ...claims, algorithm: 'RS256' });
    expect(() => verifyToken(token)).toThrow();
  });

  it('rejects an HS256 token signed with a different secret', () => {
    const token = jwt.sign(payload, 'some-other-secret-that-is-32-chars-long!!', { ...claims, algorithm: 'HS256' });
    expect(() => verifyToken(token)).toThrow(/invalid signature/);
  });

  it('rejects a hand-forged header that claims HS256 but is signed with HS512', () => {
    const token = forge({ alg: 'HS256', typ: 'JWT' }, (input) =>
      crypto.createHmac('sha512', env.JWT_SECRET).update(input).digest('base64url'),
    );
    expect(() => verifyToken(token)).toThrow();
  });
});
