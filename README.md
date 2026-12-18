# Waylen Platform

Public website · Educational Portal · Partner Ecosystem

A server-rendered MVC platform built to the specification in
[`docs/Waylen_Vision_Product_Requirements.md`](docs/Waylen_Vision_Product_Requirements.md).

---

## Status

Pre-launch hardening. Core flows work end to end, and the launch go/no-go
list is [`docs/launch-checklist.md`](docs/launch-checklist.md). What is done,
in progress and deferred: [`docs/roadmap.md`](docs/roadmap.md).

| Area | State |
| --- | --- |
| Data model | 32 models and 24 enums, including `Partner` and `Referral` (PRD §6.3) |
| Auth, RBAC, revocable sessions, CSRF, staff 2FA (mandatory in production) | **Working** |
| Document Centre (upload, encrypt, review, issue, download) | **Working**, 4 MB per upload on Vercel |
| Applications, progress tracker, appointments (Teams via Graph) | **Working** |
| CMS, countries, webinars, partner directory, referrals | **Working** |
| Invoices and payments (Stripe, Paystack, Flutterwave, manual) | **Working** behind `FEATURE_PAYMENTS`. Webhooks are processed; see the runbook |
| Notifications, email, audit trail, retention | **Working** |
| Privacy policy and terms | Published text, **awaiting legal review** |

---

## Stack, and why

The PRD (§8.3) invites a recommendation rather than prescribing one. This is it:

| Choice | Reason |
| --- | --- |
| **Node 22 + TypeScript** | One language across the stack; strict mode catches the class of bug that matters most when handling identity documents. |
| **Express + EJS (server-rendered)** | §8.1 requires an SEO-friendly structure for Country and Learning Hub content. Server-rendered HTML is indexable by default and fast on the low-end phones most users will arrive on (§7). A React SPA would fight both requirements. |
| **One codebase, three route trees** | §8.3 asks whether website and portal should be separate apps. They share one student identity, one brand and one session — splitting them would mean building SSO and a shared design system to solve a problem we do not have. Boundaries are enforced by `src/routes/{public,portal,admin}` and RBAC, not by separate deployments. |
| **PostgreSQL + Prisma** | Relational data with real integrity requirements (an application cannot outlive its student). Prisma gives typed queries and reviewable migrations. |
| **Progressive enhancement, no SPA framework** | Every page works without JavaScript. `public/js/app.js` adds a mobile menu and upload hints; nothing is load-bearing. |

### When to revisit

- **The portal grows genuinely interactive** (live document annotation, chat) → add islands (Alpine/htmx) to the existing pages before considering an SPA.
- **Running a long-lived server with more than one instance** → the in-process `setInterval` jobs (`src/jobs/index.ts`) need an advisory lock or an external scheduler. On Vercel, crons already drive them, and rate limits already use the shared Upstash store.
- **Native mobile apps** (Phase 4) → extract a JSON API alongside the HTML routes; the service layer is already free of Express types, so this is additive.

---

## Getting started

Requires Node 22+ (see `.nvmrc`) and PostgreSQL 14+.

```bash
npm install
```

Create your environment file and fill it in:

```bash
cp .env.example .env
```

Generate the secrets it needs:

```bash
openssl rand -base64 48
```

`SESSION_SECRET`, `CSRF_SECRET` and `JWT_SECRET` each need one of those
(at least 32 characters). `APP_URL`, `DATABASE_URL`, `DIRECT_URL` (the same
URL locally) and `MAIL_FROM_ADDRESS` are also required. `DOCUMENT_ENCRYPTION_KEY` needs a 32-byte key:

```bash
openssl rand -base64 32
```

Create the database and apply the schema:

```bash
createdb waylen_dev
```

```bash
npm run db:migrate
```

Seed it with realistic development data — seven destinations, opportunities, staff, and a student mid-journey:

```bash
npm run db:seed
```

Start the dev server:

```bash
npm run dev
```

The site is at `http://localhost:3000`. Seed sign-ins are printed by the seed
command (all share one obvious development password).

---

## Commands

