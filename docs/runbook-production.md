# Production runbook

Applies to the Vercel + Postgres (Supabase pooler) deployment.
`DATABASE_URL` is the pooled URL (runtime; include `connection_limit=1`).
`DIRECT_URL` is the session-mode/direct URL (migrations, `pg_dump`).

Never paste real connection strings or keys into tickets or chat.

## 0. Pre-deploy checklist (Production **and** Preview)

Vercel Preview deployments also run with `NODE_ENV=production`, so they need
the same values (point them at non-production databases, buckets and keys).
After changing env vars in Vercel, redeploy: running functions keep the old
values. `.env.example` documents every variable.

**Environment** (section 1)
- [ ] Every variable in the section 1 table is set; the deploy log shows no
      `Invalid environment configuration` exit.
- [ ] `SENTRY_DSN` is set for Production and Preview. Boot does not enforce
      it: a missing DSN only logs an error, and the deploy then runs with no
      error reporting.
- [ ] `DATABASE_URL` ends with `?pgbouncer=true&connection_limit=1`.
- [ ] `MAX_UPLOAD_SIZE_MB` is unset or ≤ 4.
- [ ] With `FEATURE_PAYMENTS=true`: the gateway keys in use are set, and for
      Stripe also `STRIPE_WEBHOOK_SECRET` (not checked at boot).
- [ ] The boot log is free of the warnings listed under section 1.

**Platform** (section 2)
- [ ] The Vercel project is on the **Pro** plan (the 6-hourly
      notification-retry cron is rejected on Hobby).
- [ ] `CRON_SECRET` is set, so Vercel's cron calls authenticate.

**Data** (sections 3–5)
- [ ] Provider point-in-time recovery (PITR) is enabled, and a `pg_dump`
      was taken and test-restored within the last quarter (section 3).
- [ ] A fresh backup is taken immediately before any deploy that adds a
      migration. `prisma migrate deploy` runs **inside the production
      build** (`vercel.json` `buildCommand`), so merging applies it.
- [ ] Migrations added since `20261019090000_schema_followups` are reviewed
      and backward compatible. Currently one:
      `20261217090000_payment_disputes_and_checkout_claim` adds
      `invoices."checkoutClaimedUntil"` (nullable) and
      `payments."disputeStatus"`, `"disputeReference"` (nullable) and
      `"chargebackMinor"` (`INTEGER NOT NULL DEFAULT 0`). All additive, so
      the old code keeps working during rollout.
- [ ] `DOCUMENT_ENCRYPTION_KEY` has a copy in the vault (section 5).

**People and gateways** (sections 10–13)
- [ ] At least **two** SUPER_ADMIN accounts are enrolled in 2FA, each with
      recovery codes stored offline (section 10).
- [ ] The staff 2FA notice has been sent (section 10).
- [ ] Gateway webhooks point at the production URL and subscribe to exactly
      the events in section 12.

## 1. Required production environment

`NODE_ENV=production` refuses to boot (the function exits, every request
fails) unless these are set in the Vercel project's Production environment:

