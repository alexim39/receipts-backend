const express = require('express');
const mongoose = require('mongoose');
const { z } = require('zod');
const User = require('../models/User');
const BusinessProfile = require('../models/BusinessProfile');
const Invoice = require('../models/Invoice');
const ReferralVisit = require('../models/ReferralVisit');
const ReminderLog = require('../models/ReminderLog');
const AdminAudit = require('../models/AdminAudit');
const AuditLog = require('../models/AuditLog');
const WebhookEvent = require('../models/WebhookEvent');
const Job = require('../models/Job');
const PaymentFlag = require('../models/PaymentFlag');
const { validate } = require('../middleware/validate');
const { requireAdmin } = require('../middleware/admin');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { safeUser } = require('../utils/user');
const { normalizePhone } = require('../utils/phone');
const { resolveEntitlements, tierPriceMinor, PLAN_DEFS } = require('../services/entitlements');
const { activatePlan } = require('../services/plan.service');
const teamService = require('../services/team.service');
const { PAID_PLAN_IDS, PLAN_IDS, TEAM_STAFF_LIMIT, TEAM_LOCATION_LIMIT } = require('../utils/constants');
const { buildHealthPayload } = require('../utils/health');
const { getJobStats } = require('../services/job.service');
const { getInstallStats } = require('../services/appInstall.service');

const router = express.Router();
router.use(requireAdmin);

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertObjectId(id, label = 'record') {
  if (!mongoose.isValidObjectId(id)) throw new AppError(404, 'NOT_FOUND', `We could not find that ${label}.`);
  return id;
}

function audit(req, action, targetType, targetId, meta = {}) {
  return AdminAudit.create({
    adminId: req.user._id,
    adminName: req.user.fullName || '',
    adminPhone: req.user.phone || '',
    action,
    targetType,
    targetId: String(targetId || ''),
    meta,
  });
}

/** Compact, admin-safe view of a user's signup attribution (null when nothing was captured). */
function acquisitionSummary(acq) {
  if (!acq) return null;
  if (!acq.ref && !acq.utmSource && !acq.utmMedium && !acq.utmCampaign && !acq.externalReferrer) return null;
  return {
    ref: acq.ref || '',
    kind: acq.kind || 'none',
    referrerUserId: acq.referrerUserId ? String(acq.referrerUserId) : null,
    referrerBusinessId: acq.referrerBusinessId ? String(acq.referrerBusinessId) : null,
    referrerBusinessName: acq.referrerBusinessName || '',
    referrerSlug: acq.referrerSlug || '',
    utmSource: acq.utmSource || '',
    utmMedium: acq.utmMedium || '',
    utmCampaign: acq.utmCampaign || '',
    landingPath: acq.landingPath || '',
    externalReferrer: acq.externalReferrer || '',
    capturedAt: acq.capturedAt || null,
  };
}

function adminUserRow(user, extra = {}) {
  const ent = resolveEntitlements(user);
  return {
    id: String(user._id),
    fullName: user.fullName,
    phone: user.phone,
    email: user.email || '',
    phoneVerified: !!user.phoneVerified,
    role: user.role || 'user',
    accountType: user.accountType || 'owner',
    plan: user.plan,
    planPeriod: user.planPeriod || 'monthly',
    planRenewsAt: user.planRenewsAt || null,
    effectivePlan: ent.effectivePlan,
    planName: ent.planName,
    isTrial: ent.isTrial,
    isPaid: ent.isPaid,
    /** True when Team & locations is unlocked (Business plan or active 14-day Pro trial). */
    teamAccess: !!ent.features.teamManagement,
    trialEndsAt: user.trialEndsAt || null,
    trialUsedAt: !!user.trialUsedAt,
    createdAt: user.createdAt,
    acquisition: acquisitionSummary(user.acquisition),
    ...extra,
  };
}

/** Branch + issuer attribution for admin invoice tables (older invoices simply have neither). */
function invoiceTeamFields(invoice) {
  const snapshotLocation = invoice.businessSnapshot && invoice.businessSnapshot.location;
  const locationName = invoice.locationName || (snapshotLocation && snapshotLocation.name) || '';
  const issuedBy =
    invoice.issuedBy && invoice.issuedBy.fullName
      ? { fullName: invoice.issuedBy.fullName, role: invoice.issuedBy.role || 'owner' }
      : null;
  return { locationName, issuedBy };
}

/** Reconciliation summary for online (Paystack) payments across all invoices. */
async function getOnlinePaymentSummary() {
  const [rows, openFlags] = await Promise.all([
    Invoice.aggregate([
      { $match: { isDraft: false } },
      { $unwind: '$payments' },
      { $match: { 'payments.method': 'online' } },
      {
        $group: {
          _id: '$payments.type',
          amountMinor: { $sum: '$payments.amountMinor' },
          count: { $sum: 1 },
          feesMinor: {
            $sum: {
              $cond: [{ $eq: ['$payments.type', 'payment'] }, { $ifNull: ['$payments.platformFeeMinor', 0] }, 0],
            },
          },
        },
      },
    ]),
    PaymentFlag.countDocuments({ status: 'open' }),
  ]);
  const pay = rows.find((r) => r._id === 'payment') || { amountMinor: 0, count: 0, feesMinor: 0 };
  const rev = rows.find((r) => r._id === 'reversal') || { amountMinor: 0, count: 0 };
  return {
    grossMinor: pay.amountMinor || 0,
    refundsMinor: rev.amountMinor || 0,
    netMinor: (pay.amountMinor || 0) - (rev.amountMinor || 0),
    estimatedFeesMinor: pay.feesMinor || 0,
    paymentsCount: pay.count || 0,
    reversalsCount: rev.count || 0,
    openFlags,
  };
}