| Command | Does |
| --- | --- |
| `npm run dev` | Dev server with reload |
| `npm run build` | Compile TypeScript, copy views, minify CSS |
| `npm start` | Run the built app |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | ESLint |
| `npm test` | Vitest: unit + integration (integration needs Postgres, see below) |
| `npm run db:migrate` | Create and apply a migration |
| `npm run db:seed` | Seed development data (idempotent) |
| `npm run db:studio` | Prisma Studio |
| `npm run db:migrate:deploy` | Apply existing migrations (no new ones) |
| `npm run db:migrate:test` | Migrate the local test database from `TEST_DATABASE_URL` (guarded) |
| `npm run db:reset` | Drop, re-migrate, re-seed |
| `npm run admin:create` | Create the first real staff account (`prisma/create-admin.ts`) |
| `npm run db:cleanup-dummy` | Remove seed/demo data, dry run by default (runbook §9) |

### Running the tests

Unit tests need nothing. Integration tests run against a **real
PostgreSQL**. CI provides one (`.github/workflows/ci.yml`). Locally, point
`TEST_DATABASE_URL` at a throwaway local database: `tests/setup.ts` uses it,
and it never uses a non-local `DATABASE_URL` from `.env`. Migrate it with
`npm run db:migrate:test`, which refuses non-local hosts and unexpected URL
parameters. Never use a raw `npx prisma migrate deploy` here: Prisma ignores
`TEST_DATABASE_URL` and would migrate whatever `.env` points at.

```bash
export TEST_DATABASE_URL='postgresql://waylen:waylen@localhost:5432/waylen_test?schema=public'
npm run db:migrate:test
npm test
```

