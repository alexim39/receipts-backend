/**
 * Single source of truth for plan tiers, pricing and entitlements.
 *
 * Backwards-compatibility notes:
 *  - `safeUser().plan` remains the stored plan id ('free' | 'starter' | 'pro' | 'business').
 *  - An active 14-day trial on a free account resolves to Pro entitlements (`isTrial: true`).
 *  - Legacy Pro accounts (plan: 'pro', planRenewsAt in the future or null) keep working unchanged.
 */
const {
  FREE_MONTHLY_LIMIT,
  TRIAL_DAYS,
  TRIAL_PLAN,
  TRIAL_SMS_FAIR_USE,
  PLAN_IDS,
  PAID_PLAN_IDS,
  currencySymbol,
  proPriceNgn,
  proPriceMinor,
} = require('../utils/constants');
const { TEMPLATE_CATALOGUE, canUseTemplate } = require('../utils/templates');

const STARTER_PRICE_NGN = 1000;
const STARTER_ANNUAL_NGN = 10000;
const BUSINESS_PRICE_NGN = 7500;
const BUSINESS_ANNUAL_NGN = 75000;
const PRO_ANNUAL_MULTIPLIER = 10; // 2 months free on annual

const FREE_FEATURES = [
  `Up to ${FREE_MONTHLY_LIMIT} invoices or receipts each month`,
  'All 3 base receipt designs',
  'Share by WhatsApp, email or link',
  'Public customer view with PDF download',
];

const STARTER_FEATURES = [
  'All free tier features',
  'Up to 50 invoices or receipts each month',
  'Share by SMS too',
  'Your custom logo, stamp or signature image',
  'Automatic payment reminders by email & SMS',
  'Online payments on invoice links (1% fee)',
];

const PRO_FEATURES = [
  'All free tier features',
  'Unlimited invoices & receipts',
  '8 receipt designs incl. Metro Minimal, Emerald Bold, Executive Letterhead, Global Invoice & Studio Serif',
  'Share by SMS too',
  'Your custom logo, stamp or signature image',
  'Payment reminders',
  'Priority WhatsApp support',
  'No “Powered by Receipts.online” footer on your receipts',
  'Higher reminder SMS allowance (100 a month)',
  'Lower online payment fee (0.75%)',
];

const BUSINESS_FEATURES = [
  'All Pro features',
  'Team & locations: staff logins & multiple branches (up to 5 staff, 3 locations)',
  'All 10 receipt designs incl. exclusive Heritage Booklet & Noir Prestige',
  'CSV export of invoices & payments',
  'Higher reminder SMS allowance (300 a month)',
  'Lowest online payment fee (0.55%)',
  'Priority WhatsApp support',
];

const PLAN_DEFS = {
  free: {
    id: 'free',
    name: 'Free',
    tagline: 'For getting started',
    monthlyPriceNgn: 0,
    annualPriceNgn: 0,
    monthlyInvoiceLimit: FREE_MONTHLY_LIMIT,
    features: FREE_FEATURES,
    entitlements: {
      customBranding: false,
      smsSharing: false,
      automatedReminders: false,
      hideFooter: false,
      csvExport: false,
      prioritySupport: false,
      premiumTemplates: false,
      businessTemplates: false,
      /** Staff accounts & locations: Business plan, plus the 14-day Pro trial (resolved below). */
      teamManagement: false,
      onlinePayments: true,
      onlineFeeBps: 125,
      reminderSmsPerMonth: 0,
    },
  },
  starter: {
    id: 'starter',
    name: 'Starter',
    tagline: 'For a growing shop',
    monthlyPriceNgn: STARTER_PRICE_NGN,
    annualPriceNgn: STARTER_ANNUAL_NGN,
    monthlyInvoiceLimit: 50,
    features: STARTER_FEATURES,
    entitlements: {
      customBranding: true,
      smsSharing: true,
      automatedReminders: true,
      hideFooter: false,
      csvExport: false,
      prioritySupport: false,
      premiumTemplates: false,
      businessTemplates: false,
      teamManagement: false,
      onlinePayments: true,
      onlineFeeBps: 100,
      reminderSmsPerMonth: 30,
    },
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    tagline: 'For busy businesses that invoice every day',
    monthlyPriceNgn: proPriceNgn(),
    annualPriceNgn: proPriceNgn() * PRO_ANNUAL_MULTIPLIER,
    monthlyInvoiceLimit: null,
    features: PRO_FEATURES,
    entitlements: {
      customBranding: true,
      smsSharing: true,
      automatedReminders: true,
      hideFooter: true,
      csvExport: false,
      prioritySupport: true,
      premiumTemplates: true,
      businessTemplates: false,
      teamManagement: false,
      onlinePayments: true,
      onlineFeeBps: 75,
      reminderSmsPerMonth: 100,
    },
  },
  business: {
    id: 'business',
    name: 'Business',
    tagline: 'For teams & multi-location businesses',
    monthlyPriceNgn: BUSINESS_PRICE_NGN,
    annualPriceNgn: BUSINESS_ANNUAL_NGN,
    monthlyInvoiceLimit: null,
    features: BUSINESS_FEATURES,
    entitlements: {
      customBranding: true,
      smsSharing: true,
      automatedReminders: true,
      hideFooter: true,
      csvExport: true,
      prioritySupport: true,
      premiumTemplates: true,
      businessTemplates: true,
      teamManagement: true,
      onlinePayments: true,
      onlineFeeBps: 55,
      reminderSmsPerMonth: 300,
    },
  },
};