function paymentFlagRow(f) {
  return {
    id: String(f._id),
    kind: f.kind,
    provider: f.provider || 'paystack',
    reference: f.reference,
    invoiceId: f.invoiceId ? String(f.invoiceId) : null,
    invoiceNumber: f.invoiceNumber || '',
    businessId: f.businessId ? String(f.businessId) : null,
    userId: f.userId ? String(f.userId) : null,
    customerName: f.customerName || '',
    amountMinor: f.amountMinor || 0,
    currency: f.currency || 'NGN',
    details: f.details || {},
    status: f.status,
    resolution: f.resolution || '',
    note: f.note || '',
    resolvedByName: f.resolvedByName || '',
    resolvedAt: f.resolvedAt || null,
    createdAt: f.createdAt,
  };
}

function mergeReferrerRows(visitRows = [], signupRows = []) {
  const map = new Map();
  for (const v of visitRows) {
    const key = String(v._id);
    map.set(key, {
      userId: key,
      businessName: v.businessName || '',
      visits: v.visits || 0,
      signups: 0,
      verified: 0,
      paying: 0,
    });
  }
  for (const s of signupRows) {
    const key = String(s._id);
    const row = map.get(key) || {
      userId: key,
      businessName: s.businessName || '',
      visits: 0,
      signups: 0,
      verified: 0,
      paying: 0,
    };
    if (!row.businessName && s.businessName) row.businessName = s.businessName;
    row.signups = s.signups || 0;
    row.verified = s.verified || 0;
    row.paying = s.paying || 0;
    map.set(key, row);
  }
  return Array.from(map.values())
    .sort((a, b) => b.signups - a.signups || b.visits - a.visits || a.userId.localeCompare(b.userId))
    .slice(0, 10);
}

/** Merge visit + signup aggregates for a code key ("ref" for campaign codes, "source" for UTM). */
function mergeCodeRows(visitRows = [], signupRows = [], keyName = 'ref') {
  const map = new Map();
  for (const v of visitRows) {
    const key = String(v._id);
    map.set(key, { [keyName]: key, visits: v.visits || 0, signups: 0, verified: 0, paying: 0 });
  }
  for (const s of signupRows) {
    const key = String(s._id);
    const row = map.get(key) || { [keyName]: key, visits: 0, signups: 0, verified: 0, paying: 0 };
    row.signups = s.signups || 0;
    row.verified = s.verified || 0;
    row.paying = s.paying || 0;
    map.set(key, row);
  }
  return Array.from(map.values())
    .sort((a, b) => b.signups - a.signups || b.visits - a.visits || String(a[keyName]).localeCompare(String(b[keyName])))
    .slice(0, 10);
}

