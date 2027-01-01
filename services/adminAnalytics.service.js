/**
 * Admin decision-support analytics + advice engine.
 * Everything is computed from live database data (no mock series) and is intentionally
 * currency-aware and owner-scoped (staff logins excluded from owner counts).
 */
const User = require('../models/User');
const BusinessProfile = require('../models/BusinessProfile');
const Invoice = require('../models/Invoice');
const PaymentAccount = require('../models/PaymentAccount');
const PaymentFlag = require('../models/PaymentFlag');
const PlanOrder = require('../models/PlanOrder');
const ReminderLog = require('../models/ReminderLog');
const Job = require('../models/Job');
const WebhookEvent = require('../models/WebhookEvent');
const ReferralVisit = require('../models/ReferralVisit');
const AppInstallEvent = require('../models/AppInstallEvent');
const SearchMiss = require('../models/SearchMiss');
const AuditLog = require('../models/AuditLog');
const entitlements = require('./entitlements');
const platformConfig = require('./platformConfig.service');
const { monthRangeWAT, todayWAT } = require('../utils/dates');
const { WAT_OFFSET_MS } = require('../utils/dates');

const PLAN_IDS = ['free', 'starter', 'pro', 'business'];
const DAY_MS = 86400000;

function watDateString(date) {
  return new Date(date.getTime() + WAT_OFFSET_MS).toISOString().slice(0, 10);
}

function pct(part, total) {
  if (!total || total <= 0) return null;
  return Math.round((part / total) * 1000) / 10;
}

function fmtPct(value) {
  if (value === null || value === undefined) return '—';
  return `${Number(value).toFixed(1).replace(/\.0$/, '')}%`;
}

function adviceBuilder() {
  const items = [];
  let seq = 0;
  function add(severity, category, title, insight, recommendation, metric, actionLabel, actionPath, actionQuery = {}) {
    seq += 1;
    items.push({
      id: `${category}-${seq}`,
      severity,
      category,
      title,
      insight,
      recommendation,
      metric,
      actionLabel,
      actionPath,
      actionQuery: actionQuery || {},
    });
  }
  return { items, add };
}

