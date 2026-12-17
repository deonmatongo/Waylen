/**
 * Billing sweeps (PRD §5.4 — invoice reminders).
 */
import { logger } from '../config/logger.js';
import { billingService, type ReminderClaim } from '../services/billing.service.js';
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
  // On a per-item timeout the claim is released (restored to its previous
  // value, only if still ours) so the next run retries instead of waiting out
  // the interval; if the send then completes anyway it is re-stamped.
  //
  // Known, accepted window: between the release and that late re-stamp, an
  // overlapping run can re-claim the invoice and send a second reminder.
  // It needs a timed-out send that still succeeds AND a concurrent run in
  // that gap; the cost is one duplicate reminder email, never a lost one.
  const claims = new Map<string, ReminderClaim>();
  const result = await runSweep(
    'overdue-invoice-reminders',
    (excludeIds, take) =>
      billingService.listReminderCandidates(REMINDER_INTERVAL_DAYS, take, excludeIds),
    (invoiceId) => invoiceId,
    async (invoiceId, ctx) => {
      const sent = await billingService.recordReminderSent(invoiceId, {
        minIntervalDays: REMINDER_INTERVAL_DAYS,
        onClaim: (claim) => claims.set(invoiceId, claim),
      });
      if (sent && ctx.timedOut) {
        await billingService.restampReminder(invoiceId).catch((err: unknown) =>
          logger.error({ err, invoiceId }, 'Could not re-stamp a reminder sent after its claim was released'),
        );
      }
      return sent;
    },
    {
      batchSize: options.batchSize,
      concurrency: options.concurrency,
      itemTimeoutMs: options.itemTimeoutMs,
      // markOverdue above counts against the same budget.
      budgetMs: (options.budgetMs ?? JOB_START_BUDGET_MS) - (clock() - startedAt),
      now: clock,
      onTimeout: async (invoiceId) => {
        const claim = claims.get(invoiceId);
        if (claim) await billingService.releaseReminderClaim(claim);
      },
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
