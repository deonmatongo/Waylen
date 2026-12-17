/**
 * Invoice number retry, overdue reminder idempotency, stale checkout expiry,
 * and the overpay record in settlement.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const invoiceCreate = vi.fn();
const invoiceFindFirst = vi.fn();
const invoiceUpdateMany = vi.fn();
const invoiceFindMany = vi.fn();
const paymentUpdateMany = vi.fn();
const dispatch = vi.fn();

vi.mock('../../src/services/notification.service.js', () => ({
  notificationService: { dispatch: (...a: unknown[]) => dispatch(...a) },
}));
vi.mock('../../src/services/audit.service.js', () => ({ auditService: { record: vi.fn() } }));
vi.mock('../../src/services/storage.service.js', () => ({ storageService: {} }));
vi.mock('../../src/services/payments/gateway.service.js', () => ({ refundGatewayPayment: vi.fn() }));

vi.mock('../../src/config/database.js', () => {
  const tx = { invoice: { findFirst: (...a: unknown[]) => invoiceFindFirst(...a), create: (...a: unknown[]) => invoiceCreate(...a) } };
  return {
    prisma: {
      $transaction: vi.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
      invoice: {
        findUnique: vi.fn(() =>
          Promise.resolve({ number: 'INV-1', studentProfileId: 'sp', studentProfile: { userId: 'u1' } }),
        ),
        updateMany: (...a: unknown[]) => invoiceUpdateMany(...a),
        findMany: (...a: unknown[]) => invoiceFindMany(...a),
        count: vi.fn(() => Promise.resolve(45)),
      },
      payment: { updateMany: (...a: unknown[]) => paymentUpdateMany(...a) },
    },
  };
});

const { billingService } = await import('../../src/services/billing.service.js');

const input = {
  studentProfileId: 'sp',
  lineItems: [{ description: 'x', quantity: 1, unitPriceMinor: 100 }],
};

beforeEach(() => {
  [invoiceCreate, invoiceFindFirst, invoiceUpdateMany, invoiceFindMany, paymentUpdateMany, dispatch].forEach((m) => m.mockReset());
});

describe('invoice number allocation', () => {
  const year = new Date().getFullYear();

  it('uses max sequence + 1, not a count', async () => {
    invoiceFindFirst.mockResolvedValue({ number: `INV-${year}-00041` });
    invoiceCreate.mockResolvedValue({ id: 'i' });
    await billingService.createInvoice(input);
    expect(invoiceCreate.mock.calls[0]![0].data.number).toBe(`INV-${year}-00042`);
  });

  it('retries a unique violation and gives up after 3 attempts', async () => {
    invoiceFindFirst.mockResolvedValue(null);
    invoiceCreate
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }))
      .mockResolvedValueOnce({ id: 'i' });
    await expect(billingService.createInvoice(input)).resolves.toEqual({ id: 'i' });
    expect(invoiceCreate).toHaveBeenCalledTimes(2);

    invoiceCreate.mockReset().mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(billingService.createInvoice(input)).rejects.toThrow('dup');
    expect(invoiceCreate).toHaveBeenCalledTimes(3);
  });

  it('does not retry other errors', async () => {
    invoiceFindFirst.mockResolvedValue(null);
    invoiceCreate.mockRejectedValue(new Error('boom'));
    await expect(billingService.createInvoice(input)).rejects.toThrow('boom');
    expect(invoiceCreate).toHaveBeenCalledTimes(1);
  });
});

describe('reminders', () => {
  it('sends nothing when the interval claim is lost (already reminded)', async () => {
    invoiceUpdateMany.mockResolvedValue({ count: 0 });
    expect(await billingService.recordReminderSent('i1', { minIntervalDays: 3 })).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('claims with a cutoff and sends once when due', async () => {
    invoiceUpdateMany.mockResolvedValue({ count: 1 });
    expect(await billingService.recordReminderSent('i1', { minIntervalDays: 3 })).toBe(true);
    const where = invoiceUpdateMany.mock.calls[0]![0].where;
    expect(where.OR[0]).toEqual({ reminderSentAt: null });
    expect(where.OR[1].reminderSentAt.lt).toBeInstanceOf(Date);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ event: 'invoice.reminder' }));
  });

  it('reports the claim (stamp + previous value) and releases only while it is still ours', async () => {
    invoiceUpdateMany.mockResolvedValueOnce({ count: 1 });
    let claim: { invoiceId: string; previous: Date | null; stamp: Date } | undefined;
    await billingService.recordReminderSent('i1', { minIntervalDays: 3, onClaim: (c) => (claim = c) });
    expect(claim).toMatchObject({ invoiceId: 'i1', previous: null });
    expect(invoiceUpdateMany.mock.calls[0]![0].where.AND).toEqual([{ reminderSentAt: null }]);
    expect(invoiceUpdateMany.mock.calls[0]![0].data.reminderSentAt).toBe(claim!.stamp);

    invoiceUpdateMany.mockResolvedValueOnce({ count: 1 });
    expect(await billingService.releaseReminderClaim(claim!)).toBe(true);
    expect(invoiceUpdateMany.mock.calls[1]![0]).toEqual({
      where: { id: 'i1', reminderSentAt: claim!.stamp },
      data: { reminderSentAt: null },
    });

    invoiceUpdateMany.mockResolvedValueOnce({ count: 0 });
    expect(await billingService.releaseReminderClaim(claim!)).toBe(false);
  });

  it('listReminderCandidates excludes already-attempted ids with notIn', async () => {
    invoiceFindMany.mockResolvedValue([{ id: 'i9' }]);
    expect(await billingService.listReminderCandidates(3, 10, ['i1', 'i2'])).toEqual(['i9']);
    expect(invoiceFindMany.mock.calls[0]![0].where.id).toEqual({ notIn: ['i1', 'i2'] });
    expect(invoiceFindMany.mock.calls[0]![0].take).toBe(10);

    await billingService.listReminderCandidates(3, 10);
    expect(invoiceFindMany.mock.calls[1]![0].where.id).toBeUndefined();
  });
});

describe('expireStalePendingPayments', () => {
  it('only touches PENDING gateway rows (provider set) older than the cutoff', async () => {
    paymentUpdateMany.mockResolvedValue({ count: 2 });
    expect(await billingService.expireStalePendingPayments(48)).toBe(2);
    const { where, data } = paymentUpdateMany.mock.calls[0]![0];
    expect(where).toMatchObject({ status: 'PENDING', provider: { not: null } });
    expect(Date.now() - where.createdAt.lt.getTime()).toBeGreaterThanOrEqual(48 * 3_600_000 - 1000);
    expect(data.status).toBe('FAILED');
  });
});

describe('listPageForStudent', () => {
  it('reports the next payment due across all open invoices, not just the current page', async () => {
    const open = [
      { id: 'a', number: 'INV-A', totalMinor: 100, paidMinor: 0, currency: 'EUR', status: 'SENT', dueAt: new Date('2027-03-01') },
      { id: 'b', number: 'INV-B', totalMinor: 100, paidMinor: 100, currency: 'EUR', status: 'PARTIALLY_PAID', dueAt: new Date('2026-01-01') },
      { id: 'c', number: 'INV-C', totalMinor: 100, paidMinor: 40, currency: 'EUR', status: 'OVERDUE', dueAt: new Date('2027-01-15') },
      { id: 'd', number: 'INV-D', totalMinor: 100, paidMinor: 0, currency: 'EUR', status: 'SENT', dueAt: null },
    ];
    // First findMany is the page of items, second is the open-invoice summary.
    invoiceFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce(open);
    const result = await billingService.listPageForStudent('sp', { page: 3, perPage: 20 });
    expect(result.totalPages).toBe(3);
    expect(result.nextDue).toMatchObject({ id: 'c', number: 'INV-C' });
    expect(invoiceFindMany.mock.calls[1]![0].select).toMatchObject({ dueAt: true, id: true, number: true });
  });
});