| Variable | Notes |
| --- | --- |
| `APP_URL` | `https://` URL of the site. |
| `TRUSTED_ORIGINS` | Comma-separated origins allowed to make state-changing requests (CSRF/origin check). |
| `DATABASE_URL` | Pooled URL (port 6543) with `?pgbouncer=true&connection_limit=1`. Missing either parameter only logs an error at boot, but the database will run out of connections under load. |
| `DIRECT_URL` | Session-mode/direct URL, used by migrations. |
| `SESSION_SECRET`, `CSRF_SECRET`, `JWT_SECRET` | 32+ chars, no `replace-me` / `changeme` / `test-`. |
| `DOCUMENT_ENCRYPTION_KEY` | base64 32-byte key. See section 5 before ever changing it. |
| `CRON_SECRET` | 32+ chars. Vercel sends it as `Authorization: Bearer …` on cron calls. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Shared rate-limit store. Both or neither. |
| `STORAGE_DRIVER=s3` + `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | `local` is rejected on Vercel (ephemeral disk). `S3_ENDPOINT` only for R2/Supabase Storage. |
| `MAIL_DRIVER=smtp` + `MAIL_HOST`, `MAIL_PORT`, `MAIL_USER` (+ `MAIL_PASSWORD`, `MAIL_FROM_ADDRESS`) | `console` is rejected in production. |
| Gateway keys | At least one of `STRIPE_SECRET_KEY` / `PAYSTACK_SECRET_KEY` / `FLUTTERWAVE_SECRET_KEY` when `FEATURE_PAYMENTS=true`. |

Also required everywhere, production or not: `APP_URL`, `DATABASE_URL`,
`DIRECT_URL`, `MAIL_FROM_ADDRESS` (a valid email), and the three secrets
above (the zod schema in `src/config/env.ts`). `STRIPE_WEBHOOK_SECRET` is **not**
checked at boot, but without it every Stripe webhook is rejected with 400
(`src/controllers/webhooks/payment.controller.ts:50-54`), so payments are
never confirmed.

What production only **warns** about (the app boots, so check by hand):

| Warning | Where | Effect if ignored |
| --- | --- | --- |
| `SENTRY_DSN` unset | `src/config/env.ts:275-283` | Boot logs an error; no error reporting at all. |
| `DATABASE_URL` lacks `pgbouncer=true` or `connection_limit=1` (Vercel only) | `src/config/database.ts:23-47` | Connection exhaustion under load. |
| `MAX_UPLOAD_SIZE_MB` > 4 on Vercel | `src/config/env.ts:285-293` | Clamped to 4 with a warning. |

The full pre-deploy checklist is section 0 below.

## 2. Vercel platform constraints

- **Plan.** `vercel.json` schedules `/cron/notification-retry` every 6 hours.
  The Hobby plan only allows crons that run at most once a day and rejects
  the deployment otherwise, so **Vercel Pro is required**.
- **Function limit.** One function (`api/index.js`), `maxDuration: 30`s.
  - **Reminder sweeps** (appointment and webinar reminders, overdue
    invoices) use `runSweep` (`src/jobs/batch.ts`). They fetch 100 rows at a
    time and keep fetching more batches until nothing is left. They send 5
    at a time, stop **starting** new items after a 12s budget, and abandon
    any single item after 8s. Worst case is about 23s, including the Sentry
    flush. For appointment and webinar reminders, a timed-out item's claim
    is released, so the next run retries it. **Overdue invoices are the
    exception**: a timed-out invoice keeps its claim and is reminded again
    after the 3-day interval (`src/jobs/billing.job.ts:38-40`). Items a run
    never reaches stay unclaimed for the next run. These crons return
    `succeeded`, `failed`, `skipped`, `deferred` and `timedOut` (the
    overdue cron returns `disabled` when `FEATURE_PAYMENTS` is off). A run
    that regularly reports `timedOut: true` means the backlog is growing:
    run the cron more often. A send that finishes after its timeout can
    produce a duplicate reminder, never a lost one.
  - **Notification retry** (`/cron/notification-retry`, every 6 hours) does
    not refetch. `notificationService.retryFailed`
    (`src/services/notification.service.ts:114`) makes one query. It
    retries at most 50 failed emails per run that are due, using the same
    5-at-a-time, 12s and 8s limits (`runBatch`). It only picks up emails
    created in the last 24 hours, at most 3 attempts each, at least 15
    minutes apart. It returns only `{ ok, sent, failed }`, with no
    `timedOut` or `deferred`. **What to watch:** a `failed` count that stays
    above 0, `sent` at 50 on every run (more failures are waiting than one
    run clears, and anything older than 24 hours is never retried), the log
    line `Notification email retry failed`, and `notifications` rows whose
    `"failureReason"` starts with `Permanently failed after`. Any of these
    usually means SMTP is misconfigured or down.
- **Uploads.** Vercel rejects request bodies over 4.5 MB with a bare 413
  before the app sees them. `MAX_UPLOAD_SIZE_MB` defaults to 4, and on
  Vercel larger values are clamped to 4 with a boot warning. Files over the
  limit get a "That file is too large (max N MB)" message (422). The 4.5 MB
  limit covers the whole request, so every form with a file input also
  checks the total size in the browser before submitting (default 4 MB,
  `data-max-total-bytes`) and shows an inline error instead of losing the
  form to the platform's 413. **Future fix for bigger files:**
  presigned S3 uploads (the browser PUTs straight to the bucket, the app only
  records and verifies the object), which avoids the function body limit.
- **Cold starts.** If the database is unreachable during setup the request
  gets a 503 with `Retry-After: 5` and the next request retries; a failed
  start is no longer cached for the life of the instance.
- **Work after the response is lost.** Vercel may freeze the function once
  the response is sent, so audit entries are written before the response is
  released and Sentry is flushed before the handler returns. SMTP uses a
  fresh connection per message on Vercel (no pool: pooled sockets go stale
  while the instance is frozen).

## 3. Backups

Take a backup before every migration and on a schedule (enable the
provider's point-in-time recovery as well).

```bash
pg_dump "$DIRECT_URL" --format=custom --no-owner --no-privileges \
  --file="waylen-$(date -u +%Y%m%dT%H%M%SZ).dump"
