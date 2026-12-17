/**
 * A rejected HTML form POST redirects back to the form, and the next render
 * gets the field errors and (secret-free) submitted values as `errors` /
 * `values` locals — exercised through the real session, flash and error
 * middleware, then rendered through real portal views.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import ejs from 'ejs';
import path from 'node:path';
import type { Server } from 'node:http';
import { listenOnLoopback } from '../support/loopback.js';
import {
  MAX_SESSION_COOKIE_BYTES,
  serializeSessionCookie,
  sessionMiddleware,
} from '../../src/middleware/session.js';
import { flashMiddleware } from '../../src/middleware/flash.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { ValidationError } from '../../src/utils/errors.js';
import { newTicketSchema } from '../../src/validators/support.validator.js';
import { changePasswordSchema } from '../../src/validators/auth.validator.js';

let server: Server;

beforeAll(async () => {
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use(sessionMiddleware());
  app.use(flashMiddleware);
  app.get('/form', (_req: Request, res: Response) => {
    res.json({ errors: res.locals.errors, values: res.locals.values, flash: res.locals.flashMessages });
  });
  app.post('/tickets', (req: Request) => {
    const parsed = newTicketSchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError('Please fill in every field.', parsed.error.flatten().fieldErrors);
  });
  app.post('/password', (req: Request) => {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError('Check the passwords.', parsed.error.flatten().fieldErrors);
  });
  app.use(errorHandler);
  server = await listenOnLoopback(app);
});

function cookieFrom(res: request.Response): string {
  const set = res.headers['set-cookie'] as unknown as string[] | undefined;
  return (set ?? []).map((c) => c.split(';')[0]).join('; ');
}

async function postForm(path: string, body: Record<string, string>) {
  const host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  return request(server)
    .post(path)
    .set('Referer', `http://${host}/form?_csrf=leak`)
    .type('form')
    .send(body);
}

describe('validation failure on an HTML form POST', () => {
  it('redirects back with field errors and submitted values, shown once', async () => {
    const res = await postForm('/tickets', { _csrf: 'tok', category: 'PAYMENT', subject: 'x', body: 'Details here' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/form');

    const cookie = cookieFrom(res);
    const next = await request(server).get('/form').set('Cookie', cookie);
    expect(next.body.errors).toEqual({ subject: ['Add a subject'] });
    expect(next.body.values).toEqual({ category: 'PAYMENT', subject: 'x', body: 'Details here' });
    expect(next.body.flash).toEqual([{ type: 'error', message: 'Please fill in every field.' }]);

    // Consumed: the following render is clean.
    const after = await request(server).get('/form').set('Cookie', cookieFrom(next) || cookie);
    expect(after.body.errors).toEqual({});
    expect(after.body.values).toEqual({});
  });

  it('never carries passwords back, in the locals or the cookie', async () => {
    const res = await postForm('/password', {
      currentPassword: 'Old-Secret-1',
      password: 'New-Secret-22',
      passwordConfirmation: 'Different-333',
    });
    const cookie = cookieFrom(res);
    const decoded = Buffer.from(cookie.split('=')[1]!.split('.')[0]!, 'base64url').toString('utf8');
    expect(decoded).not.toMatch(/Secret|Different/);
    const next = await request(server).get('/form').set('Cookie', cookie);
    expect(next.body.errors).toEqual({ passwordConfirmation: ['Passwords do not match'] });
    expect(next.body.values).toEqual({});
  });
});

describe('session cookie size with non-ASCII input', () => {
  it('stays under the cap with CJK and emoji, and the error flash survives', async () => {
    const body: Record<string, string> = { category: 'PAYMENT', subject: '😀', body: '漢字テスト😀'.repeat(120) };
    for (let i = 0; i < 25; i++) body[`extra${i}`] = '中文内容🎉'.repeat(40);
    const res = await postForm('/tickets', body);
    expect(res.status).toBe(303);

    const header = (res.headers['set-cookie'] as unknown as string[])[0]!;
    expect(Buffer.byteLength(header, 'utf8')).toBeLessThanOrEqual(MAX_SESSION_COOKIE_BYTES);

    const next = await request(server).get('/form').set('Cookie', cookieFrom(res));
    expect(next.body.flash).toEqual([{ type: 'error', message: 'Please fill in every field.' }]);
    expect(next.body.errors).toEqual({ subject: ['Add a subject'] });
  });

  it('sheds values, then field errors, then flash text, never login state', () => {
    const huge = '漢'.repeat(3000);
    const { header, shed } = serializeSessionCookie(
      {
        userId: 'u1',
        flash: [{ type: 'error', message: huge }],
        formState: { errors: { body: huge }, values: { body: huge } },
      },
      { path: '/' },
    );
    expect(Buffer.byteLength(header, 'utf8')).toBeLessThanOrEqual(MAX_SESSION_COOKIE_BYTES);
    expect(shed).toEqual(['formState.values', 'formState', 'flash (replaced by a generic error)']);
    const json = JSON.parse(
      Buffer.from(header.split('=')[1]!.split(';')[0]!.split('.')[0]!, 'base64url').toString('utf8'),
    ) as { userId: string; flash: { type: string }[] };
    expect(json.userId).toBe('u1');
    expect(json.flash).toEqual([expect.objectContaining({ type: 'error' })]);
  });
});

describe('portal views render the carried errors inline', () => {
  const view = (p: string) => path.resolve('src/views', p);
  const base = { csrfToken: 't', format: { humaniseEnum: (s: string) => s } };

  it('new support ticket marks the field and keeps what was typed', async () => {
    const html = await ejs.renderFile(view('portal/support/new-ticket.ejs'), {
      ...base,
      categoryLabels: { PAYMENT: 'Payment', OTHER: 'Other' },
      errors: { subject: ['Add a subject'] },
      values: { category: 'OTHER', subject: '<b>x', body: 'Details' },
    });
    expect(html).toContain('<p class="field__error" id="subject-error">Add a subject</p>');
    expect(html).toMatch(/id="subject"[^>]*aria-invalid="true" aria-describedby="subject-error"/);
    expect(html).toContain('value="&lt;b&gt;x"');
    expect(html).toMatch(/<option value="OTHER" selected>/);
    expect(html).toContain('>Details</textarea>');
  });

  it('renders cleanly with no carried state', async () => {
    const html = await ejs.renderFile(view('portal/support/new-ticket.ejs'), {
      ...base,
      categoryLabels: { PAYMENT: 'Payment' },
      errors: {},
      values: {},
    });
    expect(html).not.toContain('field__error');
    expect(html).not.toContain('aria-invalid');
  });

  it('password change shows errors but never echoes a value', async () => {
    const html = await ejs.renderFile(view('portal/settings.ejs'), {
      ...base,
      format: { formatDate: () => '' },
      student: { reference: 'WL-1', countryOfOrigin: null, createdAt: new Date() },
      errors: { currentPassword: ['Your current password is not correct.'] },
      values: {},
    });
    expect(html).toContain('id="currentPassword-error">Your current password is not correct.</p>');
    expect(html).not.toMatch(/type="password"[^>]*value=/);
  });

  it('message reply marks the body field', async () => {
    const reply = await ejs.renderFile(view('portal/messages/show.ejs'), {
      ...base,
      format: { formatDateTime: () => '' },
      thread: { id: 't1', subject: 'S', isClosed: false, messages: [] },
      currentUser: { id: 'u1' },
      errors: { body: ['Write a message before sending'] },
      values: { body: '' },
    });
    expect(reply).toContain('id="body-error">Write a message before sending</p>');
  });
});
