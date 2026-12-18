# Launch checklist (go / no-go)

Every row must be **Go** before production traffic, or be recorded as an
accepted risk with a name and a date. Details live in
[`runbook-production.md`](runbook-production.md) (cited as RB §n).

Owner: **Eng** = Engineering · **Client** = Waylen · **Legal** = counsel.

| # | Item | Owner | How to verify | Go? |
| --- | --- | --- | --- | --- |
| 1 | Legal review of the privacy policy and terms (`src/views/public/privacy-policy.ejs`, `terms.ejs`). The text is published but has not been reviewed. | Legal, Client | Written sign-off from counsel; any edits merged. | ☐ |
| 2 | Independent security review (auth, 2FA, RBAC/IDOR, uploads, payments/webhooks). | Client (commission), Eng (fix) | Report received; high and critical findings fixed or accepted in writing. | ☐ |
| 3 | Brand sign-off for the new typography: **Plus Jakarta Sans**, self-hosted (`public/fonts/`, `public/css/partials/00-fonts.css`). The alternative to offer is **Source Serif 4 for headings**, with Plus Jakarta Sans for body text. Also sign off the shared email layout (`src/views/emails/partials/layout.ejs`, all 18 templates). | Client | Client approves the screens and a sample of each email, and chooses a typeface option in writing. | ☐ |
| 4 | Production env vars set for Production **and** Preview, including `SENTRY_DSN` (not enforced at boot). | Eng | RB §0–1. Deploy log has no `Invalid environment configuration` and no SENTRY or `DATABASE_URL` warnings. | ☐ |
| 4a | Webhook secrets, **Production AND Preview**: `STRIPE_WEBHOOK_SECRET` (boot fails without it when a Stripe key is set), and `FLUTTERWAVE_WEBHOOK_HASH` (a new random value, different from the API key). Follow the Flutterwave cutover order: set the env var, deploy, then change the dashboard "Secret hash". | Eng, Client (dashboard access) | RB §12 cutover steps done. A test webhook from each dashboard returns 202. | ☐ |
| 4b | **Rotate the Flutterwave API secret key.** The old setup sent it as the hash with every webhook. | Client (dashboard), Eng (env) | New `FLUTTERWAVE_SECRET_KEY` deployed. The old key is revoked in the dashboard. | ☐ |
| 4c | `COMPANY_ADDRESS`: the one-line postal address for email footers. It is optional; without it the footer leaves out the address. | Client (supply), Eng (set) | A test email shows the address in the footer. | ☐ |
| 5 | Stripe webhook endpoint subscribed to the events in RB §12, with **only one** of `refund.failed` / `charge.refund.updated`. Paystack and Flutterwave webhooks set if those gateways are enabled. | Eng, Client (dashboard access) | A test event in the Stripe dashboard returns 202. A test checkout on Preview settles. | ☐ |
| 5a | On Preview, do a test checkout, then a Stripe dashboard test refund and a test dispute. Preview must be migrated by hand first (RB §1, Preview environments). | Eng | Each webhook gets a 202 response. The invoice and payment show the correct paid, refunded and dispute state, and the books are correct. | ☐ |
| 6 | All crons daily (Hobby plan rejects more frequent ones); move to Pro only if notification retry must run more often. | Eng | Production deploy succeeds with all five crons listed under Settings → Cron Jobs. | ☑ |
| 7 | Backups tested: provider PITR enabled, plus one `pg_dump` restored into a scratch database. `DOCUMENT_ENCRYPTION_KEY` stored in the vault. | Eng | RB §3 restore drill recorded (date, size, duration). RB §5. | ☐ |
| 8 | Staff 2FA notice sent. At least **two** SUPER_ADMINs enrolled, with recovery codes stored offline. Break-glass operator and approver named. | Client (notice, people), Eng (verify) | RB §10–11. `SELECT email, "mfaEnabled" FROM users WHERE role = 'SUPER_ADMIN'` shows two or more rows with `true`. | ☐ |
| 9 | **zod v4 decision.** One high-severity advisory remains on zod 3 (`package.json`: `^3.24.1`). The fix needs zod v4, a breaking upgrade across every validator. It stays an **accepted risk** until a decision is made. | Eng (assess), Client (accept) | Either upgraded with tests green, or the risk acceptance is recorded with an owner and a review date. | ☐ |
| 10 | Remaining **dev-only** advisories: the eslint 8 toolchain and `copyfiles`. They are not shipped in the runtime bundle (CI audits with `--omit=dev`). | Eng | Recorded as accepted or upgraded. `npm audit --omit=dev --audit-level=high` passes, or fails only on item 9. | ☐ |
| 10b | `sanitize-html` advisory: fixed by the bump to `2.19.0` (pinned, `package.json`). | Eng | Done in round 2 (`6070414`). | ☑ |
| 11 | Demo and seed data removed from production. | Eng | RB §8 queries return no rows after RB §9. | ☐ |
| 12 | Migrations since `20261019090000` reviewed (currently `20261217090000_payment_disputes_and_checkout_claim` and `20261217120000_add_document_review_appointment_type`, both additive), with a backup taken right before the deploy. | Eng | RB §0, §4. Build log shows `migrate deploy` succeeded. | ☐ |

**Decision:** ☐ Go ☐ No-go. Signed (Client) ________ (Eng) ________. Date ________.

Not blocking launch, tracked in [`roadmap.md`](roadmap.md): UI polish,
real notification preferences, presigned uploads for files over 4 MB, and
Paystack/Flutterwave refund webhooks.
