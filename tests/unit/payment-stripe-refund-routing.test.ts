/**
 * Stripe refund/dispute webhook routing, Stripe checkout session expiry, and
 * the single-flight "Pay now" path in the portal invoice controller.
 * billingService and the gateway clients are mocked — the bookkeeping itself
 * is covered in payment-refund-dispute-webhook.test.ts.
 */
import Stripe from 'stripe';
import type { Request, Response } from 'express';
import { describe, it, expect, beforeEach, vi } from 'vitest';

const STRIPE_WEBHOOK_SECRET = 'whsec_test_0000000000000000000000000000000000000000';

vi.mock('../../src/config/env.js', () => ({
  env: {
    STRIPE_WEBHOOK_SECRET: 'whsec_test_0000000000000000000000000000000000000000',
    STRIPE_SECRET_KEY: 'sk_test_x',
    APP_URL: 'http://localhost:3000',
  },
}));
vi.mock('../../src/config/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const billing = {
  applyGatewayPaymentOutcome: vi.fn(),
  applyGatewayRefund: vi.fn(),
  applyGatewayDispute: vi.fn(),
  reportFailedGatewayRefund: vi.fn(),
  findForStudent: vi.fn(),
  claimCheckout: vi.fn(),
  releaseCheckout: vi.fn(),
  hasActiveGatewayCheckout: vi.fn(),
  createPendingGatewayPayment: vi.fn(),
};
vi.mock('../../src/services/billing.service.js', () => ({ billingService: billing }));

vi.mock('../../src/services/payments/paystack.client.js', () => ({ verifyPaystackTransaction: vi.fn() }));
vi.mock('../../src/services/payments/flutterwave.client.js', () => ({ verifyFlutterwaveTransaction: vi.fn() }));

const createCheckoutSession = vi.fn<(...a: unknown[]) => Promise<unknown>>();
const cancelCheckoutSession = vi.fn<(...a: unknown[]) => Promise<boolean>>();
vi.mock('../../src/services/payments/gateway.service.js', () => ({
  createCheckoutSession: (...a: unknown[]) => createCheckoutSession(...a),
  cancelCheckoutSession: (...a: unknown[]) => cancelCheckoutSession(...a),
}));
vi.mock('../../src/services/storage.service.js', () => ({ storageService: {} }));
vi.mock('../../src/models/student.model.js', () => ({
  findStudentByUserId: vi.fn(() => Promise.resolve({ id: 'sp1' })),
}));

// The real Stripe SDK client is swapped for a fake; webhook signature
// helpers (static) stay real.
const sessionsCreate = vi.fn();
const sessionsList = vi.fn();
const sessionsRetrieve = vi.fn();
const sessionsExpire = vi.fn();
const refundsCreate = vi.fn();
vi.mock('stripe', async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof Stripe }>();
  class FakeStripe {
    static webhooks = actual.default.webhooks;
    static errors = actual.default.errors;
    checkout = {
      sessions: { create: sessionsCreate, list: sessionsList, retrieve: sessionsRetrieve, expire: sessionsExpire },
    };
    refunds = { create: refundsCreate };
  }
  return { default: FakeStripe };
});

const webhooks = await import('../../src/controllers/webhooks/payment.controller.js');
const stripeClient = await import('../../src/services/payments/stripe.client.js');
const portal = await import('../../src/controllers/portal/invoice.controller.js');

function signed(type: string, object: Record<string, unknown>): Request {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: STRIPE_WEBHOOK_SECRET });
  return {
    get: (name: string) => (name.toLowerCase() === 'stripe-signature' ? signature : undefined),
    body: Buffer.from(payload),
  } as unknown as Request;
}

function mockRes() {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const redirect = vi.fn();
  return { status, json, redirect };
}

beforeEach(() => {
  Object.values(billing).forEach((fn) => fn.mockReset());
  sessionsCreate.mockReset();
  sessionsList.mockReset().mockResolvedValue({ data: [{ id: 'cs_1' }] });
  createCheckoutSession.mockReset();
  cancelCheckoutSession.mockReset().mockResolvedValue(true);
  sessionsRetrieve.mockReset().mockResolvedValue({ id: 'cs_1', payment_intent: 'pi_1' });
  sessionsExpire.mockReset();
  refundsCreate.mockReset();
});

