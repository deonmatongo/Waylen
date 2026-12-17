# Architecture

Companion to [`Waylen_Vision_Product_Requirements.md`](Waylen_Vision_Product_Requirements.md).
That document says what the platform must do; this one says how it is built and
which decisions are worth revisiting.

---

## 1. The shape of the thing

PRD §3 describes three connected systems sharing one identity. That maps onto
three route trees in one codebase:

| PRD layer | Code | Access |
| --- | --- | --- |
| 1. Public Website | `src/routes/public/` | Anonymous, indexable |
| 2. Educational Portal | `src/routes/portal/` | `requireAuth` + `requireStudent` |
| 3. Partner Ecosystem | `Partner` / `Referral` models, admin-managed | Staff, later partner users |
| Back office | `src/routes/admin/` | `requireStaff`, narrowed per route |

### Why one codebase and not two applications

PRD §8.3 explicitly leaves this open. One codebase, because:

- **One identity.** A visitor becomes a student without changing systems (§3). Two apps would need SSO between them — infrastructure to solve a problem we would have created.
- **One design system.** Splitting means either duplicating the CSS or extracting a package and versioning it. Neither buys anything while one team ships both.
- **The boundary that matters is authorisation, not deployment.** A separate portal app does not make `/portal` safer; `requireAuth` does.

The cost is a shared deploy: a marketing copy change ships the portal too. That
is acceptable at this scale and reversible — the service layer takes no Express
types, so lifting `/portal` into its own app later is mechanical.

Revisit if: separate teams own website and portal, or the two need genuinely
different release cadences.

### Why server-rendered

Two PRD requirements point the same way:

- **§8.1 — SEO-friendly structure, especially Country and Learning Hub content.** These pages *are* the long-term asset (§4.4). Server-rendered HTML is indexable without a rendering budget or a prerender service.
- **§7 — excellent mobile experience; most users discover Waylen on a phone.** The homepage ships ~36 KB of CSS and ~3 KB of JS. An SPA would ship a framework before rendering a word.

The portal is form-driven — upload, review, book, message. Forms are what HTML
is for. Progressive enhancement covers the rest.

---

## 2. Request lifecycle

```
                          ┌──────────────────────────────┐
 request ───────────────► │ helmet · logging · compress  │
                          └──────────────┬───────────────┘
                                         ├──► /webhooks/*  raw body, signature-verified
                                         ├──► /cron/*      bearer CRON_SECRET
                                         ▼
                          ┌──────────────────────────────┐
                          │ body parsers · rate limit    │
                          └──────────────┬───────────────┘
                                         ▼
                          ┌──────────────────────────────┐
                          │ express.static (public/)     │  uploads NOT here
                          └──────────────┬───────────────┘
                                         ▼
                          ┌──────────────────────────────┐
                          │ session (signed cookie +     │
                          │ sessions row) → flash        │
                          │ → CSRF → view locals         │
                          └──────────────┬───────────────┘
                                         ├──► /healthz, /readyz
                                         ▼
                                  loadCurrentUser
                              attaches req.currentUser
                                         │
                    ┌────────────────────┼────────────────────┐
                    ▼                    ▼                    ▼
              /portal/*              /admin/*            public routes
       requireAuth + Student    requireStaff + 2FA         anonymous
                                + role
                    │                    │                    │
                    └────────────────────┼────────────────────┘
                                         ▼
                              notFound → errorHandler
```

Two ordering decisions carry weight:

- **Webhooks and crons mount before the body parsers and the session middleware** (`src/app.ts:104-105`). A payment provider has no cookie and no CSRF token; it authenticates by signature over the *raw* body. Parsing that body as JSON first would destroy the signature. Vercel Cron authenticates with `Authorization: Bearer $CRON_SECRET`.
- **Public routes mount last.** They own catch-all slugs (`/countries/:slug`), so `/portal` and `/admin` must claim their prefixes first.

---

## 3. Layering

```
routes/       →  URL to controller. No logic.
controllers/  →  parse & validate input, call one service, choose a view.
services/     →  business rules, transactions, notifications, audit.
models/       →  queries. Field selection, scoping, pagination.
prisma        →  persistence.
```

**Controllers never touch `prisma` directly.** Three things depend on this:

