/**
 * Validated environment configuration.
 *
 * The process fails fast on boot if anything required is missing or malformed,
 * so a misconfigured deploy never reaches the point of serving requests.
 */
import 'dotenv/config';
import { z } from 'zod';

// Fail closed on serverless: Vercel always sets NODE_ENV=production, but if it
// is ever missing there, defaulting to 'development' would silently disable
// secure cookies, HSTS and `trust proxy`. Locally (tsx watch) it stays
// 'development' by default.
if (!process.env.NODE_ENV && (process.env.VERCEL || process.env.VERCEL_ENV)) {
  process.env.NODE_ENV = 'production';
}

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  APP_NAME: z.string().default('Waylen'),
  APP_URL: z.string().url(),
  TRUSTED_ORIGINS: z.string().default(''),

  DATABASE_URL: z.string().min(1),
  // Direct (non-pooled) connection, used by Prisma Migrate. Not read at
  // request time, but required so `prisma migrate deploy` never runs
  // against a missing value in production.
  DIRECT_URL: z.string().min(1),

  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  CSRF_SECRET: z.string().min(32, 'CSRF_SECRET must be at least 32 characters'),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(24),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_TTL_HOURS: z.coerce.number().int().positive().default(720),

  // Mobile refresh-token flow (security audit follow-up — see
  // services/refreshToken.service.ts): a short-lived access JWT paired with a
  // longer-lived, rotatable, revocable refresh token stored hashed server-side.
  // JWT_TTL_HOURS above is superseded for newly issued access tokens by
  // ACCESS_TOKEN_TTL_MINUTES; left in place rather than removed/renamed so an
  // existing .env keeps parsing.
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().positive().default(30),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),

  DOCUMENT_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, {
      message: 'DOCUMENT_ENCRYPTION_KEY must be a base64-encoded 32-byte key',
    }),

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_PATH: z.string().default('./storage/documents'),
  // Per-file limit. Vercel rejects any request body over 4.5 MB before it
  // reaches the function, so the default (and the ceiling on Vercel, see
  // `resolveMaxUploadMb`) is 4. Larger files need presigned S3 uploads.
  MAX_UPLOAD_SIZE_MB: z.coerce.number().int().positive().default(4),

  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),

  MAIL_DRIVER: z.enum(['smtp', 'console']).default('console'),
  MAIL_HOST: z.string().optional(),
  MAIL_PORT: z.coerce.number().int().positive().optional(),
  MAIL_SECURE: bool.default('false'),
  MAIL_USER: z.string().optional(),
  MAIL_PASSWORD: z.string().optional(),
  MAIL_FROM_NAME: z.string().default('Waylen'),
  MAIL_FROM_ADDRESS: z.string().email(),
  // Postal address in every email footer (one line), e.g.
  // "Waylen Sp. z o.o., ul. Example 1, 00-001 Warsaw, Poland". Optional.
  COMPANY_ADDRESS: z.string().trim().max(300).optional(),

  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  PAYSTACK_SECRET_KEY: z.string().optional(),
  FLUTTERWAVE_SECRET_KEY: z.string().optional(),
  // The "Secret hash" set in the Flutterwave dashboard, which Flutterwave
  // sends back as the `verif-hash` header on every webhook. Must NOT be the
  // API secret key: Flutterwave transmits it with each delivery.
  FLUTTERWAVE_WEBHOOK_HASH: z.string().min(1).optional(),

  // Shared rate-limit store (src/middleware/rateLimit.ts). Optional: when
  // unset, rate limiting falls back to the per-process in-memory store.
  // Upstash's REST client talks plain HTTPS, not a pooled TCP connection, so
  // it's the one that works from Vercel's serverless functions.
  UPSTASH_REDIS_REST_URL: z.string().url().optional(),
  UPSTASH_REDIS_REST_TOKEN: z.string().optional(),

  MS_GRAPH_TENANT_ID: z.string().optional(),
  MS_GRAPH_CLIENT_ID: z.string().optional(),
  MS_GRAPH_CLIENT_SECRET: z.string().optional(),
  MS_GRAPH_ORGANISER_UPN: z.string().optional(),
  /** IANA or Windows time zone name the organiser's working hours are quoted in. */
  MS_GRAPH_TIMEZONE: z.string().default('UTC'),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  SENTRY_DSN: z.string().optional(),

  // Authenticates Vercel Cron's calls to /cron/*. Vercel injects this as
  // `Authorization: Bearer $CRON_SECRET` automatically once the env var is
  // set on the project — required in production so those routes can't be
  // triggered by anyone who finds the URL.
  CRON_SECRET: z.string().min(32).optional(),

  // On by default: Invoices & Payments is a main portal section (client nav
  // spec). With no gateway key it runs invoice-only: students see invoices,
  // upload proof of a bank transfer and download receipts, and "Pay now"
  // explains that online card payment is not switched on yet.
  FEATURE_PAYMENTS: bool.default('true'),
  FEATURE_INSURANCE: bool.default('true'),
  FEATURE_PARTNER_DIRECTORY: bool.default('true'),
  FEATURE_COMMUNITY: bool.default('false'),
  FEATURE_AGENT_PORTAL: bool.default('false'),

  // When true, staff without TOTP enrolled are redirected to /account/security
  // from every /admin route until they enrol.
  MFA_REQUIRED_FOR_STAFF: bool.default('false'),
});

