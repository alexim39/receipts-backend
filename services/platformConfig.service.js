/**
 * Platform configuration service (published plans, template catalogue, platform settings).
 *
 * - Sync getters (getConfig/getPlans/getSettings/getTemplates) are used by entitlements,
 *   pricing, templates and public routes. They always return a complete config: the last
 *   published DB snapshot merged over safe defaults (config/platformDefaults.js).
 * - The DB snapshot is loaded lazily / refreshed at most every REFRESH_MS, and immediately
 *   updated in-process when an admin publishes. Multi-instance deployments converge within
 *   REFRESH_MS (default 30s).
 * - Every publish appends a PlatformConfigRevision snapshot for history/rollback.
 */
const mongoose = require('mongoose');
const PlatformConfig = require('../models/PlatformConfig');
const PlatformConfigRevision = require('../models/PlatformConfigRevision');
const { defaultPlans, defaultTemplates, defaultSettings } = require('../config/platformDefaults');

const REFRESH_MS = 30 * 1000;
const PLAN_ORDER = ['free', 'starter', 'pro', 'business'];
const TEMPLATE_FIELDS = ['id', 'name', 'short', 'description', 'requiredPlan', 'badge', 'printFamily', 'enabled', 'sortOrder'];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeTemplates(storedTemplates) {
  const defaults = defaultTemplates();
  const defaultById = new Map(defaults.map((t) => [t.id, t]));
  const storedById = new Map();
  if (Array.isArray(storedTemplates)) {
    for (const row of storedTemplates) {
      if (row && defaultById.has(row.id)) storedById.set(row.id, row);
    }
  }
  const merged = defaults.map((base) => {
    const saved = storedById.get(base.id);
    if (!saved) return base;
    const out = { ...base };
    for (const field of TEMPLATE_FIELDS) {
      if (saved[field] !== undefined && saved[field] !== null) out[field] = saved[field];
    }
    out.enabled = out.enabled !== false;
    out.printFamily = base.printFamily; // renderer/print pipeline is fixed per design
    if (!PLAN_ORDER.includes(out.requiredPlan)) out.requiredPlan = base.requiredPlan;
    if (!Number.isFinite(Number(out.sortOrder))) out.sortOrder = base.sortOrder;
    return out;
  });
  return merged.sort((a, b) => Number(a.sortOrder) - Number(b.sortOrder));
}

function normalizePlans(storedPlans) {
  const defaults = defaultPlans();
  const out = {};
  for (const id of PLAN_ORDER) {
    const base = defaults[id];
    const saved = storedPlans && typeof storedPlans === 'object' ? storedPlans[id] : null;
    if (!saved || typeof saved !== 'object') {
      out[id] = base;
      continue;
    }
    const plan = { ...base };
    if (typeof saved.name === 'string' && saved.name.trim()) plan.name = saved.name.trim().slice(0, 60);
    if (typeof saved.tagline === 'string') plan.tagline = saved.tagline.trim().slice(0, 160);
    if (Number.isFinite(Number(saved.monthlyPriceNgn)) && Number(saved.monthlyPriceNgn) >= 0) {
      plan.monthlyPriceNgn = Math.round(Number(saved.monthlyPriceNgn));
    }
    if (Number.isFinite(Number(saved.annualPriceNgn)) && Number(saved.annualPriceNgn) >= 0) {
      plan.annualPriceNgn = Math.round(Number(saved.annualPriceNgn));
    }
    if (id === 'free') {
      plan.monthlyPriceNgn = 0;
      plan.annualPriceNgn = 0;
    }
    if (saved.monthlyInvoiceLimit === null) {
      plan.monthlyInvoiceLimit = null;
    } else if (Number.isFinite(Number(saved.monthlyInvoiceLimit)) && Number(saved.monthlyInvoiceLimit) >= 1) {
      plan.monthlyInvoiceLimit = Math.round(Number(saved.monthlyInvoiceLimit));
    }
    if (Array.isArray(saved.features)) {
      const features = saved.features.map((f) => String(f || '').trim()).filter(Boolean).slice(0, 20);
      if (features.length) plan.features = features;
    }
    if (saved.entitlements && typeof saved.entitlements === 'object') {
      const ent = { ...base.entitlements };
      for (const [key, val] of Object.entries(saved.entitlements)) {
        if (!(key in base.entitlements)) continue;
        if (typeof base.entitlements[key] === 'boolean') {
          if (typeof val === 'boolean') ent[key] = val;
        } else if (typeof base.entitlements[key] === 'number') {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 0) ent[key] = Math.round(n);
        }
      }
      plan.entitlements = ent;
    }
    out[id] = plan;
  }
  return out;
}

