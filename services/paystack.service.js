/**
 * Thin Paystack REST client used by plan upgrades and online invoice payments.
 * - Secret key: PAYSTACK_SECRET_KEY or legacy PAYSTACKTOKEN.
 * - PAYSTACK_BASE_URL overrides https://api.paystack.co (tests / sandbox proxies).
 * - Never logs the secret key or full request bodies.
 */
const crypto = require('crypto');
const { AppError } = require('../utils/AppError');
const { CircuitOpenError, paystackBreaker } = require('../utils/circuitBreaker');

class PaystackError extends Error {
  constructor(message, { httpStatus = 502, providerCode = '' } = {}) {
    super(message);
    this.name = 'PaystackError';
    this.httpStatus = httpStatus;
    this.providerCode = providerCode;
  }
}

function paystackKey() {
  return (process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACKTOKEN || '').trim();
}

function paystackConfigured() {
  return !!paystackKey();
}

function paystackBaseUrl() {
  return (process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co').trim().replace(/\/$/, '');
}

function providerDownError() {
  const snap = paystackBreaker.snapshot();
  const retryAfter = snap.nextAttemptAt
    ? Math.max(1, Math.ceil((new Date(snap.nextAttemptAt).getTime() - Date.now()) / 1000))
    : 60;
  return new AppError(503, 'PAYMENT_PROVIDER_DOWN', 'The payment provider is temporarily unavailable. Please try again shortly.', {
    fix: 'Try again in a minute, or use the bank transfer details on this invoice.',
    meta: { provider: 'paystack', retry_after: retryAfter },
  });
}

async function paystackRequest(method, pathname, { body, timeoutMs = 20000 } = {}) {
  const key = paystackKey();
  if (!key) {
    throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', "Online payments aren't set up yet. Please contact support on WhatsApp.");
  }
  const safePath = String(pathname).split('?')[0];
  try {
    return await paystackBreaker.exec(
      async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const started = Date.now();
        let res;
        try {
          res = await fetch(`${paystackBaseUrl()}${pathname}`, {
            method,
            headers: {
              Authorization: `Bearer ${key}`,
              ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
              Accept: 'application/json',
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: controller.signal,
          });
        } catch (err) {
          const aborted = err && (err.name === 'AbortError' || /aborted/i.test(String(err.message || '')));
          console.error(`[paystack] ${method} ${safePath} ${aborted ? 'timed out' : 'network error'}: ${err.message}`);
          throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not reach the payment provider. Please try again.');
        } finally {
          clearTimeout(timer);
        }

        let json = null;
        try {
          json = await res.json();
        } catch {
          json = null;
        }
        if (!res.ok || !json || json.status === false) {
          const message =
            (json && (json.message || (json.error && json.error.message))) || `Paystack responded with HTTP ${res.status}`;
          console.error(`[paystack] ${method} ${safePath} failed (${res.status}, ${Date.now() - started}ms): ${message}`);
          throw new PaystackError(message, { httpStatus: res.status, providerCode: (json && json.code) || '' });
        }
        return json;
      },
      {
        // Count only provider outages (network errors, auth failures, rate limits, 5xx).
        // Business rejections (400/404/422 invalid account etc.) mean Paystack is healthy.
        shouldCount: (err) =>
          !(err instanceof PaystackError) ||
          err.httpStatus === 401 ||
          err.httpStatus === 403 ||
          err.httpStatus === 429 ||
          err.httpStatus >= 500,
      }
    );
  } catch (err) {
    if (err instanceof CircuitOpenError) {
      console.warn(`[paystack] circuit breaker open — failing fast (${method} ${safePath})`);
      throw providerDownError();
    }
    throw err;
  }
}

/** Initialize a checkout. Returns Paystack's data object ({ authorization_url, reference, access_code }). */
async function initializeTransaction(payload) {
  const json = await paystackRequest('POST', '/transaction/initialize', { body: payload });
  return json.data || {};
}

/** Verify a transaction server-side. Returns Paystack's data object (status, amount, currency, metadata, ...). */
async function verifyTransaction(reference) {
  const json = await paystackRequest('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
  return json.data || {};
}

let banksCache = null;
let banksCacheAt = 0;
const BANKS_TTL_MS = 24 * 3600 * 1000;

/**
 * Nigerian banks for payout setup (cached in memory for 24h; stale cache is served if Paystack
 * is temporarily down instead of failing the payout form). Returns [{ name, code }] sorted by name.
 */
async function listBanks({ force = false } = {}) {
  if (!force && banksCache && Date.now() - banksCacheAt < BANKS_TTL_MS) return banksCache;
  let json;
  try {
    json = await paystackRequest('GET', '/bank?country=nigeria&currency=NGN&perPage=100');
  } catch (err) {
    if (banksCache && banksCache.length) {
      console.warn(`[paystack] bank list unavailable (${err.message}) — serving last cached list`);
      return banksCache;
    }
    throw err;
  }
  const rows = Array.isArray(json.data) ? json.data : [];
  const seen = new Set();
  const banks = [];
  for (const b of rows) {
    if (!b || !b.code || !b.name) continue;
    if (b.active === false || b.is_deleted === true) continue;
    if (seen.has(String(b.code))) continue;
    seen.add(String(b.code));
    banks.push({ name: String(b.name), code: String(b.code) });
  }
  banks.sort((a, b) => a.name.localeCompare(b.name));
  banksCache = banks;
  banksCacheAt = Date.now();
  return banks;
}

function clearBanksCache() {
  banksCache = null;
  banksCacheAt = 0;
}

/**
 * List recent transactions (used by the hourly reconciliation sweep to catch payments whose
 * webhook never arrived). `from`/`to` are Dates.
 */
async function listTransactions({ from, to, perPage = 100, page = 1 } = {}) {
  const qs = new URLSearchParams();
  if (from) qs.set('from', new Date(from).toISOString());
  if (to) qs.set('to', new Date(to).toISOString());
  qs.set('perPage', String(perPage));
  qs.set('page', String(page));
  qs.set('status', 'success');
  const json = await paystackRequest('GET', `/transaction?${qs.toString()}`);
  return Array.isArray(json.data) ? json.data : [];
}

/** Resolve a NUBAN account name. Returns { account_name, account_number }. */
async function resolveAccount(accountNumber, bankCode) {
  const json = await paystackRequest(
    'GET',
    `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`
  );
  return json.data || {};
}

/**
 * Create a Paystack subaccount for a merchant.
 * `percentageCharge` is the percentage the MAIN account (Receipts.online) keeps by default.
 */
async function createSubaccount({ businessName, bankCode, accountNumber, percentageCharge, email, phone }) {
  const payload = {
    business_name: String(businessName || '').slice(0, 160),
    bank_code: bankCode,
    // Older Paystack API docs/implementations use `settlement_bank`; sending both keeps compatibility.
    settlement_bank: bankCode,
    account_number: accountNumber,
    percentage_charge: Number(percentageCharge),
  };
  if (email) payload.primary_contact_email = email;
  if (phone) payload.primary_contact_phone = phone;
  const json = await paystackRequest('POST', '/subaccount', { body: payload });
  return json.data || {};
}

async function updateSubaccount(subaccountCode, payload) {
  const json = await paystackRequest('PUT', `/subaccount/${encodeURIComponent(subaccountCode)}`, { body: payload });
  return json.data || {};
}

/** Verify the legacy X-Paystack-Signature header (HMAC-SHA512 over the raw body, keyed by the secret key). */
function verifyWebhookSignature(rawBody, signature) {
  if (!paystackConfigured() || !signature || !rawBody) return false;
  const expected = crypto.createHmac('sha512', paystackKey()).update(rawBody).digest('hex');
  const a = Buffer.from(String(signature));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Webhook signing secrets (`whsec_…`) from env; comma-separated allows secret rotation overlap. */
function webhookSigningSecrets() {
  return String(process.env.PAYSTACK_WEBHOOK_SECRET || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Verify the current `Paystack-Signature` header:
 *   Paystack-Signature: t=<unix seconds>,v1=<key id>:<hex HMAC-SHA512>,v1=...
 * HMAC input is `<t>.<raw body>`, keyed by the full `whsec_…` signing secret. Returns the
 * matching key id, or null when invalid/expired. Supports multiple v1 entries during rotation.
 */
function verifyPaystackSignatureHeader(rawBody, header, secrets, nowSec = Math.floor(Date.now() / 1000)) {
  if (!Buffer.isBuffer(rawBody) || typeof header !== 'string' || !header || !Array.isArray(secrets) || !secrets.length) return null;
  let t = null;
  const entries = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === 't') {
      if (t !== null || !/^[0-9]+$/.test(value)) return null;
      t = Number(value);
    } else if (key === 'v1') {
      const j = value.indexOf(':');
      if (j !== -1) entries.push({ kid: value.slice(0, j), hex: value.slice(j + 1) });
    }
  }
  if (t === null || !entries.length) return null;
  if (!Number.isFinite(t) || Math.abs(nowSec - t) > 300) return null;
  for (const secret of secrets) {
    const expected = crypto.createHmac('sha512', secret).update(`${t}.`).update(rawBody).digest();
    for (const { kid, hex } of entries) {
      if (!/^[0-9a-f]{128}$/.test(hex)) continue;
      const given = Buffer.from(hex, 'hex');
      if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return kid;
    }
  }
  return null;
}

/**
 * Verify an incoming Paystack webhook request using its headers:
 *  - If `Paystack-Signature` is present, it is authoritative and verified with PAYSTACK_WEBHOOK_SECRET
 *    (the new signing-secret scheme). If no signing secret is configured, the request is rejected.
 *  - Otherwise fall back to the legacy `X-Paystack-Signature` header (secret key) for integrations
 *    that have not generated a signing secret yet.
 */
function verifyWebhookRequest(rawBody, headers = {}, nowSec = Math.floor(Date.now() / 1000)) {
  if (!rawBody || !Buffer.isBuffer(rawBody)) return false;
  const lower = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    lower[String(k).toLowerCase()] = Array.isArray(v) ? v[0] : v;
  }
  const newHeader = lower['paystack-signature'];
  if (newHeader) {
    return verifyPaystackSignatureHeader(rawBody, String(newHeader), webhookSigningSecrets(), nowSec) !== null;
  }
  const legacyHeader = lower['x-paystack-signature'];
  if (legacyHeader) return verifyWebhookSignature(rawBody, String(legacyHeader));
  return false;
}

module.exports = {
  PaystackError,
  paystackKey,
  paystackConfigured,
  paystackBaseUrl,
  paystackRequest,
  initializeTransaction,
  verifyTransaction,
  listTransactions,
  listBanks,
  clearBanksCache,
  resolveAccount,
  createSubaccount,
  updateSubaccount,
  verifyWebhookSignature,
  verifyPaystackSignatureHeader,
  verifyWebhookRequest,
};
