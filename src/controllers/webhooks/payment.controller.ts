/**
 * Payment gateway webhooks (PRD §8.1).
 *
 * Every handler verifies the provider signature over the RAW body before
 * trusting a single field. An unverified webhook is rejected outright — it is
 * an unauthenticated request claiming money has moved.
 *
 * Once verified, each handler looks the Payment up by `providerReference` and
 * hands off to `billingService.applyGatewayPaymentOutcome` (or, for Stripe
 * refunds/disputes, `applyGatewayRefund`/`applyGatewayDispute`), which are
 * idempotent — see `src/services/payments/ledger.ts` — so a redelivered
 * webhook (every one of these providers retries on anything but a 2xx) never
 * double-applies.
 */
import crypto from 'node:crypto';
import Stripe from 'stripe';
import type { Request, Response } from 'express';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { safeCompare } from '../../utils/crypto.js';
import { billingService } from '../../services/billing.service.js';
import { verifyPaystackTransaction } from '../../services/payments/paystack.client.js';
import { verifyFlutterwaveTransaction } from '../../services/payments/flutterwave.client.js';
import { findStripeCheckoutSessionId } from '../../services/payments/stripe.client.js';

/**
 * Refund and dispute events carry a Charge/Dispute, which only knows its
 * PaymentIntent; our Payment is keyed by the Checkout Session id. Returns
 * null for a charge this app did not create. Throws if Stripe is
 * unreachable — the caller answers 503 so Stripe redelivers.
 */
async function sessionIdFor(paymentIntent: string | { id: string } | null): Promise<string | null> {
  const id = typeof paymentIntent === 'string' ? paymentIntent : paymentIntent?.id;
  if (!id) return null;
  return findStripeCheckoutSessionId(id);
}

/** The invoice id we put in checkout metadata, if the gateway echoed it back. */
function metadataInvoiceId(metadata: unknown): string | undefined {
  if (metadata && typeof metadata === 'object' && 'invoiceId' in metadata) {
    const id = (metadata as { invoiceId?: unknown }).invoiceId;
    return typeof id === 'string' ? id : undefined;
  }
  return undefined;
}

