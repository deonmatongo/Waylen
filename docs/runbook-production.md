# Production runbook

Applies to the Vercel + Postgres (Supabase pooler) deployment.
`DATABASE_URL` is the pooled URL (runtime; include `connection_limit=1`).
`DIRECT_URL` is the session-mode/direct URL (migrations, `pg_dump`).

Never paste real connection strings or keys into tickets or chat.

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

### Pre-deploy checklist (Production **and** Preview)

Vercel Preview deployments also run with `NODE_ENV=production`, so they need
the same values (point them at non-production databases, buckets and keys).

- [ ] Every variable in the table above is set.
- [ ] `SENTRY_DSN` is set. **Must be set for Production and Preview.** It is
      not enforced at boot (a missing DSN only logs a loud error), so a deploy
      without it runs with no error reporting at all.
- [ ] `DATABASE_URL` ends with `?pgbouncer=true&connection_limit=1`.
- [ ] `MAX_UPLOAD_SIZE_MB` is unset or ≤ 4.
- [ ] The project is on Vercel Pro (section 2).

`.env.example` documents every variable. After changing env vars in Vercel,
redeploy: running functions keep the old values.

## 2. Vercel platform constraints

- **Plan.** `vercel.json` schedules `/cron/notification-retry` every 6 hours.
  The Hobby plan only allows crons that run at most once a day and rejects
  the deployment otherwise, so **Vercel Pro is required**.
- **Function limit.** One function (`api/index.js`), `maxDuration: 30`s. Cron
  sweeps (appointment/webinar reminders, overdue invoices) take at most 100
  rows per run, send 5 at a time, and stop starting new sends after 20s.
  Anything left over stays unclaimed and is picked up by the next run; the
  cron response JSON reports `succeeded`, `failed`, `skipped`, `deferred` and
  `timedOut`. A run that regularly reports `timedOut: true` means the backlog
  is growing: run the cron more often.
- **Uploads.** Vercel rejects request bodies over 4.5 MB with a bare 413
  before the app sees them. `MAX_UPLOAD_SIZE_MB` defaults to 4, and on
  Vercel larger values are clamped to 4 with a boot warning. Files over the
  limit get a "file too large (max N MB)" message. The 4.5 MB limit covers
  the whole request, so a multi-file upload whose files add up to more than
  that still gets the platform's 413. **Future fix for bigger files:**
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

A backup that has not been restored is not a backup. Record the date, the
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