function normalizeSettings(storedSettings) {
  const base = defaultSettings();
  const saved = storedSettings && typeof storedSettings === 'object' ? storedSettings : {};
  const settings = { ...base };
  if (Number.isFinite(Number(saved.trialDays)) && Number(saved.trialDays) >= 1 && Number(saved.trialDays) <= 90) {
    settings.trialDays = Math.round(Number(saved.trialDays));
  }
  if (PLAN_ORDER.slice(1).includes(saved.trialPlan)) settings.trialPlan = saved.trialPlan;
  if (Number.isFinite(Number(saved.trialSmsFairUse)) && Number(saved.trialSmsFairUse) >= 0) {
    settings.trialSmsFairUse = Math.round(Number(saved.trialSmsFairUse));
  }
  if (typeof saved.trialEnabled === 'boolean') settings.trialEnabled = saved.trialEnabled;
  if (typeof saved.supportWhatsapp === 'string') settings.supportWhatsapp = saved.supportWhatsapp.trim().slice(0, 40);
  if (saved.maintenance && typeof saved.maintenance === 'object') {
    settings.maintenance = {
      enabled: !!saved.maintenance.enabled,
      message: String(saved.maintenance.message || '').trim().slice(0, 400),
    };
  }
  if (saved.announcement && typeof saved.announcement === 'object') {
    const type = ['info', 'success', 'warning', 'danger'].includes(saved.announcement.type)
      ? saved.announcement.type
      : 'info';
    settings.announcement = {
      enabled: !!saved.announcement.enabled,
      message: String(saved.announcement.message || '').trim().slice(0, 300),
      type,
      linkLabel: String(saved.announcement.linkLabel || '').trim().slice(0, 60),
      linkUrl: String(saved.announcement.linkUrl || '').trim().slice(0, 300),
    };
  }
  if (saved.featureFlags && typeof saved.featureFlags === 'object') {
    settings.featureFlags = { ...base.featureFlags };
    for (const key of Object.keys(base.featureFlags)) {
      if (typeof saved.featureFlags[key] === 'boolean') settings.featureFlags[key] = saved.featureFlags[key];
    }
  }
  if (saved.notificationTemplates && typeof saved.notificationTemplates === 'object') {
    settings.notificationTemplates = { ...base.notificationTemplates };
    for (const key of Object.keys(base.notificationTemplates)) {
      if (typeof saved.notificationTemplates[key] === 'string' && saved.notificationTemplates[key].trim()) {
        settings.notificationTemplates[key] = saved.notificationTemplates[key].slice(0, 2000);
      }
    }
  }
  return settings;
}

function buildConfig(doc) {
  const defaults = {
    version: 0,
    plans: defaultPlans(),
    settings: defaultSettings(),
    templates: defaultTemplates(),
    publishedAt: null,
    publishedByName: 'Defaults',
    updatedAt: null,
  };
  if (!doc) return defaults;
  return {
    version: Number(doc.version) || 1,
    plans: normalizePlans(doc.plans),
    settings: normalizeSettings(doc.settings),
    templates: normalizeTemplates(doc.templates),
    publishedAt: doc.publishedAt || doc.updatedAt || null,
    publishedByName: doc.publishedByName || '',
    updatedAt: doc.updatedAt || null,
  };
}

let cache = buildConfig(null);
let loadedAt = 0;
let loading = null;

async function refresh() {
  if (mongoose.connection.readyState !== 1) {
    cache = buildConfig(null);
    loadedAt = Date.now();
    return cache;
  }
  if (loading) return loading;
  loading = (async () => {
    try {
      const doc = await PlatformConfig.findOne({ key: 'published' }).lean();
      cache = buildConfig(doc);
      loadedAt = Date.now();
    } catch {
      // keep last good/default config on transient DB errors
      if (!loadedAt) loadedAt = Date.now();
    } finally {
      loading = null;
    }
    return cache;
  })();
  return loading;
}

/** Await an initial DB load (called on startup / admin config screens). */
async function initPlatformConfig() {
  return refresh();
}

/** Current config (sync). Triggers a background refresh when stale. */
function getConfig() {
  const now = Date.now();
  if (mongoose.connection.readyState === 1 && (!loadedAt || now - loadedAt > REFRESH_MS)) {
    // Fire-and-forget refresh; current/stale cache keeps synchronous callers fast.
    refresh().catch(() => {});
  }
  return cache;
}

function getPlans() {
  return getConfig().plans;
}

function getPlan(tier) {
  const plans = getPlans();
  return plans[tier] || plans.free;
}

function getSettings() {
  return getConfig().settings;
}

function getTemplates() {
  return getConfig().templates;
}

function getNotificationTemplates() {
  return getSettings().notificationTemplates;
}

function getFeatureFlag(name) {
  const flags = getSettings().featureFlags || {};
  return flags[name] !== false;
}

function getPublicPlatformConfig() {
  const cfg = getConfig();
  return {
    version: cfg.version,
    supportWhatsapp: cfg.settings.supportWhatsapp || '',
    maintenance: clone(cfg.settings.maintenance),
    announcement: clone(cfg.settings.announcement),
    featureFlags: clone(cfg.settings.featureFlags),
    trialEnabled: !!cfg.settings.trialEnabled,
    trialDays: cfg.settings.trialDays,
  };
}

