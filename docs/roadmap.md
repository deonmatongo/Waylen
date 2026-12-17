# Roadmap

Re-baselined against the code on `integration/round-1` (December 2026). The
phases follow PRD §9. File references show where each "done" item lives. The
go/no-go items for launch are in [`launch-checklist.md`](launch-checklist.md).

Legend: **✅ done** · **🟡 in progress for launch** · **⏸ deferred by the
client** · **⬜ later phase, not started**

---

## Done

| Area | Where |
| --- | --- |
| Public site, countries, services, about, institutions/partners pages | `src/routes/public/`, `src/views/public/` |
| Privacy policy and terms (published text, **pending legal review**) | `src/views/public/privacy-policy.ejs`, `terms.ejs` |
| Registration, email verification, lockout, password reset | `src/services/auth.service.ts`, `src/services/loginThrottle.service.ts` |
| Staff 2FA (TOTP + recovery codes), enforced in production | `src/middleware/mfaRequired.ts`, `src/services/mfa.service.ts` |
| Revocable sessions and mobile refresh tokens | `src/services/session.service.ts`, `src/services/refreshToken.service.ts` |
| Document Centre: upload (encrypted), review, Waylen-issued documents | `src/services/document.service.ts`, `src/services/storage.service.ts` (local + S3) |
| Applications and progress tracker | `src/services/application.service.ts` |
| CMS create/edit: resources, opportunities, FAQs, testimonials, countries | `src/routes/admin/index.ts:155-183`; rich text sanitised on write and render (`src/utils/sanitize.ts`) |
| Webinars: create/edit, registration, attendance report | `src/routes/admin/index.ts:145-151`, `src/services/webinar.service.ts` |
| Partner directory create/edit, referrals with status and commission | `src/routes/admin/index.ts:188-196`, `src/services/referral.service.ts` |
| Staff invitations (invite, resend, role, suspend, reset MFA) | `src/routes/admin/index.ts:228-235` |
| Enquiry alerts to staff | `src/services/enquiry.service.ts:40-48` |
| Appointments with Teams links and calendar availability via Microsoft Graph (a placeholder link when Graph is not configured) | `src/services/teams.service.ts`, `src/services/availability.service.ts` |
| Career guidance self-assessment (static question set and scoring) | `src/services/career-assessment.service.ts` |
| Insurance quote and purchase (day-rate table until a partner API exists) | `src/services/insurance.service.ts` |
| Invoices: creation UI, gap-free numbering, manual payments, reminders, receipts | `src/routes/admin/index.ts:121-138`, `src/services/billing.service.ts` |
| Online payments: Stripe, Paystack, Flutterwave checkout **and webhooks** (signature-verified, idempotent) | `src/controllers/webhooks/payment.controller.ts`, `src/services/payments/` |
| Stripe refunds/disputes made outside the app, chargebacks, refund self-healing | `src/services/billing.service.ts` (`applyGatewayRefund`, `applyGatewayDispute`, `reconcileInvoiceBalances`) |
| Duplicate-checkout protection (per-invoice lease, 60-min Stripe sessions) | `billingService.claimCheckout`, migration `20261217090000_payment_disputes_and_checkout_claim` |
| Audit trail (written before the response is released) | `src/middleware/audit.ts`, `src/services/audit.service.ts` |
| Shared rate limiting (Upstash Redis, required in production) | `src/middleware/rateLimit.ts`, `src/config/env.ts` |
| Vercel crons with time budgets; retention job | `vercel.json`, `src/routes/cron.ts`, `src/jobs/` |
| Accessibility pass: skip link, landmarks, contrast, confirm dialog, slot picker, mobile tables | round 1 commits `748fbe4`…`9813b1b` |
| CI: lint, typecheck, migrations-vs-schema check, build, unit + DB-backed integration tests, audit | `.github/workflows/ci.yml` |
| Error reporting (Sentry, once `SENTRY_DSN` is set) | `src/config/sentry.ts` |

## In progress for launch

| Item | State |
| --- | --- |
| 🟡 UI polish | Ongoing across portal and admin views. |
| 🟡 Inline field errors | 12 views render `.field__error` (for example the appointment, invoice, webinar and resource forms), and upload forms check sizes inline in the browser. Others still show errors only as a flash message. |
| 🟡 "Document Review" type | The service exists in the catalogue (`src/config/services.ts:61`), but `AppointmentType` (`prisma/schema.prisma:680`) has only INITIAL_CONSULTATION, CAREER_GUIDANCE, APPLICATION_REVIEW and VISA_CONSULTATION. |

## Deferred by the client

| Item | What exists today |
| --- | --- |
| ⏸ Advanced career assessment logic | Static question set and scoring only. |
| ⏸ Advanced referral tracking | Create, status changes and commission attribution only. |
| ⏸ More complex service automation and reporting | The `reportService` KPI queries and CSV export only. |

## Known gaps worth scheduling

- Uploads over 4 MB on Vercel need presigned S3 uploads (runbook §2).
- There is no admin action to correct a payment after a failed or abandoned
  refund, or to re-run the reconcile for one invoice. It needs an engineer
  (runbook §13).
- The dispute status is stored but not shown on the admin invoice page.
- Paystack and Flutterwave have no refund or dispute webhooks.
- `sharp` is installed but unused: there is no image resizing.
- Search uses Prisma `contains`, which is case-sensitive `LIKE` where no
  `mode: 'insensitive'` is set (e.g. admin student search,
  `src/models/student.model.ts:137-139`). It is not full-text search.
- In-process `setInterval` jobs (`src/jobs/index.ts`) are for long-lived
  servers only. On Vercel the crons run them.

## Later phases (not started)

⬜ Agent portal and partner self-service (the `AGENT` and `PARTNER` roles
exist in the schema) · ⬜ community features beyond the interest page ·
⬜ mentorship matching · ⬜ AI opportunity and scholarship matching ·
⬜ native apps (would reuse the Express-free services) · ⬜ multi-language.
