/**
 * Cron sweeps are bounded per run (batch size, concurrency, time budget) so
 * they end inside Vercel's 30s limit, and rows a run never reaches are left
 * unclaimed for the next run.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  apptFindMany: vi.fn(),
  apptUpdateMany: vi.fn(),
  apptUpdate: vi.fn(),
  regFindMany: vi.fn(),
  regUpdateMany: vi.fn(),
  regUpdate: vi.fn(),
  send: vi.fn(),
  dispatch: vi.fn(),
  markOverdue: vi.fn(),
  listReminderCandidates: vi.fn(),
  recordReminderSent: vi.fn(),
  expireStalePendingPayments: vi.fn(),
}));

vi.mock('../../src/config/database.js', () => ({
  prisma: {
    appointment: { findMany: mocks.apptFindMany, updateMany: mocks.apptUpdateMany, update: mocks.apptUpdate },
    webinarRegistration: { findMany: mocks.regFindMany, updateMany: mocks.regUpdateMany, update: mocks.regUpdate },
  },
}));
vi.mock('../../src/services/notification.service.js', () => ({ notificationService: { dispatch: mocks.dispatch } }));
vi.mock('../../src/services/mail.service.js', () => ({ mailService: { send: mocks.send } }));
vi.mock('../../src/services/billing.service.js', () => ({
  billingService: {
    markOverdue: mocks.markOverdue,
    listReminderCandidates: mocks.listReminderCandidates,
    recordReminderSent: mocks.recordReminderSent,
    expireStalePendingPayments: mocks.expireStalePendingPayments,
  },
}));
vi.mock('../../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<{ features: Record<string, boolean> }>();
  return { ...actual, features: { ...actual.features, payments: true } };
});

import { runBatch, JOB_BATCH_SIZE, JOB_CONCURRENCY, JOB_TIME_BUDGET_MS } from '../../src/jobs/batch.js';
import { sendAppointmentReminders, sendWebinarReminders } from '../../src/jobs/reminders.job.js';
import { flagOverdueInvoices } from '../../src/jobs/billing.job.js';

/** A deferred promise whose resolution the test controls. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const appt = (id: string) => ({
  id,
  reference: id,
  type: 'INITIAL_CONSULTATION',
  format: 'ONLINE',
  startsAt: new Date('2026-10-17T09:00:00Z'),
  meetingUrl: null,
  location: null,
  guestName: 'Guest',
  guestEmail: `${id}@x.test`,
  studentProfile: null,
});

const reg = (id: string) => ({
  id,
  fullName: 'R',
  email: `${id}@x.test`,
  webinar: { title: 'W', startsAt: new Date(), joinUrl: null, location: null },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.apptUpdateMany.mockResolvedValue({ count: 1 });
  mocks.apptUpdate.mockResolvedValue({});
  mocks.regUpdateMany.mockResolvedValue({ count: 1 });
  mocks.regUpdate.mockResolvedValue({});
  mocks.send.mockResolvedValue(undefined);
  mocks.markOverdue.mockResolvedValue(0);
  mocks.expireStalePendingPayments.mockResolvedValue(0);
});

describe('limits', () => {
  it('keeps the run well inside maxDuration=30s', () => {
    expect(JOB_TIME_BUDGET_MS).toBeLessThanOrEqual(20_000);
    expect(JOB_CONCURRENCY).toBe(5);
    expect(JOB_BATCH_SIZE).toBeGreaterThan(0);
  });
});

describe('runBatch', () => {
  it('never runs more than `concurrency` items at once', async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 12 }, (_, i) => i);

    const result = await runBatch('t', items, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 2));
      active -= 1;
      return true;
    }, { concurrency: 3 });

    expect(peak).toBe(3);
    expect(result).toMatchObject({ succeeded: 12, failed: 0, deferred: 0, timedOut: false });
  });

  it('stops starting new items once the time budget is spent', async () => {
    let clock = 0;
    const started: number[] = [];
    const result = await runBatch(
      't',
      [1, 2, 3, 4, 5],
      (n) => {
        started.push(n);
        clock += 10; // each item takes 10ms of "time"
        return Promise.resolve(true);
      },
      { concurrency: 1, budgetMs: 25, now: () => clock },
    );

    expect(started).toEqual([1, 2, 3]);
    expect(result).toMatchObject({ succeeded: 3, deferred: 2, timedOut: true });
  });

  it('counts failures and skips without stopping the batch', async () => {
    const result = await runBatch('t', [1, 2, 3], (n) =>
      n === 1 ? Promise.reject(new Error('boom')) : Promise.resolve(n === 2),
    );
    expect(result).toMatchObject({ succeeded: 1, skipped: 1, failed: 1 });
  });
});

describe('sendAppointmentReminders', () => {
  it('caps the batch and serves the soonest first', async () => {
    mocks.apptFindMany.mockResolvedValue([]);
    await sendAppointmentReminders({ batchSize: 7 });
    const args = mocks.apptFindMany.mock.calls[0]![0];
    expect(args.take).toBe(7);
    expect(args.orderBy).toEqual({ startsAt: 'asc' });
  });

  it('sends in parallel, up to the concurrency limit', async () => {
    const gates = Array.from({ length: 4 }, deferred);
    let call = 0;
    mocks.apptFindMany.mockResolvedValue(['a', 'b', 'c', 'd'].map(appt));
    mocks.send.mockImplementation(() => gates[call++]!.promise);

    const run = sendAppointmentReminders({ concurrency: 2 });
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
    // Two in flight; the third waits for a free slot.
    await new Promise((r) => setTimeout(r, 5));
    expect(mocks.send).toHaveBeenCalledTimes(2);

    gates.forEach((g) => g.resolve());
    const result = await run;
    expect(result.succeeded).toBe(4);
  });

  it('leaves rows it never reached unclaimed when the budget runs out', async () => {
    let clock = 0;
    mocks.apptFindMany.mockResolvedValue(['a', 'b', 'c'].map(appt));
    mocks.send.mockImplementation(() => {
      clock += 15_000;
      return Promise.resolve();
    });

    const result = await sendAppointmentReminders({ concurrency: 1, budgetMs: 20_000, clock: () => clock });

    expect(result).toMatchObject({ succeeded: 2, deferred: 1, timedOut: true });
    const claimed = (mocks.apptUpdateMany.mock.calls as [{ where: { id: string } }][]).map((c) => c[0].where.id);
    expect(claimed).toEqual(['a', 'b']);
  });
});

describe('sendWebinarReminders', () => {
  it('claims before sending and caps the batch', async () => {
    mocks.regFindMany.mockResolvedValue([reg('r1')]);
    await sendWebinarReminders({ batchSize: 9 });

    expect(mocks.regFindMany.mock.calls[0]![0].take).toBe(9);
    expect(mocks.regUpdateMany).toHaveBeenCalledWith({
      where: { id: 'r1', reminderSentAt: null },
      data: { reminderSentAt: expect.any(Date) },
    });
    expect(mocks.regUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.send.mock.invocationCallOrder[0]!,
    );
  });

  it('skips a row another run already claimed', async () => {
    mocks.regFindMany.mockResolvedValue([reg('r1')]);
    mocks.regUpdateMany.mockResolvedValue({ count: 0 });
    const result = await sendWebinarReminders();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
  });

  it('releases the claim when the send fails so the next run retries', async () => {
    mocks.regFindMany.mockResolvedValue([reg('r1'), reg('r2')]);
    mocks.send.mockRejectedValueOnce(new Error('smtp')).mockResolvedValueOnce(undefined);

    const result = await sendWebinarReminders();

    expect(mocks.regUpdate).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { reminderSentAt: null } });
    expect(result).toMatchObject({ succeeded: 1, failed: 1 });
  });
});

describe('flagOverdueInvoices', () => {
  it('asks for a capped batch and sends reminders concurrently', async () => {
    mocks.listReminderCandidates.mockResolvedValue(['i1', 'i2', 'i3']);
    mocks.recordReminderSent.mockResolvedValue(true);

    const result = await flagOverdueInvoices({ batchSize: 50 });

    expect(mocks.listReminderCandidates).toHaveBeenCalledWith(3, 50);
    expect(mocks.recordReminderSent).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ succeeded: 3, timedOut: false });
    expect(mocks.expireStalePendingPayments).toHaveBeenCalled();
  });

  it('stops at the budget and skips housekeeping so the run ends in time', async () => {
    let clock = 0;
    mocks.listReminderCandidates.mockResolvedValue(['i1', 'i2', 'i3']);
    mocks.recordReminderSent.mockImplementation(() => {
      clock += 15_000;
      return Promise.resolve(true);
    });

    const result = await flagOverdueInvoices({ concurrency: 1, budgetMs: 20_000, clock: () => clock });

    expect(mocks.recordReminderSent).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ deferred: 1, timedOut: true });
    expect(mocks.expireStalePendingPayments).not.toHaveBeenCalled();
  });
});
