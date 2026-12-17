/**
 * Bounded batch runner for cron sweeps.
 *
 * Vercel kills the function at `maxDuration` (30s). A sweep killed mid-send
 * never runs its `catch`, so a row it had claimed stays claimed forever and
 * that reminder is never sent. Each run therefore:
 *   - fetches rows in batches of `JOB_BATCH_SIZE` and keeps fetching further
 *     batches (excluding ids already attempted this run) until none are left
 *     or the start budget is spent, so a backlog larger than one batch is not
 *     silently dropped,
 *   - processes them `JOB_CONCURRENCY` at a time,
 *   - stops *starting* new items once `JOB_START_BUDGET_MS` has elapsed, and
 *   - abandons any single item after `JOB_ITEM_TIMEOUT_MS`, running the
 *     sweep's `onTimeout` (which releases the claim) so the next run retries.
 *
 * Time arithmetic (worst case, all within one 30s invocation):
 *     cold start + first fetch         ~2s  (outside the budget clock's control)
 *   + last item started at             <12s (JOB_START_BUDGET_MS)
 *   + that item's hard timeout          8s  (JOB_ITEM_TIMEOUT_MS)  -> 20s
 *   + releasing the claim               ~1s                         -> ~21s
 *   + Sentry flush in the handler       ≤2s                         -> ~23s
 *   leaves ~7s of headroom under maxDuration=30s, and stays under the ~25s
 *   target. `MAX_RUN_MS` below is asserted in tests to keep it that way.
 *
 * A timed-out send may still complete in the background after its claim was
 * released; the worker re-stamps the row if that happens (best effort), so the
 * worst case is a duplicate reminder, never a lost one. A lease column
 * (`reminderClaimedAt`) would make stale claims recoverable even when the
 * process dies outright, but is not needed for the 30s kill case covered here.
 */
import { logger } from '../config/logger.js';

/** Rows fetched per query. */
export const JOB_BATCH_SIZE = 100;
/** Items processed in parallel. */
export const JOB_CONCURRENCY = 5;
/** Stop starting new items (and fetching new batches) after this long. */
export const JOB_START_BUDGET_MS = 12_000;
/** Hard limit on one item; the claim is released when it is hit. */
export const JOB_ITEM_TIMEOUT_MS = 8_000;
/** Latest an item can still be running: must stay under ~25s (maxDuration 30s). */
export const MAX_RUN_MS = JOB_START_BUDGET_MS + JOB_ITEM_TIMEOUT_MS;

/** Per-item context; `timedOut` flips when the item was abandoned. */
export interface ItemContext {
  readonly timedOut: boolean;
}

export interface BatchOptions<T = unknown> {
  concurrency?: number;
  budgetMs?: number;
  itemTimeoutMs?: number;
  /** Start time of the overall run; defaults to when `runBatch` is called. */
  startedAt?: number;
  /** Clock for the start budget, injectable for tests. */
  now?: () => number;
  /** Called when an item exceeds `itemTimeoutMs`; should release its claim. */
  onTimeout?: (item: T) => Promise<unknown>;
}

export interface BatchResult {
  /** Workers that resolved `true` (e.g. a reminder was actually sent). */
  succeeded: number;
  /** Workers that threw or timed out. */
  failed: number;
  /** Workers that resolved `false` (e.g. already claimed by another run). */
  skipped: number;
  /** Items fetched but never started because the start budget ran out. */
  deferred: number;
  timedOut: boolean;
}

class ItemTimeoutError extends Error {
  constructor(ms: number) {
    super(`Item exceeded ${ms}ms`);
  }
}

/**
 * Runs `worker` over `items` with bounded concurrency, a start budget and a
 * per-item timeout. Resolving `false` counts as skipped; throwing or timing
 * out counts as failed and never stops the rest of the batch.
 */
export async function runBatch<T>(
  name: string,
  items: readonly T[],
  worker: (item: T, ctx: ItemContext) => Promise<boolean>,
  options: BatchOptions<T> = {},
): Promise<BatchResult> {
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? now();
  const budgetMs = options.budgetMs ?? JOB_START_BUDGET_MS;
  const itemTimeoutMs = options.itemTimeoutMs ?? JOB_ITEM_TIMEOUT_MS;
  const concurrency = Math.max(1, options.concurrency ?? JOB_CONCURRENCY);

  const result: BatchResult = { succeeded: 0, failed: 0, skipped: 0, deferred: 0, timedOut: false };
  let next = 0;

  const runOne = async (item: T): Promise<boolean> => {
    const ctx = { timedOut: false };
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctx.timedOut = true;
        reject(new ItemTimeoutError(itemTimeoutMs));
      }, itemTimeoutMs);
    });
    const work = worker(item, ctx);
    // If the timeout wins, a later rejection of `work` must not go unhandled.
    work.catch(() => undefined);
    try {
      return await Promise.race([work, timeout]);
    } catch (err) {
      if (err instanceof ItemTimeoutError && options.onTimeout) {
        await options.onTimeout(item).catch((releaseErr: unknown) =>
          logger.error({ err: releaseErr, job: name }, 'Could not release timed-out claim'),
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };

  const lane = async (): Promise<void> => {
    while (next < items.length) {
      if (now() - startedAt >= budgetMs) {
        result.timedOut = true;
        return;
      }
      const item = items[next++] as T;
      try {
        if (await runOne(item)) result.succeeded += 1;
        else result.skipped += 1;
      } catch (err) {
        result.failed += 1;
        logger.error({ err, job: name }, 'Batch item failed');
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, lane));

  result.deferred = items.length - next;
  return result;
}

export interface SweepOptions<T> extends Omit<BatchOptions<T>, 'startedAt'> {
  batchSize?: number;
}

/**
 * Fetches and processes batches until nothing eligible is left or the start
 * budget is spent. `fetch` receives the ids already attempted this run and
 * must exclude them, so released failures are not retried in a loop within
 * one run (the next run picks them up).
 */
export async function runSweep<T>(
  name: string,
  fetch: (excludeIds: string[], take: number) => Promise<T[]>,
  idOf: (item: T) => string,
  worker: (item: T, ctx: ItemContext) => Promise<boolean>,
  options: SweepOptions<T> = {},
): Promise<BatchResult & { fetched: number }> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const budgetMs = options.budgetMs ?? JOB_START_BUDGET_MS;
  const take = options.batchSize ?? JOB_BATCH_SIZE;
  const attempted = new Set<string>();
  const total = { succeeded: 0, failed: 0, skipped: 0, deferred: 0, timedOut: false, fetched: 0 };

  for (;;) {
    if (now() - startedAt >= budgetMs) {
      total.timedOut = true;
      break;
    }
    const fetched = await fetch([...attempted], take);
    const batch = fetched.filter((item) => !attempted.has(idOf(item)));
    if (batch.length === 0) break;
    total.fetched += batch.length;

    const result = await runBatch(name, batch, worker, { ...options, startedAt, now });
    // Only items actually started count as attempted; deferred ones were never touched.
    batch.slice(0, batch.length - result.deferred).forEach((item) => attempted.add(idOf(item)));
    total.succeeded += result.succeeded;
    total.failed += result.failed;
    total.skipped += result.skipped;
    total.deferred += result.deferred;
    if (result.timedOut) {
      total.timedOut = true;
      break;
    }
    // A short batch means nothing further was eligible when it was fetched.
    if (fetched.length < take) break;
  }

  if (total.timedOut) {
    logger.warn(
      { job: name, deferred: total.deferred, budgetMs },
      'Job start budget reached; remaining items left for the next run',
    );
  }
  return total;
}
