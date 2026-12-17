/**
 * Billing sweeps (PRD §5.4 — invoice reminders).
 */
import { logger } from '../config/logger.js';
import { billingService } from '../services/billing.service.js';
import { features } from '../config/env.js';
import { JOB_START_BUDGET_MS, runSweep, type BatchResult } from './batch.js';

/** An overdue invoice is re-reminded at most this often. */
const REMINDER_INTERVAL_DAYS = 3;
/** Gateway checkouts older than this are treated as abandoned. */
const STALE_CHECKOUT_HOURS = 48;
/** Refund-reconcile sweep: look back this far, at most this many invoices a run. */
const RECONCILE_SINCE_DAYS = 7;
const RECONCILE_LIMIT = 100;

export interface OverdueRunOptions {
  batchSize?: number;
  concurrency?: number;
  budgetMs?: number;
  itemTimeoutMs?: number;
  clock?: () => number;
}

export async function flagOverdueInvoices(
  options: OverdueRunOptions = {},
): Promise<BatchResult | null> {
  if (!features.payments) return null;
  const clock = options.clock ?? Date.now;
  const startedAt = clock();

  const count = await billingService.markOverdue();
  if (count > 0) logger.info({ count }, 'Invoices marked overdue');

  // Each invoice is claimed atomically inside `recordReminderSent`, right
  // before its reminder goes out, so overlapping runs skip anything reminded
  // within the interval and candidates this run never reaches stay unclaimed.
  // There is no release on a per-item timeout: the claim lives in
  // billingService. A timed-out invoice is reminded again after the interval,
  // and dispatch records a failed email for the notification-retry cron.
  // The service can't exclude ids, so runSweep filters attempted ones out.
  const result = await runSweep(
    'overdue-invoice-reminders',
    (_excludeIds, take) => billingService.listReminderCandidates(REMINDER_INTERVAL_DAYS, take),
    (invoiceId) => invoiceId,
    (invoiceId) =>
      billingService.recordReminderSent(invoiceId, { minIntervalDays: REMINDER_INTERVAL_DAYS }),
    {
      batchSize: options.batchSize,
      concurrency: options.concurrency,
      itemTimeoutMs: options.itemTimeoutMs,
      // markOverdue above counts against the same budget.
      budgetMs: (options.budgetMs ?? JOB_START_BUDGET_MS) - (clock() - startedAt),
      now: clock,
    },
  );
  if (result.succeeded > 0) logger.info({ count: result.succeeded }, 'Overdue invoice reminders sent');

  // Housekeeping only if there's time left; it's idempotent and runs again tomorrow.
  if (!result.timedOut) {
    try {
      const expired = await billingService.expireStalePendingPayments(STALE_CHECKOUT_HOURS);
      if (expired > 0) logger.info({ count: expired }, 'Abandoned gateway checkouts expired');
    } catch (err) {
      logger.error({ err }, 'Failed to expire abandoned gateway checkouts');
    }
    // Heal invoices whose refund was claimed on a payment but never applied
    // to the invoice (the process died mid-refund). Stripe also heals through
    // its charge.refunded webhook; Paystack/Flutterwave rely on this sweep.
    try {
      const healed = await billingService.reconcileInvoiceBalances({
        sinceDays: RECONCILE_SINCE_DAYS,
        limit: RECONCILE_LIMIT,
      });
      if (healed > 0) logger.warn({ count: healed }, 'Invoice balances reconciled after interrupted refunds');
    } catch (err) {
      logger.error({ err }, 'Failed to reconcile invoice balances');
    }
  }
  return result;
}
