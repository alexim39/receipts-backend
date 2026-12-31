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
- **Business:** get/upsert profile (includes resolved `signatureConfig` digital-signature settings), media upload (sharp re-encode, EXIF strip, ≤500KB; **custom logo + custom stamp/signature need Starter and above, or an active Pro trial** — `403 PRO_FEATURE` with `meta.feature: 'logo' | 'stamp'`, `meta.requiredPlan: 'starter'` on Free), delete media
- **Invoices:** list, stats, **suggestions** (`GET /invoices/suggestions?q=` — typo-tolerant “Did you mean …?” matches over the user’s customer names & invoice numbers; scoped per user), drafts, create/finalize (idempotent; freezes the automatic digital signature into `businessSnapshot.signature` with `DS-XXXXXXXX` ref), get, update, soft delete/restore, payments (+ reverse), mark-reminded, revoke-link, regenerate-link, email
- **Public:** pricing, `GET /public/invoices/:slug` (strict allowlist incl. owner `business.signature` + optional `invoice.customerSignature`), `POST /public/invoices/:slug/claim-payment`, `POST /public/invoices/:slug/signature` (optional customer signature saved to the receipt, `CS-XXXXXXXX` ref)
- **Payments:** upgrade (Paystack initialize), verify/:reference, dev-upgrade (non-production), webhook (HMAC-SHA512 + dedupe)

## SEO & AI search endpoints (non-API)

- `GET /robots.txt` — dynamic (`utils/seo.js`): allows public pages, blocks `/api/`, `/admin`, `/dashboard`, `/invoices`, `/settings`, `/upgrade`, `/auth`, `/print`; explicit Allow groups for AI search/citation crawlers; `Sitemap:` + `Host:` lines. Public `/v/` links are intentionally **not** disallowed (they carry `noindex, nofollow` meta + `X-Robots-Tag` so crawlers honour the directive).
- `GET /sitemap.xml` — XML (`application/xml`): `/`, `/pricing`, `/guides`, `/about`, `/help`, `/privacy`, `/terms` + every prerendered guide under `dist/guides/*/index.html`, image entries for the landing screenshots/OG image and each guide's OG card.
- `GET /llms.txt` and `GET /llms-full.txt` — LLM-friendly Markdown site summary (key facts, Naira pricing from `services/entitlements.js`, page index, guide links; `llms-full` appends full guide text extracted from prerendered HTML).
- `GET /og/invoice/:slug.png` — generated 1200×630 PNG social card per receipt (`utils/ogCard.js`: business logo or monogram, business name, doc type/number, amount, status, `View, download & pay online`, Receipts.online wordmark + “Powered by Async Solutions”; safe margins for WhatsApp previews; ~60–90 KB). Cards are versioned (`?v=<invoiceOgVersion>` in `/v/:slug` metadata) so WhatsApp/social caches refresh when status/amounts/branding change; cached in memory + `uploads/og-cache/<slug>-<version>.png` (old versions cleaned), `Cache-Control: public, max-age=300, stale-while-revalidate=600`; 404 for unknown/revoked slugs.
- **Social meta (`utils/ogMeta.js`):** `/v/:slug` injects `og:title/description/url/type/site_name/locale`, `og:image` + `og:image:secure_url` + `width/height/type/alt`, `twitter:card=summary_large_image` + `twitter:title/description/image/image:alt`, status-aware description (`Paid ✓ …`, `Balance due …`, `Unpaid …`), canonical link, optional `twitter:site`/`twitter:creator` (`TWITTER_SITE`, `TWITTER_CREATOR` env) and `fb:app_id` (`FB_APP_ID` env) when configured; plus the `<noscript>` receipt summary. `X-Robots-Tag: noindex, nofollow` keeps private receipts out of search while unfurlers still read the preview.
- `GET /<INDEXNOW_KEY>.txt` — IndexNow key verification file when `INDEXNOW_KEY` (8–128 chars, letters/digits/hyphen) is set; `npm run seo:indexnow` (`scripts/indexnow.js`) submits all public URLs to `api.indexnow.org` (Bing/Copilot, Yandex, Naver, Seznam).
- **SSG-aware static delivery** — `express.static(distDir, { index: false, redirect: false })`; prerendered public pages (`dist/<route>/index.html`) are served as real HTML with `GOOGLE_SITE_VERIFICATION` / `BING_SITE_VERIFICATION` meta tags injected when those env vars are set; known app routes (`/auth`, `/upgrade`, `/dashboard`, `/settings/*`, `/invoices/new`, `/invoices/:id/edit`, `/print/invoice`) get `index.csr.html` with `X-Robots-Tag: noindex, nofollow` and a rewritten noindex robots meta (canonical removed); unknown paths return **HTTP 404** with the CSR shell.
- **`/v/:slug` receipts:** dynamic OG/Twitter meta + canonical (`injectOgIntoHtml`), `X-Robots-Tag: noindex, nofollow`, `<noscript>` receipt summary (business, doc number, status, total, up to 25 line items, link) for non-JS crawlers/AI assistants.
- **Env:** `GOOGLE_SITE_VERIFICATION`, `BING_SITE_VERIFICATION`, `INDEXNOW_KEY` (documented in `.env.example`). No Search Console/Bing accounts exist yet.
- **Tests:** `tests/api.test.js` covers robots/sitemap/llms/OG card/noindex headers/404s/prerendered HTML; `tests/utils.test.js` covers OG meta/card fields.