/* GET /api/v1/admin/overview */
router.get(
  '/overview',
  asyncHandler(async (req, res) => {
    const now = new Date();
    const d1 = new Date(now.getTime() - 86400000);
    const d7 = new Date(now.getTime() - 7 * 86400000);
    const d30 = new Date(now.getTime() - 30 * 86400000);

    // An "active paid" account: on a paid tier whose renewal date is in the future (or unset).
    const activePaidCond = {
      $and: [
        { $ne: ['$plan', 'free'] },
        { $or: [{ $eq: ['$planRenewsAt', null] }, { $gt: ['$planRenewsAt', now] }] },
      ],
    };

    const [
      usersTotal,
      usersVerified,
      newUsers7d,
      newUsers30d,
      planRows,
      trialUsedCount,
      invAgg,
      payAgg,
      reminderAgg,
      recentUsers,
      recentAudit,
      attrAgg,
      referrerAgg,
      campaignAgg,
      utmAgg,
      visitTotal,
      visit30d,
      visitReferrerAgg,
      visitCampaignAgg,
      visitUtmAgg,
      teamStaffAgg,
      teamStaffBizIds,
      teamLocationsAgg,
      teamLocationBizIds,
      teamCandidateOwners,
    ] = await Promise.all([
        User.countDocuments({ accountType: { $ne: 'staff' } }),
        User.countDocuments({ phoneVerified: true, accountType: { $ne: 'staff' } }),
        User.countDocuments({ createdAt: { $gte: d7 }, accountType: { $ne: 'staff' } }),
        User.countDocuments({ createdAt: { $gte: d30 }, accountType: { $ne: 'staff' } }),
        User.aggregate([
          { $match: { accountType: { $ne: 'staff' } } },
          {
            $group: {
              _id: '$plan',
              count: { $sum: 1 },
              activePaid: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $ne: ['$plan', 'free'] },
                        { $or: [{ $eq: ['$planRenewsAt', null] }, { $gt: ['$planRenewsAt', now] }] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              trialing: {
                $sum: {
                  $cond: [
                    { $and: [{ $eq: ['$plan', 'free'] }, { $gt: ['$trialEndsAt', now] }] },
                    1,
                    0,
                  ],
                },
              },
            },
          },
        ]),
        User.countDocuments({ trialUsedAt: true, accountType: { $ne: 'staff' } }),
        Invoice.aggregate([
          { $match: { isDraft: false } },
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              last30d: { $sum: { $cond: [{ $gte: ['$finalizedAt', d30] }, 1, 0] } },
              totalBilledMinor: { $sum: '$grandTotalMinor' },
              totalCollectedMinor: { $sum: '$amountPaidMinor' },
              outstandingMinor: { $sum: '$balanceDueMinor' },
              paid: { $sum: { $cond: [{ $eq: ['$status', 'PAID'] }, 1, 0] } },
              partial: { $sum: { $cond: [{ $eq: ['$status', 'PARTIAL'] }, 1, 0] } },
              unpaid: { $sum: { $cond: [{ $eq: ['$status', 'UNPAID'] }, 1, 0] } },
              claimed: { $sum: { $cond: [{ $ne: ['$paymentClaimedAt', null] }, 1, 0] } },
            },
          },
        ]),
        Invoice.aggregate([
          { $match: { isDraft: false } },
          { $unwind: '$payments' },
          {
            $group: {
              _id: { method: '$payments.method', type: '$payments.type' },
              totalMinor: { $sum: '$payments.amountMinor' },
              count: { $sum: 1 },
            },
          },
        ]),
        ReminderLog.aggregate([
          { $match: { status: 'sent', sentAt: { $gte: d30 } } },
          { $group: { _id: { channel: '$channel' }, sent: { $sum: 1 } } },
        ]),
        User.find({ accountType: { $ne: 'staff' } }).sort({ createdAt: -1 }).limit(8).lean(),
        AdminAudit.find({}).sort({ createdAt: -1 }).limit(8).lean(),
        // ---- Signup attribution (referral / campaign measurement) ----
        User.aggregate([
          { $match: { 'acquisition.capturedAt': { $ne: null } } },
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              verified: { $sum: { $cond: ['$phoneVerified', 1, 0] } },
              receiptReferrals: { $sum: { $cond: [{ $eq: ['$acquisition.kind', 'receipt'] }, 1, 0] } },
              campaignReferrals: { $sum: { $cond: [{ $eq: ['$acquisition.kind', 'campaign'] }, 1, 0] } },
              paying: { $sum: { $cond: [activePaidCond, 1, 0] } },
            },
          },
        ]),
        User.aggregate([
          { $match: { 'acquisition.kind': 'receipt', 'acquisition.referrerUserId': { $ne: null } } },
          {
            $group: {
              _id: '$acquisition.referrerUserId',
              businessName: { $first: '$acquisition.referrerBusinessName' },
              signups: { $sum: 1 },
              verified: { $sum: { $cond: ['$phoneVerified', 1, 0] } },
              paying: { $sum: { $cond: [activePaidCond, 1, 0] } },
            },
          },
          { $sort: { signups: -1, _id: 1 } },
          { $limit: 10 },
        ]),
        User.aggregate([
          { $match: { 'acquisition.kind': 'campaign', 'acquisition.ref': { $nin: ['', null] } } },
          {
            $group: {
              _id: '$acquisition.ref',
              signups: { $sum: 1 },
              verified: { $sum: { $cond: ['$phoneVerified', 1, 0] } },
              paying: { $sum: { $cond: [activePaidCond, 1, 0] } },
            },
          },
          { $sort: { signups: -1, _id: 1 } },
          { $limit: 10 },
        ]),
        User.aggregate([
          { $match: { 'acquisition.utmSource': { $nin: ['', null] } } },
          {
            $group: {
              _id: '$acquisition.utmSource',
              signups: { $sum: 1 },
              verified: { $sum: { $cond: ['$phoneVerified', 1, 0] } },
              paying: { $sum: { $cond: [activePaidCond, 1, 0] } },
            },
          },
          { $sort: { signups: -1, _id: 1 } },
          { $limit: 10 },
        ]),
        // ---- Anonymous attributed visits (clicks on ?ref= / UTM / external-referrer links) ----
        ReferralVisit.countDocuments({}),
        ReferralVisit.countDocuments({ createdAt: { $gte: d30 } }),
        ReferralVisit.aggregate([
          { $match: { kind: 'receipt', referrerUserId: { $ne: null } } },
          {
            $group: {
              _id: '$referrerUserId',
              businessName: { $first: '$referrerBusinessName' },
              visits: { $sum: 1 },
            },
          },
        ]),
        ReferralVisit.aggregate([
          { $match: { kind: 'campaign', ref: { $nin: ['', null] } } },
          { $group: { _id: '$ref', visits: { $sum: 1 } } },
        ]),
        ReferralVisit.aggregate([
          { $match: { utmSource: { $nin: ['', null] } } },
          { $group: { _id: '$utmSource', visits: { $sum: 1 } } },
        ]),
        // ---- Team & locations: staff logins are excluded from owner counts above; roll up separately ----
        User.aggregate([
          { $match: { accountType: 'staff' } },
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              active: { $sum: { $cond: [{ $ne: ['$staffStatus', 'disabled'] }, 1, 0] } },
              disabled: { $sum: { $cond: [{ $eq: ['$staffStatus', 'disabled'] }, 1, 0] } },
              autoGenerated: { $sum: { $cond: [{ $eq: ['$emailAutoGenerated', true] }, 1, 0] } },
              pendingFirstLogin: { $sum: { $cond: [{ $eq: ['$mustChangePassword', true] }, 1, 0] } },
            },
          },
        ]),
        User.distinct('staffBusinessId', { accountType: 'staff', staffBusinessId: { $ne: null } }),
        BusinessProfile.aggregate([
          { $project: { locationsCount: { $size: { $ifNull: ['$locations', []] } } } },
          { $match: { locationsCount: { $gt: 0 } } },
          { $group: { _id: null, total: { $sum: '$locationsCount' }, businesses: { $sum: 1 } } },
        ]),
        BusinessProfile.distinct('_id', { 'locations.0': { $exists: true } }),
        User.find({
          accountType: { $ne: 'staff' },
          $or: [{ plan: 'business' }, { plan: 'free', trialEndsAt: { $gt: now } }],
        })
          .select('plan planRenewsAt trialEndsAt trialUsedAt')
          .lean(),
      ]);

    const onlineSummary = await getOnlinePaymentSummary();

    // Live health snapshot + failure counters for the overview "System health & failures" card.
    const [health, webhooksFailed, webhooksRetryable, webhooksProcessing, webhooksProcessed24h, jobStats] = await Promise.all([
      buildHealthPayload(),
      WebhookEvent.countDocuments({ status: 'failed' }),
      WebhookEvent.countDocuments({ status: 'failed', attempts: { $lt: 8 } }),
      WebhookEvent.countDocuments({ status: 'processing' }),
      WebhookEvent.countDocuments({ status: 'processed', processedAt: { $gte: d1 } }),
      getJobStats(),
    ]);
    const failures = {
      webhooks: {
        failed: webhooksFailed,
        retryable: webhooksRetryable,
        processing: webhooksProcessing,
        processed24h: webhooksProcessed24h,
      },
      jobs: jobStats,
      paymentFlags: { open: onlineSummary.openFlags },
      total: webhooksFailed + jobStats.failed + onlineSummary.openFlags,
    };

    const attr = attrAgg[0] || { total: 0, verified: 0, receiptReferrals: 0, campaignReferrals: 0, paying: 0 };
    const acquisition = {
      attributed: attr.total,
      verified: attr.verified,
      receiptReferrals: attr.receiptReferrals,
      campaignReferrals: attr.campaignReferrals,
      paying: attr.paying,
      visits: visitTotal,
      visits30d: visit30d,
      topReferrers: mergeReferrerRows(visitReferrerAgg, referrerAgg),
      topCampaigns: mergeCodeRows(visitCampaignAgg, campaignAgg, 'ref'),
      topUtmSources: mergeCodeRows(visitUtmAgg, utmAgg, 'source'),
    };

    const plans = {};
    for (const id of PLAN_IDS) plans[id] = { count: 0, activePaid: 0, trialing: 0 };
    for (const row of planRows) {
      if (plans[row._id]) {
        plans[row._id] = { count: row.count, activePaid: row.activePaid, trialing: row.trialing };
      }
    }

    let mrrMinor = 0;
    let payingSubscribers = 0;
    for (const tier of PAID_PLAN_IDS) {
      mrrMinor += (plans[tier]?.activePaid || 0) * tierPriceMinor(tier, 'monthly');
      payingSubscribers += plans[tier]?.activePaid || 0;
    }
    const activeTrials = plans.free?.trialing || 0;

    const paymentsByMethodMap = {};
    for (const row of payAgg) {
      const method = row._id.method || 'other';
      if (!paymentsByMethodMap[method]) paymentsByMethodMap[method] = { method, netMinor: 0, payments: 0, reversals: 0 };
      if (row._id.type === 'reversal') {
        paymentsByMethodMap[method].netMinor -= row.totalMinor;
        paymentsByMethodMap[method].reversals += row.count;
      } else {
        paymentsByMethodMap[method].netMinor += row.totalMinor;
        paymentsByMethodMap[method].payments += row.count;
      }
    }

    const recentUserIds = recentUsers.map((u) => u._id);
    const recentBiz = await BusinessProfile.find({ userId: { $in: recentUserIds } })
      .select('userId businessName')
      .lean();
    const bizByUser = new Map(recentBiz.map((b) => [String(b.userId), b.businessName]));

    const staffStats = teamStaffAgg[0] || {
      total: 0,
      active: 0,
      disabled: 0,
      autoGenerated: 0,
      pendingFirstLogin: 0,
    };
    const locationsStats = teamLocationsAgg[0] || { total: 0, businesses: 0 };
    const staffBizSet = new Set(teamStaffBizIds.map(String));
    const locationBizSet = new Set(teamLocationBizIds.map(String));
    const businessesUsingTeam = new Set([...staffBizSet, ...locationBizSet]).size;
    const eligibleOwners = teamCandidateOwners.filter(
      (u) => resolveEntitlements(u, now).features.teamManagement
    ).length;
    const team = {
      eligibleOwners,
      businessesUsingTeam,
      businessesWithStaff: staffBizSet.size,
      businessesWithLocations: locationBizSet.size,
      staffTotal: staffStats.total || 0,
      activeStaff: staffStats.active || 0,
      disabledStaff: staffStats.disabled || 0,
      autoGeneratedEmails: staffStats.autoGenerated || 0,
      pendingFirstLogin: staffStats.pendingFirstLogin || 0,
      locationsTotal: locationsStats.total || 0,
      limits: { staff: TEAM_STAFF_LIMIT, locations: TEAM_LOCATION_LIMIT },
    };

    // App download/install analytics rollup for the overview card (full breakdown at /admin/app-installs).
    const installStats = await getInstallStats({ now, recentLimit: 0 });
    const appInstalls = {
      installs: installStats.summary.installs,
      downloads: installStats.summary.downloads,
      standaloneLaunches: installStats.summary.standaloneLaunches,
      guideOpens: installStats.summary.guideOpens,
      prompts: installStats.summary.prompts,
      uniqueDevices: installStats.summary.uniqueDevices,
      installRate: installStats.summary.installRate,
    };

    res.json({
      generatedAt: now.toISOString(),
      users: {
        total: usersTotal,
        verified: usersVerified,
        new7d: newUsers7d,
        new30d: newUsers30d,
        trialUsed: trialUsedCount,
        activeTrials,
        payingSubscribers,
      },
      plans,
      acquisition,
      revenue: {
        mrrMinor,
        currency: 'NGN',
        note: 'Estimated monthly recurring revenue from active paid plans at list price.',
      },
      invoices: invAgg[0] || {
        total: 0,
        last30d: 0,
        totalBilledMinor: 0,
        totalCollectedMinor: 0,
        outstandingMinor: 0,
        paid: 0,
        partial: 0,
        unpaid: 0,
        claimed: 0,
      },
      paymentsByMethod: Object.values(paymentsByMethodMap),
      onlinePayments: onlineSummary,
      appInstalls,
      team,
      reminders: {
        email30d: (reminderAgg.find((r) => r._id.channel === 'email') || {}).sent || 0,
        sms30d: (reminderAgg.find((r) => r._id.channel === 'sms') || {}).sent || 0,
      },
      health: {
        ok: health.ok,
        status: health.status,
        time: health.time,
        dbState: health.services.dbState,
        circuitBreakers: health.services.circuitBreakers,
      },
      failures,
      services: {
        db: health.services.db,
        dbState: health.services.dbState,
        sms: health.services.sms,
        email: health.services.email,
        payments: health.services.payments,
        storage: health.services.storage,
        pdf: health.services.pdf,
        onlinePayments: health.services.onlinePayments,
        circuitBreakers: health.services.circuitBreakers,
      },
      recentUsers: recentUsers.map((u) => adminUserRow(u, { businessName: bizByUser.get(String(u._id)) || '' })),
      recentAudit: recentAudit.map((a) => ({
        id: String(a._id),
        adminName: a.adminName,
        action: a.action,
        targetType: a.targetType,
        targetId: a.targetId,
        meta: a.meta,
        createdAt: a.createdAt,
      })),
    });
  })
);

