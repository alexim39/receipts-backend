# Receipts.online — Backend API

Node.js + Express + MongoDB (Mongoose) REST API for **Receipts.online**, the digital invoice & receipt mirroring app for Nigerian SMEs. It also serves the built Angular frontend (when present), injects WhatsApp/social preview meta tags for `/v/:slug` public links, and handles Paystack upgrades.

> Full product specification & API contract: see the project spec (`receipt-markdown.md` in the main workspace). Frontend repo: `receipts-frontend`.
> Receipts.online is powered by **Async Solutions**.

## Quick start

```bash
npm install
cp .env.example .env      # set MONGO_URI, JWT_SECRET, JWT_REFRESH_SECRET, CLIENT_URL
npm run seed              # demo user + business + sample invoice
npm run dev               # http://localhost:5000
```

Demo login after seed: phone **08031234567** (`+2348031234567`) · password **Password123!**

## Scripts

| Script | Purpose |
|---|---|
| `npm run dev` | Start with Node `--watch` |
| `npm start` | Production start (serves API + built frontend from `../frontend/dist/frontend/browser` when available) |
| `npm test` | 42 Vitest tests (with `mongodb-memory-server`) |
| `npm run smoke:live` | Live end-to-end smoke test (97 assertions) against a running server + real database: registers a temp account, exercises OTP/login/reset, business setup, automatic digital signature defaults, Free gating, drafts/finalize, OG/public view, optional customer signature, payments/reversal, link lifecycle, quota wall, Pro upgrade, custom logo+stamp uploads, edited signature settings, export and account deletion (cleans up after itself) |
| `npm run backfill:signatures` | One-off/idempotent backfill that freezes `businessSnapshot.signature` onto invoices created before the digital-signature feature (safe to re-run) |
| `npm run backfill:branding` | Idempotent sync of current logo/stamp/signature details onto existing invoices' snapshots (branding assets follow the business; identity/template stay frozen) |
| `npm run seed` | Idempotent demo seed (user, business, sample invoice) |
| `npm run make-pro -- <phone>` | Support: activate/extend Pro manually (payment-link fallback) |
| `npm run lookup -- <phone>` | Support: read-only account/business/invoice summary |

> Test note: the first `npm test` downloads a MongoDB binary (~600MB). On slow/offline connections set `MONGOMS_SYSTEM_BINARY` to an existing `mongod` binary (e.g. `$env:MONGOMS_SYSTEM_BINARY='C:\path\mongod.exe'; npm test`).

## Environment (`backend/.env`)

| Variable | Required | Purpose |
|---|---|---|
| `PORT` | no (5000) | API/SPA port |
| `NODE_ENV` | no | `production` disables `devOtp`, dev-upgrade and console email sharing |
| `CLIENT_URL` | yes | Public app URL (CORS, share links, OG/`/v/` URLs, Paystack callback, email logo) |
| `MONGO_URI` | yes | MongoDB Atlas or local connection string |
| `JWT_SECRET`, `JWT_REFRESH_SECRET` | yes (prod) | Access token (15m) and refresh token (30d) signing keys |
| `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL_DAYS` | no | Token lifetimes |
| `PRO_PRICE_NGN` | no (2500) | Pro monthly price in Naira |
| `PAYSTACK_SECRET_KEY` | optional | Paystack initialize/verify/webhook; blank → friendly 503 + WhatsApp support guidance |
| `SUPPORT_WHATSAPP` | optional | WhatsApp support number (digits, e.g. `2348012345678`) |
| `TERMII_API_KEY`, `TERMII_SENDER_ID` | optional | SMS OTP delivery; blank → console fallback + `devOtp` in non-production |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | optional | Email sharing via Nodemailer; blank → console fallback in dev, `503 EMAIL_NOT_CONFIGURED` in production |
| `CLOUDINARY_URL` | recommended | `cloudinary://<key>:<secret>@<cloud>` — uploaded logos & stamps/signatures are stored on Cloudinary; blank → local dev/test fallback |
| `CLOUDINARY_FOLDER` | no (`receipts-v1`) | Base folder; assets live at `<folder>/business/<businessId>/<logo|stamp>` (WebP, overwritten on re-upload, destroyed on remove/account deletion) |
| `UPLOAD_DIR` | no (`backend/uploads`) | Local fallback media folder when Cloudinary is not configured (served at `/uploads`) |
| `FRONTEND_DIST` | no (auto-detect) | Override built SPA location |