The full env block CI uses is in
[`docs/architecture.md` §7](docs/architecture.md#7-testing).

---

## Architecture

Three layers, per PRD §3, sharing one identity:

```
Layer 1  Public Website     src/routes/public/    anonymous, indexable
Layer 2  Educational Portal src/routes/portal/    requireAuth + requireStudent
Layer 3  Partner Ecosystem  Partner + Referral models, admin-managed
         Back office        src/routes/admin/     requireStaff, role-narrowed
```

Request flow:

```
request
  → helmet, logging, compression
  → /webhooks        signature-verified, raw body, session-free
  → /cron            bearer CRON_SECRET
  → body parsers, rate limit, static assets
  → session (signed cookie + sessions row) → flash → CSRF → view locals
  → loadCurrentUser  attaches req.currentUser when a session exists
  → /portal          requireAuth + requireStudent
  → /admin           requireStaff, staff 2FA, per-route requireRole
  → public routes    anonymous
  → notFound → errorHandler
```

Layering rule: **controllers never call `prisma` directly.** They call a
repository in `src/models` or a service in `src/services`. This is what keeps
institution names out of public views (PRD §4.2) and counsellor scoping in one
place — see [`src/models/README.md`](src/models/README.md).

Fuller detail, including the request lifecycle and every design decision worth
questioning: [`docs/architecture.md`](docs/architecture.md).

---

## Layout

```
docs/                    PRD, architecture, roadmap, production runbook, launch checklist
prisma/
  schema.prisma          32 models / 24 enums, annotated with PRD references
  seed.ts                idempotent development data
src/
  server.ts              process lifecycle, graceful shutdown
  app.ts                 Express assembly (exported unlistened, for tests)
  config/                env validation, database, logger, domain constants
  models/                query layer — the M in MVC
  controllers/           public/ auth/ portal/ admin/ webhooks/
  views/                 EJS — layouts, partials, pages, emails
  routes/                the route map
  services/              business logic (auth, documents, applications, …)
  middleware/            auth, RBAC, CSRF, session, upload, audit, errors
  validators/            Zod schemas at every input boundary
  jobs/                  reminder and billing sweeps
  utils/                 errors, crypto, formatting, references
public/                  css, js, images, uploads (git-ignored)
tests/                   unit + integration
```

---

## Security

The platform holds passports, transcripts and payment data for students in the
EU, so PRD §8.2 sets GDPR-level expectations. What is implemented:

- **Documents encrypted at rest** — AES-256-GCM, per-file IV, SHA-256 integrity check on read. Authenticated encryption means tampering fails loudly rather than returning corrupted data.
- **Documents never web-served** — uploads go to `storage/`, outside the static root, and are streamed through a controller that checks access first (`Cache-Control: private, no-store`).
- **Audit trail** — append-only `AuditLog` records who viewed, changed, downloaded or exported a student record. No update or delete method exists; an editable audit log is not one.
- **Passwords** — Argon2id, 19 MiB memory cost. Progressive lockout after repeated failures.
- **RBAC fails closed** — an unknown role matches nothing. Counsellors see only their assigned students, enforced in the model layer.
- **Institution privacy** — PRD §4.2 requires institution names stay hidden publicly. Public queries never select the field, so a template cannot leak what was never fetched.
- **CSRF** on every state-changing form; webhooks are exempt and verified by provider signature over the raw body instead.
- **Session fixation**: the session id is regenerated on login, and the CSRF cookie (bound to the session id) is re-issued on the first page after login.
- **Staff 2FA**: TOTP with recovery codes, mandatory for staff in production. A super-admin can reset it. Break-glass steps are in the runbook.
- **Log redaction** — passwords, tokens, storage keys and card fields are censored at the logger.
- **Account enumeration** — login, password reset and verification resend return identical responses for known and unknown addresses.

### Storage

`STORAGE_DRIVER=local` (default) writes encrypted blobs to disk for development. `STORAGE_DRIVER=s3` stores the same encrypted blobs, under the same keys, in AWS S3 or any S3-compatible service (Cloudflare R2, Supabase Storage) with SSE-AES256. Set `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and optionally `S3_ENDPOINT` for non-AWS providers. In production the app refuses to boot with the local driver on Vercel, or with `s3` and missing settings.

### Before going live

See [`docs/launch-checklist.md`](docs/launch-checklist.md) (go/no-go with
owners) and [`docs/runbook-production.md`](docs/runbook-production.md)
(pre-deploy checklist, backups, migrations, 2FA recovery, webhooks, payment
operations).

---

## Phasing

Feature flags in `.env` line up with PRD §9, so later-phase work can be merged
and deployed before it is switched on.

| Phase | Flag | Covers |
| --- | --- | --- |
| 0 — Presentation MVP | — | Landing page, Countries, Services, About, Webinars, Login/Register, Book Consultation, portal preview |
| 1 — Foundation | — | Registration, Document Centre with review, Progress Tracker, admin dashboard, email |
| 2 — Operations | `FEATURE_PAYMENTS`, `FEATURE_INSURANCE` | Invoices, payments, insurance, Teams appointments, webinar management, CRM |
| 3 — Ecosystem | `FEATURE_PARTNER_DIRECTORY`, `FEATURE_COMMUNITY`, `FEATURE_AGENT_PORTAL` | Partner Directory, referral tracking, community, agent portal |
| 4 — Scale | — | AI recommendations, native apps, multi-language, scholarship matching |

A disabled feature returns 404, not 403 — indistinguishable from a route that
does not exist yet.

---

## Deployment notes

Production runs on **Vercel** with Postgres (Supabase pooler). The runbook
is the source of truth: [`docs/runbook-production.md`](docs/runbook-production.md).
In short:

- `NODE_ENV=production` refuses to boot without the required variables
  (runbook §1). With payments on, that includes `STRIPE_WEBHOOK_SECRET` and
  `FLUTTERWAVE_WEBHOOK_HASH` for each gateway whose key is set. It enables secure cookies, HSTS, `trust proxy` and
  mandatory staff 2FA. Preview deployments run in production mode too.
- `prisma migrate deploy` runs inside the build, **only when
  `VERCEL_ENV=production`**. Back up before merging a migration, and keep
  migrations backward compatible (runbook §4).
- `vercel.json` schedules five crons, each at most once a day so they fit
  the Vercel **Hobby** plan (Hobby rejects any deployment with a more
  frequent cron). Crons authenticate with
  `Authorization: Bearer $CRON_SECRET`.
- One function, `maxDuration` 30s. Cron sweeps are batched and time-boxed
  to fit. Request bodies are capped at 4.5 MB by the platform, so uploads
  are limited to 4 MB.
- Give Preview and Production separate databases, buckets, gateway keys and
  webhook endpoints.

For a long-lived server instead (`npm run build && npm start` behind a
TLS-terminating proxy), the in-process `setInterval` jobs run the sweeps.
They are not guarded against several instances. `GET /healthz` is the
liveness probe and `GET /readyz` checks the database.

---

## Conventions

- Money is always integer **minor units** (cents). Never a float.
- Anything mutating a student record goes through a service, so the audit entry and notification are written with it.
- Every input boundary validates with a Zod schema in `src/validators`.
- CSS is BEM and mobile-first. `public/css/app.css` is an ordered list of `@import`s of `public/css/partials/*.css`. The browser follows those imports in development, and `npm run build:css` bundles them in that order (`scripts/build-css.mjs`). All design tokens (colours, type scale) live in `public/css/partials/01-tokens.css`, so the platform re-skins from there (PRD §7.1).
- Comments explain *why*, not *what*.
