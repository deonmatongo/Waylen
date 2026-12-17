/**
 * Process entry point.
 *
 * On a traditional host this boots a long-running HTTP server and owns its
 * lifecycle. On Vercel there is no process to keep alive — the platform
 * invokes the default export directly, once per request, potentially against
 * a fresh container each time. `process.env.VERCEL` (set automatically by
 * the platform) is what tells this file which mode it's in; `getApp()` does
 * the one-time async setup (DB connect) either way, memoized so a warm
 * serverless container does not repeat it per request.
 *
 * The database is Supabase Postgres — persistent and shared across
 * instances, so (unlike the old SQLite-on-ephemeral-disk setup) schema
 * migrations run once at deploy time (`prisma migrate deploy`, wired into
 * the Vercel build command) rather than being replayed here on every cold
 * start, and there is no automatic demo-account seeding in production.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { initSentry, captureUnexpectedError, flushSentry } from './config/sentry.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { startScheduledJobs, stopScheduledJobs } from './jobs/index.js';
import { isGraphConfigured } from './services/graph-client.service.js';

// As early as possible in the process lifecycle — before the app is built,
// before any request can arrive. A no-op when SENTRY_DSN is unset (allowed
// outside production).
initSentry();

type ExpressApp = ReturnType<typeof createApp>;

let appPromise: Promise<ExpressApp> | null = null;

/**
 * One-time setup, memoized — safe to call on every request.
 *
 * A failed setup (e.g. the database was briefly unreachable) is not cached:
 * otherwise every later request on this warm instance would get the same
 * rejected promise until the platform recycled it. The next call retries.
 */
export function getApp(): Promise<ExpressApp> {
  if (!appPromise) {
    const attempt = (async () => {
      await connectDatabase();
      if (!isGraphConfigured) {
        logger.warn(
          'Microsoft Graph is not configured (MS_GRAPH_* env vars unset) — ' +
            'consultation booking is running on placeholder Teams links and local-only availability, ' +
            'not the organiser\'s real Outlook calendar. See docs/microsoft-graph-setup.md.',
        );
      }
      return createApp();
    })();
    appPromise = attempt;
    attempt.catch(() => {
      // Only clear it if a newer attempt hasn't replaced it already.
      if (appPromise === attempt) appPromise = null;
    });
  }
  return appPromise;
}

/** Resolves once the response has been sent or the connection dropped. */
function responseDone(res: ServerResponse): Promise<void> {
  if (res.writableFinished || res.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    res.once('finish', resolve);
    res.once('close', resolve);
  });
}

/**
 * Vercel's Node runtime invokes this directly per request; a traditional
 * host never calls it (it calls `main()` below instead).
 */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let app: ExpressApp;
  try {
    app = await getApp();
  } catch (err) {
    logger.error({ err }, 'App setup failed; will retry on the next request');
    captureUnexpectedError(err, { source: 'coldStart' });
    await flushSentry();
    if (!res.headersSent) {
      res.statusCode = 503;
      res.setHeader('Retry-After', '5');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    }
    res.end('The service is temporarily unavailable. Please try again in a moment.');
    return;
  }

  const done = responseDone(res);
  app(req, res);
  await done;
  // Deliver anything captured during this request before the platform
  // freezes the instance. No-op (no network) when nothing was captured.
  await flushSentry();
}

// Registered unconditionally (main()'s copies below only run on a
// traditional host) — without this, an unhandled rejection anywhere in a
// request has no listener, and modern Node's default response is to crash
// the process outright with nothing logged. On Vercel that kills the warm
// container the next request lands on, surfacing as an unexplained 500.
// Logging and carrying on is deliberate here: there is no server to drain
// and no signal to forward, and killing the process mid-request is worse
// than leaving the container up for the next invocation.
// Sentry capture lives only here, not in main()'s copies below — on a
// traditional host both pairs of listeners fire for the same event (these
// unconditionally, main()'s additionally triggering `shutdown`), so
// reporting in both would double-send every crash.
process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled promise rejection');
  captureUnexpectedError(reason, { source: 'unhandledRejection' });
  void flushSentry();
});
process.on('uncaughtException', (err) => {
  logger.error({ err }, 'Uncaught exception');
  captureUnexpectedError(err, { source: 'uncaughtException' });
  void flushSentry();
});

async function main(): Promise<void> {
  const app = await getApp();
  const server = app.listen(env.PORT, () => {
    logger.info(`${env.APP_NAME} listening on ${env.APP_URL} (${env.NODE_ENV})`);
  });

  // In-process `setInterval` jobs assume a long-lived process — meaningless
  // on serverless, where `main()` never runs at all (see below).
  startScheduledJobs();

  // Graceful shutdown: stop accepting connections, drain, then close the pool.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');

    stopScheduledJobs();

    // Backstop: if in-flight requests never drain, exit anyway rather than
    // leaving the orchestrator waiting on a hung process.
    const forceExit = setTimeout(() => {
      logger.error('Forced exit after 15s shutdown timeout');
      process.exit(1);
    }, 15_000);
    forceExit.unref();

    server.close((closeErr) => {
      if (closeErr) logger.error({ err: closeErr }, 'Error closing HTTP server');

      void disconnectDatabase()
        .catch((dbErr: unknown) => logger.error({ err: dbErr }, 'Error closing database pool'))
        .finally(() => process.exit(closeErr ? 1 : 0));
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    logger.fatal({ reason }, 'Unhandled promise rejection');
    shutdown('unhandledRejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'Uncaught exception');
    shutdown('uncaughtException');
  });
}

// Vercel imports this module for its default export and never runs it as a
// script — calling `main()` there would start a server that immediately gets
// discarded, and register signal handlers a serverless container never fires.
if (!process.env.VERCEL) {
  void main().catch((err) => {
    logger.fatal({ err }, 'Failed to start server');
    process.exit(1);
  });
}
