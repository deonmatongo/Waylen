/**
 * Staff two-factor enforcement.
 *
 * Staff handle payments, refunds and student data, so in production TOTP is
 * mandatory for every staff account regardless of MFA_REQUIRED_FOR_STAFF —
 * the flag can only switch enforcement ON (e.g. in staging/dev), never off in
 * production. Staff without TOTP enrolled are sent to /account/security
 * (outside /admin, so no redirect loop) to enrol rather than being locked out.
 */
import type { Request, Response, NextFunction } from 'express';
import { env } from '../config/env.js';

export function staffMfaRequired(): boolean {
  return env.isProduction || env.MFA_REQUIRED_FOR_STAFF;
}

export function requireMfaEnrolled(req: Request, res: Response, next: NextFunction): void {
  if (staffMfaRequired() && req.currentUser && !req.currentUser.mfaEnabled) {
    req.flash('warning', 'Two-factor authentication is required for staff. Please set it up to continue.');
    res.redirect('/account/security');
    return;
  }
  next();
}
