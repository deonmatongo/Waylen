import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  reconcile: vi.fn(),
  audit: vi.fn(),
  assertAccess: vi.fn(),
}));

vi.mock('../../src/services/billing.service.js', () => ({
  billingService: { findById: mocks.findById, reconcileInvoiceBalance: mocks.reconcile },
}));
vi.mock('../../src/services/audit.service.js', () => ({ auditService: { record: mocks.audit } }));
vi.mock('../../src/middleware/auth.js', () => ({ assertCanAccessStudent: mocks.assertAccess }));
vi.mock('../../src/config/database.js', () => ({ prisma: {} }));

const { recalculateBalance } = await import('../../src/controllers/admin/invoice.controller.js');

function call() {
  const flash = vi.fn();
  const redirect = vi.fn();
  const req = { params: { id: 'inv1' }, currentUser: { id: 'admin1' }, flash } as unknown as Request;
  return { promise: recalculateBalance(req, { redirect } as unknown as Response), flash, redirect };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findById.mockResolvedValue({ id: 'inv1', studentProfileId: 'sp1', paidMinor: 5000, status: 'PAID' });
});

describe('admin "Recalculate balance"', () => {
  it('recomputes the one invoice, audits before/after, and reports the change', async () => {
    mocks.reconcile.mockResolvedValue({ paidMinor: 2000, status: 'PARTIALLY_PAID', changed: true });
    const { promise, flash, redirect } = call();
    await promise;

    expect(mocks.assertAccess).toHaveBeenCalled();
    expect(mocks.reconcile).toHaveBeenCalledWith('inv1');
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'admin1',
        entity: 'Invoice',
        entityId: 'inv1',
        changes: expect.objectContaining({
          paidMinor: { from: 5000, to: 2000 },
          status: { from: 'PAID', to: 'PARTIALLY_PAID' },
        }),
      }),
    );
    expect(flash).toHaveBeenCalledWith('success', expect.stringContaining('partially paid'));
    expect(redirect).toHaveBeenCalledWith('/admin/invoices/inv1');
  });

  it('says so when nothing changed', async () => {
    mocks.reconcile.mockResolvedValue({ paidMinor: 5000, status: 'PAID', changed: false });
    const { promise, flash } = call();
    await promise;
    expect(flash).toHaveBeenCalledWith('success', expect.stringContaining('nothing changed'));
  });
});
