/**
 * Thin Paystack REST client used by plan upgrades and online invoice payments.
 * - Secret key: PAYSTACK_SECRET_KEY or legacy PAYSTACKTOKEN.
 * - PAYSTACK_BASE_URL overrides https://api.paystack.co (tests / sandbox proxies).
 * - Never logs the secret key or full request bodies.
 */
const crypto = require('crypto');
const { AppError } = require('../utils/AppError');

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

async function paystackRequest(method, pathname, { body, timeoutMs = 20000 } = {}) {
  const key = paystackKey();
  if (!key) {
    throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', "Online payments aren't set up yet. Please contact support on WhatsApp.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  const safePath = String(pathname).split('?')[0];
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

/** Nigerian banks for payout setup (cached in memory for 24h). Returns [{ name, code }] sorted by name. */
async function listBanks({ force = false } = {}) {
  if (!force && banksCache && Date.now() - banksCacheAt < BANKS_TTL_MS) return banksCache;
  const json = await paystackRequest('GET', '/bank?country=nigeria&currency=NGN&perPage=100');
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

/** Verify an incoming Paystack webhook signature (HMAC-SHA512 over the raw body). */
function verifyWebhookSignature(rawBody, signature) {
  if (!paystackConfigured() || !signature || !rawBody) return false;
  const expected = crypto.createHmac('sha512', paystackKey()).update(rawBody).digest('hex');
  const a = Buffer.from(String(signature));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  PaystackError,
  paystackKey,
  paystackConfigured,
  paystackBaseUrl,
  paystackRequest,
  initializeTransaction,
  verifyTransaction,
  listBanks,
  clearBanksCache,
  resolveAccount,
  createSubaccount,
  updateSubaccount,
  verifyWebhookSignature,
};
