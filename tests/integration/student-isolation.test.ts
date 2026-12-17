/**
 * Cross-student isolation (IDOR): a signed-in student must not be able to
 * read, download or modify another student's records by guessing an id.
 *
 * Student B owns one of each record type; student A (valid session, valid
 * CSRF token) tries every portal route that takes an id. Each attempt must be
 * refused with 404 (preferred: no existence oracle) or 403, and every
 * modifying attempt must leave B's data untouched. Positive controls check
 * B can open the same records, so a blanket 404 cannot pass vacuously.
 *
 * Needs a real database. Every record carries RUN_ID so afterAll can clean up
 * precisely, never with a broad delete.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { PrismaClient } from '@prisma/client';
import { TEST_PASSWORD, freshCsrf, loginAs } from './helpers.js';

process.env.FEATURE_PAYMENTS = 'true';

let app: Express;
let prisma: PrismaClient;

const RUN_ID = `student-idor-${Date.now()}`;
const STUDENT_A_EMAIL = `${RUN_ID}-a@example.com`;
const STUDENT_B_EMAIL = `${RUN_ID}-b@example.com`;

let studentBUserId = '';
let studentBProfileId = '';
const ids = {
  invoice: '',
  document: '',
  issuedDocument: '',
  contract: '',
  application: '',
  appointment: '',
  ticket: '',
  thread: '',
};

let cookiesA = '';
let cookiesB = '';

const DENIED = [403, 404];

/** Strings only B's records contain (A's own email also carries RUN_ID). */
const B_MARKERS = [
  `INV-${RUN_ID}`,
  `${RUN_ID}-passport`,
  `${RUN_ID}-offer`,
  `Contract ${RUN_ID}`,
  `APP-${RUN_ID}`,
  `APT-${RUN_ID}`,
  `TKT-${RUN_ID}`,
  `Ticket ${RUN_ID}`,
  `Thread ${RUN_ID}`,
  'IDOR Student B',
];

function expectNoLeak(html: string, context: string): void {
  for (const marker of B_MARKERS) expect(html, `${context} leaks "${marker}"`).not.toContain(marker);
}

async function createStudent(email: string, name: string) {
  const { hashPassword } = await import('../../src/utils/crypto.js');
  const { studentReference } = await import('../../src/utils/reference.js');
  return prisma.user.create({
    data: {
      email,
      fullName: name,
      passwordHash: await hashPassword(TEST_PASSWORD),
      role: 'STUDENT',
      status: 'ACTIVE',
      emailVerifiedAt: new Date(),
      studentProfile: { create: { reference: studentReference() } },
    },
    include: { studentProfile: true },
  });
}

beforeAll(async () => {
  const appModule = await import('../../src/app.js');
  const dbModule = await import('../../src/config/database.js');
  app = appModule.createApp();
  prisma = dbModule.prisma;

  await createStudent(STUDENT_A_EMAIL, 'IDOR Student A');
  const b = await createStudent(STUDENT_B_EMAIL, 'IDOR Student B');
  studentBUserId = b.id;
  studentBProfileId = b.studentProfile!.id;

  const storedFile = {
    mimeType: 'application/pdf',
    sizeBytes: 10,
    // Never read: every refused request is rejected before storage is touched.
    storageKey: `${RUN_ID}/does-not-exist.pdf`,
  };

  ids.invoice = (
    await prisma.invoice.create({
      data: {
        number: `INV-${RUN_ID}`,
        studentProfileId: studentBProfileId,
        status: 'SENT',
        subtotalMinor: 10_000,
        totalMinor: 10_000,
      },
    })
  ).id;

  ids.document = (
    await prisma.document.create({
      data: {
        studentProfileId: studentBProfileId,
        type: 'PASSPORT',
        originalFilename: `${RUN_ID}-passport.pdf`,
        ...storedFile,
      },
    })
  ).id;

  ids.issuedDocument = (
    await prisma.document.create({
      data: {
        studentProfileId: studentBProfileId,
        type: 'PASSPORT',
        originalFilename: `${RUN_ID}-offer.pdf`,
        isIssuedByWaylen: true,
        ...storedFile,
      },
    })
  ).id;

  ids.contract = (
    await prisma.contract.create({
      data: {
        studentProfileId: studentBProfileId,
        title: `Contract ${RUN_ID}`,
        originalFilename: `${RUN_ID}-contract.pdf`,
        ...storedFile,
      },
    })
  ).id;

  ids.application = (
    await prisma.application.create({
      data: {
        reference: `APP-${RUN_ID}`,
        studentProfileId: studentBProfileId,
        programmeName: 'IDOR Programme',
      },
    })
  ).id;

  ids.appointment = (
    await prisma.appointment.create({
      data: {
        reference: `APT-${RUN_ID}`,
        studentProfileId: studentBProfileId,
        type: 'INITIAL_CONSULTATION',
        status: 'CONFIRMED',
        startsAt: new Date(Date.now() + 5 * 86_400_000),
      },
    })
  ).id;

  ids.ticket = (
    await prisma.supportTicket.create({
      data: {
        reference: `TKT-${RUN_ID}`,
        studentProfileId: studentBProfileId,
        category: 'OTHER',
        subject: `Ticket ${RUN_ID}`,
        messages: { create: { senderId: studentBUserId, body: 'Original ticket message' } },
      },
    })
  ).id;

  ids.thread = (
    await prisma.messageThread.create({
      data: {
        subject: `Thread ${RUN_ID}`,
        studentProfileId: studentBProfileId,
        messages: { create: { senderId: studentBUserId, body: 'Original thread message' } },
      },
    })
  ).id;

  cookiesA = await loginAs(app, STUDENT_A_EMAIL);
  cookiesB = await loginAs(app, STUDENT_B_EMAIL);
}, 60_000);