function planDef(tier) {
  return PLAN_DEFS[tier] || PLAN_DEFS.free;
}

/** Price of a tier for a billing period, in whole Naira and in minor units. */
function tierPriceNgn(tier, period = 'monthly') {
  const def = planDef(tier);
  if (def.id === 'free') return 0;
  if (period === 'annual') return def.annualPriceNgn;
  if (def.id === 'pro') return proPriceNgn();
  return def.monthlyPriceNgn;
}

function tierPriceMinor(tier, period = 'monthly') {
  if (planDef(tier).id === 'pro' && (period || 'monthly') !== 'annual') return proPriceMinor();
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

/**
 * Resolve everything the API and UI need to know about a user's plan.
 * Pure function — safe to call from serializers, middleware and jobs.
 */
function resolveEntitlements(user, now = new Date()) {
  const rawPlan = user && PLAN_IDS.includes(user.plan) ? user.plan : 'free';
  const paidActive = isPaidActive(user, now);
  const trialActive = isTrialActive(user, now);
  const effectivePlan = paidActive ? rawPlan : trialActive ? TRIAL_PLAN : 'free';
  const def = planDef(effectivePlan);
  const trialEndsAt = user && user.trialEndsAt ? new Date(user.trialEndsAt) : null;
  const trialUsed = !!(user && user.trialUsedAt);
  const trialDaysLeft = trialActive ? trialCalendarDaysLeft(trialEndsAt, now) : 0;

  return {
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
        ? Math.min(def.entitlements.reminderSmsPerMonth || TRIAL_SMS_FAIR_USE, TRIAL_SMS_FAIR_USE)
        : def.entitlements.reminderSmsPerMonth,
    },
    // The 14-day Pro trial also unlocks Team & locations (staff accounts + branches).
    // Paid Pro/Starter/Free do not: team access is a Business-plan feature (or an active trial).
    features: { ...def.entitlements, ...(trialActive ? { teamManagement: true } : {}) },
    trial: {
      enabled: true,
      days: TRIAL_DAYS,
      plan: TRIAL_PLAN,
      smsFairUse: TRIAL_SMS_FAIR_USE,
      active: trialActive,
      used: trialUsed,
      startedAt: user && user.trialStartedAt ? user.trialStartedAt : null,
      endsAt: user && user.trialEndsAt ? user.trialEndsAt : null,
      // Whole WAT calendar days remaining: 14 on sign-up day, 13 the next day, … 0 on the final day.
      daysLeft: trialDaysLeft,
      endsToday: trialActive && trialDaysLeft === 0,
      // True once a sign-up trial has run out and the account is back on its own (Free) plan.
      expired: !trialActive && trialUsed && rawPlan === 'free' && !!trialEndsAt,
      available: rawPlan === 'free' && !trialUsed && !trialActive,
    },
  };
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
    templates: TEMPLATE_CATALOGUE.filter((t) => canUseTemplate(t.id, def.id)).map((t) => t.id),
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
  TRIAL_DEFAULTS: { days: TRIAL_DAYS, plan: TRIAL_PLAN, smsFairUse: TRIAL_SMS_FAIR_USE },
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
