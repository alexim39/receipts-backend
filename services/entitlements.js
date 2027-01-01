/**
 * Single source of truth for plan tiers, pricing and entitlements.
 *
 * Values come from the published PlatformConfig (admin-editable, see platformConfig.service.js)
 * with safe defaults from config/platformDefaults.js. All functions stay synchronous by reading
 * the service's in-memory snapshot.
 *
 * Backwards-compatibility notes:
 *  - `safeUser().plan` remains the stored plan id ('free' | 'starter' | 'pro' | 'business').
 *  - An active trial on a free account resolves to the configured trial plan (default Pro) with `isTrial: true`.
 *  - Legacy Pro accounts (plan: 'pro', planRenewsAt in the future or null) keep working unchanged.
 *  - Per-user admin overrides (`User.entitlementOverrides`) are applied on top of plan entitlements.
 */
const { PLAN_IDS, PAID_PLAN_IDS, currencySymbol } = require('../utils/constants');
const { defaultPlans, defaultSettings } = require('../config/platformDefaults');
const { canUseTemplate } = require('../utils/templates');
const platformConfig = require('./platformConfig.service');

const PLAN_DEFS = defaultPlans();
const DEFAULT_SETTINGS = defaultSettings();
const TRIAL_DEFAULTS = {
  days: DEFAULT_SETTINGS.trialDays,
  plan: DEFAULT_SETTINGS.trialPlan,
  smsFairUse: DEFAULT_SETTINGS.trialSmsFairUse,
};

function currentSettings() {
  return platformConfig.getSettings();
}

function planDef(tier) {
  const plans = platformConfig.getPlans();
  return plans[tier] || plans.free || PLAN_DEFS.free;
}

/** Price of a tier for a billing period, in whole Naira. */
function tierPriceNgn(tier, period = 'monthly') {
  const def = planDef(tier);
  if (def.id === 'free') return 0;
  if (period === 'annual') return def.annualPriceNgn;
  return def.monthlyPriceNgn;
}

function tierPriceMinor(tier, period = 'monthly') {
  return tierPriceNgn(tier, period) * 100;
}

function tierPeriodDays(tier, period = 'monthly') {
  return period === 'annual' ? 365 : 30;
}

/** True when the stored plan id is a paid tier and has not expired. */
function isPaidActive(user, now = new Date()) {
  if (!user) return false;
  const tier = PAID_PLAN_IDS.includes(user.plan) ? user.plan : null;
  if (!tier) return false;
  if (!user.planRenewsAt) return true;
  return new Date(user.planRenewsAt).getTime() > now.getTime();
}

function isTrialActive(user, now = new Date()) {
  if (!user) return false;
  const settings = currentSettings();
  if (!settings.trialEnabled) return false;
  const tier = PAID_PLAN_IDS.includes(user.plan) ? user.plan : null;
  if (tier && isPaidActive(user, now)) return false;
  return user.plan === 'free' && !!user.trialEndsAt && new Date(user.trialEndsAt).getTime() > now.getTime();
}

const WAT_OFFSET_MS = 60 * 60 * 1000; // Africa/Lagos = UTC+1 (no DST)

/**
 * Calendar day number in Africa/Lagos (whole days since epoch in WAT).
 * Used so the trial countdown decrements the day after sign-up (not 24h later) and shows
 * "ends today" on the final calendar day.
 */
function watDayNumber(date) {
  return Math.floor((date.getTime() + WAT_OFFSET_MS) / 86400000);
}

/** Whole WAT calendar days remaining until the trial ends (0 = ends today, while still active). */
function trialCalendarDaysLeft(trialEndsAt, now = new Date()) {
  if (!trialEndsAt) return 0;
  const end = new Date(trialEndsAt);
  if (Number.isNaN(end.getTime())) return 0;
  return Math.max(0, watDayNumber(end) - watDayNumber(now));
}

/** Apply per-user admin overrides (features/limits, optional expiry) on top of plan entitlements. */
function applyOverrides(ent, user, now) {
  const ov = user && user.entitlementOverrides;
  if (!ov || typeof ov !== 'object') return ent;
  if (ov.expiresAt) {
    const exp = new Date(ov.expiresAt).getTime();
    if (!Number.isFinite(exp) || exp <= now.getTime()) return ent;
  }
  const features = { ...ent.features };
  if (ov.features && typeof ov.features === 'object') {
    for (const [key, value] of Object.entries(ov.features)) {
      if (typeof value === 'boolean') features[key] = value;
      else if (key === 'onlineFeeBps' && Number.isFinite(Number(value)) && Number(value) >= 0) {
        features[key] = Math.round(Number(value));
      }
    }
  }
  const limits = { ...ent.limits };
  if (Object.prototype.hasOwnProperty.call(ov, 'monthlyInvoiceLimit')) {
    if (ov.monthlyInvoiceLimit === null) limits.monthlyInvoices = null;
    else if (Number.isFinite(Number(ov.monthlyInvoiceLimit)) && Number(ov.monthlyInvoiceLimit) >= 0) {
      limits.monthlyInvoices = Math.round(Number(ov.monthlyInvoiceLimit));
    }
  }
  if (Object.prototype.hasOwnProperty.call(ov, 'reminderSmsPerMonth')) {
    if (Number.isFinite(Number(ov.reminderSmsPerMonth)) && Number(ov.reminderSmsPerMonth) >= 0) {
      limits.reminderSmsPerMonth = Math.round(Number(ov.reminderSmsPerMonth));
    }
  }
  return {
    ...ent,
    features,
    limits,
    overrides: {
      applied: true,
      note: ov.note || '',
      expiresAt: ov.expiresAt || null,
      setByName: ov.setByName || '',
      updatedAt: ov.updatedAt || null,
    },
  };
}

