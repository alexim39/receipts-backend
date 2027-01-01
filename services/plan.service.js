const User = require('../models/User');
const Invoice = require('../models/Invoice');
const {
  PRO_PERIOD_DAYS,
  SOFT_DELETE_RETENTION_DAYS,
  PAID_PLAN_IDS,
  currencySymbol,
} = require('../utils/constants');
const { monthRangeWAT, todayWAT, addDays } = require('../utils/dates');
const { AppError } = require('../utils/AppError');
const { publicTemplateCatalogue } = require('../utils/templates');
const entitlements = require('./entitlements');
const platformConfig = require('./platformConfig.service');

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
  const settings = platformConfig.getSettings();
  if (!settings.trialEnabled) return false;
  if (user.plan !== 'free') return false;
  if (user.trialUsedAt || user.trialEndsAt) return false;
  const trialDays = Number.isFinite(Number(settings.trialDays)) && Number(settings.trialDays) > 0 ? Math.round(Number(settings.trialDays)) : 14;
  user.trialUsedAt = true;
  user.trialStartedAt = now;
  user.trialEndsAt = new Date(now.getTime() + trialDays * 86400000);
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

/* ------------------------------------------------------------------ */
/* Fair plan changes: unused-time credit, transparent quotes            */
/* ------------------------------------------------------------------ */

const DAY_MS = 86400000;
const TIER_RANK = { free: 0, starter: 1, pro: 2, business: 3 };

function formatWatDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-NG', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' }).format(d);
  } catch {
    return d.toDateString();
  }
}

/**
 * Quote a self-serve plan purchase/change without mutating anything.
 *
 * Rules (designed so a user never loses money already paid):
 *  - Free / expired / legacy paid without an expiry: full price, starts now.
 *  - Active free trial: full price, paid period starts after the trial ends (trial days are kept).
 *  - Paid plan, same tier + same period: "extend" — full price, adds another period on top of the
 *    current renewal date.
 *  - Paid plan, higher tier or monthly→annual: unused time on the current plan is valued at the
 *    current plan's price (remaining days ÷ period days), capped at one period, and credited
 *    against the new plan price.
 *      • credit < new price → pay (new price − credit) today; new plan starts now, full new period.
 *      • credit ≥ new price → pay ₦0 today; the whole credit converts to days on the new plan at
 *        the new plan's rate (so no value is forfeited; period may be longer than a standard cycle).
 *  - DOWNSHIFTS (lower tier, or annual→monthly on the same tier) are not allowed mid-cycle — the
 *    user keeps the current plan until it ends instead of forfeiting prepaid time.
 */