export async function stripe(req: Request, res: Response): Promise<void> {
  const signature = req.get('stripe-signature');

  if (!env.STRIPE_WEBHOOK_SECRET || !signature) {
    logger.warn('Stripe webhook received without a configured secret or signature');
    res.status(400).json({ error: 'Signature verification failed' });
    return;
  }

  // Stripe signs "{timestamp}.{payload}" with HMAC-SHA256 and rejects
  // timestamps outside a tolerance window itself; `constructEvent` does both
  // the parsing of the `t=`/`v1=` header and the comparison.
  let event: Stripe.Event;
  try {
    event = Stripe.webhooks.constructEvent(req.body as Buffer, signature, env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : err }, 'Stripe webhook signature verification failed');
    res.status(400).json({ error: 'Signature verification failed' });
    return;
  }

  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object;
      // `completed` fires when the Checkout finishes, not when the money
      // lands — a delayed method (bank debit) is still 'unpaid' and settles
      // later via `async_payment_succeeded`, which is itself the paid signal.
      if (event.type === 'checkout.session.completed' && session.payment_status !== 'paid') {
        logger.info(
          { sessionId: session.id, paymentStatus: session.payment_status },
          'Stripe checkout completed but not yet paid — awaiting async payment event',
        );
        break;
      }
      await billingService.applyGatewayPaymentOutcome({
        providerReference: session.id,
        outcome: 'SUCCEEDED',
        // Stripe amounts/currency are already minor units / lowercase ISO.
        gatewayReported: {
          amountMinor: session.amount_total ?? Number.NaN,
          currency: session.currency ?? '',
        },
        invoiceIdHint: session.metadata?.invoiceId,
      });
      break;
    }
    case 'checkout.session.expired':
    case 'checkout.session.async_payment_failed': {
      const session = event.data.object;
      await billingService.applyGatewayPaymentOutcome({
        providerReference: session.id,
        outcome: 'FAILED',
      });
      break;
    }
    case 'charge.refunded': {
      // Fires for every refund, including the echo of one issued in-app.
      // `amount_refunded` is cumulative, which is what keeps this idempotent.
      const charge = event.data.object;
      let providerReference: string | null;
      try {
        providerReference = await sessionIdFor(charge.payment_intent);
      } catch (err) {
        logger.error({ err: err instanceof Error ? err.message : err, chargeId: charge.id }, 'Stripe session lookup failed');
        res.status(503).json({ error: 'Lookup unavailable' });
        return;
      }
      if (!providerReference) {
        logger.info({ chargeId: charge.id }, 'Stripe refund for a charge not created by a checkout — ignored');
        break;
      }
      await billingService.applyGatewayRefund({
        providerReference,
        gatewayRefundedMinor: charge.amount_refunded,
      });
      break;
    }
    case 'charge.refund.updated':
    case 'refund.failed': {
      const refund = event.data.object;
      if (refund.status !== 'failed') {
        logger.info({ refundId: refund.id, status: refund.status }, 'Stripe refund update ignored');
        break;
      }
      let providerReference: string | null;
      try {
        providerReference = await sessionIdFor(refund.payment_intent);
      } catch (err) {
        logger.error({ err: err instanceof Error ? err.message : err, refundId: refund.id }, 'Stripe session lookup failed');
        res.status(503).json({ error: 'Lookup unavailable' });
        return;
      }
      if (!providerReference) {
        logger.warn({ refundId: refund.id }, 'Failed Stripe refund on a charge not created by a checkout — ignored');
        break;
      }
      await billingService.reportFailedGatewayRefund({
        providerReference,
        refundReference: refund.id,
        amountMinor: refund.amount,
        failureReason: refund.failure_reason ?? null,
      });
      break;
    }
    case 'charge.dispute.created':
    case 'charge.dispute.updated':
    case 'charge.dispute.closed': {
      const dispute = event.data.object;
      let providerReference: string | null;
      try {
        providerReference = await sessionIdFor(dispute.payment_intent);
      } catch (err) {
        logger.error({ err: err instanceof Error ? err.message : err, disputeId: dispute.id }, 'Stripe session lookup failed');
        res.status(503).json({ error: 'Lookup unavailable' });
        return;
      }
      if (!providerReference) {
        logger.warn({ disputeId: dispute.id }, 'Stripe dispute on a charge not created by a checkout — ignored');
        break;
      }
      await billingService.applyGatewayDispute({
        providerReference,
        disputeReference: dispute.id,
        disputeStatus: dispute.status,
        amountMinor: dispute.amount,
      });
      break;
    }
    default:
      logger.info({ type: event.type }, 'Stripe webhook event ignored');
  }

  res.status(202).json({ received: true });
}

export async function paystack(req: Request, res: Response): Promise<void> {
  const signature = req.get('x-paystack-signature');

  if (!env.PAYSTACK_SECRET_KEY || !signature) {
    res.status(400).json({ error: 'Signature verification failed' });
    return;
  }

  const expected = crypto
    .createHmac('sha512', env.PAYSTACK_SECRET_KEY)
    .update(req.body as Buffer)
    .digest('hex');

  if (!safeCompare(signature, expected)) {
    logger.warn('Paystack webhook signature mismatch');
    res.status(400).json({ error: 'Signature verification failed' });
    return;
  }

  let event: { event: string; data?: { reference?: string; metadata?: unknown } };
  try {
    event = JSON.parse((req.body as Buffer).toString('utf8')) as typeof event;
  } catch {
    logger.warn('Paystack webhook body is not valid JSON');
    res.status(400).json({ error: 'Invalid payload' });
    return;
  }

  const reference = event.data?.reference;
  if (!reference) {
    logger.warn({ type: event.event }, 'Paystack webhook without a reference ignored');
    res.status(202).json({ received: true });
    return;
  }

  if (event.event === 'charge.success') {
    // The signed body is a claim, not proof — confirm with Paystack directly.
    let verified;
    try {
      verified = await verifyPaystackTransaction(reference);
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : err, reference }, 'Paystack verify failed');
      // Non-2xx so Paystack redelivers once its API is reachable again.
      res.status(503).json({ error: 'Verification unavailable' });
      return;
    }
    if (verified.status !== 'success' || verified.reference !== reference) {
      logger.warn({ reference, status: verified.status }, 'Paystack verify did not confirm success — not settling');
      res.status(202).json({ received: true });
      return;
    }
    await billingService.applyGatewayPaymentOutcome({
      providerReference: reference,
      outcome: 'SUCCEEDED',
      gatewayReported: { amountMinor: verified.amountMinor, currency: verified.currency },
      invoiceIdHint: metadataInvoiceId(event.data?.metadata),
    });
  } else if (event.event === 'charge.failed') {
    await billingService.applyGatewayPaymentOutcome({
      providerReference: reference,
      outcome: 'FAILED',
    });
  } else {
    logger.info({ type: event.event }, 'Paystack webhook event ignored');
  }

  res.status(202).json({ received: true });
}