afterAll(async () => {
  if (!prisma) return;
  // Restrict relations first (invoice -> profile, message/ticket sender -> user).
  await prisma.invoice.deleteMany({ where: { number: { contains: RUN_ID } } });
  await prisma.messageThread.deleteMany({ where: { studentProfile: { user: { email: { contains: RUN_ID } } } } });
  await prisma.supportTicket.deleteMany({ where: { reference: { contains: RUN_ID } } });
  await prisma.appointment.deleteMany({ where: { reference: { contains: RUN_ID } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN_ID } } });
  await prisma.$disconnect();
});

describe("student A cannot read student B's records", () => {
  const reads: [string, () => string][] = [
    ['invoice', () => `/portal/invoices/${ids.invoice}`],
    ['invoice receipt', () => `/portal/invoices/${ids.invoice}/receipt`],
    ['document download', () => `/portal/documents/${ids.document}/download`],
    ['issued document download', () => `/portal/downloads/${ids.issuedDocument}`],
    ['contract', () => `/portal/contracts/${ids.contract}`],
    ['application', () => `/portal/applications/${ids.application}`],
    ['appointment reschedule form', () => `/portal/appointments/${ids.appointment}/reschedule`],
    ['support ticket', () => `/portal/support/tickets/${ids.ticket}`],
    ['message thread', () => `/portal/messages/${ids.thread}`],
  ];

  it.each(reads)('%s', async (_label, path) => {
    const res = await request(app).get(path()).set('Cookie', cookiesA);
    expect(DENIED).toContain(res.status);
    expectNoLeak(res.text, path());
  });

  it('listing pages never include B\'s records', async () => {
    for (const path of [
      '/portal/invoices',
      '/portal/documents',
      '/portal/downloads',
      '/portal/contracts',
      '/portal/applications',
      '/portal/appointments',
      '/portal/support/tickets',
      '/portal/messages',
    ]) {
      const res = await request(app).get(path).set('Cookie', cookiesA);
      expect(res.status, path).toBe(200);
      expectNoLeak(res.text, path);
    }
  }, 30_000);
});