/* GET /api/v1/admin/app-installs?days=30 - PWA download/install statistics for the admin console. */
router.get(
  '/app-installs',
  asyncHandler(async (req, res) => {
    const stats = await getInstallStats({ days: req.query.days });
    res.json(stats);
  })
);

/* GET /api/v1/admin/users */
router.get(
  '/users',
  asyncHandler(async (req, res) => {
    const now = new Date();
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
    // Staff logins inherit the owner's plan and are managed on the owner's Team page; list owners here.
    const filter = { accountType: { $ne: 'staff' } };

    const q = String(req.query.q || '').trim().slice(0, 80);
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      const or = [{ fullName: rx }, { phone: rx }, { email: rx }];
      if (/^[+\d\s-]{7,}$/.test(q)) {
        const normalized = normalizePhone(q);
        if (normalized) or.push({ phone: normalized });
      }
      filter.$or = or;
    }

    const plan = String(req.query.plan || '').trim().toLowerCase();
    if (plan === 'trial') {
      filter.plan = 'free';
      filter.trialEndsAt = { $gt: now };
    } else if (PLAN_IDS.includes(plan)) {
      filter.plan = plan;
    } else if (plan === 'trial-used') {
      filter.trialUsedAt = true;
    }

    // Team & locations usage filter (owners only — staff accounts are never listed here).
    const teamFilter = String(req.query.team || '').trim().toLowerCase();
    if (['using', 'staff', 'locations', 'none'].includes(teamFilter)) {
      const [staffBizIds, locationBizIds] = await Promise.all([
        teamFilter === 'locations'
          ? Promise.resolve([])
          : User.distinct('staffBusinessId', { accountType: 'staff', staffBusinessId: { $ne: null } }),
        teamFilter === 'staff'
          ? Promise.resolve([])
          : BusinessProfile.distinct('_id', { 'locations.0': { $exists: true } }),
      ]);
      const teamBizIds =
        teamFilter === 'staff'
          ? staffBizIds
          : teamFilter === 'locations'
            ? locationBizIds
            : [...staffBizIds, ...locationBizIds];
      const teamOwnerIds = teamBizIds.length
        ? await BusinessProfile.distinct('userId', { _id: { $in: teamBizIds } })
        : [];
      filter._id = teamFilter === 'none' ? { $nin: teamOwnerIds } : { $in: teamOwnerIds };
    }

    const [users, total] = await Promise.all([
      User.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
      User.countDocuments(filter),
    ]);

    const ids = users.map((u) => u._id);
    const businesses = await BusinessProfile.find({ userId: { $in: ids } })
      .select('userId businessName currencyCode locations')
      .lean();
    const bizIds = businesses.map((b) => b._id);
    const [counts, staffCounts] = await Promise.all([
      Invoice.aggregate([
        { $match: { userId: { $in: ids }, isDraft: false, isDeleted: false } },
        { $group: { _id: '$userId', count: { $sum: 1 }, billedMinor: { $sum: '$grandTotalMinor' } } },
      ]),
      User.aggregate([
        { $match: { accountType: 'staff', staffBusinessId: { $in: bizIds } } },
        {
          $group: {
            _id: '$staffBusinessId',
            total: { $sum: 1 },
            active: { $sum: { $cond: [{ $ne: ['$staffStatus', 'disabled'] }, 1, 0] } },
          },
        },
      ]),
    ]);
    const bizByUser = new Map(businesses.map((b) => [String(b.userId), b]));
    const staffByBiz = new Map(staffCounts.map((s) => [String(s._id), s]));
    const countsByUser = new Map(counts.map((c) => [String(c._id), c]));

    res.json({
      items: users.map((u) => {
        const biz = bizByUser.get(String(u._id));
        const c = countsByUser.get(String(u._id));
        const staff = biz ? staffByBiz.get(String(biz._id)) : null;
        return adminUserRow(u, {
          businessName: (biz && biz.businessName) || '',
          invoiceCount: (c && c.count) || 0,
          billedMinor: (c && c.billedMinor) || 0,
          staffCount: (staff && staff.total) || 0,
          activeStaffCount: (staff && staff.active) || 0,
          locationCount: biz && Array.isArray(biz.locations) ? biz.locations.length : 0,
        });
      }),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  })
);

/* GET /api/v1/admin/users/:id */
router.get(
  '/users/:id',
  asyncHandler(async (req, res) => {
    const userId = assertObjectId(req.params.id, 'account');
    const user = await User.findById(userId);
    if (!user) throw new AppError(404, 'NOT_FOUND', 'We could not find that account.');
    const [business, invoiceAgg, recentInvoices, reminders] = await Promise.all([
      BusinessProfile.findOne({ userId }).lean(),
      Invoice.aggregate([
        { $match: { userId: user._id, isDraft: false, isDeleted: false } },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            billedMinor: { $sum: '$grandTotalMinor' },
            collectedMinor: { $sum: '$amountPaidMinor' },
            outstandingMinor: { $sum: '$balanceDueMinor' },
          },
        },
      ]),
      Invoice.find({ userId: user._id, isDraft: false, isDeleted: false })
        .sort({ finalizedAt: -1 })
        .limit(10)
        .select(
          'invoiceNumber receiptNumber documentType status grandTotalMinor amountPaidMinor balanceDueMinor currencyCode finalizedAt customer.name locationName issuedBy.fullName issuedBy.role businessSnapshot.location.name'
        )
        .lean(),
      ReminderLog.find({ userId: user._id }).sort({ createdAt: -1 }).limit(10).select('kind channel status invoiceId createdAt').lean(),
    ]);
    const team = await teamService.buildTeamOverview(user, business);
    const activeStaffCount = team.staff.filter((s) => s.status === 'active').length;

    res.json({
      user: adminUserRow(user, {
        businessName: (business && business.businessName) || '',
        invoiceCount: (invoiceAgg[0] && invoiceAgg[0].count) || 0,
        billedMinor: (invoiceAgg[0] && invoiceAgg[0].billedMinor) || 0,
        collectedMinor: (invoiceAgg[0] && invoiceAgg[0].collectedMinor) || 0,
        outstandingMinor: (invoiceAgg[0] && invoiceAgg[0].outstandingMinor) || 0,
        staffCount: team.usage.staff,
        activeStaffCount,
        locationCount: team.usage.locations,
      }),
      team,
      business: business
        ? {
            businessName: business.businessName || '',
            address: business.address || '',
            phones: business.phones || [],
            email: business.email || '',
            rcNumber: business.rcNumber || '',
            currencyCode: business.currencyCode || 'NGN',
            hasLogo: !!business.logoUrl,
            hasStamp: !!business.stampOrSignatureUrl,
            automatedReminders: !!business.automatedReminders,
            createdAt: business.createdAt,
            updatedAt: business.updatedAt,
          }
        : null,
      recentInvoices: recentInvoices.map((i) => ({
        id: String(i._id),
        invoiceNumber: i.invoiceNumber,
        receiptNumber: i.receiptNumber || null,
        documentType: i.documentType,
        status: i.status,
        grandTotalMinor: i.grandTotalMinor || 0,
        amountPaidMinor: i.amountPaidMinor || 0,
        balanceDueMinor: i.balanceDueMinor || 0,
        currencyCode: (i.businessSnapshot && i.businessSnapshot.currencyCode) || i.currencyCode || 'NGN',
        customerName: (i.customer && i.customer.name) || '',
        finalizedAt: i.finalizedAt,
        ...invoiceTeamFields(i),
      })),
      reminders: reminders.map((r) => ({
        id: String(r._id),
        kind: r.kind,
        channel: r.channel,
        status: r.status,
        invoiceId: String(r.invoiceId),
        createdAt: r.createdAt,
      })),
    });
  })
);