1. **Institution privacy (PRD §4.2).** Institution names must not appear publicly — it protects Waylen's position as intermediary. `listPublishedOpportunities` selects an explicit field list that omits `institutionId`, so a template cannot render what was never fetched. A controller reaching for `prisma.opportunity.findMany({ include: { institution: true } })` would silently break this.
2. **Counsellor scoping (PRD §5.4).** "A counsellor sees only their assigned students" is one `where` clause, defined once in `staffVisibilityFilter`. Retyped per controller, it would eventually be forgotten in one.
3. **Reviewable queries.** Schema indexes are chosen against the queries in `src/models`. Scattered queries make that impossible to audit.

Services are free of Express types on purpose: it makes them unit-testable, and
it means a future JSON API (Phase 4 native apps) reuses them unchanged.

---

## 4. Data model notes

Full schema with inline PRD references: [`../prisma/schema.prisma`](../prisma/schema.prisma).

### Partner and Referral exist from day one

PRD §6.3 is explicit, and it is the single biggest structural decision in the
schema. `Partner` covers all ten §6.1 categories including `INSTITUTION`, so:

- an opportunity's real institution is a `Partner` (private);
- an insurance sale writes a `Referral` with `sourceContext: 'portal.insurance'`;
- commission reconciliation has somewhere to live before any partner is signed.

Retrofitting this later would mean migrating live student records.

### The progress tracker is derived, not stored

`Application.stage` is the current stage; `ApplicationEvent` is an append-only
timeline. `buildProgress()` derives the seven-step display from the events, so
"when did this student reach Offer Received" is answerable rather than
overwritten.

`StudentProfile.currentStage` denormalises the student's **furthest-along**
application — it keeps admin list queries cheap, and one application slipping
back does not drag the profile with it. All three are written in one transaction
in `applicationService.changeStage`.

### Money

Every amount is an `Int` in minor units. There is no `Float` or `Decimal` in the
schema and there should never be one. `formatMoney` is the only place it becomes
a display string.

Invoice numbers are sequential and gap-free, so the sequence is allocated
*inside* the same transaction as the insert (`billingService.createInvoice`).
Accounting reviews expect no gaps.

### Documents flow in both directions

One table, split by `isIssuedByWaylen`:

- **false** — student uploads, enter the review queue, get approved or sent back.
- **true** — Waylen issues offer letters, acceptance letters, visa support letters onto a student's file at any stage, pre-approved, and the student is notified automatically. This is the "key operational requirement" in PRD §5.4.

`STUDENT_UPLOAD_DOCUMENT_TYPES` and `WAYLEN_ISSUED_DOCUMENT_TYPES` are disjoint
sets, enforced by validators and covered by a test — a student cannot upload
their own "acceptance letter".

---

## 5. Security decisions

### Documents

Encrypted with AES-256-GCM before anything is written. GCM is *authenticated*:
a tampered file fails on read rather than decrypting to garbage. Each file gets
a fresh IV, so two students uploading the same document produce different
ciphertext.

Storage keys are opaque UUIDs sharded by student, and files live outside the
static root. Reads go through a controller that checks access first and sets
`Cache-Control: private, no-store`. `express.static` is never pointed at them.

### The audit trail

`AuditLog` is append-only. `auditService` exposes `record`, `recordUpdate`,
`listForStudent` and `list` — there is deliberately no `update` or `delete`. An
audit log that can be edited is not an audit log.

The `audit()` route middleware (`src/middleware/audit.ts`) writes its entry
**before** the response is released: `res.end` waits for the insert, for at
most 3s (`AUDIT_WRITE_TIMEOUT_MS`). On Vercel the function can be frozen as
soon as the response is sent, so a fire-and-forget write could be lost. A
failed or hung write is logged and the response still goes out. Error
responses (status ≥ 400) are not audited.

`recordUpdate` stores only changed fields, so a form posting back forty
unchanged values does not produce forty lines of noise. Sensitive keys are
redacted before the write, not just at the logger.

### RBAC fails closed

`staffVisibilityFilter` returns `{ id: '__none__' }` for an unrecognised role —
matching nothing rather than everything. `requireRole` uses an explicit
allow-list. `assertCanAccessStudent` re-checks per record, because route-level
role checks cannot express "their own students".

### Sessions, CSRF and staff 2FA

The session is a single signed cookie (`src/middleware/session.ts`) that
carries the id of a `sessions` row. `loadCurrentUser` checks that row on
every request, so logout and "reset MFA" revoke individual sessions. A
password change invalidates everything issued before `passwordChangedAt`.

