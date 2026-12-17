import { describe, it, expect } from 'vitest';
import { buildFormState, isSecretField, safeFormValues, toFieldErrors, toViewLocals } from '../../src/utils/formState.js';

describe('form state carried across a validation redirect', () => {
  it('strips secrets but keeps ordinary fields', () => {
    for (const name of ['password', 'currentPassword', 'confirmPassword', 'password_confirmation', '_csrf', 'code', 'mfaCode', 'recoveryCode', 'token', 'cardNumber', 'apiKey']) {
      expect(isSecretField(name), name).toBe(true);
    }
    for (const name of ['backupCodes', 'accessTokens', 'secrets', 'apiKeys', 'passwd', 'pw', 'ssn', 'userSSN', 'recoveryCodes', 'Passwords']) {
      expect(isSecretField(name), name).toBe(true);
    }
    for (const name of ['fullName', 'email', 'subject', 'body', 'shipping', 'opinion', 'notes', 'type', 'startsAt', 'address', 'status', 'class']) {
      expect(isSecretField(name), name).toBe(false);
    }
    expect(
      safeFormValues({ fullName: 'Ada', password: 'hunter2', currentPassword: 'x', _csrf: 't', courses: ['a', 1] }),
    ).toEqual({ fullName: 'Ada', courses: ['a'] });
  });

  it('flattens zod fieldErrors to one message per field', () => {
    expect(toFieldErrors({ email: ['Bad email', 'Other'], name: undefined, x: 'One' })).toEqual({
      email: 'Bad email',
      x: 'One',
    });
    expect(toFieldErrors(undefined)).toEqual({});
    expect(toFieldErrors(['nope'])).toEqual({});
  });

  it('builds nothing without field errors, and caps size so the session cookie survives', () => {
    expect(buildFormState(undefined, { a: 'b' })).toBeNull();
    const big = buildFormState({ body: ['Too long'] }, Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, 'x'.repeat(600)])));
    expect(big).toEqual({ errors: { body: 'Too long' }, values: {} });
    const state = buildFormState({ subject: ['Required'] }, { subject: '', body: 'hello', password: 'p' });
    expect(state).toEqual({ errors: { subject: 'Required' }, values: { subject: '', body: 'hello' } });
  });

  it('measures the budget in UTF-8 bytes, so CJK and emoji cannot blow the cookie', () => {
    const cjk = '漢字'.repeat(300); // 600 chars, 1800 bytes
    const state = buildFormState({ body: ['Too long'] }, { subject: '件名😀'.repeat(50), body: cjk, notes: cjk });
    expect(state).not.toBeNull();
    expect(Buffer.byteLength(JSON.stringify(state), 'utf8')).toBeLessThanOrEqual(1800);
    expect(state!.errors).toEqual({ body: 'Too long' });
  });

  it('exposes errors in the { field: [message] } shape views already read', () => {
    expect(toViewLocals({ errors: { subject: 'Required' }, values: { body: 'hi' } })).toEqual({
      errors: { subject: ['Required'] },
      values: { body: 'hi' },
    });
    expect(toViewLocals(undefined)).toEqual({ errors: {}, values: {} });
  });
});
