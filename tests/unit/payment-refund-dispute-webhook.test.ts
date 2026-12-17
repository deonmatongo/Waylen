/**
 * Gateway-reported refunds and chargebacks (Stripe charge.refunded /
 * charge.dispute.*), the shared invoice recompute that heals an interrupted
 * in-app refund, and the per-invoice checkout lease.
 *
 * billingService runs against an in-memory Prisma fake that honours the
 * compare-and-set WHERE clauses the service relies on, so idempotency and
 * races are exercised for real rather than asserted on call shapes.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/config/env.js', () => ({ env: { APP_URL: 'http://localhost:3000' } }));
vi.mock('../../src/config/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type Row = Record<string, unknown>;

interface FakePayment extends Row {
  id: string;
  invoiceId: string;
  status: string;
  amountMinor: number;
  refundedMinor: number;
  chargebackMinor: number;
  currency: string;
  provider: string | null;
  providerReference: string | null;
  disputeStatus: string | null;
  disputeReference: string | null;
  updatedAt: Date;
}

interface FakeInvoice extends Row {
  id: string;
  number: string;
  status: string;
  totalMinor: number;
  paidMinor: number;
  dueAt: Date | null;
  paidAt: Date | null;
  checkoutClaimedUntil: Date | null;
}

const db = { payments: [] as FakePayment[], invoice: {} as FakeInvoice };
/** Runs once just before the next payment.updateMany — simulates a concurrent writer. */
let beforeNextPaymentUpdate: (() => void) | null = null;

const refundGateway = vi.fn();
const dispatch = vi.fn();
const record = vi.fn();

vi.mock('../../src/services/payments/gateway.service.js', () => ({
  refundGatewayPayment: (...a: unknown[]) => refundGateway(...a),
}));
vi.mock('../../src/services/notification.service.js', () => ({
  notificationService: { dispatch: (...a: unknown[]) => dispatch(...a) },
}));
vi.mock('../../src/services/audit.service.js', () => ({
  auditService: { record: (...a: unknown[]) => record(...a) },
}));
vi.mock('../../src/services/storage.service.js', () => ({ storageService: {} }));

function matches(row: Row, where: Row): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(expected as Row[]).some((w) => matches(row, w))) return false;
      continue;
    }
    const actual = row[key];
    if (expected instanceof Date) {
      if (!(actual instanceof Date) || actual.getTime() !== expected.getTime()) return false;
      continue;
    }
    if (expected !== null && typeof expected === 'object') {
      const op = expected as { lt?: unknown; gt?: unknown; gte?: unknown; in?: unknown[] };
      if (op.in && !op.in.includes(actual)) return false;
      if (op.lt !== undefined && !(actual !== null && (actual as number) < (op.lt as number))) return false;
      if (op.gt !== undefined && !(actual !== null && (actual as number) > (op.gt as number))) return false;
      if (op.gte !== undefined && !(actual !== null && (actual as number) >= (op.gte as number))) return false;
      continue;
    }
    if (actual !== expected) return false;
  }
  return true;
}

function apply(row: Row, data: Row): void {
  for (const [key, value] of Object.entries(data)) {
    if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
      const op = value as { increment?: number; decrement?: number };
      row[key] = (row[key] as number) + (op.increment ?? 0) - (op.decrement ?? 0);
    } else {
      row[key] = value;
    }
  }
}

function withInvoice(p: FakePayment) {
  return {
    ...p,
    invoice: {
      id: db.invoice.id,
      number: db.invoice.number,
      totalMinor: db.invoice.totalMinor,
      paidMinor: db.invoice.paidMinor,
      dueAt: db.invoice.dueAt,
      currency: p.currency,
      studentProfileId: 'sp1',
      studentProfile: { userId: 'student1' },
    },
  };
}