describe('Stripe refund and dispute webhooks', () => {
  it('charge.refunded maps the PaymentIntent to its session and passes the cumulative amount', async () => {
    const res = mockRes();
    await webhooks.stripe(
      signed('charge.refunded', { object: 'charge', id: 'ch_1', payment_intent: 'pi_1', amount_refunded: 12_000 }),
      res as unknown as Response,
    );
    expect(sessionsList).toHaveBeenCalledWith({ payment_intent: 'pi_1', limit: 1 });
    expect(billing.applyGatewayRefund).toHaveBeenCalledWith({ providerReference: 'cs_1', gatewayRefundedMinor: 12_000 });
    expect(res.status).toHaveBeenCalledWith(202);
  });

  it('charge.refunded for a charge no checkout created is acknowledged and ignored', async () => {
    sessionsList.mockResolvedValueOnce({ data: [] });
    const res = mockRes();
    await webhooks.stripe(
      signed('charge.refunded', { object: 'charge', id: 'ch_2', payment_intent: 'pi_2', amount_refunded: 1 }),
      res as unknown as Response,
    );
    expect(billing.applyGatewayRefund).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(202);
  });

  it('answers 503 when the session lookup fails so Stripe redelivers', async () => {
    sessionsList.mockRejectedValueOnce(new Error('network'));
    const res = mockRes();
    await webhooks.stripe(
      signed('charge.refunded', { object: 'charge', id: 'ch_3', payment_intent: 'pi_3', amount_refunded: 1 }),
      res as unknown as Response,
    );
    expect(res.status).toHaveBeenCalledWith(503);
    expect(billing.applyGatewayRefund).not.toHaveBeenCalled();
  });

  it.each(['charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed'])(
    '%s is routed to applyGatewayDispute',
    async (type) => {
      const res = mockRes();
      await webhooks.stripe(
        signed(type, { object: 'dispute', id: 'dp_1', payment_intent: 'pi_1', amount: 5_000, status: 'lost' }),
        res as unknown as Response,
      );
      expect(billing.applyGatewayDispute).toHaveBeenCalledWith({
        providerReference: 'cs_1',
        disputeReference: 'dp_1',
        disputeStatus: 'lost',
        amountMinor: 5_000,
      });
      expect(res.status).toHaveBeenCalledWith(202);
    },
  );
});

describe('Stripe failed refunds and orphan hints', () => {
  it.each(['charge.refund.updated', 'refund.failed'])('%s with status failed alerts admins', async (type) => {
    const res = mockRes();
    await webhooks.stripe(
      signed(type, {
        object: 'refund',
        id: 're_9',
        payment_intent: 'pi_1',
        amount: 2_000,
        status: 'failed',
        failure_reason: 'lost_or_stolen_card',
      }),
      res as unknown as Response,
    );
    expect(billing.reportFailedGatewayRefund).toHaveBeenCalledWith({
      providerReference: 'cs_1',
      refundReference: 're_9',
      amountMinor: 2_000,
      failureReason: 'lost_or_stolen_card',
    });
    expect(res.status).toHaveBeenCalledWith(202);
  });

  it('a refund update that is not a failure is ignored', async () => {
    const res = mockRes();
    await webhooks.stripe(
      signed('charge.refund.updated', { object: 'refund', id: 're_9', payment_intent: 'pi_1', amount: 1, status: 'succeeded' }),
      res as unknown as Response,
    );
    expect(billing.reportFailedGatewayRefund).not.toHaveBeenCalled();
  });

  it('checkout.session.completed passes the invoice id from metadata for orphan detection', async () => {
    const res = mockRes();
    await webhooks.stripe(
      signed('checkout.session.completed', {
        object: 'checkout.session',
        id: 'cs_9',
        payment_status: 'paid',
        amount_total: 100,
        currency: 'eur',
        metadata: { invoiceId: 'i9' },
      }),
      res as unknown as Response,
    );
    expect(billing.applyGatewayPaymentOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ providerReference: 'cs_9', invoiceIdHint: 'i9' }),
    );
  });
});

describe('Stripe refund error classification', () => {
  const input = { providerReference: 'cs_1', amountMinor: 100, currency: 'EUR', idempotencyKey: 'k' };

  it('a card/invalid-request error is a definite refusal', async () => {
    refundsCreate.mockRejectedValueOnce(new Stripe.errors.StripeInvalidRequestError({ message: 'already refunded' }));
    const err = await stripeClient.refundStripePayment(input).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/refused/);
    expect((err as Error).name).not.toBe('RefundOutcomeUnknownError');
  });

  it.each([
    ['connection', () => new Stripe.errors.StripeConnectionError({ message: 'socket hang up' })],
    ['api 5xx', () => new Stripe.errors.StripeAPIError({ message: 'internal' })],
    ['plain timeout', () => new Error('timeout')],
  ])('a %s error leaves the outcome unknown', async (_label, make) => {
    refundsCreate.mockRejectedValueOnce(make());
    const err = await stripeClient.refundStripePayment(input).catch((e: unknown) => e);
    expect((err as Error).name).toBe('RefundOutcomeUnknownError');
  });

  it('a failed session lookup is definite (no refund was attempted)', async () => {
    sessionsRetrieve.mockRejectedValueOnce(new Error('timeout'));
    const err = await stripeClient.refundStripePayment(input).catch((e: unknown) => e);
    expect((err as Error).name).not.toBe('RefundOutcomeUnknownError');
    expect(refundsCreate).not.toHaveBeenCalled();
  });

  it('expireStripeCheckoutSession is best effort', async () => {
    sessionsExpire.mockRejectedValueOnce(new Error('already complete'));
    await expect(stripeClient.expireStripeCheckoutSession('cs_1')).resolves.toBe(false);
    sessionsExpire.mockResolvedValueOnce({});
    await expect(stripeClient.expireStripeCheckoutSession('cs_1')).resolves.toBe(true);
  });
});

