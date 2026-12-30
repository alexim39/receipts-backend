const User = require('../models/User');
const Invoice = require('../models/Invoice');
const {
  FREE_MONTHLY_LIMIT,
  PRO_PERIOD_DAYS,
  SOFT_DELETE_RETENTION_DAYS,
  currencySymbol,
  proPriceMinor,
  proPriceNgn,
} = require('../utils/constants');
const { monthRangeWAT, todayWAT, addDays } = require('../utils/dates');
const { AppError } = require('../utils/AppError');
const { purgeOrphanedMedia } = require('../utils/storage');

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
  const plan = user.plan === 'pro' ? 'pro' : 'free';
  const limit = plan === 'pro' ? null : FREE_MONTHLY_LIMIT;
  return {
    plan,
    limit,
    used,
    remaining: plan === 'pro' ? null : Math.max(0, FREE_MONTHLY_LIMIT - used),
    month,
    resetsOn,
  };
}

/** Throw a friendly 402 when a free-plan user has exhausted the monthly allowance. */
async function ensureQuota(user, now = new Date()) {
  if (user.plan === 'pro') return;
  const { used, resetsOn } = await countMonthlyFinalized(user._id, now);
  if (used >= FREE_MONTHLY_LIMIT) {
    throw new AppError(
      402,
      'PLAN_LIMIT_REACHED',
      `You've used all ${FREE_MONTHLY_LIMIT} free invoices this month. Upgrade to Pro for unlimited invoices, or wait until ${resetsOn}.`,
      {
        meta: {
          plan: 'free',
          limit: FREE_MONTHLY_LIMIT,
          used,
          resetsAt: resetsOn,
        },
      }
    );
  }
}

/**
 * Activate/extend Pro. Extends from the existing renewal date when already Pro.
 */
async function activatePro(user, days = PRO_PERIOD_DAYS, now = new Date()) {
  const currentRenewal = user.planRenewsAt ? new Date(user.planRenewsAt).getTime() : 0;
  const base = user.plan === 'pro' && currentRenewal > now.getTime() ? currentRenewal : now.getTime();
  user.plan = 'pro';
  user.planRenewsAt = new Date(base + days * 86400000);
  await user.save();
  return user;
}

/** Downgrade users whose Pro period has ended. Returns the updated user. */
async function expireIfNeeded(user, now = new Date()) {
  if (user.plan === 'pro' && user.planRenewsAt && user.planRenewsAt.getTime() <= now.getTime()) {
    user.plan = 'free';
    user.planRenewsAt = null;
    await user.save();
  }
  return user;
}

/**
 * Daily maintenance (cron 08:00 WAT):
 *  - downgrade expired Pro plans (data preserved)
 *  - purge invoices soft-deleted more than 30 days ago
 *  - report how many unpaid invoices are due/overdue (for reminder prompts)
 */
async function runDailyMaintenance(now = new Date()) {
  const expired = await User.updateMany(
    { plan: 'pro', planRenewsAt: { $ne: null, $lte: now } },
    { $set: { plan: 'free', planRenewsAt: null } }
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

  // Delete media files that are no longer referenced by any business profile
  // (replaced logos/stamps, failed uploads, deleted accounts).
  let orphanedMediaPurged = 0;
  try {
    const media = await purgeOrphanedMedia();
    orphanedMediaPurged = (media.cloudinaryDeleted || 0) + (media.localDeleted || 0);
  } catch (err) {
    console.warn('[maintenance] media purge skipped:', err.message);
  }

  return {
    expiredProPlans: expired.modifiedCount || 0,
    purgedInvoices: purged.deletedCount || 0,
    remindersDue,
    orphanedMediaPurged,
  };
}

function pricingPayload(paymentsConfigured) {
  return {
    free: {
      name: 'Free',
      limit: FREE_MONTHLY_LIMIT,
      priceMinor: 0,
      priceNgn: 0,
      currency: 'NGN',
      currencySymbol: currencySymbol('NGN'),
      period: 'month',
      features: [
        `Up to ${FREE_MONTHLY_LIMIT} invoices or receipts each month`,
        'All 3 receipt designs',
        'Share by WhatsApp, email or link',
        'Public customer view with PDF download',
      ],
    },
    pro: {
      name: 'Pro',
      limit: null,
      priceMinor: proPriceMinor(),
      priceNgn: proPriceNgn(),
      currency: 'NGN',
      currencySymbol: currencySymbol('NGN'),
      period: 'month',
      features: [
        'All free tier features',
        'Unlimited invoices & receipts',
        'Share by SMS too',
        'Your custom logo, stamp or signature image',
        'Payment reminders',
        'Priority WhatsApp support',
      ],
    },
    paymentsConfigured: !!paymentsConfigured,
    supportWhatsapp: process.env.SUPPORT_WHATSAPP || '',
  };
}

module.exports = {
  countMonthlyFinalized,
  getQuota,
  ensureQuota,
  activatePro,
  expireIfNeeded,
  runDailyMaintenance,
  pricingPayload,
};
