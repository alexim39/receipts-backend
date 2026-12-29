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
const MAX_MEDIA_BYTES = 500 * 1024;
const SAVED_ITEMS_MAX = 50;
const SAVED_CUSTOMERS_MAX = 200;
const SOFT_DELETE_RETENTION_DAYS = 30;

const PRO_FEATURES = [
  'All free tier features',
  'Unlimited invoices & receipts',
  'Share by SMS too',
  'Your custom logo, stamp or signature image',
  'Payment reminders',
  'Priority WhatsApp support',
];

const LAYOUT_STYLES = ['classic-booklet', 'modern-corporate', 'thermal-pos'];
const HEADER_ALIGNMENTS = ['left', 'center'];
const PAYMENT_METHODS = ['cash', 'transfer', 'pos', 'other'];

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

function clientUrl() {
  return (process.env.CLIENT_URL || 'http://localhost:4200').split(',')[0].trim().replace(/\/$/, '');
}

module.exports = {
  CURRENCY_CODES,
  CURRENCY_SYMBOLS,
  CURRENCY_NAMES,
  FOOTER_DEFAULT,
  FREE_MONTHLY_LIMIT,
  PRO_PERIOD_DAYS,
  MAX_MEDIA_BYTES,
  SAVED_ITEMS_MAX,
  SAVED_CUSTOMERS_MAX,
  SOFT_DELETE_RETENTION_DAYS,
  PRO_FEATURES,
  LAYOUT_STYLES,
  HEADER_ALIGNMENTS,
  PAYMENT_METHODS,
  currencySymbol,
  proPriceNgn,
  proPriceMinor,
  isProd,
  clientUrl,
};
