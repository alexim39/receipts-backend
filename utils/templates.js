/**
 * Single source of truth for receipt/invoice designs (templates).
 *
 * - The 3 base layouts are included on every plan (Free and above) and are designed to look
 *   professional and familiar anywhere in the world.
 * - 5 Pro designs unlock on Pro, Business and during the 14-day Pro trial (8 designs total on Pro).
 * - 2 Business-exclusive designs unlock on Business (10 designs total on Business).
 *
 * Enforcement lives on the server (PUT /business + invoice finalization fallback);
 * the catalogue is exposed on GET /api/v1/public/pricing as `templates`.
 */

const DEFAULT_TEMPLATE_ID = 'classic-booklet';

const TEMPLATE_CATALOGUE = Object.freeze([
  Object.freeze({
    id: 'classic-booklet',
    name: 'Classic receipt booklet',
    short: 'Booklet',
    description: 'Refined traditional booklet with clean ruled tables, signature boxes and a bold total — a familiar receipt format that works in any shop.',
    requiredPlan: 'free',
    badge: '',
    printFamily: 'a4',
  }),
  Object.freeze({
    id: 'modern-corporate',
    name: 'Modern corporate',
    short: 'Modern',
    description: 'Clean corporate layout with a colour accent bar, structured document details and a sleek summary box.',
    requiredPlan: 'free',
    badge: '',
    printFamily: 'a4',
  }),
  Object.freeze({
    id: 'thermal-pos',
    name: 'Shop slip (thermal)',
    short: 'Shop slip',
    description: 'Narrow, high-clarity shop slip sized for phone screens and 80mm thermal printers.',
    requiredPlan: 'free',
    badge: '',
    printFamily: 'thermal',
  }),
  Object.freeze({
    id: 'metro-minimal',
    name: 'Metro Minimal',
    short: 'Metro',
    description: 'Airy, gallery-style layout with fine rules, a framed customer block and a large clean total — for modern shops, salons and consultants.',
    requiredPlan: 'pro',
    badge: 'PRO',
    printFamily: 'a4',
  }),
  Object.freeze({
    id: 'emerald-bold',
    name: 'Emerald Bold',
    short: 'Bold',
    description: 'Full-colour brand header and a bold total block — built for electronics, appliance and retail counters.',
    requiredPlan: 'pro',
    badge: 'PRO',
    printFamily: 'a4',
  }),
  Object.freeze({
    id: 'executive-letterhead',
    name: 'Executive Letterhead',
    short: 'Executive',
    description: 'Formal serif letterhead with double rules and a boxed summary for corporate suppliers, contractors and professional firms.',
    requiredPlan: 'pro',
    badge: 'PRO',
    printFamily: 'a4',
  }),
  Object.freeze({
    id: 'global-invoice',
    name: 'Global Invoice',
    short: 'Global',
    description: 'Structured international invoice with a dedicated document panel, clear tax summary and payment details — ready for cross-border and B2B billing.',
    requiredPlan: 'pro',
    badge: 'PRO',
    printFamily: 'a4',
  }),
  Object.freeze({
    id: 'studio-serif',
    name: 'Studio Serif',
    short: 'Studio',
    description: 'Editorial serif design with elegant typography and generous spacing — for boutiques, creative studios, hospitality and premium services.',
    requiredPlan: 'pro',
    badge: 'PRO',
    printFamily: 'a4',
  }),
  Object.freeze({
    id: 'heritage-booklet',
    name: 'Heritage Booklet',
    short: 'Heritage',
    description: 'Ornamental double-rule booklet with an embossed monogram and premium summary — for established retailers, dealers and high-value businesses.',
    requiredPlan: 'business',
    badge: 'BUSINESS',
    printFamily: 'a4',
  }),
  Object.freeze({
    id: 'noir-prestige',
    name: 'Noir Prestige',
    short: 'Noir',
    description: 'Luxury dark-panel design with refined serif accents and a statement total — for high-end retail, hospitality and private practices.',
    requiredPlan: 'business',
    badge: 'BUSINESS',
    printFamily: 'a4',
  }),
]);

const TEMPLATE_BY_ID = new Map(TEMPLATE_CATALOGUE.map((t) => [t.id, t]));
const TEMPLATE_IDS = Object.freeze(TEMPLATE_CATALOGUE.map((t) => t.id));

const PLAN_RANK = Object.freeze({ free: 0, starter: 1, pro: 2, business: 3 });
const PLAN_LABELS = Object.freeze({ free: 'Free', starter: 'Starter', pro: 'Pro', business: 'Business' });

function templateById(id) {
  return TEMPLATE_BY_ID.get(id) || null;
}

function isTemplateId(id) {
  return TEMPLATE_BY_ID.has(id);
}

/** Normalize any stored/unknown layout id to a valid template id (Classic fallback). */
function normalizeTemplateId(id) {
  return TEMPLATE_BY_ID.has(id) ? id : DEFAULT_TEMPLATE_ID;
}

/** A4 for full-page designs, thermal for 80mm slip designs. */
function printFamilyOf(id) {
  const t = templateById(id);
  return (t && t.printFamily) || 'a4';
}

function isThermalTemplate(id) {
  return printFamilyOf(id) === 'thermal';
}

function templateRequiredPlan(id) {
  const t = templateById(id);
  return (t && t.requiredPlan) || 'free';
}

function requiredPlanLabel(plan) {
  return PLAN_LABELS[plan] || 'Pro';
}

/**
 * True when a resolved plan (effectivePlan, so an active trial passes 'pro') can use the design.
 * Unknown template ids are never selectable.
 */
function canUseTemplate(id, plan) {
  const t = templateById(id);
  if (!t) return false;
  const have = PLAN_RANK[plan] || 0;
  const need = PLAN_RANK[t.requiredPlan] || 0;
  return have >= need;
}

/**
 * Layout frozen onto a new invoice: the saved choice when allowed, otherwise Classic booklet.
 * Passing no plan keeps any valid saved design (backfill/legacy helpers).
 */
function effectiveTemplateId(savedId, plan) {
  const id = normalizeTemplateId(savedId);
  if (plan === undefined || plan === null) return id;
  return canUseTemplate(id, plan) ? id : DEFAULT_TEMPLATE_ID;
}

/** Serialisable catalogue copy for the public pricing payload. */
function publicTemplateCatalogue() {
  return TEMPLATE_CATALOGUE.map((t) => ({ ...t }));
}

module.exports = {
  DEFAULT_TEMPLATE_ID,
  TEMPLATE_CATALOGUE,
  TEMPLATE_IDS,
  templateById,
  isTemplateId,
  normalizeTemplateId,
  printFamilyOf,
  isThermalTemplate,
  templateRequiredPlan,
  requiredPlanLabel,
  canUseTemplate,
  effectiveTemplateId,
  publicTemplateCatalogue,
};