const planUpdateSchema = z.object({
  plan: z.enum(PLAN_IDS),
  days: z.number().int().min(1).max(3650).optional(),
  period: z.enum(['monthly', 'annual']).optional(),
  note: z.string().trim().max(200).optional(),
});

/* POST /api/v1/admin/users/:id/plan — manual activation, extension or downgrade */
router.post(
  '/users/:id/plan',
  validate({ body: planUpdateSchema }),
  asyncHandler(async (req, res) => {
    const userId = assertObjectId(req.params.id, 'account');
    const target = await User.findById(userId);
    if (!target) throw new AppError(404, 'NOT_FOUND', 'We could not find that account.');
    if (target.accountType === 'staff') {
      throw new AppError(422, 'VALIDATION_ERROR', "Staff accounts inherit the business owner's plan. Change the owner's plan instead.");
    }
    const before = { plan: target.plan, planRenewsAt: target.planRenewsAt || null, period: target.planPeriod || 'monthly' };
    const { plan, days, period, note } = req.body;

    if (plan === 'free') {
      target.plan = 'free';
      target.planRenewsAt = null;
      target.planPeriod = 'monthly';
      // Forcing Free ends any remaining sign-up trial immediately and prevents a later re-trial.
      target.trialEndsAt = null;
      target.trialUsedAt = true;
      await target.save();
    } else {
      await activatePlan(target, plan, { days, period });
    }

    await audit(req, 'user.plan.update', 'User', target._id, {
      from: before,
      to: { plan: target.plan, planRenewsAt: target.planRenewsAt, period: target.planPeriod },
      days: days || null,
      note: note || '',
    });

    res.json({ user: adminUserRow(target) });
  })
);