```

Store dumps encrypted, off the production account. Keep at least 30 days.

### Restore drill (do this quarterly, never against production)

```bash
createdb waylen_restore_test            # a scratch database or a throwaway project
pg_restore --no-owner --no-privileges --dbname=waylen_restore_test waylen-<stamp>.dump
psql waylen_restore_test -c 'SELECT count(*) FROM users;'
psql waylen_restore_test -c 'SELECT count(*) FROM invoices;'
dropdb waylen_restore_test
```

A backup that has not been restored is not a backup. Before launch, also
confirm the provider's PITR is on and do one PITR restore into a scratch
project. Record the date, the
dump size and the restore duration after each drill.

## 4. Migrations

Migrations run **inside the Vercel build**: for production deployments
(`VERCEL_ENV=production`) the build command ends with
`npx prisma migrate deploy` against `DIRECT_URL`. Preview builds skip it. So
merging a migration to the production branch applies it to the production
database, before the new code is live, while the previous deployment is still
serving traffic.

Because old code keeps running against the new schema for the whole build
and rollout (and a rollback in Vercel does **not** roll back the schema),
every migration must be backward compatible: use **expand/contract**.

- Expand first: add nullable columns or columns with defaults, new tables,
  new indexes (`CREATE INDEX CONCURRENTLY` for large tables needs a
  hand-written migration). Ship code that writes both old and new shapes.
- Backfill in a separate step or job.
- Contract later, in a separate deploy once no running code reads the old
  shape: drop columns, add `NOT NULL`, rename (as add + copy + drop, never an
  in-place `RENAME` the old code still uses).

Before merging a migration:

1. Back up (section 3).
2. Review the SQL in `prisma/migrations/<timestamp>_<name>/migration.sql`.
   Hand-written migrations must match `schema.prisma` exactly.
3. Check state from a trusted shell with `DIRECT_URL` set:
   ```bash
   npx prisma migrate status
   ```
4. Merge. Watch the build log: a failed `migrate deploy` fails the build, and
   the previous deployment keeps serving.
5. Never run `prisma migrate dev` or `migrate reset` against a hosted DB.

## 5. Key backup

`DOCUMENT_ENCRYPTION_KEY` encrypts stored documents (AES-256-GCM) and, via
`encryptSecret`, MFA secrets. **Losing it makes every encrypted document and
secret unrecoverable.**

- Keep a copy in a password manager / secrets vault that is separate from the
  Vercel project and from the database backups.
- Do not store the key next to the dumps.
- Rotating the key requires re-encrypting every stored object; do not change
  it casually.

Also keep `SESSION_SECRET`/`JWT` secrets and `CRON_SECRET` in the vault
(these can be rotated; rotation signs everyone out).

## 6. Scheduled retention

`GET /cron/retention` (bearer `CRON_SECRET`) deletes expired/revoked
sessions and refresh tokens older than 30 days, clears expired verification
and reset tokens, deletes read notifications older than 180 days and audit
logs older than `RETENTION_AUDIT_DAYS` (default 730). It is batched and
idempotent; run it daily at 03:00 UTC.

## 7. Data-subject requests

- Export: `privacyService.exportUserData(userId)` (portal "Download my data").
- Erasure: `privacyService.anonymiseUser(userId, actorId)` anonymises PII,
  archives the account and revokes sessions. Invoices and payments are kept
  (legal retention). There is no hard delete.

## 8. Finding dummy accounts and placeholder content (read-only)

Run these in a read-only SQL session before and after cleanup.

```sql
-- Demo / placeholder accounts
SELECT id, email, role, status, "createdAt" FROM users
WHERE email IN ('admin@waylen.com','counselor@waylen.com','student@waylen.com')
   OR email LIKE '%@waylen.example'
   OR email LIKE '%@example.com'
