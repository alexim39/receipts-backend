const User = require('../models/User');
const Invoice = require('../models/Invoice');
const {
  FREE_MONTHLY_LIMIT,
  PRO_PERIOD_DAYS,
  TRIAL_DAYS,
  TRIAL_PLAN,
  TRIAL_SMS_FAIR_USE,
  SOFT_DELETE_RETENTION_DAYS,
  PAID_PLAN_IDS,
  currencySymbol,
  proPriceNgn,
  proPriceMinor,
} = require('../utils/constants');
const { monthRangeWAT, todayWAT, addDays } = require('../utils/dates');
const { AppError } = require('../utils/AppError');
const { publicTemplateCatalogue } = require('../utils/templates');
const entitlements = require('./entitlements');

/** Count finalized (non-draft) invoices created in the current WAT month. */
async function countMonthlyFinalized(userId, now = new Date()) {
  const range = monthRangeWAT(undefined, now);
  const used = await Invoice.countDocuments({
    userId,
    isDraft: false,
    finalizedAt: { $gte: range.start, $lt: range.end },
  });
  return { used, month: range.month, resetsOn: range.resetsOn, start: range.start, end: range.end };
}

async function getQuota(user, now = new Date()) {
  const { used, month, resetsOn } = await countMonthlyFinalized(user._id, now);
  const ent = entitlements.resolveEntitlements(user, now);
  const limit = ent.limits.monthlyInvoices;
  return {
    plan: ent.effectivePlan,
    planName: ent.planName,
    isTrial: ent.isTrial,
    isPaid: ent.isPaid,
    trialEndsAt: ent.trial.endsAt,
    limit,
    used,
    remaining: limit === null ? null : Math.max(0, limit - used),
    month,
    resetsOn,
  };
}

/** Throw a friendly 402 when the account has exhausted its monthly invoice allowance. */
async function ensureQuota(user, now = new Date()) {
  const ent = entitlements.resolveEntitlements(user, now);
  const limit = ent.limits.monthlyInvoices;
  if (limit === null) return;
  const { used, resetsOn } = await countMonthlyFinalized(user._id, now);
  if (used >= limit) {
    const message =
      ent.effectivePlan === 'free'
        ? `You've used all ${limit} free invoices this month. Upgrade to Starter or Pro for more, or wait until ${resetsOn}.`
        : `You've used all ${limit} invoices on the ${ent.planName} plan this month. Upgrade to Pro for unlimited invoices, or wait until ${resetsOn}.`;
    throw new AppError(402, 'PLAN_LIMIT_REACHED', message, {
      meta: {
        plan: ent.effectivePlan,
        limit,
        used,
        resetsAt: resetsOn,
        trialAvailable: ent.trial.available,
      },
    });
  }
}

/**
 * Start the one-time 14-day Pro trial. New accounts get it automatically at sign-up
 * (first successful phone verification in auth.routes verify-otp / otp login), so every
 * app feature is unlocked for 14 days from sign-up. Still safe to call elsewhere: the
 * manual endpoint (POST /api/v1/payments/trial) and the first-invoice hook reuse it as an
 * idempotent fallback for legacy accounts. After trialEndsAt the account resolves to Free
 * automatically unless a paid tier was chosen.
 */
async function startTrialIfEligible(user, now = new Date()) {
  if (!user) return false;
  if (String(process.env.TRIAL_DISABLED || '').toLowerCase() === 'true') return false;
  if (user.plan !== 'free') return false;
  if (user.trialUsedAt || user.trialEndsAt) return false;
  user.trialUsedAt = true;
  user.trialStartedAt = now;
  user.trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * 86400000);
  await user.save();
  return true;
}

/**
 * Activate or extend a paid tier.
 * Time is added on top of the latest of: now, an unexpired paid period, or an unexpired
 * trial — so paying during a trial never loses the remaining trial days.
 */
