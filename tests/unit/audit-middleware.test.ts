/**
 * The audit entry must be written before the response is released, so a
 * serverless platform freezing the function after the response cannot drop it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const record = vi.fn();
vi.mock('../../src/services/audit.service.js', () => ({
  auditService: { record: (...a: unknown[]): unknown => record(...a) },
}));

const { audit, AUDIT_WRITE_TIMEOUT_MS } = await import('../../src/middleware/audit.js');

function app(status = 200) {
  const a = express();
  a.get(
    '/doc/:id',
    audit({ action: 'DOWNLOAD', entity: 'Document', entityId: (req) => req.params.id }),
    (_req, res) => {
      res.status(status).send('body');
    },
  );
  return a;
}

// Block bodies: a function returned from beforeEach is run as a cleanup hook.
beforeEach(() => {
  record.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('audit middleware', () => {
  it('holds the response until the audit write has finished', async () => {
    const events: string[] = [];
    record.mockImplementation(
      () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            events.push('audit-written');
            resolve();
          }, 30),
        ),
    );

    const res = await request(app()).get('/doc/d1');
    events.push('response-received');

    expect(res.status).toBe(200);
    expect(res.text).toBe('body');
    expect(events).toEqual(['audit-written', 'response-received']);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'DOWNLOAD', entity: 'Document', entityId: 'd1' }),
    );
  });

  it('still sends the response when the audit write fails', async () => {
    record.mockImplementation(() => Promise.reject(new Error('db down')));
    const res = await request(app()).get('/doc/d1');
    expect(res.status).toBe(200);
    expect(res.text).toBe('body');
  });

  it('does not audit error responses', async () => {
    const res = await request(app(404)).get('/doc/d1');
    expect(res.status).toBe(404);
    expect(record).not.toHaveBeenCalled();
  });

  it('gives up waiting after the timeout so a hung write cannot hang the request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    record.mockReturnValue(new Promise(() => {}));

    const pending = request(app()).get('/doc/d1').then((r) => r);
    // Let the request reach the handler, then jump past the timeout.
    await vi.waitFor(() => expect(record).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(AUDIT_WRITE_TIMEOUT_MS + 1);

    const res = await pending;
    expect(res.status).toBe(200);
  });
});
