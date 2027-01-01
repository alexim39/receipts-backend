/**
 * Auto-generated staff login emails (login-only identifiers, not real mailboxes).
 *
 * Format: `<first>.<branch>@<business>.receipts.online`
 * Examples:
 *   Ada Okafor · Lekki Branch · Visual Prints Ltd → ada.lekki@visualprints.receipts.online
 *   No branch                                  → ada@visualprints.receipts.online
 *   No business name                           → ada.lekki@staff.receipts.online
 *
 * Everything is lowercase alphanumeric (no punctuation) and length-capped so the address
 * stays short and readable. Collisions are resolved by the caller with numeric suffixes.
 */
const FIRST_NAME_MAX = 12;
const BRANCH_SLUG_MAX = 14;
const BUSINESS_SLUG_MAX = 20;
const VERIFY_DOMAIN = 'receipts.online';

const BRANCH_STOP_WORDS = new Set([
  'branch',
  'office',
  'shop',
  'store',
  'outlet',
  'hq',
  'headquarters',
  'main',
  'the',
  'and',
  'of',
]);

const BUSINESS_STOP_WORDS = new Set([
  'ltd',
  'limited',
  'plc',
  'inc',
  'incorporated',
  'llc',
  'co',
  'company',
  'nigeria',
  'ng',
  'the',
  'and',
  'of',
]);

function tokenize(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function slugTokens(value, stopWords, maxLen, maxWords = 2) {
  const tokens = tokenize(value);
  const meaningful = tokens.filter((token) => !stopWords.has(token));
  const chosen = (meaningful.length ? meaningful : tokens).slice(0, maxWords).join('');
  return chosen.slice(0, maxLen);
}

/** Base auto-email before collision suffixing (e.g. ada.lekki@visualprints.receipts.online). */
function buildStaffEmailBase({ fullName, branchName, businessName } = {}) {
  const nameTokens = tokenize(fullName);
  const first = (nameTokens[0] || 'staff').slice(0, FIRST_NAME_MAX);
  const branch = slugTokens(branchName, BRANCH_STOP_WORDS, BRANCH_SLUG_MAX);
  const business = slugTokens(businessName, BUSINESS_STOP_WORDS, BUSINESS_SLUG_MAX);

  const local = branch ? `${first}.${branch}` : first;
  const domain = business ? `${business}.${VERIFY_DOMAIN}` : `staff.${VERIFY_DOMAIN}`;
  return `${local}@${domain}`;
}

/** Append a numeric suffix to the local part (n <= 1 returns the base unchanged). */
function withNumberSuffix(email, n) {
  const value = String(email || '');
  if (!n || n <= 1) return value;
  const at = value.lastIndexOf('@');
  if (at <= 0) return `${value}${n}`;
  return `${value.slice(0, at)}${n}${value.slice(at)}`;
}

module.exports = {
  buildStaffEmailBase,
  withNumberSuffix,
};