/**
 * Resolve everything the API and UI need to know about a user's plan.
 * Pure/synchronous — safe to call from serializers, middleware and jobs.
 */
function resolveEntitlements(user, now = new Date()) {
  const settings = currentSettings();
  const rawPlan = user && PLAN_IDS.includes(user.plan) ? user.plan : 'free';
  const paidActive = isPaidActive(user, now);
  const trialActive = isTrialActive(user, now);
  const trialPlan = PLAN_IDS.includes(settings.trialPlan) && settings.trialPlan !== 'free' ? settings.trialPlan : 'pro';
  const effectivePlan = paidActive ? rawPlan : trialActive ? trialPlan : 'free';
  const def = planDef(effectivePlan);
  const trialEndsAt = user && user.trialEndsAt ? new Date(user.trialEndsAt) : null;
  const trialUsed = !!(user && user.trialUsedAt);
  const trialDaysLeft = trialActive ? trialCalendarDaysLeft(trialEndsAt, now) : 0;
  const trialSmsFairUse = Number.isFinite(Number(settings.trialSmsFairUse)) ? Number(settings.trialSmsFairUse) : 20;
  const flags = settings.featureFlags || {};

  let features = { ...def.entitlements, ...(trialActive ? { teamManagement: true } : {}) };
  // Global admin kill-switches (published platform settings).
  if (flags.teamManagementEnabled === false) features.teamManagement = false;
  if (flags.onlinePaymentsEnabled === false) features.onlinePayments = false;
  if (flags.automatedRemindersEnabled === false) features.automatedReminders = false;

  let ent = {
    plan: rawPlan,
    effectivePlan,
    planName: trialActive ? `${def.name} trial` : def.name,
    isPaid: paidActive,
    isTrial: trialActive,
    // `isPro` = no-footer / priority-support tier (Pro/Business, or an active Pro trial).
    // Starter is NOT isPro (the referral footer stays), but customBranding is included from Starter up.
    isPro: effectivePlan === 'pro' || effectivePlan === 'business',
    planPeriod: (user && user.planPeriod) || 'monthly',
    limits: {
      monthlyInvoices: def.monthlyInvoiceLimit,
      reminderSmsPerMonth: trialActive
        ? Math.min(Number(def.entitlements.reminderSmsPerMonth) || trialSmsFairUse, trialSmsFairUse)
        : def.entitlements.reminderSmsPerMonth,
    },
    // The trial also unlocks Team & locations (staff accounts + branches).
    // Paid Pro/Starter/Free do not: team access is a Business-plan feature (or an active trial).
    features,
    trial: {
      enabled: !!settings.trialEnabled,
      days: Number(settings.trialDays) || 14,
      plan: trialPlan,
      smsFairUse: trialSmsFairUse,
      active: trialActive,
      used: trialUsed,
      startedAt: user && user.trialStartedAt ? user.trialStartedAt : null,
      endsAt: user && user.trialEndsAt ? user.trialEndsAt : null,
      // Whole WAT calendar days remaining: full length on sign-up day, decrementing daily, 0 on final day.
      daysLeft: trialDaysLeft,
      endsToday: trialActive && trialDaysLeft === 0,
      // True once the sign-up trial has run out and the account is back on its own (Free) plan.
      expired: !trialActive && trialUsed && rawPlan === 'free' && !!trialEndsAt,
      available: !!settings.trialEnabled && rawPlan === 'free' && !trialUsed && !trialActive,
    },
  };
  ent = applyOverrides(ent, user, now);
  return ent;
}

/** Convenience helper for gating a single named feature ("customBranding", "smsSharing", ...). */
function canUse(user, feature) {
  const ent = resolveEntitlements(user);
  return !!ent.features[feature];
}

function hasUnlimitedInvoices(user, now = new Date()) {
  return resolveEntitlements(user, now).limits.monthlyInvoices === null;
}

/** Shape every tier for the public pricing endpoint and the admin app. */
function publicTier(tierId) {
  const def = planDef(tierId);
  const currency = 'NGN';
  return {
    id: def.id,
    name: def.name,
    tagline: def.tagline,
    priceNgn: def.monthlyPriceNgn,
    priceMinor: tierPriceMinor(def.id, 'monthly'),
    annualPriceNgn: def.annualPriceNgn,
    annualPriceMinor: tierPriceMinor(def.id, 'annual'),
    currency,
    currencySymbol: currencySymbol(currency),
    period: 'month',
    limit: def.monthlyInvoiceLimit,
    features: def.features,
    templates: platformConfig
      .getTemplates()
      .filter((t) => t.enabled !== false && canUseTemplate(t.id, def.id))
      .map((t) => t.id),
    onlineFeeBps: def.entitlements.onlineFeeBps,
    reminderSmsPerMonth: def.entitlements.reminderSmsPerMonth,
  };
}

function allPublicTiers() {
  return PLAN_IDS.map(publicTier);
}

module.exports = {
  PLAN_IDS,
  PAID_PLAN_IDS,
  PLAN_DEFS,
  TRIAL_DEFAULTS,
  planDef,
  tierPriceNgn,
  tierPriceMinor,
  tierPeriodDays,
  isPaidActive,
  isTrialActive,
  trialCalendarDaysLeft,
  resolveEntitlements,
  canUse,
  hasUnlimitedInvoices,
  publicTier,
  allPublicTiers,
};