ORDER BY email;

-- Placeholder partners
SELECT id, slug, name, status FROM partners
WHERE slug IN ('europa-student-cover','meridian-immigration-law','atlas-education-finance',
               'partner-school-warsaw','partner-school-dublin');

-- Placeholder testimonials
SELECT id, "authorName", status FROM testimonials
WHERE "authorName" IN ('Chiedza M.','Kwame A.','Amara O.');

-- Placeholder webinars
SELECT id, slug, title FROM webinars
WHERE slug IN ('how-to-study-in-poland','scholarship-opportunities-in-ireland',
               'building-wealth-as-an-african-professional-abroad','choosing-between-canada-and-the-eu');

-- Placeholder resources
SELECT id, slug FROM resources WHERE body LIKE '%seeded development content%';

-- Seed invoices (check who owns them before concluding they are dummy)
SELECT i.id, i.number, i.status, u.email
FROM invoices i
JOIN student_profiles sp ON sp.id = i."studentProfileId"
JOIN users u ON u.id = sp."userId"
WHERE i.number ~ '^INV-[0-9]{4}-0000[12]$';

-- Placeholder contact settings
SELECT key, value FROM settings
WHERE value LIKE '%example%' OR value LIKE '+353 % 000 0000';
```

Table names follow the `@@map` names in `schema.prisma`; confirm with `\dt`
if unsure.

## 9. Removing dummy data

`prisma/cleanup-dummy-data.ts` is dry-run by default.

```bash
# 1. Back up (section 3), then dry run. Prints counts and what WOULD be deleted.
npx tsx prisma/cleanup-dummy-data.ts

# 2. Optionally include integration-test users (<run-id>-<13 digit ts>@example.com).
npx tsx prisma/cleanup-dummy-data.ts --include-test-users

# 3. Commit. Requires the host of DATABASE_URL as confirmation.
CONFIRM_DB_HOST=<host of DATABASE_URL> \
  npx tsx prisma/cleanup-dummy-data.ts --commit
