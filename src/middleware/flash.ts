/**
 * One-shot flash messages carried across a redirect in the session.
 */
import type { Request, Response, NextFunction } from 'express';
import { toViewLocals } from '../utils/formState.js';

export type FlashType = 'success' | 'error' | 'info' | 'warning';

export function flashMiddleware(req: Request, res: Response, next: NextFunction): void {
  req.flash = (type: FlashType, message: string): void => {
    if (!req.session) return;
    req.session.flash ??= [];
    req.session.flash.push({ type, message });
  };

  // Read and clear in one pass so a message is never shown twice.
  const pending = req.session?.flash;
  res.locals.flashMessages = pending ?? [];
  if (pending && pending.length > 0 && req.session) {
    delete req.session.flash;
  }

  // Field errors + submitted values from a rejected form (errorHandler),
  // shown on the next page render only. Always defined so views can read
  // `errors.field` / `values.field` without a typeof guard.
  const { errors, values } = toViewLocals(req.session?.formState);
  res.locals.errors = errors;
  res.locals.values = values;
  if (req.session?.formState) delete req.session.formState;

  next();
}