## Locked behaviours

- Money is stored as integers in minor units (`*Minor`); the server recomputes totals (line total, fixed discount, exclusive VAT 7.5%, half-up rounding).
- Finalizing freezes `businessSnapshot` on the invoice (profile/template/currency edits never rewrite issued receipts).
- Atomic per-business counters (`INV-0001`, `RCT-0001`); invoice→receipt conversion keeps the invoice number + public slug and adds `receiptNumber`; payment reversal reverts to invoice when a balance remains.
- Free plan: 10 finalized invoices per Africa/Lagos calendar month (`402 PLAN_LIMIT_REACHED` with meta); drafts/conversions don’t count; deleting doesn’t refund quota. Pricing features: Free = share by WhatsApp, email or link; Starter starts with “All free tier features” and includes SMS sharing plus “Your custom logo, stamp or signature image”; Pro adds unlimited invoices, footer removal, more reminder SMS and priority support; Business adds CSV export. A Starter+ user (or anyone on the 14-day Pro trial) can upload, save and use **both** a custom logo and a custom stamp/signature on the same receipt (both frozen in `businessSnapshot` and returned by the public projection); existing uploads survive a downgrade unchanged, but new uploads/PUT URLs are rejected on Free.
- Public projection never exposes customer phone/email, saved customers/items, payments or internal ids. Revoked/deleted links → `410 LINK_UNAVAILABLE`. `/v/:slug` injects OG/Twitter/`noindex` meta; default OG card is built from `assets/logo.png` with “Powered by Async Solutions”.
- **Branding sync:** uploading/replacing/removing logo or stamp (or PUTting different URLs) also updates `businessSnapshot.logoUrl`/`stampOrSignatureUrl` on the business's finalized invoices; saving new `signatureConfig` refreshes `businessSnapshot.signature` on existing invoices (keeps each invoice's signedAt). Replaced media at a different storage key is deleted via `cleanupReplacedMedia()`, and `runDailyMaintenance()` calls `purgeOrphanedMedia()` (Cloudinary assets >1h old and local files >24h old not referenced by any business).
- **Static caching:** hashed Angular bundles are served `Cache-Control: public, max-age=31536000, immutable`; `index.html` is `no-cache`; dynamic OG `/v/:slug` HTML is `no-store`. Cloudinary uploads/deletes retry once on transient network failures.
- **Media storage:** `utils/storage.js` uploads sharp-processed WebP logo/stamp images to Cloudinary (`CLOUDINARY_URL`, folder `CLOUDINARY_FOLDER/business/<businessId>/<kind>`) returning `secure_url`; re-upload overwrites + invalidates, removal/account deletion destroys the asset (Cloudinary Admin API verified empty after deletion). Falls back to local `/uploads/<uuid>.webp` when `CLOUDINARY_URL` is blank (tests force blank). Helmet CSP allows `https://res.cloudinary.com` in both `img-src` and `connect-src` (the Angular service worker re-fetches `<img>` requests via `fetch()`, governed by `connect-src`; otherwise it falls back to `default-src 'self'` and blocks the images).
- **Email & Paystack env aliases:** Paystack secret resolves from `PAYSTACK_SECRET_KEY` or `PAYSTACKTOKEN`; Nodemailer resolves `SMTP_*` or `EMAIL_*` (`EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_FROM`; 465 ⇒ TLS). If SMTP delivery fails, `POST /invoices/:id/email` returns `502 EMAIL_SEND_FAILED` with WhatsApp/Copy-link guidance. Reserved env groups (SMS BulkSMSNigeria HTTP gateway, DeepSeek “Ora” AI assistant + `ORA_DAILY_LIMIT` + `DORMANT_NUDGE_DAYS`, VAPID web push, `APP_BASE_URL`, `SUPPORT_OWNER_EMAILS`) are documented in `.env.example` for upcoming features.
- **Digital signatures (all tiers):** `BusinessProfile.signatureConfig` holds editable signature details (defaults resolved at read time from the owner's filled-in full name, account email and primary business phone via `utils/signature.js`). At finalize the signature is frozen into `businessSnapshot.signature` (`enabled`, `displayName`, `title`, email/phone stored blank when hidden, `style`, `imagePlacement`, `signedAt`, `DS-XXXXXXXX` ref) so Manager's Sign is never empty on Free or Pro, UNPAID or PAID. Starter and above can upload a custom stamp/signature image (and choose `imagePlacement: 'above' | 'instead'` relative to the typed signature). Customer signatures are optional: local-only by default, persisted only via `POST /public/invoices/:slug/signature` (`Save to this receipt`).
- Security: bcrypt (cost 12), hashed OTPs with attempts/cooldown, Zod validation, uniform error envelope, helmet/cors/compression/mongo-sanitize/rate limits, idempotency via `draftKey`/`clientRequestId`, email HTML escaping.