async function activatePlan(user, tier = 'pro', options = {}, now = new Date()) {
  if (!PAID_PLAN_IDS.includes(tier)) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Choose a valid plan.');
  }
  const period = options.period === 'annual' ? 'annual' : 'monthly';
  const requestedDays = Number(options.days);
  const durationDays =
    Number.isFinite(requestedDays) && requestedDays > 0 ? Math.round(requestedDays) : entitlements.tierPeriodDays(tier, period);

  const currentRenewal = user.planRenewsAt ? new Date(user.planRenewsAt).getTime() : 0;
  const trialEnd = user.trialEndsAt ? new Date(user.trialEndsAt).getTime() : 0;
  const candidates = [now.getTime()];
  if (PAID_PLAN_IDS.includes(user.plan) && currentRenewal > now.getTime()) candidates.push(currentRenewal);
  if (user.plan === 'free' && trialEnd > now.getTime()) candidates.push(trialEnd);
  const base = Math.max(...candidates);

  user.plan = tier;
  user.planPeriod = period;
  user.planRenewsAt = new Date(base + durationDays * 86400000);
  await user.save();
  return user;
}

/** Backwards-compatible helper used by Paystack webhook/verify flows. */
async function activatePro(user, days = PRO_PERIOD_DAYS, now = new Date()) {
  return activatePlan(user, 'pro', { days }, now);
}

/** Downgrade users whose paid period ended. Returns the updated user. */
async function expireIfNeeded(user, now = new Date()) {
  if (
    PAID_PLAN_IDS.includes(user.plan) &&
    user.planRenewsAt &&
    new Date(user.planRenewsAt).getTime() <= now.getTime()
  ) {
    user.plan = 'free';
    user.planRenewsAt = null;
    user.planPeriod = 'monthly';
    await user.save();
  }
  return user;
}

/**
 * Daily maintenance (cron 08:00 WAT):
 *  - downgrade expired paid plans (data preserved)
 *  - purge invoices soft-deleted more than 30 days ago
 *  - report how many unpaid invoices are due/overdue (for reminder prompts)
 */
async function runDailyMaintenance(now = new Date()) {
  const expired = await User.updateMany(
    { plan: { $in: PAID_PLAN_IDS }, planRenewsAt: { $ne: null, $lte: now } },
    { $set: { plan: 'free', planRenewsAt: null, planPeriod: 'monthly' } }
  );

  const cutoff = new Date(now.getTime() - SOFT_DELETE_RETENTION_DAYS * 86400000);
  const purged = await Invoice.deleteMany({ isDeleted: true, deletedAt: { $lte: cutoff } });

  const today = todayWAT(now);
  const soon = addDays(today, 3);
  const remindersDue = await Invoice.countDocuments({
    isDraft: false,
    isDeleted: false,
    status: { $in: ['UNPAID', 'PARTIAL'] },
    dueDate: { $type: 'string', $lte: soon },
  });

  const expiredCount = expired.modifiedCount || 0;
  return {
    expiredPlans: expiredCount,
    expiredProPlans: expiredCount,
    purgedInvoices: purged.deletedCount || 0,
    remindersDue,
  };
}

function pricingPayload(paymentsConfigured) {
  const currency = 'NGN';
  const symbol = currencySymbol(currency);
  return {
    free: {
      name: 'Free',
      limit: FREE_MONTHLY_LIMIT,
      priceMinor: 0,
      priceNgn: 0,
      currency,
      currencySymbol: symbol,
      period: 'month',
      features: entitlements.PLAN_DEFS.free.features,
    },
    pro: {
      name: 'Pro',
      limit: null,
      priceMinor: proPriceMinor(),
      priceNgn: proPriceNgn(),
      currency,
      currencySymbol: symbol,
      period: 'month',
      features: entitlements.PLAN_DEFS.pro.features,
    },
    tiers: entitlements.allPublicTiers(),
    templates: publicTemplateCatalogue(),
    trial: {
      enabled: String(process.env.TRIAL_DISABLED || '').toLowerCase() !== 'true',
      days: TRIAL_DAYS,
      plan: TRIAL_PLAN,
      smsFairUse: TRIAL_SMS_FAIR_USE,
    },
    paymentsConfigured: !!paymentsConfigured,
    supportWhatsapp: process.env.SUPPORT_WHATSAPP || '',
  };
}

module.exports = {
  countMonthlyFinalized,
  getQuota,
  ensureQuota,
  startTrialIfEligible,
  activatePlan,
  activatePro,
  expireIfNeeded,
  runDailyMaintenance,
  pricingPayload,
};
