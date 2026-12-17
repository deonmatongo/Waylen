/**
 * Carries a rejected HTML form's field errors and submitted values across the
 * redirect back to the form (POST -> 303 -> GET), so the page can show each
 * error next to its field and keep what the user typed.
 *
 * Stored in the session, which is a SIGNED BUT NOT ENCRYPTED cookie (see
 * middleware/session.ts), so:
 *   - secrets (passwords, tokens, codes, CSRF token) are never stored, and
 *   - everything is size-capped: a browser drops a cookie over ~4 KB, which
 *     would silently sign the user out.
 */
export interface FormState {
  /** One message per field. */
  errors: Record<string, string>;
  values: Record<string, string | string[]>;
}

/**
 * Name parts that mark a field as never echoed back: credentials, one-time
 * codes, CSRF, payment card data. Matched per word of the field name
 * (`currentPassword` -> current, password), so `shipping` is not a `pin`.
 */
const SECRET_WORDS = new Set([
  'password', 'passcode', 'passphrase', 'pass', 'passwd', 'pwd', 'pw',
  'secret', 'token', 'csrf', 'otp', 'totp', 'mfa', 'code', 'pin',
  'cvc', 'cvv', 'card', 'iban', 'recovery', 'key', 'ssn',
]);

const MAX_FIELDS = 30;
const MAX_ERROR_CHARS = 200;
const MAX_VALUE_CHARS = 600;
/**
 * UTF-8 byte budget for the whole state (the cookie is UTF-8 JSON, then
 * base64, so CJK/emoji cost 3-4 bytes per character, not 1). Values are
 * dropped first if it is exceeded. session.ts also enforces a hard cap on
 * the finished cookie.
 */
const MAX_STATE_BYTES = 1800;

const utf8Bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

export function isSecretField(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  // Plurals too: backupCodes, accessTokens, secrets, apiKeys.
  return words.some(
    (word) =>
      SECRET_WORDS.has(word) ||
      (word.endsWith('s') && SECRET_WORDS.has(word.slice(0, -1))) ||
      word.startsWith('password'),
  );
}

/** `{ field: string[] }` (zod `fieldErrors`) or `{ field: string }` -> `{ field: message }`. */
export function toFieldErrors(details: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!details || typeof details !== 'object' || Array.isArray(details)) return out;
  for (const [field, raw] of Object.entries(details as Record<string, unknown>).slice(0, MAX_FIELDS)) {
    const message = Array.isArray(raw) ? raw.find((m) => typeof m === 'string') : raw;
    if (typeof message === 'string' && message) out[field] = message.slice(0, MAX_ERROR_CHARS);
  }
  return out;
}

/** Submitted values minus secrets, strings (or string arrays) only, truncated. */
export function safeFormValues(body: unknown): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) return out;
  for (const [field, raw] of Object.entries(body as Record<string, unknown>).slice(0, MAX_FIELDS)) {
    if (isSecretField(field)) continue;
    if (typeof raw === 'string') {
      out[field] = raw.slice(0, MAX_VALUE_CHARS);
    } else if (Array.isArray(raw)) {
      const strings = raw.filter((v): v is string => typeof v === 'string').slice(0, 20);
      out[field] = strings.map((v) => v.slice(0, 120));
    }
  }
  return out;
}

/** Builds the state to stash, or null when there are no field errors to show. */
export function buildFormState(details: unknown, body: unknown): FormState | null {
  const errors = toFieldErrors(details);
  if (Object.keys(errors).length === 0) return null;
  const state: FormState = { errors, values: safeFormValues(body) };
  if (utf8Bytes(state) > MAX_STATE_BYTES) state.values = {};
  if (utf8Bytes(state) > MAX_STATE_BYTES) return null;
  return state;
}

/**
 * View shape: `errors` as `{ field: [message] }`, matching zod's `fieldErrors`
 * that controllers already pass on direct re-renders, so every view reads
 * `errors.field[0]` either way.
 */
export function toViewLocals(state: FormState | undefined): {
  errors: Record<string, string[]>;
  values: Record<string, string | string[]>;
} {
  if (!state) return { errors: {}, values: {} };
  return {
    errors: Object.fromEntries(Object.entries(state.errors).map(([k, v]) => [k, [v]])),
    values: state.values,
  };
}