## Structure

```text
backend/
├── app.js            # Express app: /api/v1, webhook raw body, /v/:slug OG meta, /uploads, /assets, robots.txt, SPA fallback
├── server.js         # DB connect, daily cron (08:00 WAT), listen, graceful shutdown
├── config/db.js
├── models/           # User, BusinessProfile, Invoice, Counter, RefreshToken, WebhookEvent
├── middleware/       # auth, planLimit, validate (Zod), rateLimit, error
├── routes/           # auth, users, business, invoice, public, payments
├── services/         # invoice, plan, payment (Paystack), share (messages + email template)
├── utils/            # money (integer minor units), words, phone, dates (WAT), counter, otp, sms (Termii), emailService, ogMeta, tokens, reminderJob
├── scripts/          # seed, make-pro, lookup
├── assets/           # logo.jpg / logo.png / logo-icon.png (brand; og-default.png generated at boot)
└── tests/            # utils.test.js (unit) + api.test.js (integration)
```

## Key API groups (`/api/v1`)

- **Auth:** register, verify-otp, resend-otp, login, otp/request, otp/login, forgot-password, verify-reset-otp, reset-password, refresh (rotating tokens), logout, me
- **Users:** PATCH me (changing email resets `emailVerified`), email verify request/verify (6-digit code via email, purpose `verify-email`; adds `emailVerified` to `safeUser`), password, change-phone request/verify, export (includes `receivedReceipts`), delete account (cascade + removes the user from other sellers' `savedByUserIds`)
- **Buyer wallet (`My receipts`)** (`/api/v1/buyer/*`, requireAuth): `GET /summary`, `GET /receipts` (20/page, `q`, `status`, `sort`), `GET /receipts/:id`, `POST /receipts/:id/pdf` (pdfLimiter), `GET /lookup?slug=`, `POST /save { slug }`, `DELETE /saved/:id`. Matches finalized, non-deleted invoices issued by *other* accounts where `customer.phone == user.phone` (E.164) OR (`user.emailVerified` AND `customer.email == user.email`) OR `savedByUserIds` contains the user; own invoices are excluded. `Invoice.savedByUserIds` + indexes on `customer.phone`/`customer.email`/`savedByUserIds`; `npm run backfill:buyer` normalizes legacy contacts + creates indexes.
- **Business:** get/upsert profile (includes resolved `signatureConfig` digital-signature settings and normalized `locations[]`; staff get the read-only business profile filtered to their assigned locations), media upload (sharp re-encode, EXIF strip, ≤500KB; **custom logo + custom stamp/signature need Starter and above, or an active Pro trial** — `403 PRO_FEATURE` with `meta.feature: 'logo' | 'stamp'`, `meta.requiredPlan: 'starter'` on Free), delete media. All writes + payout-account routes are owner-only (`403 STAFF_FORBIDDEN` for staff).
- **Team & locations** (`/api/v1/team/*`, owner only): `GET /` overview (`enabled, isTrial, limits { staff: 5, locations: 3 }, usage, locations, staff`); `POST/PUT/DELETE /locations[/:id]`; `POST /staff` (fullName, email, phone?, locationIds, temporary password — creates a receptionist login with `mustChangePassword: true`), `PATCH /staff/:id` (name/phone/locations/status active|disabled), `POST /staff/:id/reset-password`, `DELETE /staff/:id` (frees the seat; receipts keep the issuer snapshot). Team access is enabled on the **Business plan and during the active 14-day Pro trial** (`403 TEAM_FEATURE_REQUIRED` otherwise); limits `403 TEAM_LIMIT_REACHED`; removing a location that is a staff member's only location `409 LOCATION_IN_USE`.
- **Staff accounts:** separate `User` rows (`accountType: 'staff'`, `staffBusinessId`, `staffRole: 'receptionist'`, `staffLocationIds`, `staffStatus`, `mustChangePassword`). They sign in with **email + password** only (`STAFF_EMAIL_LOGIN_ONLY` for OTP/phone flows), inherit the owner's entitlements live (trial → Business → lapse), and are blocked with `TEAM_INACTIVE` / `STAFF_DISABLED` when team access ends or the owner disables them. Until the temporary password is changed every staff endpoint except `/auth/me` and `/users/me/password` returns `403 PASSWORD_CHANGE_REQUIRED`. Staff can list/get/create receipts & drafts, record payments, share/email/PDF and mark reminders — scoped to their assigned locations (`businessId + locationId ∈ staffLocationIds`, everything else 404/403). Owner-only: edit/delete/restore receipts, reverse payments, revoke/regenerate links, stats, CSV export, business settings, payout account, buyer wallet, billing and account export/delete.
- **Invoices:** list (supports `locationId` and `issuedBy=<userId|me>` filters; staff lists are location-scoped), stats (owner only), **suggestions** (`GET /invoices/suggestions?q=` — typo-tolerant “Did you mean …?” matches over the customer names & invoice numbers; scoped to the actor’s access), drafts, create/finalize (idempotent; freezes the automatic digital signature into `businessSnapshot.signature` with `DS-XXXXXXXX` ref plus `locationId`, `locationName`, `issuedBy { userId, fullName, role }` and `businessSnapshot.location`), get, update, soft delete/restore, payments (+ reverse), mark-reminded, revoke-link, regenerate-link, email. `POST /invoices` accepts `locationId` (required for staff; optional for owners). Staff-issued invoices still carry `userId = owner`, so owner reports/reminders/quota/online payments treat them as normal business receipts. CSV export appends `Location`, `Issued By`, `Issued By Role` columns.
- **Public:** pricing, `GET /public/invoices/:slug` (strict allowlist incl. owner `business.signature` + optional `invoice.customerSignature`), `POST /public/invoices/:slug/claim-payment`, `POST /public/invoices/:slug/signature` (optional customer signature saved to the receipt, `CS-XXXXXXXX` ref)
- **Payments:** upgrade (Paystack initialize), verify/:reference, dev-upgrade (non-production), webhook (HMAC-SHA512 + dedupe)

## SEO & AI search endpoints (non-API)

- `GET /robots.txt` — dynamic (`utils/seo.js`): allows public pages, blocks `/api/`, `/admin`, `/dashboard`, `/invoices`, `/settings`, `/upgrade`, `/auth`, `/print`; explicit Allow groups for AI search/citation crawlers; `Sitemap:` + `Host:` lines. Public `/v/` links are intentionally **not** disallowed (they carry `noindex, nofollow` meta + `X-Robots-Tag` so crawlers honour the directive).
- `GET /sitemap.xml` — XML (`application/xml`): `/`, `/pricing`, `/guides`, `/about`, `/help`, `/privacy`, `/terms` + every prerendered guide under `dist/guides/*/index.html`, image entries for the landing screenshots/OG image and each guide's OG card.
- `GET /llms.txt` and `GET /llms-full.txt` — LLM-friendly Markdown site summary (key facts, Naira pricing from `services/entitlements.js`, page index, guide links; `llms-full` appends full guide text extracted from prerendered HTML).
- `GET /og/invoice/:slug.png` — generated 1200×630 PNG social card per receipt (`utils/ogCard.js`: business logo or monogram, business name, doc type/number, amount, status, `View, download & pay online`, Receipts.online wordmark + “Powered by Async Solutions”; safe margins for WhatsApp previews; ~60–90 KB). Cards are versioned (`?v=<invoiceOgVersion>` in `/v/:slug` metadata) so WhatsApp/social caches refresh when status/amounts/branding change; cached in memory + `uploads/og-cache/<slug>-<version>.png` (old versions cleaned), `Cache-Control: public, max-age=300, stale-while-revalidate=600`; 404 for unknown/revoked slugs.
- **Social meta (`utils/ogMeta.js`):** `/v/:slug` injects `og:title/description/url/type/site_name/locale`, `og:image` + `og:image:secure_url` + `width/height/type/alt`, `twitter:card=summary_large_image` + `twitter:title/description/image/image:alt`, status-aware description (`Paid ✓ …`, `Balance due …`, `Unpaid …`), canonical link, optional `twitter:site`/`twitter:creator` (`TWITTER_SITE`, `TWITTER_CREATOR` env) and `fb:app_id` (`FB_APP_ID` env) when configured; plus the `<noscript>` receipt summary. `X-Robots-Tag: noindex, nofollow` keeps private receipts out of search while unfurlers still read the preview.
- `GET /<INDEXNOW_KEY>.txt` — IndexNow key verification file when `INDEXNOW_KEY` (8–128 chars, letters/digits/hyphen) is set; `npm run seo:indexnow` (`scripts/indexnow.js`) submits all public URLs to `api.indexnow.org` (Bing/Copilot, Yandex, Naver, Seznam).
- **SSG-aware static delivery** — `express.static(distDir, { index: false, redirect: false })`; prerendered public pages (`dist/<route>/index.html`) are served as real HTML with `GOOGLE_SITE_VERIFICATION` / `BING_SITE_VERIFICATION` meta tags injected when those env vars are set; known app routes (`/auth`, `/upgrade`, `/dashboard`, `/staff`, `/change-password`, `/settings/*` incl. `/settings/team`, `/invoices/new`, `/invoices/:id/edit`, `/print/invoice`) get `index.csr.html` with `X-Robots-Tag: noindex, nofollow` and a rewritten noindex robots meta (canonical removed); unknown paths return **HTTP 404** with the CSR shell.
- **`/v/:slug` receipts:** dynamic OG/Twitter meta + canonical (`injectOgIntoHtml`), `X-Robots-Tag: noindex, nofollow`, `<noscript>` receipt summary (business, doc number, status, total, up to 25 line items, link) for non-JS crawlers/AI assistants.
- **Env:** `GOOGLE_SITE_VERIFICATION`, `BING_SITE_VERIFICATION`, `INDEXNOW_KEY` (documented in `.env.example`). No Search Console/Bing accounts exist yet.
- **Tests:** `tests/api.test.js` covers robots/sitemap/llms/OG card/noindex headers/404s/prerendered HTML; `tests/utils.test.js` covers OG meta/card fields.

## Stability & hardening (security · reliability · efficiency · scalability · maintainability)

- **Structured errors everywhere:** every error response is `{ error: { code, message, fix, requestId, fields?, meta? } }`. Raw 500s never leak stacks; query timeouts return `503` with top-level `status: 'slow'` and `code: 'QUERY_TIMEOUT'`. `x-request-id` is echoed on every response and logged.
- **Rate limits (configurable, env-driven):** login/OTP-verify `30/hr/IP`, OTP requests 30/15min, invoice finalize `10/hr/user` (the "listing" limit; plan monthly quota still applies), money actions (record/reverse payment, payout account, checkout/upgrade start) `5/hr/user`, plus existing general/auth/public/email/PDF limits. `429` responses include `Retry-After` header, `retry_after` (seconds) and `fix`.
- **Idempotency-Key:** optional header on important writes (invoice finalize, payment record/reverse, payout account PUT, checkout/upgrade start, buyer pay). Keys are scoped to the user/IP, fingerprinted against the body, replayed with `Idempotent-Replayed: true` for 24h (Mongo TTL), return `409 IDEMPOTENCY_CONFLICT` on body mismatch and `409 IDEMPOTENCY_IN_PROGRESS` while in flight. Existing body `clientRequestId` / `draftKey` idempotency still works.
- **Race-safe money mutations:** invoice edits/payments/online credits/reversals use compare-and-swap on `__v` (optimistic locking) with retries, so concurrent partial payments never lose an update, duplicate `clientRequestId` payments collapse to one, and two full payments cannot both succeed. Invoice finalize holds a short per-user mutex (`User.finalizeLockAt`) so quota checks cannot be raced. Refresh-token rotation uses an atomic claim.
- **Webhook inbox + hourly reconcile:** Paystack webhook events are stored with `status` (`processing → processed | failed`), `attempts`, `lastError` and payload. Failed events are retried by an hourly cron (`utils/reconcileJob.js`, :20 every hour) that also settles stale pending `PlanOrder`s via Paystack verify and sweeps the last 2h of successful Paystack transactions to credit missed invoice payments. Admin visibility: `GET /api/v1/admin/webhooks`, `GET /api/v1/admin/jobs`, `GET /api/v1/admin/audit/money`.
- **Online payment fees:** tier fees live in `services/entitlements.js` (Free 1.25%, Starter 1%, Pro 0.75%, Business 0.55%). Every checkout sends an explicit `transaction_charge` from the owner's current plan so fee changes apply immediately; `npm run paystack:sync-fees -- --dry-run` previews syncing existing Paystack subaccounts' `percentage_charge` to the current fee table (run without `--dry-run` to apply).
- **Audit trail + soft delete:** append-only `AuditLog` (`models/AuditLog.js`) records every money/ownership action — who, when, how much, before/after balances (`payment.record`, `payment.reverse`, `payment.online_credit`, `payment.online_reversal`, `invoice.finalize`, `invoice.update`, `invoice.soft_delete`, `invoice.restore`, `payout_account.connect/update/disconnect`, `team.location.create/update/delete`, `team.staff.create/update/reset_password/remove`, `plan.order_applied`, `account.delete`). Staff actions record the staff actor + `ownerUserId` of the business owner. Account deletion is now a **soft delete + anonymization** (login blocked, public links 404, PII/media cleared) while invoices, plan orders and audit rows are retained for counterparties/legal evidence.
- **Efficiency:** global `maxTimeMS` (default 2000ms, `QUERY_TIMEOUT_MS`) on all read queries & aggregations; slow public reads (`/public/pricing`, `/public/invoices/:slug`) fall back to a short-lived cached payload marked `status: 'slow', cached: true`. Additive cursor pagination (`?cursor=` + `hasMore` + `nextCursor`) on invoice and buyer receipt lists (existing `page/limit/total` kept). Empty lists always include `meta: { reason, next_action }`; zero-result searches are logged to `SearchMiss` and return typo-tolerant suggestions (`meta.search.suggestions`). `Cache-Control`/ETag on list and public endpoints.
- **Scalability:** added compound indexes for cursor pagination and the reminder scanner; circuit breakers (`utils/circuitBreaker.js`) around Paystack, SMS and SMTP fail fast after 3 consecutive provider outages (60s cooldown; business 4xx errors don't count) and stale bank-list cache is served if Paystack is down; `/health` (and `/api/v1/health`) pings MongoDB, returns 200/503 and exposes breaker state. Durable Mongo-backed outbox (`models/Job.js`, `services/job.service.js`) queues owner notification emails with exponential backoff (worker polls every 5s in `server.js`).
- **Validation hardening:** business media URLs must be our own `/uploads/…` or `https://res.cloudinary.com/…`; OTP compare is timing-safe; login compares against a dummy bcrypt hash when the account does not exist; `/payments/upgrade` body validated with Zod.

## Locked behaviours

- Money is stored as integers in minor units (`*Minor`); the server recomputes totals (line total, fixed discount, exclusive VAT 7.5%, half-up rounding).
- Finalizing freezes `businessSnapshot` on the invoice (profile/template/currency edits never rewrite issued receipts).
- Atomic per-business counters (`INV-0001`, `RCT-0001`); invoice→receipt conversion keeps the invoice number + public slug and adds `receiptNumber`; payment reversal reverts to invoice when a balance remains.
- Free plan: 10 finalized invoices per Africa/Lagos calendar month (`402 PLAN_LIMIT_REACHED` with meta); drafts/conversions don’t count; deleting doesn’t refund quota. Pricing features: Free = share by WhatsApp, email or link; Starter starts with “All free tier features” and includes SMS sharing plus “Your custom logo, stamp or signature image”; Pro adds unlimited invoices, footer removal, more reminder SMS, premium designs and priority support; Business adds CSV export, all 10 designs, and Team & locations (up to 5 receptionist logins and 3 locations). Team & locations is also unlocked during the active 14-day Pro trial. A Starter+ user (or anyone on the 14-day Pro trial) can upload, save and use **both** a custom logo and a custom stamp/signature on the same receipt (both frozen in `businessSnapshot` and returned by the public projection); existing uploads survive a downgrade unchanged, but new uploads/PUT URLs are rejected on Free.
- **Team & locations (Business + trial):** locations live on `BusinessProfile.locations[]` (name, address, phone; max 3). Staff logins are `User` rows linked to the owner's business; seats count active + disabled accounts (max 5) and removing a staff login frees the seat. Each receipt freezes its branch details in `businessSnapshot.location` (shown to customers as branch name/address/phone, falling back to the business profile) and its issuer in top-level `issuedBy` (internal only — never in the public projection). Owner dashboard/CSV can filter by `locationId` and `issuedBy`; existing receipts keep their frozen location/issuer after a location is renamed/removed or a staff login is deleted. If the Business plan lapses (and trial is inactive), staff logins are suspended (`TEAM_INACTIVE`) and resume when Business is active again; staff records and receipts stay safe.
- Public projection never exposes customer phone/email, saved customers/items, payments, staff/issuer attribution or internal ids. Revoked/deleted links → `410 LINK_UNAVAILABLE`. `/v/:slug` injects OG/Twitter/`noindex` meta; default OG card is built from `assets/logo.png` with “Powered by Async Solutions”.
- **Branding sync:** uploading/replacing/removing logo or stamp (or PUTting different URLs) also updates `businessSnapshot.logoUrl`/`stampOrSignatureUrl` on the business's finalized invoices; saving new `signatureConfig` refreshes `businessSnapshot.signature` on existing invoices (keeps each invoice's signedAt). Replaced media at a different storage key is deleted via `cleanupReplacedMedia()`, and `runDailyMaintenance()` calls `purgeOrphanedMedia()` (Cloudinary assets >1h old and local files >24h old not referenced by any business).
- **Static caching:** hashed Angular bundles are served `Cache-Control: public, max-age=31536000, immutable`; `index.html` is `no-cache`; dynamic OG `/v/:slug` HTML is `no-store`. Cloudinary uploads/deletes retry once on transient network failures.
- **Media storage:** `utils/storage.js` uploads sharp-processed WebP logo/stamp images to Cloudinary (`CLOUDINARY_URL`, folder `CLOUDINARY_FOLDER/business/<businessId>/<kind>`) returning `secure_url`; re-upload overwrites + invalidates, removal/account deletion destroys the asset (Cloudinary Admin API verified empty after deletion). Falls back to local `/uploads/<uuid>.webp` when `CLOUDINARY_URL` is blank (tests force blank). Helmet CSP allows `https://res.cloudinary.com` in both `img-src` and `connect-src` (the Angular service worker re-fetches `<img>` requests via `fetch()`, governed by `connect-src`; otherwise it falls back to `default-src 'self'` and blocks the images).
- **Email & Paystack env aliases:** Paystack secret resolves from `PAYSTACK_SECRET_KEY` or `PAYSTACKTOKEN`; Nodemailer resolves `SMTP_*` or `EMAIL_*` (`EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_FROM`; 465 ⇒ TLS). If SMTP delivery fails, `POST /invoices/:id/email` returns `502 EMAIL_SEND_FAILED` with WhatsApp/Copy-link guidance. Reserved env groups (SMS BulkSMSNigeria HTTP gateway, DeepSeek “Ora” AI assistant + `ORA_DAILY_LIMIT` + `DORMANT_NUDGE_DAYS`, VAPID web push, `APP_BASE_URL`, `SUPPORT_OWNER_EMAILS`) are documented in `.env.example` for upcoming features.
- **Digital signatures (all tiers):** `BusinessProfile.signatureConfig` holds editable signature details (defaults resolved at read time from the owner's filled-in full name, account email and primary business phone via `utils/signature.js`). At finalize the signature is frozen into `businessSnapshot.signature` (`enabled`, `displayName`, `title`, email/phone stored blank when hidden, `style`, `imagePlacement`, `signedAt`, `DS-XXXXXXXX` ref) so Manager's Sign is never empty on Free or Pro, UNPAID or PAID. Starter and above can upload a custom stamp/signature image (and choose `imagePlacement: 'above' | 'instead'` relative to the typed signature). Customer signatures are optional: local-only by default, persisted only via `POST /public/invoices/:slug/signature` (`Save to this receipt`).
- Security: bcrypt (cost 12), hashed OTPs with attempts/cooldown, Zod validation, uniform error envelope, helmet/cors/compression/mongo-sanitize/rate limits, idempotency via `draftKey`/`clientRequestId`, email HTML escaping.