CSRF uses the double-submit pattern (`csrf-csrf`, `src/middleware/csrf.ts`).
Each token is bound to the session id. After login the session id changes,
so the anonymous CSRF cookie no longer matches: the first page rendered after
login **re-issues the CSRF cookie** (`generateToken(..., validateOnReuse:
false)`) instead of raising a CSRF error. A client (or a test) must keep that
new cookie together with the token from the same page. Multipart forms send
the token as `?_csrf=` because the check runs before `multer`.

Staff 2FA is mandatory in production (`src/middleware/mfaRequired.ts`), and
every `/admin` route sends unenrolled staff to `/account/security`. Recovery
and break-glass: `runbook-production.md` §10–11.

### Error mapping

`errorHandler` normalises third-party errors (CSRF rejections, upload limits,
malformed bodies) onto our own hierarchy before deciding a status. Two reasons:
a rejected CSRF token is the user's problem, not a 500 claiming we broke; and
expected client errors logged at `error` level would bury real bugs.

### Error reporting (Sentry)

`src/config/sentry.ts` initialises `@sentry/node` from `SENTRY_DSN` and
exposes `captureUnexpectedError`, called from the same `!isOperational`/500
branch in `errorHandler.ts` and `routes/api/index.ts` that already logs via
`logger.error`, plus the process-level `unhandledRejection`/`uncaughtException`
handlers and the cold-start failure path in `server.ts`. Only genuine bugs are
reported — never 4xx/`AppError` — and only the path, method and status are
attached, never request bodies, headers, or cookies. On Vercel the handler
flushes captured events (`flushSentry`, up to 2s) before returning, since the
instance can be frozen as soon as the response is sent.

`SENTRY_DSN` must be set for the Production **and** Preview environments
(Preview also runs with `NODE_ENV=production`). It is not a boot failure:
when it is missing in production, boot logs a loud error and Sentry stays a
no-op, so nothing is reported. To activate it: create a Sentry project, set
`SENTRY_DSN` to its ingest DSN in Vercel for both environments, and redeploy.
No code change is needed.

---

## 6. Serverless constraints and things that will need attention

The production target is Vercel: one function (`api/index.js`),
`maxDuration: 30`s. Operational detail is in
[`runbook-production.md`](runbook-production.md) §2.

### Uploads: 4 MB on Vercel

Vercel rejects request bodies over 4.5 MB before the function runs.
`MAX_UPLOAD_SIZE_MB` defaults to 4, and on Vercel any higher value is
clamped to 4 with a boot warning (`resolveMaxUploadMb`, `src/config/env.ts`).
Oversize files get a 422 "That file is too large (max N MB)". Because the
limit covers the whole request, `public/js/app.js` sums the selected files
before submit and blocks the form inline when the total exceeds
`data-max-total-bytes` (default 4 MB). Bigger files need presigned S3 uploads
(not built).

### Scheduled jobs: crons, batching and time budgets

On Vercel, `vercel.json` `crons` call `/cron/*` (appointment and webinar
reminders, overdue invoices, retention, and notification retry every 6
hours, which needs the Pro plan). The in-process `setInterval` scheduler in
`src/jobs/index.ts` runs only for a long-lived `npm start` server, and
`main()` never runs on serverless. It is **not** guarded against several
instances, so add an advisory lock before scaling a long-lived deployment
out.

The reminder sweeps (appointment and webinar reminders, overdue invoices)
use `runSweep` in `src/jobs/batch.ts`. It fetches batches of 100 and keeps
fetching until the backlog is empty, skipping ids already attempted. It runs
5 items at a time, starts no new item after a **12s** budget, and abandons
each item after **8s**. Worst case is about 23s, inside the 30s limit
(`MAX_RUN_MS` is asserted in tests). A timeout releases the item's claim so
the next run retries it. Overdue invoices do this with
`billingService.releaseReminderClaim`, which restores the previous
`reminderSentAt` only if the row still carries this run's stamp
(`src/jobs/billing.job.ts:38-46, 71-74`). A send that completes after its
timeout re-stamps the row. If an overlapping run re-claims the invoice
inside that small window, one duplicate reminder can go out. The failure
mode is a duplicate, never a lost reminder. When time remains, the overdue-invoices
cron also expires abandoned checkouts and reconciles refunded invoice
balances.

Notification retry is different. `notificationService.retryFailed` makes a
single query and handles at most 50 due emails per run through `runBatch`,
with the same concurrency and time limits. It does not refetch, and
`/cron/notification-retry` returns only `{ ok, sent, failed }`.