/* GET /api/v1/admin/invoices */
router.get(
  '/invoices',
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
    const filter = { isDraft: false };

    const status = String(req.query.status || '').toUpperCase();
    if (['PAID', 'PARTIAL', 'UNPAID'].includes(status)) filter.status = status;

    const q = String(req.query.q || '').trim().slice(0, 80);
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      filter.$or = [
        { invoiceNumber: rx },
        { receiptNumber: rx },
        { 'customer.name': rx },
        { locationName: rx },
        { 'issuedBy.fullName': rx },
        { 'businessSnapshot.location.name': rx },
      ];
    }

    const [docs, total] = await Promise.all([
      Invoice.find(filter)
        .sort({ finalizedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .select(
          'userId invoiceNumber receiptNumber documentType status grandTotalMinor amountPaidMinor balanceDueMinor currencyCode finalizedAt isDeleted customer.name businessSnapshot.businessName businessSnapshot.currencyCode locationName issuedBy.fullName issuedBy.role businessSnapshot.location.name'
        )
        .lean(),
      Invoice.countDocuments(filter),
    ]);

    const userIds = Array.from(new Set(docs.map((d) => String(d.userId))));
    const owners = await User.find({ _id: { $in: userIds } }).select('fullName phone plan').lean();
    const ownerById = new Map(owners.map((o) => [String(o._id), o]));

    res.json({
      items: docs.map((i) => {
        const owner = ownerById.get(String(i.userId));
        return {
          id: String(i._id),
          invoiceNumber: i.invoiceNumber,
          receiptNumber: i.receiptNumber || null,
          documentType: i.documentType,
          status: i.status,
          grandTotalMinor: i.grandTotalMinor || 0,
          amountPaidMinor: i.amountPaidMinor || 0,
          balanceDueMinor: i.balanceDueMinor || 0,
          currencyCode: (i.businessSnapshot && i.businessSnapshot.currencyCode) || i.currencyCode || 'NGN',
          customerName: (i.customer && i.customer.name) || '',
          businessName: (i.businessSnapshot && i.businessSnapshot.businessName) || '',
          ownerId: String(i.userId),
          ownerName: owner ? owner.fullName : '',
          ownerPhone: owner ? owner.phone : '',
          isDeleted: !!i.isDeleted,
          finalizedAt: i.finalizedAt,
          ...invoiceTeamFields(i),
        };
      }),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  })
);

/* GET /api/v1/admin/audit/money — money & ownership audit trail (who, when, how much, before/after) */
router.get(
  '/audit/money',
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
    // Team & locations activity has its own tab (/admin/audit/team); keep the money trail money-only.
    const filter = { action: { $not: /^team\./ } };
    const action = String(req.query.action || '').trim().slice(0, 80);
    if (action) filter.action = action;
    const invoiceId = String(req.query.invoiceId || '').trim();
    if (invoiceId && mongoose.isValidObjectId(invoiceId)) filter.invoiceId = invoiceId;
    const [rows, total] = await Promise.all([
      AuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AuditLog.countDocuments(filter),
    ]);
    res.json({
      items: rows.map((a) => ({
        id: String(a._id),
        actorId: a.actorId ? String(a.actorId) : null,
        actorType: a.actorType,
        actorName: a.actorName,
        action: a.action,
        entityType: a.entityType,
        entityId: a.entityId,
        invoiceId: a.invoiceId ? String(a.invoiceId) : null,
        invoiceNumber: a.invoiceNumber || '',
        businessId: a.businessId ? String(a.businessId) : null,
        amountMinor: typeof a.amountMinor === 'number' ? a.amountMinor : null,
        currencyCode: a.currencyCode || 'NGN',
        before: a.before,
        after: a.after,
        meta: a.meta,
        requestId: a.requestId || '',
        createdAt: a.createdAt,
      })),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  })
);

/* GET /api/v1/admin/webhooks?status=failed — webhook inbox visibility (retries, failures, attempts) */
/* GET /api/v1/admin/audit/team - Team & locations activity (owner-issued staff and branch changes) */
router.get(
  '/audit/team',
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
    const action = String(req.query.action || '').trim().slice(0, 80);
    // Always scope to team.* actions; an optional exact action filter narrows it further.
    const filter = { $and: [{ action: /^team\./ }] };
    if (action) filter.$and.push({ action });
    const [rows, total] = await Promise.all([
      AuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AuditLog.countDocuments(filter),
    ]);
    res.json({
      items: rows.map((a) => ({
        id: String(a._id),
        actorId: a.actorId ? String(a.actorId) : null,
        actorType: a.actorType || 'user',
        actorName: a.actorName || '',
        actorPhone: a.actorPhone || '',
        action: a.action,
        entityType: a.entityType || '',
        entityId: a.entityId ? String(a.entityId) : '',
        businessId: a.businessId ? String(a.businessId) : null,
        ownerUserId: a.ownerUserId ? String(a.ownerUserId) : null,
        before: a.before ?? null,
        after: a.after ?? null,
        meta: a.meta || {},
        requestId: a.requestId || '',
        createdAt: a.createdAt,
      })),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  })
);

router.get(
  '/webhooks',
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '25', 10) || 25));
    const status = String(req.query.status || '').toLowerCase();
    const filter = ['received', 'processing', 'processed', 'failed'].includes(status) ? { status } : {};
    const [rows, total] = await Promise.all([
      WebhookEvent.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).select('-payload').lean(),
      WebhookEvent.countDocuments(filter),
    ]);
    res.json({
      items: rows.map((w) => ({
        id: String(w._id),
        eventId: w.eventId,
        type: w.type,
        status: w.status,
        attempts: w.attempts || 0,
        lastError: w.lastError || '',
        processedAt: w.processedAt || null,
        createdAt: w.createdAt,
      })),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  })
);