```

Properties: exact-match emails/slugs/names only (no bare `example.com`
wildcard); one transaction in FK-safe order; every delete count must match the
planned count or the whole transaction rolls back; aborts if a real student
refers to a dummy partner. Invoices are deleted only if they belong to a
dummy student. Re-run the section 8 queries afterwards.

Suggested package.json scripts:

```json
"db:cleanup-dummy": "tsx prisma/cleanup-dummy-data.ts",
"jobs:retention": "curl -fsS -H \"Authorization: Bearer $CRON_SECRET\" \"$APP_URL/cron/retention\""
```

## 10. Staff two-factor authentication

In production, 2FA (TOTP) is mandatory for every staff account, whatever
`MFA_REQUIRED_FOR_STAFF` says: `staffMfaRequired()` returns
`env.isProduction || env.MFA_REQUIRED_FOR_STAFF`
(`src/middleware/mfaRequired.ts:13-15`). Every `/admin` route runs
`requireMfaEnrolled` (`src/routes/admin/index.ts:40`), which sends a staff
member without 2FA to `/account/security` to enrol. While enforcement is on,
staff cannot turn 2FA off themselves: the disable form is hidden and the
request is refused with 403 (`src/controllers/auth/mfa.controller.ts`).

A staff member who loses their device signs in with one of their recovery
codes. If they have lost the codes too, a SUPER_ADMIN resets them from
**Admin → Users → Reset MFA** (`POST /admin/users/:id/reset-mfa`,
`src/routes/admin/index.ts:234`). That clears `mfaEnabled`/`mfaSecret`,
revokes every session and refresh token for the user
(`src/services/mfa.service.ts:101-105`) and writes an audit entry
(`src/controllers/admin/user.controller.ts:190-210`). The user's next
`/admin` visit takes them back into enrolment. Only staff accounts can be
reset there.

### Pre-launch: no single point of failure

- [ ] At least **two** people hold SUPER_ADMIN, and both have enrolled 2FA
      (`users.role = 'SUPER_ADMIN' AND "mfaEnabled" = true`). Create the second
      one with `npm run admin:create` (`prisma/create-admin.ts`) or from
      Admin → Users.
- [ ] Each of them has stored their recovery codes offline, apart from the
      phone that holds the authenticator (a password manager entry or a
      printed copy in a safe), and has confirmed they can find them.
- [ ] The break-glass procedure below has a named operator and a named
      approver on the client side.

```sql
-- Read-only check
SELECT email, "mfaEnabled", status FROM users WHERE role = 'SUPER_ADMIN';
```

### Rollout notice for staff

Staff who have not enrolled will be sent into 2FA setup the first time they
open `/admin` after this deploy. They are not locked out. Send this before
the deploy:

> **Subject: Two-factor sign-in is now required for the Waylen admin**
>
> From [date], everyone who signs in to the Waylen admin must use
> two-factor authentication.
>
> The next time you open the admin you will be asked to set it up. It takes
> about two minutes:
>
> 1. Install an authenticator app on your phone (Google Authenticator,
>    Microsoft Authenticator, 1Password or similar).
> 2. Scan the QR code shown on the screen and enter the 6-digit code.
> 3. You will be shown a set of **recovery codes**, once. Save them somewhere
>    safe that is not your phone. Each one can be used once if you lose your
>    phone.
>
> After that you will enter a code from the app each time you sign in. If you
> lose your phone and your recovery codes, contact [super-admin name]. Two-factor
> cannot be switched off for staff accounts.

## 11. Break-glass: the last super-admin is locked out

Use this only when **no** SUPER_ADMIN can sign in (every one of them has
lost both their device and their recovery codes). If any SUPER_ADMIN can
still sign in, they use **Reset MFA** in Admin → Users instead.

**Who.** One engineer with database credentials (`DIRECT_URL`) runs it. A
named approver on the client side (the business owner or their delegate)
approves it in writing first. The engineer confirms the requester's identity
out of band (a video call or a known phone number), not by replying to the
email that asked for it. Record a ticket/reference number.

**Steps.** These do exactly what `mfaService.adminReset` does
(`src/services/mfa.service.ts:101-105`), plus the audit entry the admin
route would write. Column names are from `prisma/schema.prisma` (`User`,
`Session`, `RefreshToken`, `AuditLog`; tables via `@@map`).

1. Back up (section 3).
2. In a `psql` session on `DIRECT_URL`, run the following in one
   transaction. Check each row count before you `COMMIT`.

```sql
BEGIN;

-- 1. Find the account. Expect exactly one row.
SELECT id, email, role, status, "mfaEnabled"
FROM users
WHERE email = 'person@example.org' AND role = 'SUPER_ADMIN';

-- 2. Clear 2FA. The recovery codes live inside the encrypted "mfaSecret"
--    blob, so this clears them too. Expect UPDATE 1.
UPDATE users
SET "mfaEnabled" = false, "mfaSecret" = NULL, "updatedAt" = now()
WHERE id = '<id from step 1>' AND role = 'SUPER_ADMIN';

-- 3. Sign the account out everywhere (browser sessions and mobile tokens).
UPDATE sessions       SET "revokedAt" = now() WHERE "userId" = '<id>' AND "revokedAt" IS NULL;
UPDATE refresh_tokens SET "revokedAt" = now() WHERE "userId" = '<id>' AND "revokedAt" IS NULL;

-- 4. Audit it. actorId is NULL because no app user performed it; say who did.
INSERT INTO audit_logs (id, "actorId", action, entity, "entityId", changes, "createdAt")
VALUES (
  gen_random_uuid()::text, NULL, 'UPDATE', 'User', '<id>',
  jsonb_build_object(
    'mfaReset', true,
    'breakGlass', true,
    'operator', '<engineer name>',
    'approvedBy', '<client approver>',
    'ticket', '<reference>'
  ),
  now()
);

