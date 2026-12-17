/**
 * A failed cold start (e.g. the database was briefly unreachable) must not be
 * cached: the next request on the same warm instance retries setup.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';

// `server.ts` only starts listening when VERCEL is unset.
vi.stubEnv('VERCEL', '1');
afterAll(() => vi.unstubAllEnvs());

const connectDatabase = vi.fn();
const fakeApp = vi.fn((_req: unknown, res: FakeRes) => res.end('ok'));
const capture = vi.fn();
const flush = vi.fn(() => Promise.resolve());

vi.mock('../../src/config/database.js', () => ({
  connectDatabase: (): unknown => connectDatabase(),
  disconnectDatabase: vi.fn(),
}));
vi.mock('../../src/app.js', () => ({ createApp: () => fakeApp }));
vi.mock('../../src/jobs/index.js', () => ({ startScheduledJobs: vi.fn(), stopScheduledJobs: vi.fn() }));
vi.mock('../../src/services/graph-client.service.js', () => ({ isGraphConfigured: true }));
vi.mock('../../src/config/sentry.js', () => ({
  initSentry: vi.fn(),
  captureUnexpectedError: (...a: unknown[]): unknown => capture(...a),
  flushSentry: () => flush(),
}));

const { default: handler, getApp } = await import('../../src/server.js');

class FakeRes extends EventEmitter {
  statusCode = 200;
  headersSent = false;
  writableFinished = false;
  destroyed = false;
  headers: Record<string, string> = {};
  body = '';
  setHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value;
  }
  end(chunk?: string) {
    this.body = chunk ?? '';
    this.headersSent = true;
    this.writableFinished = true;
    this.emit('finish');
    return this;
  }
}

const call = async () => {
  const res = new FakeRes();
  await handler({} as IncomingMessage, res as unknown as ServerResponse);
  return res;
};

beforeEach(() => {
  connectDatabase.mockReset();
  capture.mockReset();
  flush.mockClear();
  fakeApp.mockClear();
});

describe('serverless cold start', () => {
  it('retries setup after a failure instead of caching the rejection', async () => {
    connectDatabase.mockRejectedValueOnce(new Error('db unreachable')).mockResolvedValue(undefined);

    await expect(getApp()).rejects.toThrow('db unreachable');
    await expect(getApp()).resolves.toBe(fakeApp);
    expect(connectDatabase).toHaveBeenCalledTimes(2);

    // Once it succeeds it is memoized.
    await getApp();
    expect(connectDatabase).toHaveBeenCalledTimes(2);
  });
});

describe('handler', () => {
  it('serves through the app and flushes Sentry once the response is done', async () => {
    connectDatabase.mockResolvedValue(undefined);
    const res = await call();
    expect(res.body).toBe('ok');
    expect(fakeApp).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalled();
  });

  it('answers 503 when setup fails, reports it, and recovers on the next request', async () => {
    vi.resetModules();
    const { default: fresh } = await import('../../src/server.js');
    connectDatabase.mockRejectedValueOnce(new Error('db unreachable')).mockResolvedValue(undefined);

    const first = new FakeRes();
    await fresh({} as IncomingMessage, first as unknown as ServerResponse);
    expect(first.statusCode).toBe(503);
    expect(first.headers['retry-after']).toBe('5');
    expect(capture).toHaveBeenCalledWith(expect.any(Error), { source: 'coldStart' });
    expect(flush).toHaveBeenCalled();

    const second = new FakeRes();
    await fresh({} as IncomingMessage, second as unknown as ServerResponse);
    expect(second.statusCode).toBe(200);
    expect(second.body).toBe('ok');
  });
});
