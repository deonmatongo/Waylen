/**
 * Shared types for the online card payment gateways (PRD §8.1, phase 3).
 */
import type { PaymentMethod } from '@prisma/client';
import { ServiceUnavailableError } from '../../utils/errors.js';

/**
 * A refund call failed in a way that does not prove the gateway did NOT
 * refund (timeout, dropped connection, 5xx). The caller must not roll its
 * bookkeeping back on this — only on a definite refusal.
 */
export class RefundOutcomeUnknownError extends ServiceUnavailableError {
  constructor(message = 'The refund outcome could not be confirmed with the payment gateway.') {
    super(message);
    this.name = 'RefundOutcomeUnknownError';
  }
}

/**
 * How long a gateway checkout is treated as "still open in the student's
 * browser". Stripe sessions are created to expire at exactly this point (its
 * minimum is 30 minutes), so the app never believes a session is dead while
 * the student can still pay it.
 */
export const ACTIVE_CHECKOUT_WINDOW_MS = 60 * 60 * 1000;

export type GatewayProvider = 'stripe' | 'paystack' | 'flutterwave';

export interface CheckoutSessionInput {
  invoiceId: string;
  invoiceNumber: string;
  /** Outstanding balance to charge, in minor units (cents). */
  amountMinor: number;
  currency: string;
  studentEmail: string;
  studentName: string;
}

export interface CheckoutSession {
  provider: GatewayProvider;
  method: PaymentMethod;
  /** Stored on `Payment.providerReference` — matched back to this row by the webhook. */
  providerReference: string;
  /** The gateway's hosted checkout page the student is redirected to. */
  checkoutUrl: string;
}

export interface RefundInput {
  /** The `Payment.providerReference` of the payment being refunded. */
  providerReference: string;
  amountMinor: number;
  currency: string;
  /** Stable per payment+amount so a retried call cannot refund twice (Stripe). */
  idempotencyKey: string;
}

export interface RefundResult {
  /** The gateway's own refund id, when it returns one. */
  refundReference?: string;
}
