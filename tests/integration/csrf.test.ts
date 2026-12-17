/**
 * CSRF: state-changing POSTs must be refused (403) without a token, with a
 * forged token, or with a token minted for a different session — and must
 * change nothing. A positive control proves the same request succeeds with
 * a valid token, so the refusals cannot pass for an unrelated reason.
 *
 * Needs a real database. Every record carries RUN_ID so afterAll can clean up
 * precisely.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Server } from 'node:http';
import { listenOnLoopback } from '../support/loopback.js';
import type { PrismaClient } from '@prisma/client';
import { TEST_PASSWORD, extractCsrfToken, freshCsrf, loginAs, mergeCookies } from './helpers.js';

let app: Server;
let prisma: PrismaClient;

const RUN_ID = `csrf-${Date.now()}`;
const STUDENT_EMAIL = `${RUN_ID}-student@example.com`;
const OTHER_EMAIL = `${RUN_ID}-other@example.com`;
let studentProfileId = '';

async function createStudent(email: string) {
  const { hashPassword } = await import('../../src/utils/crypto.js');
  const { studentReference } = await import('../../src/utils/reference.js');
  return prisma.user.create({
    data: {
      email,
      fullName: 'CSRF Student',
      passwordHash: await hashPassword(TEST_PASSWORD),
      role: 'STUDENT',
      status: 'ACTIVE',
      emailVerifiedAt: new Date(),
      studentProfile: { create: { reference: studentReference() } },
    },
    include: { studentProfile: true },
  });
}

function threadCount(): Promise<number> {
  return prisma.messageThread.count({ where: { studentProfileId } });
}

function postThread(cookies: string, extra: Record<string, string> = {}) {
  return request(app)
    .post('/portal/messages')
    .set('Cookie', cookies)
    .type('form')
    .send({ subject: `CSRF probe ${RUN_ID}`, body: 'Should not be stored', ...extra });
}

beforeAll(async () => {
  const appModule = await import('../../src/app.js');
  const dbModule = await import('../../src/config/database.js');
  app = await listenOnLoopback(appModule.createApp());
  prisma = dbModule.prisma;

  const student = await createStudent(STUDENT_EMAIL);
  studentProfileId = student.studentProfile!.id;
  await createStudent(OTHER_EMAIL);
}, 30_000);

afterAll(async () => {
  if (!prisma) return;
  await prisma.messageThread.deleteMany({ where: { studentProfile: { user: { email: { contains: RUN_ID } } } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN_ID } } });
  await prisma.$disconnect();
});

describe('anonymous forms', () => {
  it('rejects POST /login with no token', async () => {
    const form = await request(app).get('/login');
    const res = await request(app)
      .post('/login')
      .set('Cookie', mergeCookies('', form))
      .type('form')
      .send({ email: STUDENT_EMAIL, password: TEST_PASSWORD });
    expect(res.status).toBe(403);
    expect(res.headers['set-cookie']?.toString() ?? '').not.toMatch(/waylen\.sid=[^;]/);
  });

  it('rejects POST /login with a forged token', async () => {
    const form = await request(app).get('/login');
    const res = await request(app)
      .post('/login')
      .set('Cookie', mergeCookies('', form))
      .type('form')
      .send({ email: STUDENT_EMAIL, password: TEST_PASSWORD, _csrf: 'forged-token' });
    expect(res.status).toBe(403);
  });

  it('rejects POST /login with a valid token but no CSRF cookie', async () => {
    const form = await request(app).get('/login');
    const token = extractCsrfToken(form, '/login');
    const res = await request(app)
      .post('/login')
      .type('form')
      .send({ email: STUDENT_EMAIL, password: TEST_PASSWORD, _csrf: token });
    expect(res.status).toBe(403);
  });
});

describe('signed-in state changes', () => {
  it('rejects a POST with no token and stores nothing', async () => {
    const cookies = await loginAs(app, STUDENT_EMAIL);
    const before = await threadCount();
    const res = await postThread(cookies);
    expect(res.status).toBe(403);
    expect(await threadCount()).toBe(before);
  }, 15_000);

  it('rejects a POST with a forged body token or header token', async () => {
    const cookies = await loginAs(app, STUDENT_EMAIL);
    const before = await threadCount();

    const body = await postThread(cookies, { _csrf: 'a'.repeat(64) });
    expect(body.status).toBe(403);

    const header = await request(app)
      .post('/portal/messages')
      .set('Cookie', cookies)
      .set('x-csrf-token', 'b'.repeat(64))
      .type('form')
      .send({ subject: `CSRF probe ${RUN_ID}`, body: 'Should not be stored' });
    expect(header.status).toBe(403);

    expect(await threadCount()).toBe(before);
  }, 15_000);

  it('ignores a ?_csrf= query token on a non-multipart POST', async () => {
    const cookies = await loginAs(app, STUDENT_EMAIL);
    const { cookies: jar, csrfToken } = await freshCsrf(app, cookies, '/portal/messages');
    const before = await threadCount();
    const res = await request(app)
      .post(`/portal/messages?_csrf=${encodeURIComponent(csrfToken)}`)
      .set('Cookie', jar)
      .type('form')
      .send({ subject: `CSRF probe ${RUN_ID}`, body: 'Should not be stored' });
    expect(res.status).toBe(403);
    expect(await threadCount()).toBe(before);
  }, 15_000);

  it("rejects a token minted for another user's session", async () => {
    const victim = await loginAs(app, STUDENT_EMAIL);
    const attacker = await loginAs(app, OTHER_EMAIL);
    const { csrfToken: attackerToken } = await freshCsrf(app, attacker, '/portal/messages');
    const before = await threadCount();
    const res = await postThread(victim, { _csrf: attackerToken });
    expect(res.status).toBe(403);
    expect(await threadCount()).toBe(before);
  }, 20_000);

  it('rejects the anonymous pre-login token once signed in', async () => {
    const form = await request(app).get('/login');
    const anonToken = extractCsrfToken(form, '/login');
    const cookies = await loginAs(app, STUDENT_EMAIL);
    const before = await threadCount();
    const res = await postThread(cookies, { _csrf: anonToken });
    expect(res.status).toBe(403);
    expect(await threadCount()).toBe(before);
  }, 15_000);

  it('rejects POST /logout without a token (session stays valid)', async () => {
    const cookies = await loginAs(app, STUDENT_EMAIL);
    const res = await request(app).post('/logout').set('Cookie', cookies).type('form').send({});
    expect(res.status).toBe(403);
    const portal = await request(app).get('/portal').set('Cookie', cookies);
    expect(portal.status).toBe(200);
  }, 15_000);

  it('positive control: the same POST succeeds with a valid token', async () => {
    const cookies = await loginAs(app, STUDENT_EMAIL);
    const { cookies: jar, csrfToken } = await freshCsrf(app, cookies, '/portal/messages');
    const before = await threadCount();
    const res = await postThread(jar, { _csrf: csrfToken });
    expect(res.status).toBe(303);
    expect(await threadCount()).toBe(before + 1);
  }, 15_000);
});
