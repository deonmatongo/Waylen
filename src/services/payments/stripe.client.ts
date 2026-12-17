/**
 * Stripe Checkout (PRD §8.1, phase 3).
 *
 * A Checkout Session is the hosted-page integration: Stripe collects the
 * card (and Apple Pay/Google Pay, enabled automatically for an eligible
 * browser) and redirects back, with the session id as our correlation key.
 */
import Stripe from 'stripe';
import { env } from '../../config/env.js';
import { ServiceUnavailableError } from '../../utils/errors.js';
import { ACTIVE_CHECKOUT_WINDOW_MS, RefundOutcomeUnknownError } from './types.js';
import type { CheckoutSession, CheckoutSessionInput, RefundInput, RefundResult } from './types.js';

let client: Stripe | null = null;

function getClient(secretKey: string): Stripe {
  client ??= new Stripe(secretKey, { timeout: 10_000, maxNetworkRetries: 1 });
  return client;
}

/** Returns null when `STRIPE_SECRET_KEY` is not configured — caller falls back. */
export async function createStripeCheckoutSession(
  input: CheckoutSessionInput,
): Promise<CheckoutSession | null> {
  if (!env.STRIPE_SECRET_KEY) return null;

  const stripeClient = getClient(env.STRIPE_SECRET_KEY);

  const session = await stripeClient.checkout.sessions.create({
    mode: 'payment',
    line_items: [
      {
        price_data: {
          currency: input.currency.toLowerCase(),
          product_data: { name: `Invoice ${input.invoiceNumber}` },
          unit_amount: input.amountMinor,
        },
        quantity: 1,
      },
    ],
    customer_email: input.studentEmail,
    success_url: `${env.APP_URL}/portal/invoices/${input.invoiceId}?payment=success`,
    cancel_url: `${env.APP_URL}/portal/invoices/${input.invoiceId}?payment=cancelled`,
    metadata: { invoiceId: input.invoiceId, invoiceNumber: input.invoiceNumber },
    // Copied onto the PaymentIntent so refunds/disputes in the Stripe
    // dashboard are traceable back to the invoice by a human.
    payment_intent_data: {
      metadata: { invoiceId: input.invoiceId, invoiceNumber: input.invoiceNumber },
    },
    // Without this a session stays payable for Stripe's default 24h, long
    // after the app's active-checkout guard has let the student open a
    // second one — the two could then both be paid.
    expires_at: Math.floor((Date.now() + ACTIVE_CHECKOUT_WINDOW_MS) / 1000),
  });

  if (!session.url) {
    throw new ServiceUnavailableError('Stripe did not return a checkout URL.');
  }

  return {
    provider: 'stripe',
    method: 'CARD',
    providerReference: session.id,
    checkoutUrl: session.url,
  };
}

/**
 * Stripe errors that prove the request was rejected without moving money.
 * Anything else (connection error, timeout, 5xx/StripeAPIError, idempotency
 * conflict while the first attempt is still in flight) leaves the outcome
 * unknown.
 */
function isDefiniteStripeRefusal(err: unknown): boolean {
  return (
    err instanceof Stripe.errors.StripeCardError ||
    err instanceof Stripe.errors.StripeInvalidRequestError ||
    err instanceof Stripe.errors.StripeAuthenticationError ||
    err instanceof Stripe.errors.StripePermissionError ||
    err instanceof Stripe.errors.StripeRateLimitError
  );
}

/**
 * Refunds a Checkout Session's payment (POST /v1/refunds). Our
 * `providerReference` is the session id, so the PaymentIntent is looked up
 * first. The idempotency key makes a retried call a no-op on Stripe's side.
 *
 * Throws ServiceUnavailableError when Stripe definitely did not refund
 * (lookup failed, or the refund was refused), and RefundOutcomeUnknownError
 * when the refund call itself failed ambiguously — the caller must then
 * keep its claim, retry with the same idempotency key, or reconcile.
 */
export async function refundStripePayment(input: RefundInput): Promise<RefundResult> {
  if (!env.STRIPE_SECRET_KEY) throw new ServiceUnavailableError('Stripe is not configured.');
  const stripeClient = getClient(env.STRIPE_SECRET_KEY);

  let paymentIntent: string | undefined;
  try {
    const session = await stripeClient.checkout.sessions.retrieve(input.providerReference);
    paymentIntent =
      typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  } catch {
    // No refund has been attempted yet — a definite failure.
    throw new ServiceUnavailableError('Stripe refund request failed.');
  }
  if (!paymentIntent) {
    throw new ServiceUnavailableError('Stripe has no completed payment for that checkout session.');
  }

  try {
    const refund = await stripeClient.refunds.create(
      { payment_intent: paymentIntent, amount: input.amountMinor },
      { idempotencyKey: input.idempotencyKey },
    );
    return { refundReference: refund.id };
  } catch (err) {
    if (isDefiniteStripeRefusal(err)) throw new ServiceUnavailableError('Stripe refused the refund.');
    throw new RefundOutcomeUnknownError('Stripe refund request failed with an unknown outcome.');
  }
}

/**
 * Best-effort: makes an unpaid Checkout Session unpayable. Used when the
 * session was opened but its Payment row could not be saved, so the student
 * cannot pay a session the books would not recognise. Never throws.
 */
export async function expireStripeCheckoutSession(sessionId: string): Promise<boolean> {
  if (!env.STRIPE_SECRET_KEY) return false;
  try {
    await getClient(env.STRIPE_SECRET_KEY).checkout.sessions.expire(sessionId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Maps a PaymentIntent back to the Checkout Session that created it — our
 * `Payment.providerReference`. Refund and dispute webhooks carry a Charge or
 * Dispute, which only know the PaymentIntent. Returns null when no session
 * matches (a charge made outside this app). Throws on an API failure so the
 * webhook responds non-2xx and Stripe redelivers.
 */
export async function findStripeCheckoutSessionId(paymentIntentId: string): Promise<string | null> {
  if (!env.STRIPE_SECRET_KEY) throw new ServiceUnavailableError('Stripe is not configured.');
  const stripeClient = getClient(env.STRIPE_SECRET_KEY);

  try {
    const sessions = await stripeClient.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 });
    return sessions.data[0]?.id ?? null;
  } catch {
    throw new ServiceUnavailableError('Stripe checkout session lookup failed.');
  }
}