describe("student A cannot modify student B's records", () => {
  async function tokenFor(): Promise<{ cookies: string; csrfToken: string }> {
    // A page student A can legitimately open; its token is valid for A's session.
    const fresh = await freshCsrf(app, cookiesA, '/portal/messages');
    cookiesA = fresh.cookies;
    return fresh;
  }

  it('cannot start a payment on B\'s invoice', async () => {
    const { cookies, csrfToken } = await tokenFor();
    const res = await request(app)
      .post(`/portal/invoices/${ids.invoice}/pay`)
      .set('Cookie', cookies)
      .type('form')
      .send({ _csrf: csrfToken });
    expect(DENIED).toContain(res.status);
    expect(await prisma.payment.count({ where: { invoiceId: ids.invoice } })).toBe(0);
  });

  it('cannot upload proof of payment against B\'s invoice', async () => {
    const { cookies, csrfToken } = await tokenFor();
    const res = await request(app)
      .post(`/portal/invoices/${ids.invoice}/proof-of-payment?_csrf=${encodeURIComponent(csrfToken)}`)
      .set('Cookie', cookies)
      .field('method', 'BANK_TRANSFER')
      .field('amountMinor', '10000')
      .attach('document', Buffer.from('%PDF-1.4\n%%EOF\n'), { filename: 'proof.pdf', contentType: 'application/pdf' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await prisma.payment.count({ where: { invoiceId: ids.invoice } })).toBe(0);
  });

  it('cannot delete B\'s document', async () => {
    const { cookies, csrfToken } = await tokenFor();
    const res = await request(app)
      .post(`/portal/documents/${ids.document}/delete`)
      .set('Cookie', cookies)
      .type('form')
      .send({ _csrf: csrfToken });
    expect(DENIED).toContain(res.status);
    expect(await prisma.document.findUnique({ where: { id: ids.document } })).not.toBeNull();
  });

  it('cannot replace B\'s document', async () => {
    const { cookies, csrfToken } = await tokenFor();
    const res = await request(app)
      .post(`/portal/documents/${ids.document}/replace?_csrf=${encodeURIComponent(csrfToken)}`)
      .set('Cookie', cookies)
      .attach('document', Buffer.from('%PDF-1.4\n%%EOF\n'), { filename: 'x.pdf', contentType: 'application/pdf' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await prisma.document.findUnique({ where: { id: ids.document } })).not.toBeNull();
  });

  it('cannot cancel B\'s appointment', async () => {
    const { cookies, csrfToken } = await tokenFor();
    const res = await request(app)
      .post(`/portal/appointments/${ids.appointment}/cancel`)
      .set('Cookie', cookies)
      .type('form')
      .send({ _csrf: csrfToken });
    expect(DENIED).toContain(res.status);
    const appt = await prisma.appointment.findUniqueOrThrow({ where: { id: ids.appointment } });
    expect(appt.status).toBe('CONFIRMED');
  });

  it('cannot reschedule B\'s appointment', async () => {
    const { cookies, csrfToken } = await tokenFor();
    const before = await prisma.appointment.findUniqueOrThrow({ where: { id: ids.appointment } });
    const res = await request(app)
      .post(`/portal/appointments/${ids.appointment}/reschedule`)
      .set('Cookie', cookies)
      .type('form')
      .send({ startsAt: new Date(Date.now() + 9 * 86_400_000).toISOString(), _csrf: csrfToken });
    expect(DENIED).toContain(res.status);
    const after = await prisma.appointment.findUniqueOrThrow({ where: { id: ids.appointment } });
    expect(after.startsAt.getTime()).toBe(before.startsAt.getTime());
  });

  it('cannot reply on B\'s support ticket', async () => {
    const { cookies, csrfToken } = await tokenFor();
    const res = await request(app)
      .post(`/portal/support/tickets/${ids.ticket}/reply`)
      .set('Cookie', cookies)
      .type('form')
      .send({ body: `intrusion ${RUN_ID}`, _csrf: csrfToken });
    expect(DENIED).toContain(res.status);
    expect(await prisma.supportTicketMessage.count({ where: { ticketId: ids.ticket } })).toBe(1);
  });

  it('cannot reply in B\'s message thread', async () => {
    const { cookies, csrfToken } = await tokenFor();
    const res = await request(app)
      .post(`/portal/messages/${ids.thread}/reply`)
      .set('Cookie', cookies)
      .type('form')
      .send({ body: `intrusion ${RUN_ID}`, _csrf: csrfToken });
    expect(DENIED).toContain(res.status);
    expect(await prisma.message.count({ where: { threadId: ids.thread } })).toBe(1);
  });
});

describe('positive controls: B can open their own records', () => {
  it.each([
    ['invoice', () => `/portal/invoices/${ids.invoice}`],
    ['application', () => `/portal/applications/${ids.application}`],
    ['support ticket', () => `/portal/support/tickets/${ids.ticket}`],
    ['message thread', () => `/portal/messages/${ids.thread}`],
    ['appointment reschedule form', () => `/portal/appointments/${ids.appointment}/reschedule`],
  ] as [string, () => string][])('%s', async (_label, path) => {
    const res = await request(app).get(path()).set('Cookie', cookiesB);
    expect(res.status).toBe(200);
  });
});
