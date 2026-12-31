const { TEMPLATE_IDS } = require('./templates');

const CURRENCY_CODES = ['NGN', 'USD', 'GBP', 'EUR', 'GHS', 'KES'];

const CURRENCY_SYMBOLS = {
  NGN: '₦',
  USD: '$',
  GBP: '£',
  EUR: '€',
  GHS: '₵',
  KES: 'KSh',
};

// [singular, plural]
const CURRENCY_NAMES = {
  NGN: { major: ['Naira', 'Naira'], minor: ['Kobo', 'Kobo'] },
  USD: { major: ['Dollar', 'Dollars'], minor: ['Cent', 'Cents'] },
  GBP: { major: ['Pound', 'Pounds'], minor: ['Penny', 'Pence'] },
  EUR: { major: ['Euro', 'Euros'], minor: ['Cent', 'Cents'] },
  GHS: { major: ['Ghana Cedi', 'Ghana Cedis'], minor: ['Pesewa', 'Pesewas'] },
  KES: { major: ['Kenyan Shilling', 'Kenyan Shillings'], minor: ['Cent', 'Cents'] },
};

const FOOTER_DEFAULT = 'Goods bought in good condition are not returnable. Thank you for your patronage!';

const FREE_MONTHLY_LIMIT = 10;
const PRO_PERIOD_DAYS = 30;
const ANNUAL_PERIOD_DAYS = 365;
const TRIAL_DAYS = 14;
const TRIAL_PLAN = 'pro';
const TRIAL_SMS_FAIR_USE = 20;
const PLAN_IDS = ['free', 'starter', 'pro', 'business'];
const PAID_PLAN_IDS = ['starter', 'pro', 'business'];
const OTP_DAILY_LIMIT = 12;
const MAX_MEDIA_BYTES = 500 * 1024;
const SAVED_ITEMS_MAX = 50;
const SAVED_CUSTOMERS_MAX = 200;
const SOFT_DELETE_RETENTION_DAYS = 30;
// Business plan (and active 14-day trial) team limits.
const TEAM_STAFF_LIMIT = 5;
const TEAM_LOCATION_LIMIT = 3;

const PRO_FEATURES = [
  'All free tier features',
  'Unlimited invoices & receipts',
  'Share by SMS too',
  'Your custom logo, stamp or signature image',
  'Payment reminders',
  'Priority WhatsApp support',
];

// All valid layout ids from the template catalogue (kept as a named export for schemas/routes).
const LAYOUT_STYLES = [...TEMPLATE_IDS];
const HEADER_ALIGNMENTS = ['left', 'center'];
// 'online' is reserved for provider-verified payments (Paystack) and is never accepted from owner input.
const PAYMENT_METHODS = ['cash', 'transfer', 'pos', 'online', 'other'];
const MANUAL_PAYMENT_METHODS = ['cash', 'transfer', 'pos', 'other'];

function currencySymbol(code) {
  return CURRENCY_SYMBOLS[code] || CURRENCY_SYMBOLS.NGN;
}

function proPriceNgn() {
  const n = Number(process.env.PRO_PRICE_NGN);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 2500;
}

function proPriceMinor() {
  return proPriceNgn() * 100;
}

function isProd() {
  return process.env.NODE_ENV === 'production';
}

/**
 * Canonical public base URL for links, OG tags and payment callbacks.
 * APP_BASE_URL (the real production domain) wins over CLIENT_URL (which may be a localhost
 * or a comma-separated CORS allowlist).
 */
function clientUrl() {
  const raw = (process.env.APP_BASE_URL || process.env.CLIENT_URL || 'http://localhost:4200').trim();
  return raw.split(',')[0].trim().replace(/\/$/, '');
}

/**
 * Base URL Paystack returns customers to after checkout. Defaults to clientUrl() (the canonical
 * APP_BASE_URL), but can be overridden for local/staging testing (e.g. http://localhost:4200 or
 * an HTTPS tunnel) without changing canonical share links/OG URLs.
 */
function paystackCallbackBaseUrl() {
  const explicit = String(process.env.PAYSTACK_CALLBACK_BASE_URL || '').trim();
  const raw = explicit || clientUrl();
  return raw.split(',')[0].trim().replace(/\/$/, '');
}

module.exports = {
  CURRENCY_CODES,
  CURRENCY_SYMBOLS,
  CURRENCY_NAMES,
  FOOTER_DEFAULT,
  FREE_MONTHLY_LIMIT,
  PRO_PERIOD_DAYS,
  ANNUAL_PERIOD_DAYS,
  TRIAL_DAYS,
  TRIAL_PLAN,
  TRIAL_SMS_FAIR_USE,
  PLAN_IDS,
  PAID_PLAN_IDS,
  OTP_DAILY_LIMIT,
  MAX_MEDIA_BYTES,
  SAVED_ITEMS_MAX,
  SAVED_CUSTOMERS_MAX,
  SOFT_DELETE_RETENTION_DAYS,
  TEAM_STAFF_LIMIT,
  TEAM_LOCATION_LIMIT,
  PRO_FEATURES,
  LAYOUT_STYLES,
  HEADER_ALIGNMENTS,
  PAYMENT_METHODS,
  MANUAL_PAYMENT_METHODS,
  currencySymbol,
  proPriceNgn,
  proPriceMinor,
  isProd,
  clientUrl,
  paystackCallbackBaseUrl,
};