function quotePlanChange(user, body = {}, now = new Date()) {
  const tier = PAID_PLAN_IDS.includes(body.tier) ? body.tier : 'pro';
  const period = body.period === 'annual' ? 'annual' : 'monthly';
  const def = entitlements.planDef(tier);
  const listPriceMinor = entitlements.tierPriceMinor(tier, period);
  const periodDays = entitlements.tierPeriodDays(tier, period);
  const nowMs = now.getTime();
  const ent = entitlements.resolveEntitlements(user, now);
  const paidActive = entitlements.isPaidActive(user, now);
  const fromRenewsAt = user && user.planRenewsAt ? new Date(user.planRenewsAt) : null;
  const timedPaid = !!(paidActive && fromRenewsAt && fromRenewsAt.getTime() > nowMs);
  const fromPeriod = timedPaid && user.planPeriod === 'annual' ? 'annual' : 'monthly';

  const quote = {
    tier,
    period,
    tierName: def.name,
    periodLabel: period === 'annual' ? 'year' : 'month',
    periodDays,
    currency: 'NGN',
    currencySymbol: currencySymbol('NGN'),
    listPriceMinor,
    creditMinor: 0,
    amountDueMinor: listPriceMinor,
    creditDays: 0,
    allowed: true,
    changeType: 'new',
    actionLabel: `Upgrade to ${def.name}`,
    fromTier: timedPaid ? user.plan : 'free',
    fromPeriod: timedPaid ? fromPeriod : 'monthly',
    fromRenewsAt: timedPaid ? fromRenewsAt : null,
    fromPriceMinor: 0,
    remainingDays: 0,
    preserveTrial: false,
    trialEndsAt: null,
    startsAt: new Date(nowMs),
    renewsAt: new Date(nowMs + periodDays * DAY_MS),
    reason: '',
    blockedReason: '',
    currentPlan: {
      tier: timedPaid ? user.plan : 'free',
      period: timedPaid ? fromPeriod : 'monthly',
      renewsAt: timedPaid ? fromRenewsAt : null,
      isPaid: paidActive,
      isTrial: ent.isTrial,
      trialEndsAt: ent.trial.endsAt || null,
      effectivePlan: ent.effectivePlan,
    },
  };

  if (timedPaid) {
    const fromTier = user.plan;
    const fromName = entitlements.planDef(fromTier).name;
    const fromPriceMinor = entitlements.tierPriceMinor(fromTier, fromPeriod);
    const fromPeriodDays = entitlements.tierPeriodDays(fromTier, fromPeriod);
    const remainingMs = Math.max(0, fromRenewsAt.getTime() - nowMs);
    quote.fromPriceMinor = fromPriceMinor;
    quote.remainingDays = Math.ceil(remainingMs / DAY_MS);

    const currentRank = TIER_RANK[fromTier] || 0;
    const targetRank = TIER_RANK[tier] || 0;
    const sameTier = tier === fromTier;
    const samePeriod = period === fromPeriod;

    if (sameTier && samePeriod) {
      quote.changeType = 'extend';
      quote.amountDueMinor = listPriceMinor;
      quote.startsAt = fromRenewsAt;
      quote.renewsAt = new Date(fromRenewsAt.getTime() + periodDays * DAY_MS);
      quote.actionLabel = `Extend ${def.name} +${periodDays} days`;
      quote.reason = `Keeps your current plan and adds another ${periodDays} days from ${formatWatDate(fromRenewsAt)}.`;
      return quote;
    }

    if (targetRank < currentRank || (sameTier && fromPeriod === 'annual' && period === 'monthly')) {
      quote.allowed = false;
      quote.changeType = 'blocked';
      quote.actionLabel = 'Not available yet';
      quote.startsAt = null;
      quote.renewsAt = fromRenewsAt;
      quote.blockedReason =
        targetRank < currentRank
          ? `You're on ${fromName} until ${formatWatDate(fromRenewsAt)}. Downgrades are available when your current plan ends — your remaining time stays active until then.`
          : `You're on ${fromName} annual until ${formatWatDate(fromRenewsAt)}. Switching to monthly is available when your annual plan ends — nothing is lost.`;
      return quote;
    }

    // Allowed paid change: higher tier, or same tier monthly → annual.
    const creditRaw = fromPriceMinor * (remainingMs / (fromPeriodDays * DAY_MS));
    const creditMinor = Math.max(0, Math.min(fromPriceMinor, Math.round(creditRaw)));
    quote.creditMinor = creditMinor;
    quote.changeType = sameTier ? 'period_upgrade' : 'upgrade';
    quote.actionLabel = sameTier ? `Switch to ${def.name} annual` : `Upgrade to ${def.name}`;
    quote.reason = creditMinor > 0 ? `Unused ${fromName} time is credited toward ${def.name} — nothing you paid is lost.` : `${def.name} starts immediately.`;
    if (creditMinor < listPriceMinor) {
      quote.amountDueMinor = listPriceMinor - creditMinor;
      quote.renewsAt = new Date(nowMs + periodDays * DAY_MS);
    } else {
      // Credit covers the new plan in full (and possibly more): convert the full credit to days.
      quote.amountDueMinor = 0;
      const durationMs = Math.floor((periodDays * DAY_MS * creditMinor) / listPriceMinor);
      quote.creditDays = Math.max(1, Math.floor(durationMs / DAY_MS));
      quote.renewsAt = new Date(nowMs + Math.max(DAY_MS, durationMs));
    }
    return quote;
  }

  if (ent.isTrial && ent.trial.endsAt) {
    const trialEnd = new Date(ent.trial.endsAt);
    quote.preserveTrial = true;
    quote.trialEndsAt = trialEnd;
    quote.startsAt = trialEnd;
    quote.renewsAt = new Date(trialEnd.getTime() + periodDays * DAY_MS);
    quote.reason = 'Your free trial days stay free — your paid plan starts when the trial ends.';
  }
  return quote;
}

