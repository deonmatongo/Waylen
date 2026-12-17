/**
 * Bounded batch runner for cron sweeps.
 *
 * Vercel kills a function at `maxDuration` (30s here). A sweep that loops
 * over every matching row one at a time can run past that and die mid-batch,
 * so each run:
 *   - takes at most `JOB_BATCH_SIZE` rows (the query's `take`),
 *   - processes them `JOB_CONCURRENCY` at a time, and
 *   - stops *starting* new items once `JOB_TIME_BUDGET_MS` has elapsed, so
 *     in-flight items can finish well before the platform limit.
 *
 * Items that were never started are untouched: every worker claims its row
 * only right before sending (and releases the claim if the send fails), so
 * anything skipped here is simply picked up by the next run.
 */
import { logger } from '../config/logger.js';

/** Rows fetched per run, per sweep. */
export const JOB_BATCH_SIZE = 100;
/** Items processed in parallel. */
export const JOB_CONCURRENCY = 5;
/** Stop starting new items after this long; leaves ~10s headroom under maxDuration=30s. */
export const JOB_TIME_BUDGET_MS = 20_000;

export interface BatchOptions {
  concurrency?: number;
  budgetMs?: number;
  /** Start time of the overall run; defaults to when `runBatch` is called. */
  startedAt?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
}

export interface BatchResult {
  /** Workers that resolved `true` (e.g. a reminder was actually sent). */
  succeeded: number;
  /** Workers that threw. */
  failed: number;
  /** Workers that resolved `false` (e.g. already claimed by another run). */
  skipped: number;
  /** Items never started because the time budget ran out. */
  deferred: number;
  timedOut: boolean;
}

/**
 * Runs `worker` over `items` with bounded concurrency and a time budget.
 * A worker resolving `false` counts as skipped; throwing counts as failed and
 * never stops the rest of the batch.
 */
export async function runBatch<T>(
  name: string,
  items: readonly T[],
  worker: (item: T) => Promise<boolean>,
  options: BatchOptions = {},
): Promise<BatchResult> {
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? now();
  const budgetMs = options.budgetMs ?? JOB_TIME_BUDGET_MS;
  const concurrency = Math.max(1, options.concurrency ?? JOB_CONCURRENCY);

  const result: BatchResult = { succeeded: 0, failed: 0, skipped: 0, deferred: 0, timedOut: false };
  let next = 0;

  const lane = async (): Promise<void> => {
    while (next < items.length) {
      if (now() - startedAt >= budgetMs) {
        result.timedOut = true;
        return;
      }
      const item = items[next++] as T;
      try {
        if (await worker(item)) result.succeeded += 1;
        else result.skipped += 1;
      } catch (err) {
        result.failed += 1;
        logger.error({ err, job: name }, 'Batch item failed');
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, lane));

  result.deferred = items.length - next;
  if (result.timedOut) {
    logger.warn(
      { job: name, deferred: result.deferred, budgetMs },
      'Job time budget reached; remaining items left for the next run',
    );
  }
  return result;
}