COMMIT;
```

3. The super-admin signs in with their password (if it is also lost, the
   normal "Forgot password" email works) and is sent straight into 2FA
   enrolment. They save the new recovery codes.
4. Straight away, they enrol or appoint a **second** SUPER_ADMIN, so this
   is not needed again.
5. Record the incident: date, operator, approver, ticket, and why both the
   device and the codes were lost.

Do not use this for ordinary staff. A SUPER_ADMIN resets them in the admin.

## 12. Payment gateway webhooks

Endpoints (all `POST`, mounted before sessions and CSRF in
`src/app.ts:104`, raw body, signature checked first):

| Gateway | URL | Verification |
| --- | --- | --- |
| Stripe | `https://<APP_URL>/webhooks/stripe` | `Stripe-Signature`, verified with `STRIPE_WEBHOOK_SECRET` |
| Paystack | `https://<APP_URL>/webhooks/paystack` | `x-paystack-signature`, HMAC-SHA512 of the body with `PAYSTACK_SECRET_KEY`; a success is also confirmed via Paystack's verify API |
| Flutterwave | `https://<APP_URL>/webhooks/flutterwave` | `verif-hash` header must **equal `FLUTTERWAVE_SECRET_KEY`**, so the dashboard's "Secret hash" must be set to that same value; a success is also confirmed via Flutterwave's verify API |

Handlers answer `202` once processed, `400` on a bad signature, and `503`
when a gateway lookup fails, so the gateway redelivers later. Every handler
is idempotent, so replays are harmless.

### Stripe: events to subscribe to

These are the event types `stripe()` acts on
(`src/controllers/webhooks/payment.controller.ts:68-178`). Anything else is
logged and ignored.

| Event | What the app does |
| --- | --- |
| `checkout.session.completed` | Settles the payment if `payment_status` is `paid`; otherwise waits for the async event. |
| `checkout.session.async_payment_succeeded` | Settles a delayed (bank debit) payment. |
| `checkout.session.async_payment_failed` | Marks the payment failed. |
| `checkout.session.expired` | Marks the checkout failed (sessions expire after 60 min). |
| `charge.refunded` | Raises the payment's refunded amount to Stripe's cumulative figure. It covers refunds made in the Stripe dashboard and confirms in-app ones. |
| `refund.failed` **or** `charge.refund.updated` (pick one, see below) | On a refund whose status is `failed`, audits and alerts admins. Other statuses are ignored. |
| `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed` | Records the dispute and alerts admins. A lost dispute is booked as a chargeback (section 13). |

**Subscribe to only one of `refund.failed` and `charge.refund.updated`.**
Both reach the same code path (`billingService.reportFailedGatewayRefund`),
which is not deduplicated. With both subscribed, one failed refund writes
two audit entries and alerts every admin twice. Prefer `refund.failed`: it
fires only on failure. Use `charge.refund.updated` only if your Stripe API
version does not offer `refund.failed`.

Copy the endpoint's signing secret (`whsec_…`) into `STRIPE_WEBHOOK_SECRET`
for that environment. Preview and Production need separate endpoints and
secrets. Test with the dashboard's "Send test webhook" or
`stripe trigger checkout.session.completed` against a Preview deployment.

### Paystack

Set the webhook URL in Settings → API Keys & Webhooks. The handler acts on
`charge.success` (settles, after confirming with the verify API) and
`charge.failed` (marks failed). Everything else is ignored. **Paystack
refunds and disputes have no webhook handler.** A refund made in the
Paystack dashboard is not reflected in the app, and an in-app refund that
is interrupted is repaired only by the daily reconcile sweep (section 13).

### Flutterwave

Set the webhook URL and the "Secret hash" (equal to `FLUTTERWAVE_SECRET_KEY`,
see above) under Settings → Webhooks. The handler does not branch on the
event name. Any event whose `data.status` is `successful` (confirmed with the
verify API) or `failed`, and which carries a `tx_ref`, is applied. In
practice that is `charge.completed`. Refunds and chargebacks are not
handled, the same as Paystack. A paid Flutterwave checkout with no matching
payment row is only logged, not alerted (the handler passes no invoice hint).

## 13. Payment operations

### Where admins see problems

Every payment alert below goes to **all ACTIVE `ADMIN_STAFF` and
`SUPER_ADMIN` users**, both in-app and by email
(`notifyStaff`, `src/services/billing.service.ts:133-153`). The alert links to
`/admin/invoices/<id>`. Each one also writes an audit entry (entity
`Payment` or `Invoice`, with a `flagged` or `dispute` change). SUPER_ADMINs
can filter for these at `/admin/audit?entity=Payment`.

The invoice page lists each payment with its amount, any "Refunded" amount
(chargebacks are included in it) and its gateway reference (Stripe Checkout
Session id `cs_…`, Paystack reference, or Flutterwave `tx_ref`). The
dispute status is stored (`payments."disputeStatus"`) but **not shown** on
the page yet, so use the gateway dashboard or the audit log.

