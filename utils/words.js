const { CURRENCY_NAMES } = require('./constants');

const ONES = [
  'Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
  'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const SCALES = ['', 'Thousand', 'Million', 'Billion', 'Trillion'];

function twoDigitToWords(rest) {
  if (rest < 20) return ONES[rest];
  const tens = Math.floor(rest / 10);
  const ones = rest % 10;
  return ones > 0 ? `${TENS[tens]}-${ONES[ones]}` : TENS[tens];
}

function chunkToWords(n) {
  // 1..999
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  if (hundreds > 0) {
    const hundredPart = `${ONES[hundreds]} Hundred`;
    return rest > 0 ? `${hundredPart} and ${twoDigitToWords(rest)}` : hundredPart;
  }
  return rest > 0 ? twoDigitToWords(rest) : '';
}

function integerToWords(num) {
  if (!Number.isFinite(num) || num < 0) return '';
  const n = Math.floor(num);
  if (n === 0) return 'Zero';
  if (n > 999999999999999) return String(n);

  const groups = [];
  let remaining = n;
  while (remaining > 0) {
    groups.push(remaining % 1000);
    remaining = Math.floor(remaining / 1000);
  }
  const parts = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    if (groups[i] === 0) continue;
    const scale = SCALES[i] ? ` ${SCALES[i]}` : '';
    parts.push(`${chunkToWords(groups[i])}${scale}`);
  }
  return parts.join(', ');
}

/**
 * Convert an amount in minor units to words for the given currency.
 * e.g. 5000000 NGN -> "Fifty Thousand Naira Only"
 *      5000050 NGN -> "Fifty Thousand Naira, Fifty Kobo Only"
 * Returns '' for invalid input (never throws).
 */
function amountToWords(amountMinor, currencyCode = 'NGN') {
  const numeric = Number(amountMinor);
  if (!Number.isFinite(numeric)) return '';
  const names = CURRENCY_NAMES[currencyCode] || CURRENCY_NAMES.NGN;
  const absMinor = Math.round(Math.abs(numeric));
  const major = Math.floor(absMinor / 100);
  const minor = absMinor % 100;

  let words = `${integerToWords(major)} ${major === 1 ? names.major[0] : names.major[1]}`;
  if (minor > 0) {
    words += `, ${integerToWords(minor)} ${minor === 1 ? names.minor[0] : names.minor[1]}`;
  }
  return `${words} Only`;
}

module.exports = { amountToWords, integerToWords };