vi.mock('../../src/config/database.js', () => {
  const findPayment = ({ where }: { where: Row }) => {
    const p = db.payments.find((row) => matches(row, where));
    return Promise.resolve(p ? withInvoice(p) : null);
  };
  const prisma = {
    user: {
      findUnique: vi.fn(() => Promise.resolve({ role: 'ADMIN_STAFF' })),
      findMany: vi.fn(() => Promise.resolve([{ id: 'admin1' }, { id: 'admin2' }])),
    },
    invoice: {
      // Only reached by syncInsuranceForInvoice — no insurance line items.
      // syncInsuranceForInvoice (no insurance line items) and the orphan-payment lookup.
      findUnique: vi.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === db.invoice.id
            ? { ...db.invoice, description: null, studentProfileId: 'sp1', lineItems: [] }
            : null,
        ),
      ),
      findUniqueOrThrow: vi.fn(() => Promise.resolve({ ...db.invoice })),
      findMany: vi.fn(({ where }: { where: { status: { in: string[] }; payments: { some: Row } } }) =>
        Promise.resolve(
          where.status.in.includes(db.invoice.status) && db.payments.some((p) => matches(p, where.payments.some))
            ? [{ id: db.invoice.id }]
            : [],
        ),
      ),
      update: vi.fn(({ data }: { data: Row }) => {
        apply(db.invoice, data);
        return Promise.resolve({ ...db.invoice });
      }),
      updateMany: vi.fn(({ where, data }: { where: Row; data: Row }) => {
        if (!matches(db.invoice, where)) return Promise.resolve({ count: 0 });
        apply(db.invoice, data);
        return Promise.resolve({ count: 1 });
      }),
    },
    payment: {
      findUnique: vi.fn(findPayment),
      findUniqueOrThrow: vi.fn(findPayment),
      updateMany: vi.fn(({ where, data }: { where: Row; data: Row }) => {
        const hook = beforeNextPaymentUpdate;
        beforeNextPaymentUpdate = null;
        hook?.();
        const rows = db.payments.filter((row) => matches(row, where));
        rows.forEach((row) => apply(row, data));
        return Promise.resolve({ count: rows.length });
      }),
      aggregate: vi.fn(({ where }: { where: Row }) => {
        const rows = db.payments.filter((row) => matches(row, where));
        return Promise.resolve({
          _sum: {
            amountMinor: rows.reduce((s, r) => s + r.amountMinor, 0),
            refundedMinor: rows.reduce((s, r) => s + r.refundedMinor, 0),
            chargebackMinor: rows.reduce((s, r) => s + r.chargebackMinor, 0),
          },
        });
      }),
      count: vi.fn(({ where }: { where: Row }) =>
        Promise.resolve(db.payments.filter((row) => matches(row, where)).length),
      ),
    },
    $transaction: vi.fn((fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
  };
  return { prisma };
});

const { billingService, deriveInvoiceStatus } = await import('../../src/services/billing.service.js');
const { RefundOutcomeUnknownError } = await import('../../src/services/payments/types.js');
const { ServiceUnavailableError } = await import('../../src/utils/errors.js');

function payment(overrides: Partial<FakePayment> = {}): FakePayment {
  return {
    id: 'p1',
    invoiceId: 'i1',
    status: 'SUCCEEDED',
    amountMinor: 50_000,
    refundedMinor: 0,
    chargebackMinor: 0,
    currency: 'EUR',
    provider: 'stripe',
    providerReference: 'cs_1',
    disputeStatus: null,
    disputeReference: null,
    updatedAt: new Date(),
    ...overrides,
  };
}

const p1 = () => db.payments[0]!;
const staffNotices = () =>
  dispatch.mock.calls.filter((c) => (c[0] as { userId: string }).userId.startsWith('admin'));
const studentNotices = () =>
  dispatch.mock.calls.filter((c) => (c[0] as { userId: string }).userId === 'student1');