describe('Stripe checkout session expiry', () => {
  it('expires the session at the end of the app’s active-checkout window', async () => {
    sessionsCreate.mockResolvedValueOnce({ id: 'cs_new', url: 'https://checkout.stripe.test/cs_new' });
    const before = Math.floor(Date.now() / 1000);

    await stripeClient.createStripeCheckoutSession({
      invoiceId: 'i1',
      invoiceNumber: 'INV-1',
      amountMinor: 1000,
      currency: 'EUR',
      studentEmail: 's@example.com',
      studentName: 'S',
    });

    const params = sessionsCreate.mock.calls[0]![0] as { expires_at: number };
    // 60 minutes — above Stripe's 30-minute minimum, equal to ACTIVE_CHECKOUT_WINDOW_MS.
    expect(params.expires_at - before).toBeGreaterThanOrEqual(3600 - 1);
    expect(params.expires_at - before).toBeLessThanOrEqual(3600 + 1);
  });
});

describe('portal startPayment — single checkout per invoice', () => {
  const invoice = { id: 'i1', number: 'INV-1', status: 'SENT', totalMinor: 10_000, paidMinor: 0, currency: 'EUR' };

  function req(): Request {
    return {
      params: { id: 'i1' },
      currentUser: { id: 'u1', email: 's@example.com', fullName: 'S' },
      flash: vi.fn(),
    } as unknown as Request;
  }

  beforeEach(() => {
    let held: Date | null = null;
    billing.claimCheckout.mockImplementation(() => {
      if (held) return Promise.resolve(null);
      held = new Date();
      return Promise.resolve(held);
    });
    billing.releaseCheckout.mockImplementation((_id: string, token: Date) => {
      if (held === token) held = null;
      return Promise.resolve();
    });
    billing.findForStudent.mockResolvedValue(invoice);
    billing.hasActiveGatewayCheckout.mockResolvedValue(false);
    createCheckoutSession.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({ provider: 'stripe', method: 'CARD', providerReference: 'cs_1', checkoutUrl: 'https://pay/cs_1' }),
            5,
          ),
        ),
    );
  });

  it('a double click opens exactly one gateway session', async () => {
    const [r1, r2] = [mockRes(), mockRes()];
    const [q1, q2] = [req(), req()];
    await Promise.all([
      portal.startPayment(q1, r1 as unknown as Response),
      portal.startPayment(q2, r2 as unknown as Response),
    ]);

    expect(createCheckoutSession).toHaveBeenCalledTimes(1);
    expect(billing.createPendingGatewayPayment).toHaveBeenCalledTimes(1);
    const redirects = [...r1.redirect.mock.calls, ...r2.redirect.mock.calls].map((c) => c[0] as string);
    expect(redirects.sort()).toEqual(['/portal/invoices/i1', 'https://pay/cs_1']);
    expect(billing.releaseCheckout).toHaveBeenCalledTimes(1);
  });

  it('releases the lease when the gateway call fails', async () => {
    createCheckoutSession.mockRejectedValueOnce(new Error('gateway down'));
    await expect(portal.startPayment(req(), mockRes() as unknown as Response)).rejects.toThrow('gateway down');
    expect(billing.releaseCheckout).toHaveBeenCalledTimes(1);
    expect(billing.createPendingGatewayPayment).not.toHaveBeenCalled();
  });

  it('cancels the gateway session when its Payment row cannot be saved', async () => {
    billing.createPendingGatewayPayment.mockRejectedValueOnce(new Error('db down'));
    const res = mockRes();
    await expect(portal.startPayment(req(), res as unknown as Response)).rejects.toThrow('db down');
    expect(cancelCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({ providerReference: 'cs_1' }));
    expect(res.redirect).not.toHaveBeenCalled();
    expect(billing.releaseCheckout).toHaveBeenCalledTimes(1);
  });

  it('still refuses while an earlier checkout is active, and releases the lease', async () => {
    billing.hasActiveGatewayCheckout.mockResolvedValueOnce(true);
    const res = mockRes();
    const request = req();
    await portal.startPayment(request, res as unknown as Response);
    expect(createCheckoutSession).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith('/portal/invoices/i1');
    expect(billing.releaseCheckout).toHaveBeenCalledTimes(1);
  });
});
