/**
 * Prisma client singleton.
 *
 * A single instance per process, cached on `globalThis` in every environment:
 * `tsx watch` reloads in development, and warm serverless instances (Vercel)
 * re-evaluating this module, must not each open a new connection pool.
 *
 * Serverless: DATABASE_URL should be the pooled (pgbouncer) URL and include
 * `connection_limit=1`, e.g. `...?pgbouncer=true&connection_limit=1`, so each
 * function instance holds a single connection. Missing either on Vercel in
 * production is logged loudly at boot (see `serverlessDatabaseUrlProblems`).
 */
import { PrismaClient } from '@prisma/client';
import { env } from './env.js';
import { logger } from './logger.js';

/**
 * Query parameters a serverless DATABASE_URL is missing. Without
 * `pgbouncer=true` Prisma's prepared statements break behind Supabase's
 * transaction pooler; without `connection_limit=1` every warm instance opens
 * a full pool and the database runs out of connections under load.
 */
export function serverlessDatabaseUrlProblems(url: string): string[] {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return ['DATABASE_URL is not a parseable URL'];
  }
  const problems: string[] = [];
  if (params.get('pgbouncer') !== 'true') problems.push('pgbouncer=true');
  if (params.get('connection_limit') !== '1') problems.push('connection_limit=1');
  return problems;
}

if (env.isProduction && process.env.VERCEL) {
  const problems = serverlessDatabaseUrlProblems(env.DATABASE_URL);
  if (problems.length > 0) {
    // Warn rather than exit: the app can still serve while this is fixed.
    logger.error(
      { missing: problems },
      `DATABASE_URL is missing ${problems.join(' and ')} for serverless. Use the pooled ` +
        '(pgbouncer, port 6543) URL with `?pgbouncer=true&connection_limit=1`, or the ' +
        'database will run out of connections under load. See docs/runbook-production.md.',
    );
  }
}

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: env.isDevelopment
      ? [
          { emit: 'event', level: 'query' },
          { emit: 'stdout', level: 'warn' },
          { emit: 'stdout', level: 'error' },
        ]
      : [{ emit: 'stdout', level: 'error' }],
  });

globalForPrisma.prisma = prisma;

if (env.isDevelopment) {
  // @ts-expect-error — the `query` event only exists when configured above
  prisma.$on('query', (e: { query: string; duration: number }) => {
    if (e.duration > 200) {
      logger.warn({ durationMs: e.duration, query: e.query }, 'Slow query');
    }
  });
}

export async function connectDatabase(): Promise<void> {
  await prisma.$connect();
  logger.info('Database connected');
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
  logger.info('Database disconnected');
}