### Other serverless behaviour

- **Rate limits** use a shared Upstash Redis store, required in production
  (`src/middleware/rateLimit.ts`). Without it, each instance counts on its
  own.
- **Cold start**: a failed database connect answers 503 with `Retry-After`
  and is retried on the next request. It is not cached for the life of the
  instance.
- **SMTP** opens a fresh connection per message on Vercel, with short
  timeouts. Pooled sockets go stale while an instance is frozen.

### Still open

- **Microsoft Graph** issues real Teams meetings and reads free/busy when
  the `MS_GRAPH_*` variables are set. Otherwise a stub issues placeholder
  links (`src/services/teams.service.ts`).
- **Paystack and Flutterwave** have no refund or dispute webhook handlers.
  Only Stripe's are handled (`src/controllers/webhooks/payment.controller.ts`).
- **No image pipeline.** `sharp` is installed but unused.

### Known simplifications

- **CMS rich text** is rendered with `<%- %>`, but it is sanitised to an allow-list on write (validators) and again on render (`safeHtml`, `src/utils/sanitize.ts`). If `safeHtml` is missing, the partial escapes instead.
- **Search** in admin lists and public content uses Prisma `contains` with `mode: 'insensitive'` (`ILIKE`; e.g. `src/models/student.model.ts:137-139`). Move to Postgres full-text (`tsvector`) when the Learning Hub grows.

---

## 7. Testing

`tests/unit` covers pure logic: formatting, crypto, validators, stage
ordering, batch budgets and hosting limits. It needs no database.

`tests/integration` mounts the real app (`createApp()` is exported without
listening) with supertest **against a real PostgreSQL database**: auth flows,
CSRF, student isolation, counsellor scoping, insurance, partner referrals,
feature gating and the webhook mount. Without a reachable database these
tests fail.

**CI** (`.github/workflows/ci.yml`) starts a `postgres:16` service, applies
the migrations, checks that they match `schema.prisma`
(`prisma migrate diff --exit-code`), builds, and runs `npm test`.

**Locally**, point the tests at a throwaway database. `tests/setup.ts` uses
`TEST_DATABASE_URL` when it is set, and ignores a non-local `DATABASE_URL`
from `.env`. It also refuses a remote database whose name does not contain
"test". Migrate it with `npm run db:migrate:test`
(`scripts/migrate-test-db.mjs`). Prisma itself reads
`DATABASE_URL`/`DIRECT_URL` and falls back to `.env`, so the script passes
`TEST_DATABASE_URL` as both of those. It refuses a non-local host, a database
name without "test", and any query parameter other than `schema`,
`sslmode`, `connection_limit` and `pgbouncer`
(`scripts/test-db-guard.mjs:12-13`), which blocks `?host=` redirects.
**Never** run `TEST_DATABASE_URL=… npx prisma migrate deploy`: it would
migrate whatever `.env` points at. This is the env block from CI:

```bash
# A throwaway database, e.g. the same image CI uses:
docker run -d --name waylen-test-db -p 5432:5432 \
  -e POSTGRES_USER=waylen -e POSTGRES_PASSWORD=waylen -e POSTGRES_DB=waylen_test postgres:16

export NODE_ENV=test
export APP_URL=http://localhost:3000
export MAIL_FROM_ADDRESS=ci@waylen.test
export MAIL_DRIVER=console
export SESSION_SECRET=test-session-secret-at-least-32-characters-long
export CSRF_SECRET='test-csrf-secret-at-least-32-characters-long!!'
export JWT_SECRET='test-jwt-secret-at-least-32-characters-long!!!!'
export DOCUMENT_ENCRYPTION_KEY=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=
export DATABASE_URL='postgresql://waylen:waylen@localhost:5432/waylen_test?schema=public'
export DIRECT_URL="$DATABASE_URL"
export TEST_DATABASE_URL="$DATABASE_URL"

npm run db:migrate:test
npm test
```

With an existing local Postgres, `createdb waylen_test` instead and adjust
the user and password in the URL. Never point
these variables at a development or hosted database: the tests create and
delete rows.

Two bugs were caught by writing the first smoke suite, and both are now
regression-tested: view locals did not default `currentUser` (EJS throws on
unset locals), and `flashMiddleware` marked every session dirty.

Integration tests start their HTTP server on `127.0.0.1` through
`tests/support/loopback.ts`, not `request(app)`, which avoids flaky port
collisions on busy (especially macOS) machines.