/* GET /api/v1/admin/jobs?status=pending|processing|done|failed — durable outbox visibility */
router.get(
  '/jobs',
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '25', 10) || 25));
    const status = String(req.query.status || '').toLowerCase();
    const filter = ['pending', 'processing', 'done', 'failed'].includes(status) ? { status } : {};
    const [rows, total, pending, processing, done, failed] = await Promise.all([
      Job.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Job.countDocuments(filter),
      Job.countDocuments({ status: 'pending' }),
      Job.countDocuments({ status: 'processing' }),
      Job.countDocuments({ status: 'done' }),
      Job.countDocuments({ status: 'failed' }),
    ]);
    res.json({
      items: rows.map((j) => ({
        id: String(j._id),
        type: j.type,
        status: j.status,
        attempts: j.attempts || 0,
        maxAttempts: j.maxAttempts || 5,
        tag: (j.payload && j.payload.tag) || '',
        invoiceId: (j.payload && j.payload.invoiceId) || null,
        nextRunAt: j.nextRunAt || null,
        lockedAt: j.lockedAt || null,
        lastError: j.lastError || '',
        createdAt: j.createdAt,
        completedAt: j.completedAt || null,
      })),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      counts: { pending, processing, done, failed },
    });
  })
);

/* GET /api/v1/admin/audit */
router.get(
  '/audit',
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
    const [rows, total] = await Promise.all([
      AdminAudit.find({}).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AdminAudit.countDocuments({}),
    ]);
    res.json({
      items: rows.map((a) => ({
        id: String(a._id),
        adminName: a.adminName,
        adminPhone: a.adminPhone,
        action: a.action,
        targetType: a.targetType,
        targetId: a.targetId,
        meta: a.meta,
        createdAt: a.createdAt,
      })),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  })
);

