/**
 * Audit trail middleware (PRD §8.2).
 *
 * Wraps a route so that a successful response records who touched which
 * student record.
 *
 * The entry is written *before* the response is released: `res.end` is held
 * until the write settles. Writing after the response (on `finish`) is not
 * safe on Vercel, which may freeze the function as soon as the response is
 * sent, silently dropping the entry. An audit failure still never breaks the
 * user's request: it is logged loudly and the response goes out anyway, and a
 * write that hangs is abandoned after AUDIT_WRITE_TIMEOUT_MS.
 */
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { auditService } from '../services/audit.service.js';
import { logger } from '../config/logger.js';

type AuditAction = 'VIEW' | 'CREATE' | 'UPDATE' | 'DELETE' | 'DOWNLOAD' | 'EXPORT';

interface AuditOptions {
  action: AuditAction;
  entity: string;
  /** Pulls the entity id out of the request, usually a route param. */
  entityId?: (req: Request) => string | undefined;
  /** Pulls the student whose record is being touched. */
  studentProfileId?: (req: Request) => string | undefined;
}

/** Upper bound on how long a response waits for its audit write. */
export const AUDIT_WRITE_TIMEOUT_MS = 3000;

async function writeEntry(req: Request, options: AuditOptions): Promise<void> {
  const context = { entity: options.entity, action: options.action };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), AUDIT_WRITE_TIMEOUT_MS);
  });

  try {
    // Never rejects: a failure (even one that lands after the timeout) is logged here.
    const write = Promise.resolve()
      .then(() =>
        auditService.record({
          actorId: req.currentUser?.id ?? null,
          action: options.action,
          entity: options.entity,
          entityId: options.entityId?.(req) ?? null,
          studentProfileId: options.studentProfileId?.(req) ?? null,
          ipAddress: req.ip ?? null,
          userAgent: req.get('user-agent') ?? null,
        }),
      )
      .then(
        () => 'written' as const,
        (err: unknown) => {
          logger.error({ err, ...context }, 'Failed to write audit entry');
          return 'failed' as const;
        },
      );

    if ((await Promise.race([write, timeout])) === 'timeout') {
      logger.error(
        { ...context, timeoutMs: AUDIT_WRITE_TIMEOUT_MS },
        'Audit entry write timed out; response sent without waiting',
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

export function audit(options: AuditOptions): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const originalEnd = res.end.bind(res) as (...args: unknown[]) => Response;
    let held = false;

    res.end = function auditedEnd(...args: unknown[]): Response {
      // Errors aren't audited, and a second `end` call passes straight through.
      if (held || res.statusCode >= 400) return originalEnd(...args);
      held = true;
      void writeEntry(req, options).finally(() => originalEnd(...args));
      return res;
    } as Response['end'];

    next();
  };
}
