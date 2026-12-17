/** Single-invoice "Recalculate balance" keeps insurance in step, like the batch sweep. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  policyUpdateMany: vi.fn(),
}));

vi.mock('../../src/config/database.js', () => ({
  prisma: {
    $transaction: mocks.transaction,
    invoice: {
      findUnique: vi.fn(() =>
        Promise.resolve({
          description: 'Insurance WYL-INS-ABC123',
          studentProfileId: 'sp1',
          lineItems: [{ category: 'INSURANCE' }],
        }),
      ),
    },
    insurancePolicy: { updateMany: mocks.policyUpdateMany },
  },
}));
vi.mock('../../src/services/audit.service.js', () => ({ auditService: { record: vi.fn() } }));
vi.mock('../../src/services/notification.service.js', () => ({ notificationService: { dispatch: vi.fn() } }));
vi.mock('../../src/services/storage.service.js', () => ({ storageService: {} }));
vi.mock('../../src/services/payments/gateway.service.js', () => ({ refundGatewayPayment: vi.fn() }));

const { billingService } = await import('../../src/services/billing.service.js');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.policyUpdateMany.mockResolvedValue({ count: 1 });
});

describe('reconcileInvoiceBalance (admin recalculate)', () => {
  it('cancels linked insurance when the invoice is no longer fully paid', async () => {
    mocks.transaction.mockResolvedValue({ paidMinor: 0, status: 'SENT', changed: true });
    await billingService.reconcileInvoiceBalance('inv1');
    expect(mocks.policyUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ policyNumber: 'WYL-INS-ABC123' }),
        data: { status: 'CANCELLED' },
      }),
    );
  });

  it('leaves insurance alone when nothing changed or the invoice is still paid', async () => {
    mocks.transaction.mockResolvedValue({ paidMinor: 100, status: 'SENT', changed: false });
    await billingService.reconcileInvoiceBalance('inv1');
    mocks.transaction.mockResolvedValue({ paidMinor: 100, status: 'PAID', changed: true });
    await billingService.reconcileInvoiceBalance('inv1');
    expect(mocks.policyUpdateMany).not.toHaveBeenCalled();
  });
});
