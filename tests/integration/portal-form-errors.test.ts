/**
 * Inline field errors on portal forms: a rejected POST redirects back to the
 * form (303 to the Referer) and the next render shows each error next to its
 * field, with the submitted values kept — except passwords, which are never
 * carried back.
 *
 * Needs a real database. Every record carries RUN_ID so afterAll can clean up
 * precisely.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Server } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import { listenOnLoopback } from '../support/loopback.js';
import { TEST_PASSWORD, freshCsrf, loginAs, mergeCookies } from './helpers.js';

let app: Server;
let prisma: PrismaClient;
let cookies = '';

const RUN_ID = `form-errors-${Date.now()}`;
const EMAIL = `${RUN_ID}@example.com`;

function origin(): string {
  return `http://127.0.0.1:${(app.address() as { port: number }).port}`;
}

/** POSTs a form from `formPath`, follows the redirect back, returns the page. */
async function submitAndFollow(formPath: string, action: string, fields: Record<string, string>) {
  const fresh = await freshCsrf(app, cookies, formPath);
  cookies = fresh.cookies;
  const post = await request(app)
    .post(action)
    .set('Cookie', cookies)
    .set('Referer', `${origin()}${formPath}`)
    .type('form')
    .send({ ...fields, _csrf: fresh.csrfToken });
  expect(post.status).toBe(303);
  expect(post.headers.location).toBe(formPath);
  cookies = mergeCookies(cookies, post);

  const page = await request(app).get(formPath).set('Cookie', cookies);
  cookies = mergeCookies(cookies, page);
  expect(page.status).toBe(200);
  return { post, page };
}

beforeAll(async () => {
  const appModule = await import('../../src/app.js');
  const dbModule = await import('../../src/config/database.js');
  app = await listenOnLoopback(appModule.createApp());
  prisma = dbModule.prisma;

  const { hashPassword } = await import('../../src/utils/crypto.js');
  const { studentReference } = await import('../../src/utils/reference.js');
  await prisma.user.create({
    data: {
      email: EMAIL,
      fullName: 'Form Errors Student',
      passwordHash: await hashPassword(TEST_PASSWORD),
      role: 'STUDENT',
      status: 'ACTIVE',
      emailVerifiedAt: new Date(),
      studentProfile: { create: { reference: studentReference() } },
    },
  });
  cookies = await loginAs(app, EMAIL);
}, 60_000);

afterAll(async () => {
  if (!prisma) return;
  await prisma.supportTicket.deleteMany({ where: { studentProfile: { user: { email: EMAIL } } } });
  await prisma.messageThread.deleteMany({ where: { studentProfile: { user: { email: EMAIL } } } });
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.$disconnect();
});

describe('portal forms show validation errors inline after the redirect', () => {
  it('new support ticket: error at the subject, typed values kept, nothing created', async () => {
    const { page } = await submitAndFollow('/portal/support/tickets/new', '/portal/support/tickets', {
      category: 'PAYMENT',
      subject: 'x',
      body: `Body ${RUN_ID}`,
    });
    expect(page.text).toContain('id="subject-error"');
    expect(page.text).toMatch(/id="subject"[^>]*aria-invalid="true"/);
    expect(page.text).toContain(`Body ${RUN_ID}</textarea>`);
    expect(page.text).toMatch(/<option value="PAYMENT" selected>/);
    expect(await prisma.supportTicket.count({ where: { studentProfile: { user: { email: EMAIL } } } })).toBe(0);

    // Shown once: a reload is clean.
    const reload = await request(app).get('/portal/support/tickets/new').set('Cookie', cookies);
    expect(reload.text).not.toContain('field__error');
  });

  it('new message: error at the body', async () => {
    const { page } = await submitAndFollow('/portal/messages', '/portal/messages', {
      subject: `Subject ${RUN_ID}`,
      body: '',
    });
    expect(page.text).toContain('id="body-error"');
    expect(page.text).toContain(`value="Subject ${RUN_ID}"`);
  });

  it('profile: error at the name', async () => {
    const { page } = await submitAndFollow('/portal/profile', '/portal/profile', { fullName: 'A', city: 'Kraków' });
    expect(page.text).toContain('id="fullName-error"');
    expect(page.text).toContain('value="Kraków"');
  });

  it('password change: wrong current password is shown at that field, passwords never echoed', async () => {
    const { post, page } = await submitAndFollow('/portal/settings', '/portal/settings/password', {
      currentPassword: 'Wrong-Passw0rd!',
      password: 'Brand-New-Passw0rd1',
      passwordConfirmation: 'Brand-New-Passw0rd1',
    });
    expect(page.text).toContain('id="currentPassword-error"');
    expect(page.text).not.toContain('Wrong-Passw0rd!');
    expect(page.text).not.toContain('Brand-New-Passw0rd1');
    const setCookie = JSON.stringify(post.headers['set-cookie'] ?? []);
    for (const part of setCookie.match(/waylen\.sid=([^.;]+)/g) ?? []) {
      const json = Buffer.from(part.split('=')[1]!, 'base64url').toString('utf8');
      expect(json).not.toContain('Passw0rd');
    }
  });
});
