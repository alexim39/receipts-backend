const crypto = require('crypto');

const SIGNATURE_STYLES = ['classic', 'casual', 'minimal'];
const IMAGE_PLACEMENTS = ['above', 'instead'];
const DEFAULT_TITLE = 'Authorised Signatory';

function sha8(parts) {
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 8).toUpperCase();
}

/**
 * Resolve the effective digital-signature config for a business/user.
 * Everything defaults from the details the owner already filled in, so a signature
 * exists even if the user never visits the signature settings:
 *   displayName = user's full name, title = "Authorised Signatory",
 *   email = account email, phone = primary business phone (fallback user phone).
 */
function defaultsFor(user, business) {
  const cfg = (business && business.signatureConfig) || {};
  const bizPhones = Array.isArray(business && business.phones) ? business.phones : [];
  const pick = (value) => (typeof value === 'string' ? value.trim() : '');
  return {
    enabled: cfg.enabled !== false,
    displayName: pick(cfg.displayName) || pick(user && user.fullName) || pick(business && business.businessName),
    title: pick(cfg.title) || DEFAULT_TITLE,
    email: (pick(cfg.email) || pick(user && user.email) || pick(business && business.email)).toLowerCase(),
    phone: pick(cfg.phone) || pick(bizPhones[0]) || pick(user && user.phone),
    showEmail: cfg.showEmail !== false,
    showPhone: cfg.showPhone !== false,
    style: SIGNATURE_STYLES.includes(cfg.style) ? cfg.style : 'classic',
    imagePlacement: IMAGE_PLACEMENTS.includes(cfg.imagePlacement) ? cfg.imagePlacement : 'above',
  };
}

/**
 * Freeze the owner's signature onto an invoice snapshot at finalize time.
 * Hidden email/phone are stored blank so they never reach public payloads.
 */
function buildSignatureSnapshot(user, business, { invoiceNumber, grandTotalMinor, finalizedAt }) {
  const cfg = defaultsFor(user, business);
  const at = finalizedAt instanceof Date ? finalizedAt : new Date();
  const ref = `DS-${sha8([invoiceNumber || '', String(grandTotalMinor ?? 0), at.toISOString(), cfg.displayName])}`;
  return {
    enabled: cfg.enabled,
    displayName: cfg.displayName,
    title: cfg.title,
    email: cfg.showEmail ? cfg.email : '',
    phone: cfg.showPhone ? cfg.phone : '',
    style: cfg.style,
    imagePlacement: cfg.imagePlacement,
    signedAt: at,
    ref,
  };
}

/** Reference code for an optional customer signature saved to a receipt. */
function buildCustomerSignatureRef(invoiceNumber, displayName, signedAt) {
  const at = signedAt instanceof Date ? signedAt : new Date();
  return `CS-${sha8([invoiceNumber || '', displayName || '', at.toISOString()])}`;
}

/**
 * Business JSON with resolved signature defaults (for the owner's / staff APIs).
 * `options.locationIds` restricts `locations` to the staff member's assigned branches.
 */
function businessJson(user, business, options = {}) {
  const obj = business && typeof business.toJSON === 'function' ? business.toJSON() : { ...(business || {}) };
  obj.signatureConfig = defaultsFor(user, business);
  let locations = (Array.isArray(business && business.locations) ? business.locations : []).map((loc) => {
    const raw = typeof loc.toObject === 'function' ? loc.toObject() : loc;
    return {
      id: String(raw._id),
      name: raw.name || '',
      address: raw.address || '',
      phone: raw.phone || '',
    };
  });
  if (Array.isArray(options.locationIds)) {
    const allowed = new Set(options.locationIds.map(String));
    locations = locations.filter((loc) => allowed.has(loc.id));
  }
  obj.locations = locations;
  return obj;
}

function publicCustomerSignature(sig) {
  if (!sig) return null;
  return {
    displayName: sig.displayName || '',
    email: sig.email || '',
    phone: sig.phone || '',
    style: SIGNATURE_STYLES.includes(sig.style) ? sig.style : 'classic',
    signedAt: sig.signedAt || null,
    ref: sig.ref || '',
  };
}

module.exports = {
  SIGNATURE_STYLES,
  IMAGE_PLACEMENTS,
  DEFAULT_TITLE,
  defaultsFor,
  buildSignatureSnapshot,
  buildCustomerSignatureRef,
  businessJson,
  publicCustomerSignature,
};