beforeEach(() => {
  db.payments = [payment()];
  db.invoice = {
    id: 'i1',
    number: 'INV-2026-0001',
    status: 'PAID',
    totalMinor: 50_000,
    paidMinor: 50_000,
    dueAt: null,
    paidAt: new Date(),
    checkoutClaimedUntil: null,
  };
  beforeNextPaymentUpdate = null;
  refundGateway.mockReset().mockResolvedValue({ refundReference: 're_1' });
  dispatch.mockReset();
  record.mockReset();
});

describe('deriveInvoiceStatus', () => {
  const base = { totalMinor: 1000, anyRefund: false, pastDue: false };
  it('maps the balance to a status', () => {
    expect(deriveInvoiceStatus({ ...base, stillPaidMinor: 1000 })).toEqual({ paidMinor: 1000, status: 'PAID' });
    expect(deriveInvoiceStatus({ ...base, stillPaidMinor: 1500 })).toEqual({ paidMinor: 1000, status: 'PAID' });
    expect(deriveInvoiceStatus({ ...base, stillPaidMinor: 400 }).status).toBe('PARTIALLY_PAID');
    expect(deriveInvoiceStatus({ ...base, stillPaidMinor: 400, pastDue: true }).status).toBe('OVERDUE');
    expect(deriveInvoiceStatus({ ...base, stillPaidMinor: 0, anyRefund: true }).status).toBe('REFUNDED');
    // Nothing paid and nothing refunded is an open invoice, not a refunded one.
    expect(deriveInvoiceStatus({ ...base, stillPaidMinor: 0 }).status).toBe('SENT');
    expect(deriveInvoiceStatus({ ...base, stillPaidMinor: -5, anyRefund: true })).toEqual({
      paidMinor: 0,
      status: 'REFUNDED',
    });
  });
});

describe('billingService.applyGatewayRefund (charge.refunded)', () => {
  it('books a partial refund made in the gateway dashboard, notifies student and admins', async () => {
    const result = await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 20_000 });

    expect(result).toMatchObject({ applied: true, refundedMinor: 20_000, invoiceStatus: 'PARTIALLY_PAID' });
    expect(p1()).toMatchObject({ status: 'SUCCEEDED', refundedMinor: 20_000 });
    expect(db.invoice).toMatchObject({ paidMinor: 30_000, status: 'PARTIALLY_PAID', paidAt: null });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: null, entity: 'Payment', changes: expect.objectContaining({ refundedMinor: 20_000 }) }),
    );
    expect(studentNotices()).toHaveLength(1);
    expect(staffNotices()).toHaveLength(2);
  });

  it('a full refund marks the payment and invoice REFUNDED', async () => {
    await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 50_000 });
    expect(p1()).toMatchObject({ status: 'REFUNDED', refundedMinor: 50_000 });
    expect(db.invoice).toMatchObject({ paidMinor: 0, status: 'REFUNDED' });
  });

  it('is idempotent: a replayed event changes nothing and notifies nobody', async () => {
    await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 20_000 });
    dispatch.mockClear();
    record.mockClear();

    const replay = await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 20_000 });

    expect(replay.applied).toBe(false);
    expect(p1().refundedMinor).toBe(20_000);
    expect(db.invoice.paidMinor).toBe(30_000);
    expect(dispatch).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('never lowers refundedMinor for an out-of-order (older) event', async () => {
    await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 30_000 });
    await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 10_000 });
    expect(p1().refundedMinor).toBe(30_000);
    expect(db.invoice.paidMinor).toBe(20_000);
  });

  it('applies only the delta when cumulative totals grow across events', async () => {
    await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 10_000 });
    const second = await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 25_000 });
    expect(second).toMatchObject({ applied: true, refundedMinor: 15_000 });
    expect(p1().refundedMinor).toBe(25_000);
  });

  it('the echo of an in-app refund is a no-op (no double refund, no second notification)', async () => {
    await billingService.refundPayment('p1', 'admin1', 20_000);
    expect(p1().refundedMinor).toBe(20_000);
    dispatch.mockClear();

    const echo = await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 20_000 });

    expect(echo.applied).toBe(false);
    expect(p1().refundedMinor).toBe(20_000);
    expect(db.invoice).toMatchObject({ paidMinor: 30_000, status: 'PARTIALLY_PAID' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('heals an in-app refund that died after the gateway call but before the invoice update', async () => {
    // State left behind by the crash: refundedMinor claimed, invoice untouched.
    p1().refundedMinor = 50_000;
    p1().status = 'REFUNDED';

    const result = await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 50_000 });

    expect(result).toMatchObject({ applied: false, healed: true, invoiceStatus: 'REFUNDED' });
    expect(db.invoice).toMatchObject({ paidMinor: 0, status: 'REFUNDED' });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ entity: 'Invoice' }));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('retries the compare-and-set when an in-app refund claims concurrently', async () => {
    // In-app claims 10k between our read and our write.
    beforeNextPaymentUpdate = () => {
      p1().refundedMinor = 10_000;
    };
    const result = await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 30_000 });
    expect(result).toMatchObject({ applied: true, refundedMinor: 20_000 });
    expect(p1().refundedMinor).toBe(30_000);
  });

  it('counts an earlier lost chargeback on top of the gateway refund total', async () => {
    p1().chargebackMinor = 10_000;
    p1().refundedMinor = 10_000;
    // Stripe's amount_refunded excludes the chargeback.
    await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 5_000 });
    expect(p1().refundedMinor).toBe(15_000);
  });

  it('ignores unknown references and invalid amounts; flags refunds on unsettled payments', async () => {
    expect((await billingService.applyGatewayRefund({ providerReference: 'cs_x', gatewayRefundedMinor: 1 })).applied).toBe(false);
    expect((await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: -1 })).applied).toBe(false);
    expect(p1().refundedMinor).toBe(0);

    p1().status = 'PENDING';
    const r = await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 50_000 });
    expect(r.applied).toBe(false);
    expect(p1().refundedMinor).toBe(0);
    expect(staffNotices()).toHaveLength(2);
  });
});