function getAdminPayload() {
  const cfg = getConfig();
  return {
    version: cfg.version,
    plans: clone(cfg.plans),
    settings: clone(cfg.settings),
    templates: clone(cfg.templates),
    publishedAt: cfg.publishedAt,
    publishedByName: cfg.publishedByName,
    updatedAt: cfg.updatedAt,
  };
}

/**
 * Publish a new configuration version. `input` may contain any subset of plans/settings/templates;
 * omitted parts keep the current published values. Always validated/normalized.
 */
async function publishConfig(input = {}, adminUser = null, note = '') {
  const current = getConfig();
  const plansInput = input.plans && typeof input.plans === 'object' ? input.plans : {};
  const mergedPlans = normalizePlans(
    Object.fromEntries(
      PLAN_ORDER.map((id) => {
        const base = current.plans[id] || {};
        const patch = plansInput[id] && typeof plansInput[id] === 'object' ? plansInput[id] : {};
        const ent = { ...(base.entitlements || {}), ...(patch.entitlements || {}) };
        return [id, { ...base, ...patch, entitlements: ent }];
      })
    )
  );
  let mergedTemplates;
  if (Array.isArray(input.templates)) {
    const currentById = new Map(current.templates.map((t) => [t.id, t]));
    const patchById = new Map(input.templates.filter((t) => t && t.id).map((t) => [t.id, t]));
    mergedTemplates = normalizeTemplates(
      current.templates.map((base) => ({ ...base, ...(currentById.get(base.id) || {}), ...(patchById.get(base.id) || {}), id: base.id }))
    );
  } else {
    mergedTemplates = normalizeTemplates(current.templates);
  }
  const sInput = input.settings && typeof input.settings === 'object' ? input.settings : {};
  const mergedSettings = normalizeSettings({
    ...current.settings,
    ...sInput,
    maintenance: { ...(current.settings.maintenance || {}), ...(sInput.maintenance || {}) },
    announcement: { ...(current.settings.announcement || {}), ...(sInput.announcement || {}) },
    featureFlags: { ...(current.settings.featureFlags || {}), ...(sInput.featureFlags || {}) },
    notificationTemplates: { ...(current.settings.notificationTemplates || {}), ...(sInput.notificationTemplates || {}) },
  });
  const version = (Number(current.version) || 0) + 1;
  const now = new Date();
  const doc = await PlatformConfig.findOneAndUpdate(
    { key: 'published' },
    {
      $set: {
        version,
        plans: mergedPlans,
        settings: mergedSettings,
        templates: mergedTemplates,
        publishedBy: adminUser ? adminUser._id : null,
        publishedByName: adminUser ? adminUser.fullName || adminUser.email || 'Admin' : 'System',
        publishedAt: now,
      },
      $setOnInsert: { key: 'published' },
    },
    { upsert: true, new: true }
  ).lean();
  await PlatformConfigRevision.create({
    version,
    plans: mergedPlans,
    settings: mergedSettings,
    templates: mergedTemplates,
    note: String(note || '').trim().slice(0, 300),
    publishedBy: adminUser ? adminUser._id : null,
    publishedByName: adminUser ? adminUser.fullName || adminUser.email || 'Admin' : 'System',
    publishedAt: now,
  });
  cache = buildConfig(doc);
  loadedAt = Date.now();
  return getAdminPayload();
}

async function listRevisions(limit = 20) {
  const rows = await PlatformConfigRevision.find({})
    .sort({ version: -1 })
    .limit(Math.min(100, Math.max(1, Number(limit) || 20)))
    .select('version note publishedByName publishedAt createdAt')
    .lean();
  return rows.map((r) => ({
    version: r.version,
    note: r.note || '',
    publishedByName: r.publishedByName || '',
    publishedAt: r.publishedAt || r.createdAt,
  }));
}

async function getRevision(version) {
  const row = await PlatformConfigRevision.findOne({ version: Number(version) }).lean();
  if (!row) return null;
  return {
    version: row.version,
    note: row.note || '',
    publishedByName: row.publishedByName || '',
    publishedAt: row.publishedAt || row.createdAt,
    plans: row.plans,
    settings: row.settings,
    templates: row.templates,
  };
}

async function restoreRevision(version, adminUser, note = '') {
  const rev = await getRevision(version);
  if (!rev) return null;
  return publishConfig(
    { plans: rev.plans, settings: rev.settings, templates: rev.templates },
    adminUser,
    note || `Rolled back to version ${rev.version}`
  );
}

module.exports = {
  refresh,
  initPlatformConfig,
  getConfig,
  getPlans,
  getPlan,
  getSettings,
  getTemplates,
  getNotificationTemplates,
  getFeatureFlag,
  getPublicPlatformConfig,
  getAdminPayload,
  publishConfig,
  listRevisions,
  getRevision,
  restoreRevision,
  normalizePlans,
  normalizeSettings,
  normalizeTemplates,
  PLAN_ORDER,
};
