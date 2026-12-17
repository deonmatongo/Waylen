/**
 * Billing sweeps (PRD §5.4 — invoice reminders).
 */
import { logger } from '../config/logger.js';
import { billingService } from '../services/billing.service.js';
import { features } from '../config/env.js';
import { JOB_BATCH_SIZE, runBatch, type BatchResult } from './batch.js';

/** An overdue invoice is re-reminded at most this often. */
const REMINDER_INTERVAL_DAYS = 3;
/** Gateway checkouts older than this are treated as abandoned. */
const STALE_CHECKOUT_HOURS = 48;

export interface OverdueRunOptions {
  batchSize?: number;
  concurrency?: number;
  budgetMs?: number;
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
  // before its reminder goes out, so a repeated or overlapping run skips
  // anything reminded within the interval, and candidates this run never
  // reaches (time budget) stay unclaimed for the next one.
  const candidates = await billingService.listReminderCandidates(
    REMINDER_INTERVAL_DAYS,
    options.batchSize ?? JOB_BATCH_SIZE,
  );
  const result = await runBatch(
    'overdue-invoice-reminders',
    candidates,
    (invoiceId) =>
      billingService.recordReminderSent(invoiceId, { minIntervalDays: REMINDER_INTERVAL_DAYS }),
    { startedAt, now: clock, concurrency: options.concurrency, budgetMs: options.budgetMs },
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
  }
  return result;
}
