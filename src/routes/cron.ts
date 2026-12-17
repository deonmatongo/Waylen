/**
 * Vercel Cron entry points.
 *
 * `src/jobs/index.ts` drives these same job functions with `setInterval` for
 * a traditional long-running host, but that never runs on Vercel (see
 * `server.ts`'s `process.env.VERCEL` guard) — a serverless container isn't
 * kept alive between requests, so an in-process timer has no host to tick
 * on. Vercel Cron instead calls these routes directly on the schedule
 * configured in `vercel.json`'s `crons` array.
 *
 * The reminder sweeps are bounded per run (batch size, concurrency, a 20s
 * time budget; see jobs/batch.ts) so they finish inside maxDuration=30s.
 * Their JSON response reports what was sent and what was deferred.
 *
 * Mounted before session/CSRF middleware, like `webhookRouter`: the caller is
 * Vercel's scheduler, not a browser with a cookie.
 */
import { Router, type Request, type Response, type NextFunction } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { sendAppointmentReminders, sendWebinarReminders } from '../jobs/reminders.job.js';
import { flagOverdueInvoices } from '../jobs/billing.job.js';
import { notificationService } from '../services/notification.service.js';
import { runRetention } from '../jobs/retention.job.js';
import { safeCompare } from '../utils/crypto.js';

export const cronRouter = Router();

/**
 * Vercel injects `Authorization: Bearer $CRON_SECRET` on its own cron
 * requests once that env var is set on the project. Without a configured
 * secret we refuse every request rather than run these jobs unauthenticated.
 */
function requireCronSecret(req: Request, res: Response, next: NextFunction): void {
  const expected = env.CRON_SECRET;
  const provided = req.get('authorization');

  // Constant-time comparison so response timing can't leak the secret.
  if (!expected || !provided || !safeCompare(provided, `Bearer ${expected}`)) {
    logger.warn({ path: req.path }, 'Rejected unauthenticated cron request');
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  next();
}

cronRouter.use(requireCronSecret);

cronRouter.get(
  '/appointment-reminders',
  asyncHandler(async (_req, res) => {
    const result = await sendAppointmentReminders();
    res.status(200).json({ ok: true, ...result });
  }),
);

cronRouter.get(
  '/webinar-reminders',
  asyncHandler(async (_req, res) => {
    const result = await sendWebinarReminders();
    res.status(200).json({ ok: true, ...result });
  }),
);

cronRouter.get(
  '/overdue-invoices',
  asyncHandler(async (_req, res) => {
    const result = await flagOverdueInvoices();
    res.status(200).json({ ok: true, ...(result ?? { disabled: 'FEATURE_PAYMENTS is off' }) });
  }),
);

cronRouter.get(
  '/retention',
  asyncHandler(async (_req, res) => {
    const result = await runRetention();
    res.status(200).json({ ok: true, ...result });
  }),
);

cronRouter.get(
  '/notification-retry',
  asyncHandler(async (_req, res) => {
    const result = await notificationService.retryFailed();
    res.status(200).json({ ok: true, ...result });
  }),
);
