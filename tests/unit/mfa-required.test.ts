/**
 * Staff MFA enforcement: always on in production, and MFA_REQUIRED_FOR_STAFF
 * can only switch it on elsewhere — never off in production.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';
import path from 'node:path';
import ejs from 'ejs';

const mockEnv = vi.hoisted(() => ({ isProduction: false, MFA_REQUIRED_FOR_STAFF: false }));
vi.mock('../../src/config/env.js', () => ({ env: mockEnv }));

import { requireMfaEnrolled, staffMfaRequired } from '../../src/middleware/mfaRequired.js';

function run(mfaEnabled: boolean | null) {
  const flash = vi.fn();
  const redirect = vi.fn();
  const next = vi.fn();
  const req = {
    flash,
    currentUser: mfaEnabled === null ? undefined : { id: 'u1', role: 'ADMIN_STAFF', mfaEnabled },
  } as unknown as Request;
  requireMfaEnrolled(req, { redirect } as unknown as Response, next);
  return { flash, redirect, next };
}

describe('staff MFA enforcement', () => {
  beforeEach(() => {
    mockEnv.isProduction = false;
    mockEnv.MFA_REQUIRED_FOR_STAFF = false;
  });

  it.each([
    [false, false, false],
    [false, true, true],
    [true, false, true],
    [true, true, true],
  ])('production=%s flag=%s → required=%s', (prod, flag, expected) => {
    mockEnv.isProduction = prod;
    mockEnv.MFA_REQUIRED_FOR_STAFF = flag;
    expect(staffMfaRequired()).toBe(expected);
  });

  it('in production with the flag off, sends unenrolled staff to enrolment', () => {
    mockEnv.isProduction = true;
    const { redirect, next, flash } = run(false);
    expect(redirect).toHaveBeenCalledWith('/account/security');
    expect(flash).toHaveBeenCalledWith('warning', expect.stringContaining('Two-factor'));
    expect(next).not.toHaveBeenCalled();
  });

  it('in production, lets enrolled staff through', () => {
    mockEnv.isProduction = true;
    const { redirect, next } = run(true);
    expect(next).toHaveBeenCalledOnce();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('outside production with the flag off, does not enforce', () => {
    const { redirect, next } = run(false);
    expect(next).toHaveBeenCalledOnce();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('outside production with the flag on, enforces', () => {
    mockEnv.MFA_REQUIRED_FOR_STAFF = true;
    const { redirect } = run(false);
    expect(redirect).toHaveBeenCalledWith('/account/security');
  });

  it('leaves anonymous requests to the auth guard', () => {
    mockEnv.isProduction = true;
    const { next } = run(null);
    expect(next).toHaveBeenCalledOnce();
  });
});

// ── self-service disable is refused while enforcement is on ────────────────
const mfaMocks = vi.hoisted(() => ({
  getState: vi.fn(),
  disable: vi.fn(),
  verifyPassword: vi.fn(),
  record: vi.fn(),
}));
vi.mock('../../src/services/mfa.service.js', () => ({
  mfaService: { getState: mfaMocks.getState, disable: mfaMocks.disable },
}));
vi.mock('../../src/utils/crypto.js', () => ({ verifyPassword: mfaMocks.verifyPassword }));
vi.mock('../../src/services/audit.service.js', () => ({ auditService: { record: mfaMocks.record } }));
vi.mock('../../src/config/database.js', () => ({ prisma: {} }));
vi.mock('../../src/controllers/auth/login.controller.js', () => ({ completeLogin: vi.fn() }));

describe('POST /account/security action=disable', () => {
  async function submitDisable() {
    const { submitSecurity } = await import('../../src/controllers/auth/mfa.controller.js');
    mfaMocks.getState.mockResolvedValue({ mfaEnabled: true, passwordHash: 'h', mfaSecret: null });
    mfaMocks.verifyPassword.mockResolvedValue(true);
    mfaMocks.disable.mockResolvedValue(true);
    const render = vi.fn();
    const status = vi.fn();
    const redirect = vi.fn();
    const res = { status, render, redirect } as unknown as Response;
    status.mockReturnValue(res);
    const req = {
      currentUser: { id: 'u1', email: 'a@example.test', role: 'ADMIN_STAFF', mfaEnabled: true },
      body: { action: 'disable', currentPassword: 'pw', code: '123456' },
      flash: vi.fn(),
      ip: '127.0.0.1',
    } as unknown as Request;
    await submitSecurity(req, res);
    return { status, render, redirect };
  }

  beforeEach(() => {
    mfaMocks.disable.mockReset();
    mockEnv.isProduction = false;
    mockEnv.MFA_REQUIRED_FOR_STAFF = false;
  });

  it('is refused in production and never reaches mfaService.disable', async () => {
    mockEnv.isProduction = true;
    const { status, render } = await submitDisable();
    expect(status).toHaveBeenCalledWith(403);
    expect(render.mock.calls[0]![1]).toMatchObject({
      canDisable: false,
      errors: { disable: expect.stringContaining('required') },
    });
    expect(mfaMocks.disable).not.toHaveBeenCalled();
  });

  it('is allowed when enforcement is off (non-production, flag off)', async () => {
    const { redirect } = await submitDisable();
    expect(mfaMocks.disable).toHaveBeenCalledWith('u1', '123456');
    expect(redirect).toHaveBeenCalledWith('/account/security');
  });
});

describe('auth/security view', () => {
  const VIEW = path.resolve(__dirname, '../../src/views/auth/security.ejs');
  const locals = { enabled: true, recoveryCodes: null, setup: null, errors: {}, csrfToken: 't' };

  it('hides the disable form when staff MFA is enforced', async () => {
    const html = await ejs.renderFile(VIEW, { ...locals, canDisable: false });
    expect(html).not.toContain('name="action" value="disable"');
    expect(html).toContain('required for staff accounts');
  });

  it('shows the disable form when it is allowed', async () => {
    const html = await ejs.renderFile(VIEW, { ...locals, canDisable: true });
    expect(html).toContain('name="action" value="disable"');
  });
});
