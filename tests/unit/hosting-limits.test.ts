/**
 * Serverless hosting limits: the Vercel upload ceiling, the friendly
 * oversize-file message rendered through the real error handler, and the
 * serverless DATABASE_URL check.
 */
import { describe, it, expect } from 'vitest';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { env, resolveMaxUploadMb, VERCEL_MAX_UPLOAD_MB } from '../../src/config/env.js';
import { fileTooLargeMessage, singleDocument } from '../../src/middleware/upload.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { serverlessDatabaseUrlProblems } from '../../src/config/database.js';

describe('upload size limit', () => {
  it('defaults to 4 MB, under Vercel’s 4.5 MB body limit', () => {
    expect(env.MAX_UPLOAD_SIZE_MB).toBe(4);
    expect(env.maxUploadBytes).toBe(4 * 1024 * 1024);
    expect(VERCEL_MAX_UPLOAD_MB).toBe(4);
  });

  it('clamps a larger configured value on Vercel', () => {
    expect(resolveMaxUploadMb(15, { onVercel: true })).toEqual({ mb: 4, clamped: true });
    expect(resolveMaxUploadMb(4, { onVercel: true })).toEqual({ mb: 4, clamped: false });
    expect(resolveMaxUploadMb(2, { onVercel: true })).toEqual({ mb: 2, clamped: false });
  });

  it('leaves the value alone off Vercel (a traditional host has no 4.5 MB cap)', () => {
    expect(resolveMaxUploadMb(15, { onVercel: false })).toEqual({ mb: 15, clamped: false });
  });

  it('answers an oversize file with a 422 and the real limit, not a 500', async () => {
    const app = express();
    app.set('views', 'src/views');
    app.post('/upload', singleDocument, (_req: Request, res: Response) => {
      res.json({ ok: true });
    });
    app.use(errorHandler);

    const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(env.maxUploadBytes + 1)]);
    const res = await request(app)
      .post('/upload')
      .set('Accept', 'application/json')
      .attach('document', big, { filename: 'huge.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe(fileTooLargeMessage(4));
    expect(res.body.error.message).toContain('max 4 MB');
  });
});

describe('serverlessDatabaseUrlProblems', () => {
  const base = 'postgresql://u:p@aws-0-eu.pooler.supabase.com:6543/postgres';

  it('accepts a pooled URL with a single connection', () => {
    expect(serverlessDatabaseUrlProblems(`${base}?pgbouncer=true&connection_limit=1`)).toEqual([]);
  });

  it('flags each missing parameter', () => {
    expect(serverlessDatabaseUrlProblems(`${base}?pgbouncer=true`)).toEqual(['connection_limit=1']);
    expect(serverlessDatabaseUrlProblems(base)).toEqual(['pgbouncer=true', 'connection_limit=1']);
    expect(serverlessDatabaseUrlProblems(`${base}?pgbouncer=true&connection_limit=10`)).toEqual([
      'connection_limit=1',
    ]);
  });

  it('reports an unparseable URL instead of throwing', () => {
    expect(serverlessDatabaseUrlProblems('not a url')).toEqual(['DATABASE_URL is not a parseable URL']);
  });
});