export async function flutterwave(req: Request, res: Response): Promise<void> {
  const signature = req.get('verif-hash');

  // Compared against the dashboard "Secret hash" only — never the API secret
  // key, which would then be sent in every webhook. Unset means no webhook
  // can be verified (production refuses to boot that way, see env.ts).
  if (!env.FLUTTERWAVE_WEBHOOK_HASH || !signature) {
    if (!env.FLUTTERWAVE_WEBHOOK_HASH) logger.error('Flutterwave webhook received but FLUTTERWAVE_WEBHOOK_HASH is not set');
    res.status(400).json({ error: 'Signature verification failed' });
    return;
  }

  if (!safeCompare(signature, env.FLUTTERWAVE_WEBHOOK_HASH)) {
    logger.warn('Flutterwave webhook hash mismatch');
    res.status(400).json({ error: 'Signature verification failed' });
    return;
  }

  let event: {
    event: string;
    data?: { id?: number | string; tx_ref?: string; status?: string; meta?: unknown };
    meta_data?: unknown;
  };
  try {
    event = JSON.parse((req.body as Buffer).toString('utf8')) as typeof event;
  } catch {
    logger.warn('Flutterwave webhook body is not valid JSON');
    res.status(400).json({ error: 'Invalid payload' });
    return;
  }

  const txRef = event.data?.tx_ref;
  if (event.data?.status === 'successful' && txRef) {
    // The hash only proves who sent it — confirm the charge with Flutterwave.
    let verified;
    try {
      if (event.data.id === undefined) throw new Error('Webhook carried no transaction id');
      verified = await verifyFlutterwaveTransaction(event.data.id);
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : err, txRef }, 'Flutterwave verify failed');
      res.status(503).json({ error: 'Verification unavailable' });
      return;
    }
    if (verified.status !== 'successful' || verified.txRef !== txRef) {
      logger.warn({ txRef, status: verified.status }, 'Flutterwave verify did not confirm success — not settling');
      res.status(202).json({ received: true });
      return;
    }
    await billingService.applyGatewayPaymentOutcome({
      providerReference: txRef,
      outcome: 'SUCCEEDED',
      gatewayReported: { amountMinor: verified.amountMinor, currency: verified.currency },
      // The checkout `meta`, preferably as Flutterwave's verify API returned
      // it; the webhook body carries it as top-level `meta_data`.
      invoiceIdHint:
        verified.invoiceId ?? metadataInvoiceId(event.meta_data) ?? metadataInvoiceId(event.data?.meta),
    });
  } else if (event.data?.status === 'failed' && txRef) {
    await billingService.applyGatewayPaymentOutcome({
      providerReference: txRef,
      outcome: 'FAILED',
    });
  } else {
    logger.info({ status: event.data?.status }, 'Flutterwave webhook event ignored');
  }

  res.status(202).json({ received: true });
}