async function buildAnalytics({ days = 30, now = new Date() } = {}) {
  const rangeDays = Math.min(180, Math.max(1, Number(days) || 30));
  const start = new Date(now.getTime() - rangeDays * DAY_MS);
  const prevStart = new Date(start.getTime() - rangeDays * DAY_MS);
  const last24h = new Date(now.getTime() - DAY_MS);
  const startDay = watDateString(start);
  const prevStartDay = watDateString(prevStart);
  const month = monthRangeWAT(undefined, now);
  const monthKey = month.month;
  const settings = platformConfig.getSettings();
  const plans = platformConfig.getPlans();

  const ownerSelect =
    'fullName email phone plan planPeriod planRenewsAt trialEndsAt trialStartedAt trialUsedAt createdAt lastLoginAt reminderSmsMonth reminderSmsUsed entitlementOverrides emailVerified phoneVerified accountStatus acquisition';

  const [
    owners,
    businesses,
    invoiceCurrencyAgg,
    paymentsByMethodAgg,
    paymentsRangeAgg,
    dailyInvoicesAgg,
    dailySignupsAgg,
    dailyVisitsAgg,
    dailyInstallsAgg,
    dailyPaymentsAgg,
    remindersAgg,
    acquisitionRangeAgg,
    acquisitionChannelsAgg,
    appInstallRangeAgg,
    planOrderAgg,
    planOrderStuck,
    planOrderAppliedRange,
    planOrders,
    paymentAccounts,
    openFlags,
    jobAgg,
    webhookAgg,
    searchMissAgg,
    failedLogins24h,
    openClaims,
    deletedInvoiceCount,
    draftInvoiceCount,
    staffBusinessIds,
    monthlyUsageAgg,
    activeInvoiceOwnerIds,
    visitsTotal,
    visitsRange,
    visitsPrev,
  ] = await Promise.all([
    User.find({ accountType: { $ne: 'staff' }, deletedAt: null }).select(ownerSelect).lean(),
    BusinessProfile.find({ deletedAt: null })
      .select('userId businessName currencyCode logoUrl stampOrSignatureUrl automatedReminders onlinePaymentsEnabled templateConfig signatureConfig verifiedAt locations createdAt')
      .lean(),
    Invoice.aggregate([
      { $match: { isDraft: false } },
      { $addFields: { cur: { $ifNull: ['$businessSnapshot.currencyCode', '$currencyCode'] } } },
      {
        $group: {
          _id: '$cur',
          invoices: { $sum: 1 },
          paid: { $sum: { $cond: [{ $eq: ['$status', 'PAID'] }, 1, 0] } },
          partial: { $sum: { $cond: [{ $eq: ['$status', 'PARTIAL'] }, 1, 0] } },
          unpaid: { $sum: { $cond: [{ $eq: ['$status', 'UNPAID'] }, 1, 0] } },
          billedMinor: { $sum: '$grandTotalMinor' },
          collectedMinor: { $sum: '$amountPaidMinor' },
          outstandingMinor: { $sum: '$balanceDueMinor' },
          rangeInvoices: { $sum: { $cond: [{ $gte: ['$finalizedAt', start] }, 1, 0] } },
          rangeBilledMinor: { $sum: { $cond: [{ $gte: ['$finalizedAt', start] }, '$grandTotalMinor', 0] } },
        },
      },
    ]),
    Invoice.aggregate([
      { $match: { isDraft: false } },
      { $unwind: '$payments' },
      {
        $group: {
          _id: {
            method: '$payments.method',
            type: '$payments.type',
            currency: { $ifNull: ['$businessSnapshot.currencyCode', '$currencyCode'] },
          },
          amountMinor: { $sum: '$payments.amountMinor' },
          count: { $sum: 1 },
          feesMinor: {
            $sum: { $cond: [{ $eq: ['$payments.type', 'payment'] }, { $ifNull: ['$payments.platformFeeMinor', 0] }, 0] },
          },
        },
      },
    ]),
    Invoice.aggregate([
      { $match: { isDraft: false } },
      { $unwind: '$payments' },
      { $match: { 'payments.paidAt': { $gte: start } } },
      {
        $group: {
          _id: { currency: { $ifNull: ['$businessSnapshot.currencyCode', '$currencyCode'] }, type: '$payments.type' },
          amountMinor: { $sum: '$payments.amountMinor' },
          count: { $sum: 1 },
        },
      },
    ]),
    Invoice.aggregate([
      { $match: { isDraft: false, finalizedAt: { $gte: start } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$finalizedAt', timezone: 'Africa/Lagos' } },
          count: { $sum: 1 },
        },
      },
    ]),
    User.aggregate([
      { $match: { accountType: { $ne: 'staff' }, deletedAt: null, createdAt: { $gte: start } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Africa/Lagos' } }, count: { $sum: 1 } } },
    ]),
    ReferralVisit.aggregate([{ $match: { day: { $gte: startDay } } }, { $group: { _id: '$day', count: { $sum: 1 } } }]),
    AppInstallEvent.aggregate([
      { $match: { event: 'installed', day: { $gte: startDay } } },
      { $group: { _id: '$day', count: { $sum: 1 } } },
    ]),
    Invoice.aggregate([
      { $match: { isDraft: false } },
      { $unwind: '$payments' },
      { $match: { 'payments.type': 'payment', 'payments.paidAt': { $gte: start } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$payments.paidAt', timezone: 'Africa/Lagos' } },
          amountMinor: { $sum: '$payments.amountMinor' },
        },
      },
    ]),
    ReminderLog.aggregate([
      { $match: { createdAt: { $gte: start } } },
      {
        $group: {
          _id: { status: '$status', channel: '$channel' },
          count: { $sum: 1 },
        },
      },
    ]),
    User.aggregate([
      { $match: { accountType: { $ne: 'staff' }, deletedAt: null, createdAt: { $gte: start }, 'acquisition.capturedAt': { $ne: null } } },
      {
        $group: {
          _id: null,
          signups: { $sum: 1 },
          verified: { $sum: { $cond: ['$phoneVerified', 1, 0] } },
          receiptReferrals: { $sum: { $cond: [{ $eq: ['$acquisition.kind', 'receipt'] }, 1, 0] } },
          campaignReferrals: { $sum: { $cond: [{ $eq: ['$acquisition.kind', 'campaign'] }, 1, 0] } },
        },
      },
    ]),
    User.aggregate([
      { $match: { accountType: { $ne: 'staff' }, deletedAt: null, createdAt: { $gte: start }, 'acquisition.capturedAt': { $ne: null } } },
      {
        $group: {
          _id: {
            kind: '$acquisition.kind',
            ref: '$acquisition.ref',
            utmSource: '$acquisition.utmSource',
            referrerBusinessName: '$acquisition.referrerBusinessName',
            externalReferrer: '$acquisition.externalReferrer',
          },
          signups: { $sum: 1 },
        },
      },
      { $sort: { signups: -1 } },
      { $limit: 50 },
    ]),
    AppInstallEvent.aggregate([{ $match: { day: { $gte: startDay } } }, { $group: { _id: '$event', count: { $sum: 1 } } }]),
    PlanOrder.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    PlanOrder.countDocuments({
      status: { $in: ['pending', 'processing'] },
      createdAt: { $lt: new Date(now.getTime() - 15 * 60 * 1000) },
    }),
    PlanOrder.countDocuments({ status: 'applied', appliedAt: { $gte: start } }),
    PlanOrder.find({ status: { $in: ['failed'] } }).select('reference userId toTier amountDueMinor updatedAt').sort({ updatedAt: -1 }).limit(5).lean(),
    PaymentAccount.find({}).select('userId businessId status subaccountCode feeBpsAtSync bankName accountName connectedAt').lean(),
    PaymentFlag.countDocuments({ status: 'open' }),
    Job.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    WebhookEvent.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    SearchMiss.aggregate([
      { $match: { createdAt: { $gte: start } } },
      { $group: { _id: '$query', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 8 },
    ]),
    AuditLog.countDocuments({ action: 'auth.login_failed', createdAt: { $gte: last24h } }),
    Invoice.countDocuments({ isDraft: false, isDeleted: false, paymentClaimedAt: { $ne: null }, status: { $ne: 'PAID' } }),
    Invoice.countDocuments({ isDraft: false, isDeleted: true }),
    Invoice.countDocuments({ isDraft: true }),
    User.distinct('staffBusinessId', { accountType: 'staff', staffBusinessId: { $ne: null } }),
    Invoice.aggregate([
      { $match: { isDraft: false, finalizedAt: { $gte: month.start, $lt: month.end } } },
      { $group: { _id: '$userId', count: { $sum: 1 } } },
    ]),
    Invoice.distinct('userId', { isDraft: false, finalizedAt: { $gte: start } }),
    ReferralVisit.countDocuments({}),
    ReferralVisit.countDocuments({ day: { $gte: startDay } }),
    ReferralVisit.countDocuments({ day: { $gte: prevStartDay, $lt: startDay } }),
  ]);

  const ownerById = new Map(owners.map((o) => [String(o._id), o]));
  const businessByUserId = new Map(businesses.map((b) => [String(b.userId), b]));
  const accountByUserId = new Map(paymentAccounts.map((a) => [String(a.userId), a]));
  const monthlyUsageByUser = new Map(monthlyUsageAgg.map((r) => [String(r._id), r.count || 0]));
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
  const monthAgo = new Date(now.getTime() - 30 * DAY_MS);
  const staffBizSet = new Set(staffBusinessIds.map(String));

  /* ----- Owners / plan / finance ----- */
  const paidByPlan = { free: 0, starter: 0, pro: 0, business: 0 };
  const accountsByPlan = { free: 0, starter: 0, pro: 0, business: 0 };
  let payingSubscribers = 0;
  let mrrMinor = 0;
  let activeTrials = 0;
  let trialsEnding3d = 0;
  let trialUsedAllTime = 0;
  let trialConverted = 0;
  let expiring7d = 0;
  let expiring30d = 0;
  let eligibleTeamOwners = 0;
  let eligibleReminderOwners = 0;
  let nearQuotaOwners = 0;
  let ownersWithSmsUsage = 0;
  let smsUsedThisMonth = 0;
  let ownersAtSmsCap = 0;
  let signupsRange = 0;
  let signupsPrev = 0;
  let verifiedSignupsRange = 0;
  let paidSignupsRange = 0;
  let trialStartedRange = 0;
  let activeOwners7d = 0;
  let activeOwners30d = 0;
  let newOwnersRangeIds = new Set();
  const activeLogin7d = new Set();
  const activeLogin30d = new Set();
  const payoutOwnerIds = new Set(paymentAccounts.map((a) => String(a.userId)));
  let payoutFeeMismatch = 0;
  let payoutDisabled = 0;

  for (const o of owners) {
    const id = String(o._id);
    const ent = entitlements.resolveEntitlements(o, now);
    const created = o.createdAt ? new Date(o.createdAt).getTime() : 0;
    accountsByPlan[o.plan] = (accountsByPlan[o.plan] || 0) + 1;
    if (created >= start.getTime()) {
      signupsRange += 1;
      newOwnersRangeIds.add(id);
      if (o.phoneVerified) verifiedSignupsRange += 1;
      if (ent.isPaid) paidSignupsRange += 1;
      if (o.trialStartedAt && new Date(o.trialStartedAt).getTime() >= start.getTime()) trialStartedRange += 1;
    } else if (created >= prevStart.getTime() && created < start.getTime()) {
      signupsPrev += 1;
    }
    if (ent.isPaid) {
      payingSubscribers += 1;
      const tier = PLAN_IDS.includes(ent.effectivePlan) ? ent.effectivePlan : 'pro';
      paidByPlan[tier] += 1;
      mrrMinor += entitlements.tierPriceMinor(tier, 'monthly');
      if (o.planRenewsAt) {
        const left = new Date(o.planRenewsAt).getTime() - now.getTime();
        if (left > 0 && left <= 7 * DAY_MS) expiring7d += 1;
        if (left > 0 && left <= 30 * DAY_MS) expiring30d += 1;
      }
    }
    if (ent.isTrial) {
      activeTrials += 1;
      const ends = o.trialEndsAt ? new Date(o.trialEndsAt).getTime() : 0;
      if (ends > now.getTime() && ends - now.getTime() <= 3 * DAY_MS) trialsEnding3d += 1;
    }
    if (o.trialUsedAt) {
      trialUsedAllTime += 1;
      if (ent.isPaid) trialConverted += 1;
    }
    if (ent.features.teamManagement) eligibleTeamOwners += 1;
    if (ent.features.automatedReminders) eligibleReminderOwners += 1;
    const monthlyLimit = ent.limits.monthlyInvoices;
    if (monthlyLimit !== null && monthlyLimit !== undefined) {
      const used = monthlyUsageByUser.get(id) || 0;
      if (used >= Math.ceil(monthlyLimit * 0.8)) nearQuotaOwners += 1;
    }
    const smsCap = ent.limits.reminderSmsPerMonth || 0;
    const smsUsed = o.reminderSmsMonth === monthKey ? o.reminderSmsUsed || 0 : 0;
    if (smsUsed > 0) {
      ownersWithSmsUsage += 1;
      smsUsedThisMonth += smsUsed;
      if (smsCap > 0 && smsUsed >= smsCap) ownersAtSmsCap += 1;
    }
    if (o.lastLoginAt) {
      const t = new Date(o.lastLoginAt).getTime();
      if (t >= weekAgo.getTime()) activeLogin7d.add(id);
      if (t >= monthAgo.getTime()) activeLogin30d.add(id);
    }
  }
  for (const a of paymentAccounts) {
    if (a.status === 'disabled') payoutDisabled += 1;
    const owner = ownerById.get(String(a.userId));
    if (owner) {
      const bps = entitlements.resolveEntitlements(owner, now).features.onlineFeeBps;
      if (a.feeBpsAtSync === null || a.feeBpsAtSync === undefined || a.feeBpsAtSync !== bps) payoutFeeMismatch += 1;
    }
  }
  const activeInvoiceOwnersRange = new Set(activeInvoiceOwnerIds.map(String));
  for (const o of owners) {
    const id = String(o._id);
    if (activeInvoiceOwnersRange.has(id) || activeLogin7d.has(id)) activeOwners7d += 1;
    if (activeInvoiceOwnersRange.has(id) || activeLogin30d.has(id)) activeOwners30d += 1;
  }
  const onboardingGap = [...newOwnersRangeIds].filter((id) => !activeInvoiceOwnersRange.has(id)).length;

  const planMix = PLAN_IDS.filter((p) => p !== 'free').map((p) => ({
    plan: p,
    name: plans[p] ? plans[p].name : p,
    subscribers: paidByPlan[p],
    mrrMinor: paidByPlan[p] * entitlements.tierPriceMinor(p, 'monthly'),
  }));
  const planDistribution = PLAN_IDS.map((p) => ({ plan: p, name: plans[p] ? plans[p].name : p, accounts: accountsByPlan[p] || 0 }));

  /* ----- Collections by currency ----- */
  const rangeCollectedByCurrency = new Map();
  for (const row of paymentsRangeAgg) {
    const cur = row._id.currency || 'NGN';
    const entry = rangeCollectedByCurrency.get(cur) || { paymentsMinor: 0, reversalsMinor: 0 };
    if (row._id.type === 'reversal') entry.reversalsMinor += row.amountMinor || 0;
    else entry.paymentsMinor += row.amountMinor || 0;
    rangeCollectedByCurrency.set(cur, entry);
  }
  const collections = invoiceCurrencyAgg
    .map((row) => {
      const range = rangeCollectedByCurrency.get(row._id) || { paymentsMinor: 0, reversalsMinor: 0 };
      return {
        currency: row._id || 'NGN',
        invoices: row.invoices || 0,
        paid: row.paid || 0,
        partial: row.partial || 0,
        unpaid: row.unpaid || 0,
        billedMinor: row.billedMinor || 0,
        collectedMinor: row.collectedMinor || 0,
        outstandingMinor: row.outstandingMinor || 0,
        rangeInvoices: row.rangeInvoices || 0,
        rangeBilledMinor: row.rangeBilledMinor || 0,
        rangeCollectedMinor: Math.max(0, (range.paymentsMinor || 0) - (range.reversalsMinor || 0)),
      };
    })
    .sort((a, b) => b.collectedMinor - a.collectedMinor);

  /* ----- Payments by method / online ----- */
  const methodMap = new Map();
  const onlineMap = new Map();
  for (const row of paymentsByMethodAgg) {
    const method = row._id.method || 'other';
    const currency = row._id.currency || 'NGN';
    const key = `${method}:${currency}`;
    const entry = methodMap.get(key) || { method, currency, netMinor: 0, payments: 0, reversals: 0 };
    if (row._id.type === 'reversal') {
      entry.netMinor -= row.amountMinor || 0;
      entry.reversals += row.count || 0;
    } else {
      entry.netMinor += row.amountMinor || 0;
      entry.payments += row.count || 0;
    }
    methodMap.set(key, entry);
    if (method === 'online') {
      const o = onlineMap.get(currency) || { currency, grossMinor: 0, refundsMinor: 0, netMinor: 0, feesMinor: 0, paymentsCount: 0, reversalsCount: 0 };
      if (row._id.type === 'reversal') {
        o.refundsMinor += row.amountMinor || 0;
        o.reversalsCount += row.count || 0;
      } else {
        o.grossMinor += row.amountMinor || 0;
        o.paymentsCount += row.count || 0;
        o.feesMinor += row.feesMinor || 0;
      }
      o.netMinor = o.grossMinor - o.refundsMinor;
      onlineMap.set(currency, o);
    }
  }
  const paymentMethods = [...methodMap.values()].sort((a, b) => b.netMinor - a.netMinor);
  const onlineByCurrency = [...onlineMap.values()].sort((a, b) => b.netMinor - a.netMinor);
  const onlineNgn = onlineByCurrency.find((o) => o.currency === 'NGN') || {
    currency: 'NGN', grossMinor: 0, refundsMinor: 0, netMinor: 0, feesMinor: 0, paymentsCount: 0, reversalsCount: 0,
  };

  /* ----- Business/feature adoption ----- */
  let customBrandingBusinesses = 0;
  let automatedRemindersBusinesses = 0;
  let onlinePaymentsEnabledBusinesses = 0;
  let verifiedBusinesses = 0;
  let teamSetupBusinesses = 0;
  let signatureEnabledBusinesses = 0;
  let onlinePaymentsMissingPayout = 0;
  const currencyCountsMap = new Map();
  const templateUsageMap = new Map();
  for (const b of businesses) {
    currencyCountsMap.set(b.currencyCode || 'NGN', (currencyCountsMap.get(b.currencyCode || 'NGN') || 0) + 1);
    if (b.logoUrl || b.stampOrSignatureUrl) customBrandingBusinesses += 1;
    if (b.automatedReminders) automatedRemindersBusinesses += 1;
    if (b.onlinePaymentsEnabled !== false) {
      onlinePaymentsEnabledBusinesses += 1;
      if (!payoutOwnerIds.has(String(b.userId))) onlinePaymentsMissingPayout += 1;
    }
    if (b.verifiedAt) verifiedBusinesses += 1;
    if ((Array.isArray(b.locations) && b.locations.length > 0) || staffBizSet.has(String(b._id))) teamSetupBusinesses += 1;
    if (b.signatureConfig && b.signatureConfig.enabled !== false) signatureEnabledBusinesses += 1;
    const layout = (b.templateConfig && b.templateConfig.layoutStyle) || 'classic-booklet';
    templateUsageMap.set(layout, (templateUsageMap.get(layout) || 0) + 1);
  }
  const totalBusinesses = businesses.length;

  const featureAdoption = [
    { key: 'businessProfile', label: 'Business profile set up', count: totalBusinesses, total: owners.length },
    { key: 'customBranding', label: 'Custom logo or stamp', count: customBrandingBusinesses, total: totalBusinesses },
    { key: 'digitalSignature', label: 'Automatic digital signature', count: signatureEnabledBusinesses, total: totalBusinesses },
    { key: 'automatedReminders', label: 'Automated reminders enabled', count: automatedRemindersBusinesses, total: totalBusinesses },
    { key: 'onlinePayments', label: 'Online payments enabled', count: onlinePaymentsEnabledBusinesses, total: totalBusinesses },
    { key: 'payoutConnected', label: 'Payout account connected', count: paymentAccounts.length, total: totalBusinesses },
    { key: 'teamLocations', label: 'Team & locations set up', count: teamSetupBusinesses, total: totalBusinesses },
    { key: 'emailVerified', label: 'Email verified (wallet matching)', count: owners.filter((o) => o.emailVerified).length, total: owners.length },
  ].map((f) => ({ ...f, pct: pct(f.count, f.total) }));
  const templateUsage = [...templateUsageMap.entries()]
    .map(([id, count]) => ({ id, count, pct: pct(count, totalBusinesses) }))
    .sort((a, b) => b.count - a.count);

  /* ----- Reminders ----- */
  const reminders = { sent: 0, failed: 0, pending: 0, emailSent: 0, emailFailed: 0, smsSent: 0, smsFailed: 0 };
  for (const row of remindersAgg) {
    const status = row._id.status || 'pending';
    const channel = row._id.channel || 'email';
    const count = row.count || 0;
    if (status in reminders) reminders[status] += count;
    if (channel === 'email' && status === 'sent') reminders.emailSent += count;
    if (channel === 'email' && status === 'failed') reminders.emailFailed += count;
    if (channel === 'sms' && status === 'sent') reminders.smsSent += count;
    if (channel === 'sms' && status === 'failed') reminders.smsFailed += count;
  }

  /* ----- Plan orders / queues ----- */
  const planOrdersSummary = { pending: 0, processing: 0, applied: 0, failed: 0, stuck: planOrderStuck, appliedInRange: planOrderAppliedRange };
  for (const row of planOrderAgg) if (row._id in planOrdersSummary) planOrdersSummary[row._id] = row.count || 0;
  const jobCounts = { pending: 0, processing: 0, done: 0, failed: 0 };
  for (const row of jobAgg) if (row._id in jobCounts) jobCounts[row._id] = row.count || 0;
  const webhookCounts = { received: 0, processing: 0, processed: 0, failed: 0 };
  for (const row of webhookAgg) if (row._id in webhookCounts) webhookCounts[row._id] = row.count || 0;

  /* ----- Marketing channels / funnel ----- */
  const acqRange = acquisitionRangeAgg[0] || { signups: 0, verified: 0, receiptReferrals: 0, campaignReferrals: 0 };
  const channelMap = new Map();
  for (const row of acquisitionChannelsAgg) {
    const a = row._id || {};
    let key = 'direct';
    let label = 'Direct / unattributed';
    let type = 'direct';
    if (a.kind === 'receipt') {
      key = `receipt:${a.ref || a.referrerBusinessName || ''}`;
      label = a.referrerBusinessName || a.ref || 'Receipt referral';
      type = 'receipt';
    } else if (a.kind === 'campaign' && a.ref) {
      key = `campaign:${a.ref}`;
      label = `Campaign · ${a.ref}`;
      type = 'campaign';
    } else if (a.utmSource) {
      key = `utm:${a.utmSource}`;
      label = `UTM · ${a.utmSource}`;
      type = 'utm';
    } else if (a.externalReferrer) {
      key = `external:${a.externalReferrer}`;
      label = `From ${a.externalReferrer}`;
      type = 'external';
    }
    const entry = channelMap.get(key) || { key, label, type, signups: 0, verified: 0, paying: 0 };
    entry.signups += row.signups || 0;
    channelMap.set(key, entry);
  }
  for (const o of owners) {
    if (!newOwnersRangeIds.has(String(o._id))) continue;
    const a = o.acquisition;
    if (!a || !a.capturedAt) continue;
    let key = 'direct';
    if (a.kind === 'receipt') key = `receipt:${a.ref || a.referrerBusinessName || ''}`;
    else if (a.kind === 'campaign' && a.ref) key = `campaign:${a.ref}`;
    else if (a.utmSource) key = `utm:${a.utmSource}`;
    else if (a.externalReferrer) key = `external:${a.externalReferrer}`;
    const entry = channelMap.get(key);
    if (entry) {
      if (o.phoneVerified) entry.verified += 1;
      if (entitlements.resolveEntitlements(o, now).isPaid) entry.paying += 1;
    }
  }
  const channels = [...channelMap.values()]
    .map((c) => ({ ...c, paidRatePct: pct(c.paying, c.signups) }))
    .sort((a, b) => b.signups - a.signups || b.paying - a.paying)
    .slice(0, 8);

  const installsByEvent = { download_click: 0, installed: 0, standalone_launch: 0, guide_open: 0, prompt_accepted: 0, prompt_dismissed: 0 };
  for (const row of appInstallRangeAgg) if (row._id in installsByEvent) installsByEvent[row._id] = row.count || 0;

  /* ----- Daily series (complete range) ----- */
  const dayKeys = [];
  for (let i = rangeDays - 1; i >= 0; i -= 1) dayKeys.push(watDateString(new Date(now.getTime() - i * DAY_MS)));
  const mapByDay = (rows) => new Map(rows.map((r) => [r._id, r.count || 0]));
  const invByDay = mapByDay(dailyInvoicesAgg);
  const signupByDay = mapByDay(dailySignupsAgg);
  const visitByDay = mapByDay(dailyVisitsAgg);
  const installByDay = mapByDay(dailyInstallsAgg);
  const payByDay = new Map(dailyPaymentsAgg.map((r) => [r._id, r.amountMinor || 0]));
  const daily = dayKeys.map((date) => ({
    date,
    signups: signupByDay.get(date) || 0,
    invoices: invByDay.get(date) || 0,
    visits: visitByDay.get(date) || 0,
    installs: installByDay.get(date) || 0,
    collectedMinor: payByDay.get(date) || 0,
  }));

  /* ----- Advice rules ----- */
  const { items: advice, add } = adviceBuilder();
  const trialConversionPct = pct(trialConverted, trialUsedAllTime);
  const visitToSignupPct = pct(acqRange.signups, visitsRange);
  const signupTrendPct = signupsPrev > 0 ? Math.round(((signupsRange - signupsPrev) / signupsPrev) * 1000) / 10 : null;
  const topChannel = channels.find((c) => c.type !== 'direct') || null;
  const teamEligibleWithUsage = eligibleTeamOwners > 0 ? pct(teamSetupBusinesses, eligibleTeamOwners) : null;
  const onlineMissing = onlinePaymentsMissingPayout;

  if (openFlags > 0) {
    add('critical', 'finance', `${openFlags} online payment${openFlags === 1 ? '' : 's'} need a decision`, `${openFlags} flagged payment${openFlags === 1 ? ' has' : 's have'} not been resolved (overpayment, mismatch or invalid provider payment).`, 'Review each flagged payment and mark it refunded or ignored so reconciliation and customer records stay accurate.', `${openFlags} open flag${openFlags === 1 ? '' : 's'}`, 'Open payment flags', '/payments');
  }
  if (planOrdersSummary.failed > 0 || planOrdersSummary.stuck > 0) {
    add('warning', 'finance', 'Billing orders need attention', `${planOrdersSummary.failed} failed and ${planOrdersSummary.stuck} stalled plan order${planOrdersSummary.stuck === 1 ? '' : 's'} need review.`, 'Open Billing & payouts, verify pending provider references and contact customers whose upgrades failed before they retry.', `${planOrdersSummary.failed} failed · ${planOrdersSummary.stuck} stalled`, 'Review plan orders', '/billing');
  }
  if (payoutFeeMismatch > 0) {
    add('warning', 'finance', `${payoutFeeMismatch} payout account${payoutFeeMismatch === 1 ? '' : 's'} out of fee sync`, 'The plan online-payment fee changed but these Paystack subaccounts still use the old percentage.', 'Open Billing & payouts and sync the fee for each flagged subaccount so platform fees match the current plan.', `${payoutFeeMismatch} account${payoutFeeMismatch === 1 ? '' : 's'}`, 'Sync payout fees', '/billing');
  }
  if (payoutDisabled > 0) {
    add('warning', 'finance', `${payoutDisabled} payout account${payoutDisabled === 1 ? ' is' : 's are'} disabled`, 'Online invoice payments cannot complete for businesses with disabled payout accounts.', 'Review these accounts in Billing & payouts and re-enable or contact the owner.', `${payoutDisabled} disabled`, 'Review payout accounts', '/billing');
  }
  if (trialsEnding3d > 0) {
    add('opportunity', 'finance', `${trialsEnding3d} trial${trialsEnding3d === 1 ? '' : 's'} end in the next 3 days`, 'Active trial accounts are close to converting (or lapsing to Free).', 'Reach out with a conversion offer while they are still active, prioritising accounts that issued receipts during the trial.', `${trialsEnding3d} ending soon${trialConversionPct !== null ? ` · trial conversion ${fmtPct(trialConversionPct)}` : ''}`, 'View active trials', '/users', { plan: 'trial' });
  } else if (trialUsedAllTime >= 5 && trialConversionPct !== null && trialConversionPct < 25) {
    add('warning', 'finance', `Trial-to-paid conversion is ${fmtPct(trialConversionPct)}`, `${trialConverted} of ${trialUsedAllTime} accounts that used a trial are now paying.`, 'Review trial onboarding and send upgrade offers before trial end; inspect expired-trial accounts for friction.', `${fmtPct(trialConversionPct)} converted`, 'Review trial accounts', '/users', { plan: 'trial-used' });
  }
  if (expiring7d > 0) {
    add('opportunity', 'finance', `${expiring7d} paid subscription${expiring7d === 1 ? '' : 's'} renew within 7 days`, 'These renewals are due soon and are material to this month’s recurring revenue.', 'Confirm payment methods and proactively follow up on high-value accounts to retain revenue.', `${expiring7d} due in 7 days · ${mrrMinor > 0 ? 'MRR tracked' : 'no MRR'}`, 'Review accounts', '/users');
  }
  if (nearQuotaOwners > 0) {
    add('opportunity', 'finance', `${nearQuotaOwners} account${nearQuotaOwners === 1 ? ' is' : 's are'} close to the monthly invoice quota`, 'Limited-plan accounts at 80%+ of their monthly allowance are the warmest upgrade candidates.', 'Target these owners with a Starter/Pro upgrade message before they hit the limit and get blocked.', `${nearQuotaOwners} near limit`, 'View limited accounts', '/users', { plan: 'free' });
  }
  if (onlineMissing > 0) {
    add('opportunity', 'finance', `${onlineMissing} business${onlineMissing === 1 ? '' : 'es'} can accept online payments but ${onlineMissing === 1 ? 'has' : 'have'} no payout account`, 'Online payments are enabled on their profile, but no Paystack payout account is connected, so “Pay online” cannot settle to them.', 'Send set-up guidance or offer a walkthrough to connect their payout account — this directly increases collected revenue and platform fees.', `${onlineMissing} missing payout`, 'Open payouts', '/billing');
  }
  if (signupTrendPct !== null && signupTrendPct <= -20) {
    add('warning', 'marketing', `Signups are down ${Math.abs(signupTrendPct)}% vs the previous ${rangeDays} days`, `${signupsRange} new accounts in this period vs ${signupsPrev} in the previous period.`, topChannel ? `Lean into “${topChannel.label}” (${topChannel.signups} signups) and re-check recent campaigns and referral links.` : 'Start sharing receipt referral links and UTM-tagged campaign links to see which channels convert.', `${signupTrendPct}%`, 'Review acquisition', '/overview');
  }
  if (topChannel) {
    add(topChannel.paying > 0 ? 'opportunity' : 'info', 'marketing', `Top channel: ${topChannel.label}`, `${topChannel.signups} signup${topChannel.signups === 1 ? '' : 's'} in the last ${rangeDays} days${topChannel.paying > 0 ? `, ${topChannel.paying} already paying` : ', none paying yet'}.`, `Repeat and scale this channel; create more links like it and compare conversion against other sources in Analytics.`, `${topChannel.signups} signups${topChannel.paying ? ` · ${topChannel.paying} paid` : ''}`, 'Open attribution', '/overview');
  }
  if (visitsRange >= 30 && visitToSignupPct !== null && visitToSignupPct < 2) {
    add('warning', 'marketing', `Visit → signup conversion is ${fmtPct(visitToSignupPct)}`, `${visitsRange} attributed visits produced ${acqRange.signups} attributed signup${acqRange.signups === 1 ? '' : 's'} in the last ${rangeDays} days.`, 'Review landing/pricing clarity and referral link placement; test a sharper call-to-action on the pages that receive the most visits.', `${visitsRange} visits → ${acqRange.signups} signups`, 'Review funnel', '/analytics');
  } else if (visitsRange === 0 && owners.length > 0) {
    add('info', 'marketing', 'No attributed visits in this period', 'Referral/UTM visit tracking recorded zero visits, so channel ROI cannot be measured for this range.', 'Share receipt links and campaign URLs with ?ref= or utm_source so visits and signups are attributed.', '0 attributed visits', 'Review signup sources', '/overview');
  }
  if (signupsRange > 0 && acqRange.signups === 0) {
    add('info', 'marketing', 'New signups are unattributed', `${signupsRange} accounts joined in the last ${rangeDays} days with no captured referral/campaign/UTM source.`, 'Encourage receipt referral links and use UTM links in campaigns so acquisition spend can be compared.', `${signupsRange} signups · 0 attributed`, 'Review attribution', '/overview');
  }
  if (installsByEvent.download_click >= 10 && installsByEvent.installed === 0) {
    add('info', 'marketing', 'App downloads are not converting to installs', `${installsByEvent.download_click} download click${installsByEvent.download_click === 1 ? '' : 's'} and no installs recorded in the last ${rangeDays} days.`, 'Check the install guides and prompt flow — a clearer post-download step should lift installs.', `${installsByEvent.download_click} clicks · 0 installs`, 'Open app installs', '/app-installs');
  }
  if (webhookCounts.failed > 0 || jobCounts.failed > 0) {
    add('critical', 'operations', 'Failed webhooks or background jobs', `${webhookCounts.failed} failed webhook${webhookCounts.failed === 1 ? '' : 's'} and ${jobCounts.failed} failed job${jobCounts.failed === 1 ? '' : 's'} are waiting.`, 'Open Webhooks & jobs, inspect the last error, and retry after fixing the cause; failed payment webhooks can delay plan activation.', `${webhookCounts.failed} webhook${webhookCounts.failed === 1 ? '' : 's'} · ${jobCounts.failed} job${jobCounts.failed === 1 ? '' : 's'}`, 'Open queues', '/system');
  }
  if (reminders.failed > 0) {
    add('warning', 'operations', `${reminders.failed} reminder${reminders.failed === 1 ? '' : 's'} failed in this period`, `${reminders.failed} automated reminder delivery failure${reminders.failed === 1 ? '' : 's'} (email ${reminders.emailFailed}, SMS ${reminders.smsFailed}).`, 'Open Reminders in Webhooks & jobs, review provider errors and retry failed reminders.', `${reminders.failed} failed`, 'Review reminders', '/system');
  }
  if (ownersAtSmsCap > 0) {
    add('info', 'operations', `${ownersAtSmsCap} account${ownersAtSmsCap === 1 ? '' : 's'} reached the monthly SMS reminder cap`, `${ownersAtSmsCap} owner${ownersAtSmsCap === 1 ? '' : 's'} hit their plan SMS allowance this month; further SMS reminders are skipped.`, 'Consider an upgrade prompt or reminder allowance top-up for active accounts at the cap.', `${ownersAtSmsCap} at cap`, 'Review reminder usage', '/system');
  }
  if (onboardingGap > 0) {
    add('opportunity', 'product', `${onboardingGap} new account${onboardingGap === 1 ? '' : 's'} haven’t issued a receipt yet`, `${onboardingGap} of ${signupsRange} accounts that joined in the last ${rangeDays} days have no finalized invoice or receipt in this period.`, 'Send onboarding help or a first-receipt walkthrough — activation strongly predicts paid conversion.', `${onboardingGap} inactive new accounts`, 'View new users', '/users');
  }
  if (eligibleTeamOwners >= 2 && teamSetupBusinesses === 0) {
    add('opportunity', 'product', 'Team & locations is eligible but unused', `${eligibleTeamOwners} owner${eligibleTeamOwners === 1 ? '' : 's'} currently have access to Team & locations (Business or active trial) but no business has set up branches or staff.`, 'Promote multi-branch receipts and receptionist logins to eligible accounts — it increases stickiness and upgrades to Business.', `0 of ${eligibleTeamOwners} eligible`, 'Review eligible owners', '/users');
  } else if (eligibleTeamOwners >= 4 && teamSetupBusinesses > 0 && (teamSetupBusinesses / eligibleTeamOwners) < 0.5) {
    add('info', 'product', 'Team & locations adoption can grow', `${teamSetupBusinesses} business${teamSetupBusinesses === 1 ? '' : 'es'} out of ${eligibleTeamOwners} eligible owner${eligibleTeamOwners === 1 ? '' : 's'} have set up Team & locations.`, 'Share the multi-branch/staff login guide with eligible owners to increase retention on Business.', `${teamSetupBusinesses} of ${eligibleTeamOwners}`, 'Review team usage', '/users');
  }
  if (failedLogins24h >= 10) {
    add('warning', 'security', `${failedLogins24h} failed logins in the last 24 hours`, 'A cluster of failed sign-in attempts can indicate credential stuffing or a stuck client.', 'Open the Activity explorer, filter by auth.login_failed and review affected accounts before resetting sessions.', `${failedLogins24h} in 24h`, 'Review security log', '/audit');
  }
  const topMiss = searchMissAgg[0];
  if (topMiss && topMiss.count >= 2) {
    add('info', 'product', `Top zero-result search: “${topMiss._id}”`, `${topMiss.count} searches for this term returned no results in the last ${rangeDays} days.`, 'Check whether customers are searching by phone number, receipt number or missing data — use this to improve search hints or data entry guidance.', `${topMiss.count} misses`, 'Open analytics', '/analytics');
  }
  const severityRank = { critical: 0, warning: 1, opportunity: 2, info: 3 };
  advice.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);

  const serverFeeBps = null; // online fees are per plan; exposed in plan config
  return {
    generatedAt: now.toISOString(),
    rangeDays,
    live: true,
    finance: {
      mrrMinor,
      currency: 'NGN',
      payingSubscribers,
      arpuMinor: payingSubscribers > 0 ? Math.round(mrrMinor / payingSubscribers) : 0,
      activeTrials,
      planMix,
      planDistribution,
      collections,
      paymentMethods,
      onlineByCurrency,
      onlinePayments: {
        grossMinor: onlineNgn.grossMinor,
        refundsMinor: onlineNgn.refundsMinor,
        netMinor: onlineNgn.netMinor,
        estimatedFeesMinor: onlineNgn.feesMinor,
        paymentsCount: onlineNgn.paymentsCount,
        reversalsCount: onlineNgn.reversalsCount,
        openFlags,
        currency: 'NGN',
      },
      expiringSoon: { in7d: expiring7d, in30d: expiring30d },
      trials: {
        active: activeTrials,
        ending3d: trialsEnding3d,
        usedAllTime: trialUsedAllTime,
        converted: trialConverted,
        conversionPct: trialConversionPct,
        startedInRange: trialStartedRange,
      },
      planOrders: planOrdersSummary,
      recentFailedOrders: planOrders.map((o) => ({
        reference: o.reference,
        userId: String(o.userId),
        toTier: o.toTier,
        amountDueMinor: o.amountDueMinor || 0,
        updatedAt: o.updatedAt,
      })),
      payouts: {
        total: paymentAccounts.length,
        active: paymentAccounts.length - payoutDisabled,
        disabled: payoutDisabled,
        feeMismatch: payoutFeeMismatch,
      },
      claimsOpen: openClaims,
      deletedInvoices: deletedInvoiceCount,
      draftInvoices: draftInvoiceCount,
    },
    trends: {
      daily,
      signups: { current: signupsRange, previous: signupsPrev, changePct: signupTrendPct },
    },
    marketing: {
      visitsTotal,
      visitsRange,
      visitsPrevious: visitsPrev,
      signupsRange,
      signupsPrevious: signupsPrev,
      verifiedSignupsRange,
      paidSignupsRange,
      attributedSignups: acqRange.signups,
      receiptReferrals: acqRange.receiptReferrals || 0,
      campaignReferrals: acqRange.campaignReferrals || 0,
      visitToSignupPct,
      signupToPaidPct: pct(paidSignupsRange, signupsRange),
      channels,
      appInstalls: {
        ...installsByEvent,
        installRatePct: pct(installsByEvent.installed, installsByEvent.download_click),
      },
    },
    product: {
      totalOwners: owners.length,
      activeOwners7d,
      activeOwners30d,
      newOwnersRange: signupsRange,
      invoicesInRange: invoiceCurrencyAgg.reduce((sum, r) => sum + (r.rangeInvoices || 0), 0),
      onboardingGap,
      reminders,
      smsUsage: {
        month: monthKey,
        totalUsed: smsUsedThisMonth,
        ownersUsing: ownersWithSmsUsage,
        ownersAtCap: ownersAtSmsCap,
      },
      featureAdoption,
      templateUsage,
      businessCurrencies: [...currencyCountsMap.entries()].map(([currency, count]) => ({ currency, count })),
      eligibleTeamOwners,
      teamSetupBusinesses,
      eligibleReminderOwners,
      searchMisses: searchMissAgg.map((r) => ({ query: r._id, count: r.count })),
      queues: {
        jobs: jobCounts,
        webhooks: webhookCounts,
        failedLogins24h,
      },
      settings: {
        trialEnabled: !!settings.trialEnabled,
        trialDays: settings.trialDays,
        maintenance: !!settings.maintenance.enabled,
      },
    },
    advice,
  };
}

module.exports = { buildAnalytics };
