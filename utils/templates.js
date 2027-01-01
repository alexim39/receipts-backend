/**
 * Receipt/invoice design catalogue.
 *
 * The 10 built-in layouts are defined in config/platformDefaults.js (renderer + print family
 * are code-backed). Admin can enable/disable designs and change their minimum plan / labels
 * via PlatformConfig (see services/platformConfig.service.js); runtime helpers below read the
 * published catalogue while keeping the static default exports for schemas/back-compat.
 */
const DEFAULTS = require('../config/platformDefaults');

const DEFAULT_TEMPLATE_ID = 'classic-booklet';
const DEFAULT_TEMPLATES = Object.freeze(DEFAULTS.defaultTemplates().map((t) => Object.freeze({ ...t })));
const TEMPLATE_CATALOGUE = Object.freeze(
  DEFAULT_TEMPLATES.map((t) => Object.freeze({ ...t, // legacy shape without admin-only fields
    id: t.id,
    name: t.name,
    short: t.short,
    description: t.description,
    requiredPlan: t.requiredPlan,
    badge: t.badge,
    printFamily: t.printFamily,
  }))
);
const TEMPLATE_IDS = Object.freeze(TEMPLATE_CATALOGUE.map((t) => t.id));
const PLAN_RANK = Object.freeze({ free: 0, starter: 1, pro: 2, business: 3 });
const PLAN_LABELS = Object.freeze({ free: 'Free', starter: 'Starter', pro: 'Pro', business: 'Business' });

/** Published catalogue (enabled + disabled) from platform config, falling back to defaults. */
function catalogue() {
  try {
    // Lazy require avoids a load-time cycle: platformConfig -> defaults only.
    const svc = require('../services/platformConfig.service');
    const list = svc.getTemplates();
    if (Array.isArray(list) && list.length) return list;
  } catch {
    /* fall through to defaults before init */
  }
  return TEMPLATE_CATALOGUE;
}

function enabledCatalogue() {
  return catalogue().filter((t) => t.enabled !== false);
}

function templateById(id) {
  const list = catalogue();
  return list.find((t) => t.id === id) || TEMPLATE_CATALOGUE.find((t) => t.id === id) || null;
}

function isTemplateId(id) {
  return TEMPLATE_IDS.includes(id);
}

/** Normalize any stored/unknown layout id to a known built-in template id (Classic fallback). */
function normalizeTemplateId(id) {
  return TEMPLATE_IDS.includes(id) ? id : DEFAULT_TEMPLATE_ID;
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
 * Disabled designs and unknown template ids are never selectable.
 */
function canUseTemplate(id, plan) {
  const t = templateById(id);
  if (!t || t.enabled === false) return false;
  const have = PLAN_RANK[plan] || 0;
  const need = PLAN_RANK[t.requiredPlan] || 0;
  return have >= need;
}

/**
 * Layout frozen onto a new invoice: the saved choice when allowed, otherwise Classic booklet.
 * Passing no plan keeps any valid saved design (backfill/legacy helpers) unless Classic itself
 * has been disabled, in which case a valid saved design is kept.
 */
function effectiveTemplateId(savedId, plan) {
  const id = normalizeTemplateId(savedId);
  if (plan === undefined || plan === null) return id;
  if (canUseTemplate(id, plan)) return id;
  const classic = templateById(DEFAULT_TEMPLATE_ID);
  if (classic && classic.enabled !== false) return DEFAULT_TEMPLATE_ID;
  const fallback = enabledCatalogue()[0];
  return fallback ? fallback.id : DEFAULT_TEMPLATE_ID;
}

/** Serialisable catalogue copy for the public pricing payload (enabled designs only). */
function publicTemplateCatalogue() {
  return enabledCatalogue().map((t) => ({
    id: t.id,
    name: t.name,
    short: t.short,
    description: t.description,
    requiredPlan: t.requiredPlan,
    badge: t.badge,
    printFamily: t.printFamily,
  }));
}

module.exports = {
  DEFAULT_TEMPLATE_ID,
  TEMPLATE_CATALOGUE,
  TEMPLATE_IDS,
  catalogue,
  enabledCatalogue,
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