describe('billingService.refundPayment rollback', () => {
  it('does not decrement away a refund a webhook booked while the gateway call was in flight', async () => {
    refundGateway.mockImplementationOnce(() => {
      // charge.refunded from a dashboard refund lands mid-call.
      p1().refundedMinor = 35_000;
      return Promise.reject(new Error('gateway timeout'));
    });
    await expect(billingService.refundPayment('p1', 'admin1', 20_000)).rejects.toThrow('gateway timeout');
    expect(p1().refundedMinor).toBe(35_000);
  });
});

describe('billingService.applyGatewayDispute (charge.dispute.*)', () => {
  const dispute = (status: string, amountMinor = 50_000) => ({
    providerReference: 'cs_1',
    disputeReference: 'dp_1',
    disputeStatus: status,
    amountMinor,
  });

  it('created: flags the payment, audits, notifies admins — balance untouched', async () => {
    const r = await billingService.applyGatewayDispute(dispute('needs_response'));
    expect(r).toMatchObject({ applied: true, chargebackMinor: 0 });
    expect(p1()).toMatchObject({ disputeStatus: 'needs_response', disputeReference: 'dp_1', refundedMinor: 0 });
    expect(db.invoice).toMatchObject({ status: 'PAID', paidMinor: 50_000 });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ changes: expect.objectContaining({ dispute: { from: null, to: 'needs_response' } }) }),
    );
    expect(staffNotices()).toHaveLength(2);
    expect(studentNotices()).toHaveLength(0);
  });

  it('a replayed dispute event is a no-op', async () => {
    await billingService.applyGatewayDispute(dispute('needs_response'));
    dispatch.mockClear();
    record.mockClear();
    expect((await billingService.applyGatewayDispute(dispute('needs_response'))).applied).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('lost in full: reverses the payment but the invoice is owed and payable again (SENT), exactly once', async () => {
    await billingService.applyGatewayDispute(dispute('needs_response'));
    const lost = await billingService.applyGatewayDispute(dispute('lost'));

    expect(lost).toMatchObject({ applied: true, chargebackMinor: 50_000, invoiceStatus: 'SENT' });
    expect(p1()).toMatchObject({ status: 'REFUNDED', refundedMinor: 50_000, chargebackMinor: 50_000, disputeStatus: 'lost' });
    // Not REFUNDED: that state is not payable and markOverdue skips it.
    expect(db.invoice).toMatchObject({ paidMinor: 0, status: 'SENT', paidAt: null });

    // Replay of `closed` and a late `created` must not apply again.
    expect((await billingService.applyGatewayDispute(dispute('lost'))).applied).toBe(false);
    expect((await billingService.applyGatewayDispute(dispute('needs_response'))).applied).toBe(false);
    expect(p1()).toMatchObject({ refundedMinor: 50_000, chargebackMinor: 50_000, disputeStatus: 'lost' });

    // Nothing left to refund in-app.
    await expect(billingService.refundPayment('p1', 'admin1')).rejects.toThrow(/successful payment/);
  });

  it('lost after a partial refund only charges back what is still refundable', async () => {
    p1().refundedMinor = 10_000;
    db.invoice.paidMinor = 40_000;
    db.invoice.status = 'PARTIALLY_PAID';
    await billingService.applyGatewayDispute(dispute('lost', 50_000));
    expect(p1()).toMatchObject({ refundedMinor: 50_000, chargebackMinor: 40_000 });
    // A later echo of the earlier 10k refund must not move anything.
    await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 10_000 });
    expect(p1().refundedMinor).toBe(50_000);
  });

  it('lost in full on a past-due invoice: OVERDUE, so collection continues', async () => {
    db.invoice.dueAt = new Date('2020-01-01');
    await billingService.applyGatewayDispute(dispute('lost'));
    expect(db.invoice).toMatchObject({ paidMinor: 0, status: 'OVERDUE' });
  });

  it('charging back the only partial payment returns the invoice to SENT, not REFUNDED', async () => {
    db.invoice.totalMinor = 80_000;
    db.invoice.paidMinor = 50_000;
    db.invoice.status = 'PARTIALLY_PAID';
    await billingService.applyGatewayDispute(dispute('lost'));
    expect(db.invoice).toMatchObject({ paidMinor: 0, status: 'SENT' });
  });

  it('a voluntary refund alongside a chargeback still yields REFUNDED', async () => {
    await billingService.refundPayment('p1', 'admin1', 10_000);
    await billingService.applyGatewayDispute(dispute('lost', 40_000));
    expect(p1()).toMatchObject({ refundedMinor: 50_000, chargebackMinor: 40_000 });
    expect(db.invoice).toMatchObject({ paidMinor: 0, status: 'REFUNDED' });
  });

  it('partial lost dispute leaves the invoice PARTIALLY_PAID', async () => {
    await billingService.applyGatewayDispute(dispute('lost', 15_000));
    expect(p1()).toMatchObject({ status: 'SUCCEEDED', refundedMinor: 15_000, chargebackMinor: 15_000 });
    expect(db.invoice).toMatchObject({ paidMinor: 35_000, status: 'PARTIALLY_PAID' });
  });

  it('won: records the outcome without touching the balance', async () => {
    await billingService.applyGatewayDispute(dispute('needs_response'));
    const won = await billingService.applyGatewayDispute(dispute('won'));
    expect(won).toMatchObject({ applied: true, chargebackMinor: 0 });
    expect(p1()).toMatchObject({ disputeStatus: 'won', refundedMinor: 0, status: 'SUCCEEDED' });
    expect(db.invoice).toMatchObject({ paidMinor: 50_000, status: 'PAID' });
  });

  it('ignores a dispute for an unknown reference', async () => {
    expect((await billingService.applyGatewayDispute({ ...dispute('lost'), providerReference: 'cs_x' })).applied).toBe(false);
  });
});