To check any payment against the gateway, search the gateway dashboard for
that reference. In Stripe, open the Checkout Session, then its
PaymentIntent, and look at the Refunds and Disputes on the charge.

| Alert title | Meaning | What to do |
| --- | --- | --- |
| **Payment disputed — invoice N** | Stripe opened a dispute (or it changed status). The books are unchanged. | Respond in Stripe → Disputes before the deadline shown there. Upload the evidence (invoice, receipt, service record). |
| **Dispute won — invoice N** | Closed in Waylen's favour. | Nothing. |
| **Dispute lost — invoice N** | The chargeback is booked: the payment's refunded amount and `chargebackMinor` go up, and the invoice is recomputed. Unlike a voluntary refund, **the invoice goes back to SENT, OVERDUE or PARTIALLY_PAID**. The balance is owed again, the student can pay it, and the overdue sweep reminds them. An insurance policy linked to the invoice is cancelled if the invoice is no longer PAID. | Contact the student about the balance. The invoice cannot be voided while it has payments against it. |
| **Refund made outside the platform — invoice N** | Someone refunded in the Stripe dashboard. The app has synced it (`charge.refunded`). The student is notified too. | Confirm it was intended. |
| **Refund failed — invoice N** | Stripe reports that a refund failed. The app **still shows it as refunded**: it never lowers a refund automatically. | Retry the refund in the Stripe dashboard. If it is abandoned instead, the payment must be corrected: there is no admin screen for this, so raise an engineering ticket. |
| **Refund outcome unknown — check the payment gateway** | An in-app refund timed out or got a 5xx (`RefundOutcomeUnknownError`). Stripe was already retried once with the same idempotency key. The app **kept** the refund as booked, which is the safe direction: it cannot be refunded twice. | Look up the payment reference in the gateway. If the refund is there: nothing to do (for Stripe, `charge.refunded` confirms it). If it is not: issue it in the gateway dashboard, so the books become true. Do not press Refund again in the app: it is blocked for that amount. |
| **Unrecorded payment on invoice N** | A paid Stripe or Paystack checkout arrived with no payment row (saving the row failed after the gateway session was created). Nothing was booked. | Confirm the amount, currency and reference in the gateway. Then either refund it there, or book it with **Record payment** on the invoice. That form accepts only Bank transfer / SWIFT / Revolut / Cash, so choose one and put the gateway reference in "Bank/transfer reference". A payment recorded this way has no gateway link: a later refund must be made in the gateway dashboard and the books corrected by hand. |
| **Refund on unsettled payment — invoice N** | A Stripe refund arrived on a payment the app never marked paid (for example one held for an amount mismatch). Not applied. | Reconcile by hand against the gateway. |
| **Overpayment on invoice N** | A gateway payment exceeded the invoice total. | Refund the excess in the app or the gateway. |

### Daily billing sweep

`/cron/overdue-invoices` runs daily at 18:00 UTC (`vercel.json`) and does
nothing unless `FEATURE_PAYMENTS=true` (`src/jobs/billing.job.ts:25-81`).
In order:

1. Marks SENT and PARTIALLY_PAID invoices past their due date as OVERDUE.
2. Sends overdue reminders, at most one per invoice every 3 days, within
   the batch budget (section 2).
3. Only if step 2 did not run out of time:
   - Fails gateway checkouts still PENDING after **48 hours**. A late
     success webhook can still reopen one.
   - **Reconciles invoice balances**: it recomputes the paid amount and
     status of up to 100 invoices that have a refunded or charged-back
     payment updated in the last 7 days. This repairs an in-app refund that
     was cut off between the gateway call and the invoice update. For
     Paystack and Flutterwave it is the **only** repair path, because they
     have no refund webhook. A failure here is logged and does not fail the
     cron.

Logs to watch: `Invoices marked overdue`, `Abandoned gateway checkouts
expired`, `Invoice balances reconciled after interrupted refunds` (warn
level: each one means a refund had been interrupted), and `Failed to
reconcile invoice balances`. To run it by hand:

```bash
curl -fsS -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/cron/overdue-invoices"
```

The JSON response reports `succeeded`, `failed`, `skipped`, `deferred` and
`timedOut` for the reminder batch.
