/**
 * Counsellor scoping for student records not covered by
 * admin-counsellor-scoping (invoices, appointments) or
 * admin-counsellor-crm-scoping (enquiries, tickets, student list): the
 * student file itself, notes, applications, document review and contracts.
 *
 * Counsellor B (not assigned) must get 403 on every read and write, and every
 * write must leave the record unchanged. Counsellor A (assigned) is the
 * positive control for reads, and for writes through the same CSRF token path
 * (an expected 403 is also what a CSRF rejection returns, so the refusals
 * alone would not prove the scoping check ran).
 *
 * Needs a real database. Every record carries RUN_ID so afterAll can clean up
 * precisely.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Server } from 'node:http';
import { listenOnLoopback } from '../support/loopback.js';
import type { PrismaClient } from '@prisma/client';
import { TEST_PASSWORD, freshCsrf, loginAs } from './helpers.js';

let app: Server;
let prisma: PrismaClient;

const RUN_ID = `counsellor-records-${Date.now()}`;
const COUNSELLOR_A_EMAIL = `${RUN_ID}-counsellor-a@example.com`;
const COUNSELLOR_B_EMAIL = `${RUN_ID}-counsellor-b@example.com`;
const STUDENT_EMAIL = `${RUN_ID}-student@example.com`;

let counsellorAId = '';
let counsellorBId = '';
let studentProfileId = '';
let applicationId = '';
let documentId = '';
let contractId = '';

beforeAll(async () => {
  const appModule = await import('../../src/app.js');
  const dbModule = await import('../../src/config/database.js');
  const { hashPassword } = await import('../../src/utils/crypto.js');
  const { studentReference } = await import('../../src/utils/reference.js');
  app = await listenOnLoopback(appModule.createApp());
  prisma = dbModule.prisma;

  const passwordHash = await hashPassword(TEST_PASSWORD);
  const staff = (email: string, fullName: string) =>
    prisma.user.create({
      data: { email, fullName, passwordHash, role: 'COUNSELLOR', status: 'ACTIVE', emailVerifiedAt: new Date() },
    });

  const counsellorA = await staff(COUNSELLOR_A_EMAIL, 'Records Counsellor A');
  counsellorAId = counsellorA.id;
  counsellorBId = (await staff(COUNSELLOR_B_EMAIL, 'Records Counsellor B')).id;

  const student = await prisma.user.create({
    data: {
      email: STUDENT_EMAIL,
      fullName: 'Records Scoping Student',
      passwordHash,
      role: 'STUDENT',
      status: 'ACTIVE',
      emailVerifiedAt: new Date(),
      studentProfile: { create: { reference: studentReference(), assignedCounsellorId: counsellorA.id } },
    },
    include: { studentProfile: true },
  });
  studentProfileId = student.studentProfile!.id;

  applicationId = (
    await prisma.application.create({
      data: { reference: `APP-${RUN_ID}`, studentProfileId, programmeName: 'Scoping Programme' },
    })
  ).id;

  const storedFile = {
    mimeType: 'application/pdf',
    sizeBytes: 10,
    storageKey: `${RUN_ID}/does-not-exist.pdf`,
  };
  documentId = (
    await prisma.document.create({
      data: { studentProfileId, type: 'PASSPORT', originalFilename: `${RUN_ID}.pdf`, ...storedFile },
    })
  ).id;
  contractId = (
    await prisma.contract.create({
      data: { studentProfileId, title: `Contract ${RUN_ID}`, originalFilename: `${RUN_ID}-c.pdf`, ...storedFile },
    })
  ).id;
}, 30_000);

afterAll(async () => {
  if (!prisma) return;
  await prisma.messageThread.deleteMany({ where: { studentProfileId } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN_ID } } });
  await prisma.$disconnect();
});

describe('an unassigned counsellor is refused', () => {
  it('cannot read the student file, application, document or contract', async () => {
    const cookies = await loginAs(app, COUNSELLOR_B_EMAIL);
    for (const path of [
      `/admin/students/${studentProfileId}`,
      `/admin/applications/${applicationId}`,
      `/admin/documents/${documentId}/view`,
      `/admin/contracts/${contractId}/view`,
    ]) {
      const res = await request(app).get(path).set('Cookie', cookies);
      expect(res.status, path).toBe(403);
    }
  }, 30_000);

  it('cannot change anything on the student', async () => {
    const login = await loginAs(app, COUNSELLOR_B_EMAIL);
    // B's own caseload page gives a token valid for B's session.
    const { cookies, csrfToken } = await freshCsrf(app, login, '/admin/students');

    const post = (path: string, body: Record<string, string>) =>
      request(app)
        .post(path)
        .set('Cookie', cookies)
        .type('form')
        .send({ ...body, _csrf: csrfToken });

    const attempts: [string, Record<string, string>][] = [
      [`/admin/students/${studentProfileId}/notes`, { body: `note ${RUN_ID}` }],
      [`/admin/applications/${applicationId}/stage`, { stage: 'UNDER_REVIEW' }],
      [`/admin/applications/${applicationId}/outcome`, { outcome: 'REJECTED' }],
      [`/admin/applications/${applicationId}/submit`, {}],
      ['/admin/applications', { studentProfileId, programmeName: `Injected ${RUN_ID}` }],
      [`/admin/documents/${documentId}/approve`, {}],
      [`/admin/documents/${documentId}/reject`, { reason: 'nope' }],
      [`/admin/documents/${documentId}/request-resubmission`, { reason: 'nope' }],
      [`/admin/contracts/${contractId}/status`, { status: 'CANCELLED' }],
    ];
    for (const [path, body] of attempts) {
      const res = await post(path, body);
      expect(res.status, path).toBe(403);
    }

    const application = await prisma.application.findUniqueOrThrow({ where: { id: applicationId } });
    expect(application.stage).toBe('PROFILE_CREATED');
    expect(application.outcome).toBe('IN_PROGRESS');
    expect(application.submittedAt).toBeNull();
    expect(await prisma.application.count({ where: { studentProfileId } })).toBe(1);

    const document = await prisma.document.findUniqueOrThrow({ where: { id: documentId } });
    expect(document.status).toBe('UNDER_REVIEW');

    const contract = await prisma.contract.findUniqueOrThrow({ where: { id: contractId } });
    expect(contract.status).toBe('AWAITING_SIGNATURE');

    expect(await prisma.message.count({ where: { senderId: counsellorBId } })).toBe(0);
  }, 60_000);
});

describe('the assigned counsellor (positive control)', () => {
  it('can open the student file and the application', async () => {
    const cookies = await loginAs(app, COUNSELLOR_A_EMAIL);
    for (const path of [`/admin/students/${studentProfileId}`, `/admin/applications/${applicationId}`]) {
      const res = await request(app).get(path).set('Cookie', cookies);
      expect(res.status, path).toBe(200);
    }
  }, 30_000);

  it('can post a note on their own student through the same token path', async () => {
    const login = await loginAs(app, COUNSELLOR_A_EMAIL);
    const { cookies, csrfToken } = await freshCsrf(app, login, '/admin/students');
    const before = await prisma.message.count({ where: { senderId: counsellorAId } });
    const res = await request(app)
      .post(`/admin/students/${studentProfileId}/notes`)
      .set('Cookie', cookies)
      .type('form')
      .send({ body: `note ${RUN_ID}`, _csrf: csrfToken });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/admin/students/${studentProfileId}`);
    expect(await prisma.message.count({ where: { senderId: counsellorAId } })).toBe(before + 1);
  }, 30_000);
});