/**
 * Vercel's hard cap on a serverless request body is 4.5 MB; a multipart body
 * carrying a file of N MB is slightly larger than N, so 4 is the largest
 * whole-MB per-file limit that can actually reach the function.
 */
export const VERCEL_MAX_UPLOAD_MB = 4;

/**
 * The upload limit actually enforced. On Vercel a configured value above
 * VERCEL_MAX_UPLOAD_MB is clamped rather than failing boot: the platform
 * would reject those bodies with a bare 413 anyway, and refusing to boot over
 * it would take the whole site down for a cosmetic misconfiguration.
 */
export function resolveMaxUploadMb(
  configuredMb: number,
  options: { onVercel: boolean },
): { mb: number; clamped: boolean } {
  if (options.onVercel && configuredMb > VERCEL_MAX_UPLOAD_MB) {
    return { mb: VERCEL_MAX_UPLOAD_MB, clamped: true };
  }
  return { mb: configuredMb, clamped: false };
}

type PaymentConfig = Pick<
  z.infer<typeof schema>,
  | 'FEATURE_PAYMENTS'
  | 'STRIPE_SECRET_KEY'
  | 'STRIPE_WEBHOOK_SECRET'
  | 'PAYSTACK_SECRET_KEY'
  | 'FLUTTERWAVE_SECRET_KEY'
  | 'FLUTTERWAVE_WEBHOOK_HASH'
>;

/**
 * Production payment configuration problems, as `[envVar, message]` pairs.
 * Each enabled gateway must be able to verify its webhooks, or checkouts
 * succeed at the gateway but never settle here. Paystack signs webhooks with
 * its API secret (HMAC-SHA512), so it has no separate webhook secret.
 */
export function paymentConfigIssues(data: PaymentConfig): Array<[keyof PaymentConfig, string]> {
  if (!data.FEATURE_PAYMENTS) return [];
  // No gateway key at all is a valid setup (invoice-only, manual transfers
  // with proof of payment), so it is a boot warning, not an issue here.
  const issues: Array<[keyof PaymentConfig, string]> = [];
  if (data.STRIPE_SECRET_KEY && !data.STRIPE_WEBHOOK_SECRET) {
    issues.push([
      'STRIPE_WEBHOOK_SECRET',
      'STRIPE_WEBHOOK_SECRET is required in production when STRIPE_SECRET_KEY is set; without it every Stripe webhook is rejected and payments never settle',
    ]);
  }
  if (data.FLUTTERWAVE_SECRET_KEY && !data.FLUTTERWAVE_WEBHOOK_HASH) {
    issues.push([
      'FLUTTERWAVE_WEBHOOK_HASH',
      'FLUTTERWAVE_WEBHOOK_HASH is required in production when FLUTTERWAVE_SECRET_KEY is set; set it to the dashboard "Secret hash" (not the API secret key)',
    ]);
  }
  if (
    data.FLUTTERWAVE_WEBHOOK_HASH &&
    data.FLUTTERWAVE_SECRET_KEY &&
    data.FLUTTERWAVE_WEBHOOK_HASH === data.FLUTTERWAVE_SECRET_KEY
  ) {
    issues.push([
      'FLUTTERWAVE_WEBHOOK_HASH',
      'FLUTTERWAVE_WEBHOOK_HASH must differ from FLUTTERWAVE_SECRET_KEY; Flutterwave sends the hash with every webhook',
    ]);
  }
  return issues;
}

// Case-insensitive substrings that mark a copied-from-.env.example or test value.
const PLACEHOLDER_MARKERS = ['replace-me', 'changeme', 'test-'];