/* GET /api/v1/admin/payments — reconciliation list of every payment entry across invoices */
router.get(
  '/payments',
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '25', 10) || 25));
    const method = String(req.query.method || '').trim().toLowerCase();
    const type = String(req.query.type || '').trim().toLowerCase();
    const q = String(req.query.q || '').trim().slice(0, 80);

    const match = {};
    if (['cash', 'transfer', 'pos', 'online', 'other'].includes(method)) match['payments.method'] = method;
    if (['payment', 'reversal'].includes(type)) match['payments.type'] = type;
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      match.$or = [
        { invoiceNumber: rx },
        { receiptNumber: rx },
        { 'customer.name': rx },
        { 'payments.reference': rx },
        { 'payments.providerReference': rx },
      ];
    }

    const [facet] = await Invoice.aggregate([
      { $match: { isDraft: false } },
      { $unwind: '$payments' },
      { $match: match },
      {
        $facet: {
          items: [
            { $sort: { 'payments.paidAt': -1, _id: -1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            {
              $project: {
                _id: 0,
                id: '$payments._id',
                invoiceId: '$_id',
                invoiceNumber: 1,
                receiptNumber: 1,
                documentType: 1,
                invoiceStatus: '$status',
                customerName: '$customer.name',
                businessName: '$businessSnapshot.businessName',
                currencyCode: { $ifNull: ['$businessSnapshot.currencyCode', 'NGN'] },
                ownerId: '$userId',
                isDeleted: { $ifNull: ['$isDeleted', false] },
                amountMinor: '$payments.amountMinor',
                type: '$payments.type',
                method: '$payments.method',
                reference: '$payments.reference',
                provider: '$payments.provider',
                providerReference: '$payments.providerReference',
                providerEventId: '$payments.providerEventId',
                platformFeeMinor: '$payments.platformFeeMinor',
                reversalOf: '$payments.reversalOf',
                paidAt: '$payments.paidAt',
              },
            },
          ],
          total: [{ $count: 'n' }],
        },
      },
    ]);

    const items = (facet && facet.items) || [];
    const total = (facet && facet.total && facet.total[0] && facet.total[0].n) || 0;
    const ownerIds = Array.from(new Set(items.map((i) => String(i.ownerId))));
    const owners = await User.find({ _id: { $in: ownerIds } }).select('fullName phone').lean();
    const ownerById = new Map(owners.map((o) => [String(o._id), o]));

    res.json({
      items: items.map((i) => {
        const owner = ownerById.get(String(i.ownerId));
        return {
          id: String(i.id),
          invoiceId: String(i.invoiceId),
          invoiceNumber: i.invoiceNumber || '',
          receiptNumber: i.receiptNumber || null,
          documentType: i.documentType,
          invoiceStatus: i.invoiceStatus,
          customerName: i.customerName || '',
          businessName: i.businessName || '',
          currencyCode: i.currencyCode || 'NGN',
          ownerId: String(i.ownerId),
          ownerName: owner ? owner.fullName : '',
          ownerPhone: owner ? owner.phone : '',
          isDeleted: !!i.isDeleted,
          amountMinor: i.amountMinor || 0,
          type: i.type,
          method: i.method,
          reference: i.reference || '',
          provider: i.provider || '',
          providerReference: i.providerReference || '',
          providerEventId: i.providerEventId || '',
          platformFeeMinor: typeof i.platformFeeMinor === 'number' ? i.platformFeeMinor : null,
          reversalOf: i.reversalOf ? String(i.reversalOf) : null,
          paidAt: i.paidAt,
        };
      }),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      summary: await getOnlinePaymentSummary(),
    });
  })
);

/* GET /api/v1/admin/payment-flags?status=open|resolved|all — payments that need a decision */
router.get(
  '/payment-flags',
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
    const status = String(req.query.status || 'open').toLowerCase();
    const filter = status === 'all' ? {} : { status: status === 'resolved' ? 'resolved' : 'open' };

    const [docs, total, openCount, resolvedCount] = await Promise.all([
      PaymentFlag.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      PaymentFlag.countDocuments(filter),
      PaymentFlag.countDocuments({ status: 'open' }),
      PaymentFlag.countDocuments({ status: 'resolved' }),
    ]);

    res.json({
      items: docs.map(paymentFlagRow),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      counts: { open: openCount, resolved: resolvedCount },
    });
  })
);

const flagResolveSchema = z.object({
  resolution: z.enum(['refunded', 'ignored']),
  note: z.string().trim().max(300).optional().default(''),
});

/* POST /api/v1/admin/payment-flags/:id/resolve — mark a flagged payment as refunded or ignored */
router.post(
  '/payment-flags/:id/resolve',
  validate({ body: flagResolveSchema }),
  asyncHandler(async (req, res) => {
    const flagId = assertObjectId(req.params.id, 'payment flag');
    const flag = await PaymentFlag.findById(flagId);
    if (!flag) throw new AppError(404, 'NOT_FOUND', 'We could not find that payment flag.');
    if (flag.status === 'resolved') {
      throw new AppError(409, 'CONFLICT', 'This payment flag has already been resolved.');
    }
    flag.status = 'resolved';
    flag.resolution = req.body.resolution;
    flag.note = req.body.note || '';
    flag.resolvedBy = req.user._id;
    flag.resolvedByName = req.user.fullName || '';
    flag.resolvedAt = new Date();
    await flag.save();

    await audit(req, 'payment_flag.resolve', 'PaymentFlag', flag._id, {
      kind: flag.kind,
      reference: flag.reference,
      invoiceNumber: flag.invoiceNumber || '',
      amountMinor: flag.amountMinor || 0,
      resolution: flag.resolution,
      note: flag.note,
    });

    res.json({ flag: paymentFlagRow(flag) });
  })
);

/* GET /api/v1/admin/me — quick check used by the admin app */
router.get(
  '/me',
  asyncHandler(async (req, res) => {
    res.json({ user: safeUser(req.user), planDefinitions: PLAN_DEFS });
  })
);

module.exports = router;
