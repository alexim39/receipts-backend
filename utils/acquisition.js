/**
 * Signup attribution helpers.
 *
 * The frontend captures `?ref=` / `utm_*` params and the external referrer on first visit and
 * sends them along with POST /api/v1/auth/register. `ref` means one of two things:
 *
 *  - a receipt link's public slug (e.g. "V1StGXR8_Z") → kind 'receipt': credited to the business
 *    that issued that receipt (the "Powered by Receipts.online" footer link on /v/:slug);
 *  - any other campaign / partner code (e.g. "instagram", "market-day", "ada01") → kind 'campaign'.
 *
 * Attribution is analytics metadata, so it is sanitised (never rejected) — a weird ref must never
 * block a signup.
 */
// nanoid public slugs can start with "_" or "-", so allow those as the first character too.
const REF_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SHORT_MAX = 80;
const PATH_MAX = 200;

/** Strip control characters, trim and bound any free-text field. */
function cleanText(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Valid ref codes are 1–64 chars of letters, digits, dot, underscore or hyphen (nanoid slugs
 * use exactly this alphabet). Anything else (spaces, angle brackets, emoji…) is dropped rather
 * than mangled, so junk never looks like a real campaign in reports.
 */
function sanitizeRef(value) {
  const raw = cleanText(value, 64);
  return REF_RE.test(raw) ? raw : '';
}

/** Keep only the path portion of a landing URL (no query/hash, always starts with "/"). */
function sanitizePath(value) {
  let raw = cleanText(value, 300).split(/[?#]/)[0];
  if (!raw) return '';
  if (!raw.startsWith('/')) raw = `/${raw}`;
  if (raw.startsWith('//')) return '';
  return raw.slice(0, PATH_MAX);
}

/** Accept either a bare hostname ("tiktok.com") or a full URL and return the lowercase host. */
function sanitizeHost(value) {
  const raw = cleanText(value, 300).toLowerCase();
  if (!raw) return '';
  try {
    const host = raw.includes('://') ? new URL(raw).hostname : new URL(`https://${raw}`).hostname;
    return host.replace(/^www\./, '').slice(0, PATH_MAX);
  } catch {
    return '';
  }
}

/** Normalise whatever the client sent into a bounded, printable shape (no ref resolution yet). */
function normalizeAttribution(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const ref = sanitizeRef(src.ref);
  const utmSource = cleanText(src.utmSource, SHORT_MAX).toLowerCase();
  const utmMedium = cleanText(src.utmMedium, SHORT_MAX).toLowerCase();
  const utmCampaign = cleanText(src.utmCampaign, SHORT_MAX).toLowerCase();
  const landingPath = sanitizePath(src.landingPath);
  const externalReferrer = sanitizeHost(src.externalReferrer);
  if (!ref && !utmSource && !utmMedium && !utmCampaign && !externalReferrer) return null;
  return { ref, utmSource, utmMedium, utmCampaign, landingPath, externalReferrer };
}

/**
 * Resolve the normalised attribution into the object stored on User.acquisition.
 * Models are injected so this stays easy to unit-test without a database.
 */
async function resolveAcquisition(input, { Invoice, BusinessProfile } = {}) {
  const clean = normalizeAttribution(input);
  if (!clean) return null;

  const base = {
    ref: clean.ref,
    kind: 'none',
    referrerUserId: null,
    referrerBusinessId: null,
    referrerBusinessName: '',
    referrerSlug: '',
    utmSource: clean.utmSource,
    utmMedium: clean.utmMedium,
    utmCampaign: clean.utmCampaign,
    landingPath: clean.landingPath,
    externalReferrer: clean.externalReferrer,
    capturedAt: new Date(),
  };

  if (!clean.ref) return base;

  // Receipt-link referral: `ref` is an issued invoice's public slug (case-sensitive nanoid).
  const inv = Invoice
    ? await Invoice.findOne({ publicSlug: clean.ref, isDraft: false })
        .select('userId businessId businessSnapshot.businessName')
        .lean()
    : null;
  if (inv && inv.userId) {
    let businessName = (inv.businessSnapshot && inv.businessSnapshot.businessName) || '';
    if (BusinessProfile && inv.businessId) {
      const biz = await BusinessProfile.findById(inv.businessId).select('businessName').lean();
      if (biz && biz.businessName) businessName = biz.businessName;
    }
    return {
      ...base,
      kind: 'receipt',
      referrerUserId: inv.userId,
      referrerBusinessId: inv.businessId || null,
      referrerBusinessName: cleanText(businessName, 160),
      referrerSlug: clean.ref,
    };
  }

  // Anything else is a campaign / partner code — lowercase so "Instagram" and "instagram" group.
  return { ...base, kind: 'campaign', ref: clean.ref.toLowerCase() };
}

/**
 * Visit-counting dedupe bucket derived from a resolved acquisition:
 *  - receipt referral → "refbiz:<ownerId>" (one bucket per referring business, so two invoices
 *    from the same business seen on the same day still count as one visit);
 *  - campaign code → "campaign:<code>";
 *  - UTM-only → "utm:<source>|<medium>|<campaign>";
 *  - external referrer only → "web:<host>";
 *  - no attribution → '' (not counted).
 */
function visitTouchKey(acq) {
  if (!acq) return '';
  if (acq.kind === 'receipt' && acq.referrerUserId) return `refbiz:${acq.referrerUserId}`.slice(0, 220);
  if (acq.kind === 'campaign' && acq.ref) return `campaign:${acq.ref}`.slice(0, 220);
  if (acq.utmSource || acq.utmMedium || acq.utmCampaign) {
    return `utm:${acq.utmSource || ''}|${acq.utmMedium || ''}|${acq.utmCampaign || ''}`.slice(0, 220);
  }
  if (acq.externalReferrer) return `web:${acq.externalReferrer}`.slice(0, 220);
  return '';
}

module.exports = {
  REF_RE,
  sanitizeRef,
  sanitizePath,
  sanitizeHost,
  normalizeAttribution,
  resolveAcquisition,
  visitTouchKey,
};