const refined = schema.superRefine((data, ctx) => {
  if (data.NODE_ENV === 'production' && !data.CRON_SECRET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['CRON_SECRET'],
      message: 'CRON_SECRET is required in production to authenticate /cron/* routes',
    });
  }

  if (data.NODE_ENV === 'production') {
    if (!data.APP_URL.startsWith('https://')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['APP_URL'],
        message: 'APP_URL must be an https:// URL in production',
      });
    }
    if (!data.TRUSTED_ORIGINS.split(',').some((s) => s.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TRUSTED_ORIGINS'],
        message: 'TRUSTED_ORIGINS must be set in production (CSRF/origin allow-list)',
      });
    }

    if (data.MAIL_DRIVER === 'console') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MAIL_DRIVER'],
        message: 'MAIL_DRIVER=console only logs emails; set MAIL_DRIVER=smtp in production',
      });
    } else {
      for (const key of ['MAIL_HOST', 'MAIL_PORT', 'MAIL_USER'] as const) {
        if (!data[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when MAIL_DRIVER=smtp in production`,
          });
        }
      }
    }

    if (!data.UPSTASH_REDIS_REST_URL || !data.UPSTASH_REDIS_REST_TOKEN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['UPSTASH_REDIS_REST_URL'],
        message:
          'UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required in production (shared rate-limit store)',
      });
    }

    const secrets = {
      SESSION_SECRET: data.SESSION_SECRET,
      CSRF_SECRET: data.CSRF_SECRET,
      JWT_SECRET: data.JWT_SECRET,
      DOCUMENT_ENCRYPTION_KEY: data.DOCUMENT_ENCRYPTION_KEY,
      CRON_SECRET: data.CRON_SECRET,
    };
    for (const [key, value] of Object.entries(secrets)) {
      const marker = value && PLACEHOLDER_MARKERS.find((m) => value.toLowerCase().includes(m));
      if (marker) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} contains the placeholder marker "${marker}"; generate a real secret`,
        });
      }
    }

    for (const [key, message] of paymentConfigIssues(data)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message });
    }

    if (data.STORAGE_DRIVER === 'local' && process.env.VERCEL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['STORAGE_DRIVER'],
        message:
          'STORAGE_DRIVER=local is not viable on Vercel/serverless (ephemeral filesystem); set STORAGE_DRIVER=s3',
      });
    }
    if (data.STORAGE_DRIVER === 's3') {
      const required = ['S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;
      for (const key of required) {
        if (!data[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when STORAGE_DRIVER=s3 in production`,
          });
        }
      }
    }
  }

  if (Boolean(data.UPSTASH_REDIS_REST_URL) !== Boolean(data.UPSTASH_REDIS_REST_TOKEN)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['UPSTASH_REDIS_REST_TOKEN'],
      message:
        'UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together, or not at all',
    });
  }
});

const parsed = refined.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  • ${i.path.join('.')}: ${i.message}`)
    .join('\n');
  // eslint-disable-next-line no-console
  console.error(`\nInvalid environment configuration:\n${issues}\n`);
  process.exit(1);
}

const raw = parsed.data;

// Not a boot failure: Vercel Preview also runs with NODE_ENV=production, and
// exiting would take down every deploy that hasn't set it yet. Loud instead.
if (raw.NODE_ENV === 'production' && !raw.SENTRY_DSN) {
  // The logger is built from this module, so it isn't available yet.
  // eslint-disable-next-line no-console
  console.error(
    'SENTRY_DSN is not set: unexpected errors in this production deployment will NOT be reported. ' +
      'Set it for Production and Preview (see docs/runbook-production.md).',
  );
}

if (
  raw.NODE_ENV === 'production' &&
  raw.FEATURE_PAYMENTS &&
  !raw.STRIPE_SECRET_KEY &&
  !raw.PAYSTACK_SECRET_KEY &&
  !raw.FLUTTERWAVE_SECRET_KEY
) {
  // The logger is built from this module, so it isn't available yet.
  // eslint-disable-next-line no-console
  console.warn(
    'Payments are running invoice-only: no gateway key (STRIPE_SECRET_KEY, PAYSTACK_SECRET_KEY or ' +
      'FLUTTERWAVE_SECRET_KEY) is set, so students can view invoices and upload proof of payment but ' +
      'cannot pay by card online.',
  );
}

const upload = resolveMaxUploadMb(raw.MAX_UPLOAD_SIZE_MB, { onVercel: Boolean(process.env.VERCEL) });
if (upload.clamped) {
  // The logger is built from this module, so it isn't available yet.
  // eslint-disable-next-line no-console
  console.warn(
    `MAX_UPLOAD_SIZE_MB=${raw.MAX_UPLOAD_SIZE_MB} exceeds Vercel's 4.5 MB request body limit; ` +
      `clamped to ${upload.mb} MB. Larger uploads need presigned S3 uploads (see docs/runbook-production.md).`,
  );
}

export const env = {
  ...raw,
  isProduction: raw.NODE_ENV === 'production',
  isDevelopment: raw.NODE_ENV === 'development',
  isTest: raw.NODE_ENV === 'test',
  trustedOrigins: raw.TRUSTED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  MAX_UPLOAD_SIZE_MB: upload.mb,
  maxUploadBytes: upload.mb * 1024 * 1024,
  documentEncryptionKey: Buffer.from(raw.DOCUMENT_ENCRYPTION_KEY, 'base64'),
} as const;

export const features = {
  payments: raw.FEATURE_PAYMENTS,
  insurance: raw.FEATURE_INSURANCE,
  partnerDirectory: raw.FEATURE_PARTNER_DIRECTORY,
  community: raw.FEATURE_COMMUNITY,
  agentPortal: raw.FEATURE_AGENT_PORTAL,
} as const;

export type Env = typeof env;
export type Features = typeof features;