describe('post-commit side effects never fail the webhook', () => {
  it('a throwing audit/notification after a refund is booked is logged, not rethrown', async () => {
    record.mockRejectedValue(new Error('audit DB down'));
    dispatch.mockRejectedValue(new Error('mailer down'));
    const result = await billingService.applyGatewayRefund({ providerReference: 'cs_1', gatewayRefundedMinor: 20_000 });
    expect(result.applied).toBe(true);
    expect(p1().refundedMinor).toBe(20_000);
  });

  it('same for a dispute', async () => {
    record.mockRejectedValue(new Error('audit DB down'));
    const result = await billingService.applyGatewayDispute({
      providerReference: 'cs_1',
      disputeReference: 'dp_1',
      disputeStatus: 'lost',
      amountMinor: 50_000,
    });
    expect(result.applied).toBe(true);
    expect(db.invoice.status).toBe('SENT');
  });
});

describe('billingService.reportFailedGatewayRefund', () => {
  it('audits and alerts admins without lowering refundedMinor', async () => {
    p1().refundedMinor = 20_000;
    const r = await billingService.reportFailedGatewayRefund({
      providerReference: 'cs_1',
      refundReference: 're_9',
      amountMinor: 20_000,
      failureReason: 'expired_or_canceled_card',
    });
    expect(r.reported).toBe(true);
    expect(p1().refundedMinor).toBe(20_000);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ changes: expect.objectContaining({ flagged: { from: null, to: 'refund_failed' } }) }),
    );
    expect(staffNotices()).toHaveLength(2);
  });
});