/** Quotes for every paid tier in one billing period (used by the Upgrade page). */
function quotesForPeriod(user, rawPeriod = 'monthly', now = new Date()) {
  const period = rawPeriod === 'annual' ? 'annual' : 'monthly';
  const quotes = {};
  for (const tier of PAID_PLAN_IDS) quotes[tier] = quotePlanChange(user, { tier, period }, now);
  return { period, quotes };
}

/**
 * Apply a frozen PlanOrder snapshot to a user (mutates and saves the user, does not touch the order).
 * The order's quote fields are authoritative so verify/webhook cannot disagree with checkout.
 */
function applyPlanOrder(user, order, now = new Date()) {
  const days = Number(order.periodDays) || entitlements.tierPeriodDays(order.toTier, order.toPeriod);
  const nowMs = now.getTime();
  let renewsMs;
  if (order.changeType === 'extend') {
    const candidates = [nowMs];
    if (order.fromRenewsAt) candidates.push(new Date(order.fromRenewsAt).getTime());
    if (user.plan === order.toTier && user.planPeriod === order.toPeriod && user.planRenewsAt) {
      candidates.push(new Date(user.planRenewsAt).getTime());
    }
    renewsMs = Math.max(...candidates) + days * DAY_MS;
  } else if (order.changeType === 'upgrade' || order.changeType === 'period_upgrade') {
    const credit = Number(order.creditMinor) || 0;
    const due = Number(order.amountDueMinor) || 0;
    const list = Number(order.listPriceMinor) || 0;
    if (due === 0 && credit > 0 && list > 0) {
      // Credit covered the new plan in full: whole credit converts into time on the new plan.
      const durationMs = Math.floor((days * DAY_MS * credit) / list);
      renewsMs = nowMs + Math.max(DAY_MS, durationMs);
    } else {
      renewsMs = nowMs + days * DAY_MS;
    }
  } else {
    // New subscription: keep any remaining free trial days as free time first.
    const trialEnd = order.preserveTrial && order.trialEndsAt ? new Date(order.trialEndsAt) : null;
    const baseMs = trialEnd && trialEnd.getTime() > nowMs ? trialEnd.getTime() : nowMs;
    renewsMs = baseMs + days * DAY_MS;
  }
  user.plan = order.toTier;
  user.planPeriod = order.toPeriod;
  user.planRenewsAt = new Date(renewsMs);
  return user.save();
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
  // Normal user-deleted (trash) invoices are purged after 30 days. Invoices retained from a
  // deleted account (accountDeleted) stay as financial/audit records for counterparties.
  const purged = await Invoice.deleteMany({
    isDeleted: true,
    accountDeleted: { $ne: true },
    deletedAt: { $lte: cutoff },
  });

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
  const settings = platformConfig.getSettings();
  const plans = platformConfig.getPlans();
  const free = plans.free;
  const pro = plans.pro;
  return {
    free: {
      name: free.name,
      limit: free.monthlyInvoiceLimit,
      priceMinor: entitlements.tierPriceMinor('free', 'monthly'),
      priceNgn: entitlements.tierPriceNgn('free', 'monthly'),
      currency,
      currencySymbol: symbol,
      period: 'month',
      features: free.features,
    },
    pro: {
      name: pro.name,
      limit: pro.monthlyInvoiceLimit,
      priceMinor: entitlements.tierPriceMinor('pro', 'monthly'),
      priceNgn: entitlements.tierPriceNgn('pro', 'monthly'),
      currency,
      currencySymbol: symbol,
      period: 'month',
      features: pro.features,
    },
    tiers: entitlements.allPublicTiers(),
    templates: publicTemplateCatalogue(),
    trial: {
      enabled: !!settings.trialEnabled,
      days: settings.trialDays,
      plan: settings.trialPlan,
      smsFairUse: settings.trialSmsFairUse,
    },
    platform: platformConfig.getPublicPlatformConfig(),
    paymentsConfigured: !!paymentsConfigured,
    supportWhatsapp: settings.supportWhatsapp || process.env.SUPPORT_WHATSAPP || '',
  };
}

module.exports = {
  countMonthlyFinalized,
  getQuota,
  ensureQuota,
  startTrialIfEligible,
  activatePlan,
  activatePro,
  quotePlanChange,
  quotesForPeriod,
  applyPlanOrder,
  expireIfNeeded,
  runDailyMaintenance,
  pricingPayload,
};