describe('orphan gateway payment (checkout session with no Payment row)', () => {
  it('alerts admins and audits against the invoice instead of only logging', async () => {
    const r = await billingService.applyGatewayPaymentOutcome({
      providerReference: 'cs_orphan',
      outcome: 'SUCCEEDED',
      gatewayReported: { amountMinor: 50_000, currency: 'eur' },
      invoiceIdHint: 'i1',
    });
    expect(r).toMatchObject({ applied: false, orphan: true });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: 'Invoice',
        entityId: 'i1',
        changes: expect.objectContaining({ flagged: { from: null, to: 'unrecorded_gateway_payment' } }),
      }),
    );
    expect(staffNotices()).toHaveLength(2);
    // Nothing is booked automatically.
    expect(db.invoice.paidMinor).toBe(50_000);
  });

  it('without an invoice hint, or for a FAILED outcome, it stays a log line', async () => {
    await billingService.applyGatewayPaymentOutcome({ providerReference: 'cs_orphan', outcome: 'SUCCEEDED' });
    await billingService.applyGatewayPaymentOutcome({ providerReference: 'cs_orphan', outcome: 'FAILED', invoiceIdHint: 'i1' });
    expect(record).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('billingService.refundPayment with an unknown gateway outcome', () => {
  it('Stripe: retries once with the same idempotency key and books the refund on success', async () => {
    refundGateway.mockRejectedValueOnce(new RefundOutcomeUnknownError()).mockResolvedValueOnce({ refundReference: 're_1' });
    const r = await billingService.refundPayment('p1', 'admin1', 20_000);
    expect(r.full).toBe(false);
    expect(refundGateway).toHaveBeenCalledTimes(2);
    const keys = refundGateway.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(p1().refundedMinor).toBe(20_000);
    expect(db.invoice.status).toBe('PARTIALLY_PAID');
  });

  it('Stripe: still unknown after the retry — claim kept, invoice recomputed, admins alerted', async () => {
    refundGateway.mockRejectedValue(new RefundOutcomeUnknownError());
    await expect(billingService.refundPayment('p1', 'admin1', 20_000)).rejects.toBeInstanceOf(RefundOutcomeUnknownError);
    expect(p1().refundedMinor).toBe(20_000);
    expect(db.invoice).toMatchObject({ paidMinor: 30_000, status: 'PARTIALLY_PAID' });
    expect(staffNotices()).toHaveLength(2);
  });

  it('Paystack: never blind-retried (no idempotency key), claim kept', async () => {
    p1().provider = 'paystack';
    refundGateway.mockRejectedValue(new RefundOutcomeUnknownError());
    await expect(billingService.refundPayment('p1', 'admin1')).rejects.toBeInstanceOf(RefundOutcomeUnknownError);
    expect(refundGateway).toHaveBeenCalledTimes(1);
    expect(p1()).toMatchObject({ refundedMinor: 50_000, status: 'REFUNDED' });
  });

  it('a definite refusal still rolls the claim back', async () => {
    refundGateway.mockRejectedValueOnce(new ServiceUnavailableError('Stripe refused the refund.'));
    await expect(billingService.refundPayment('p1', 'admin1')).rejects.toThrow(/refused/);
    expect(refundGateway).toHaveBeenCalledTimes(1);
    expect(p1()).toMatchObject({ refundedMinor: 0, status: 'SUCCEEDED' });
  });
});

describe('billingService.reconcileInvoiceBalances', () => {
  it('only looks at payments touched within sinceDays, and is bounded', async () => {
    p1().refundedMinor = 50_000;
    p1().status = 'REFUNDED';
    p1().updatedAt = new Date(Date.now() - 10 * 86_400_000);

    expect(await billingService.reconcileInvoiceBalances({ sinceDays: 7 })).toBe(0);
    expect(db.invoice.status).toBe('PAID');
    expect(await billingService.reconcileInvoiceBalances({ sinceDays: 14 })).toBe(1);
    expect(db.invoice.status).toBe('REFUNDED');

    const { prisma } = await import('../../src/config/database.js');
    await billingService.reconcileInvoiceBalances({ sinceDays: 10_000, limit: 1_000_000 });
    const args = vi.mocked(prisma.invoice).findMany.mock.calls.at(-1)![0] as unknown as {
      take: number;
      where: { payments: { some: { updatedAt: { gte: Date } } } };
    };
    expect(args.take).toBe(1000);
    expect(Date.now() - args.where.payments.some.updatedAt.gte.getTime()).toBeLessThanOrEqual(90 * 86_400_000 + 1000);
  });

  it('heals drifted invoices and leaves consistent ones alone', async () => {
    p1().refundedMinor = 50_000;
    p1().status = 'REFUNDED';
    expect(await billingService.reconcileInvoiceBalances()).toBe(1);
    expect(db.invoice).toMatchObject({ paidMinor: 0, status: 'REFUNDED' });
    expect(await billingService.reconcileInvoiceBalances()).toBe(0);
  });

  it('never touches a VOID or DRAFT invoice', async () => {
    db.invoice.status = 'VOID';
    const result = await billingService.reconcileInvoiceBalance('i1');
    expect(result).toMatchObject({ changed: false, status: 'VOID' });
  });
});

describe('billingService checkout lease', () => {
  it('only one of two concurrent claims wins', async () => {
    const [a, b] = await Promise.all([billingService.claimCheckout('i1'), billingService.claimCheckout('i1')]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  it('release frees the lease; a stale lease can be taken over', async () => {
    const token = await billingService.claimCheckout('i1');
    expect(await billingService.claimCheckout('i1')).toBeNull();
    await billingService.releaseCheckout('i1', token!);
    expect(db.invoice.checkoutClaimedUntil).toBeNull();

    db.invoice.checkoutClaimedUntil = new Date(Date.now() - 1000);
    expect(await billingService.claimCheckout('i1')).toBeInstanceOf(Date);
  });

  it('releasing someone else’s (newer) lease is a no-op', async () => {
    const mine = await billingService.claimCheckout('i1');
    const theirs = new Date(Date.now() + 60_000);
    db.invoice.checkoutClaimedUntil = theirs;
    await billingService.releaseCheckout('i1', mine!);
    expect(db.invoice.checkoutClaimedUntil).toBe(theirs);
  });
});
