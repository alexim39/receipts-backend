/**
 * Admin operations: platform configuration, billing & payouts, invoice support actions,
 * reminders & queue actions, business moderation and account/security controls.
 * Mounted under /api/v1/admin (behind requireAuth + requireAdmin).
 */
const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const User = require('../models/User');
const BusinessProfile = require('../models/BusinessProfile');
const Invoice = require('../models/Invoice');
const ReminderLog = require('../models/ReminderLog');
const Job = require('../models/Job');
const WebhookEvent = require('../models/WebhookEvent');
const PlanOrder = require('../models/PlanOrder');
const PaymentAccount = require('../models/PaymentAccount');
const RefreshToken = require('../models/RefreshToken');
const Counter = require('../models/Counter');
const AdminAudit = require('../models/AdminAudit');
const AuditLog = require('../models/AuditLog');
const { validate } = require('../middleware/validate');
const { requireAdmin } = require('../middleware/admin');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { safeUser } = require('../utils/user');
const { logAudit } = require('../utils/audit');
const { cache } = require('../utils/cache');
const { removeBusinessImages, cleanupReplacedMedia } = require('../utils/storage');
const { sendMail } = require('../utils/emailService');
const { sendSms } = require('../utils/sms');
const { monthRangeWAT } = require('../utils/dates');
const { buyerReceiptsForExport } = require('../services/buyer.service');
const platformConfig = require('../services/platformConfig.service');
const entitlements = require('../services/entitlements');
const invoiceService = require('../services/invoice.service');
const paymentService = require('../services/payment.service');
const paystack = require('../services/paystack.service');
const reminderService = require('../services/reminder.service');
const pdfService = require('../services/pdf.service');
const { adminBusinessPayload } = require('../services/adminView.service');
const { publicLink } = require('../services/share.service');

const router = express.Router();
router.use(requireAdmin);

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function pagination(req, defaultLimit = 20, maxLimit = 100) {
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(req.query.limit || String(defaultLimit), 10) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}

function assertObjectId(id, label = 'record') {
  if (!mongoose.isValidObjectId(id)) throw new AppError(404, 'NOT_FOUND', `We could not find that ${label}.`);
  return id;
}

function parseDateParam(value) {
  if (!value) return null;
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) throw new AppError(422, 'VALIDATION_ERROR', 'Enter a valid date filter.');
  return d;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function auditAdmin(req, action, targetType, targetId, meta = {}) {
  await AdminAudit.create({
    adminId: req.user._id,
    adminName: req.user.fullName || '',
    adminPhone: req.user.phone || '',
    action,
    targetType: String(targetType || ''),
    targetId: String(targetId || ''),
    meta,
  });
}

async function loadOwnerTarget(req, { allowStaff = false } = {}) {
  const userId = assertObjectId(req.params.id, 'account');
  const user = await User.findById(userId);
  if (!user) throw new AppError(404, 'NOT_FOUND', 'We could not find that account.');
  if (!allowStaff && user.accountType === 'staff') {
    throw new AppError(422, 'VALIDATION_ERROR', "Staff accounts are managed by their business owner from Team & locations.");
  }
  return user;
}

function resolvePricingCache() {
  cache.del('public:pricing');
}

/* ------------------------------------------------------------------ */
/* Platform configuration (plans, pricing, templates, settings)        */
/* ------------------------------------------------------------------ */

const planEditSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  tagline: z.string().trim().max(160).optional(),
  monthlyPriceNgn: z.number().min(0).max(100000000).optional(),
  annualPriceNgn: z.number().min(0).max(100000000).optional(),
  monthlyInvoiceLimit: z.union([z.number().int().min(1).max(1000000), z.null()]).optional(),
  features: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  entitlements: z
    .object({
      customBranding: z.boolean().optional(),
      smsSharing: z.boolean().optional(),
      automatedReminders: z.boolean().optional(),
      hideFooter: z.boolean().optional(),
      csvExport: z.boolean().optional(),
      prioritySupport: z.boolean().optional(),
      premiumTemplates: z.boolean().optional(),
      businessTemplates: z.boolean().optional(),
      teamManagement: z.boolean().optional(),
      onlinePayments: z.boolean().optional(),
      onlineFeeBps: z.number().min(0).max(10000).optional(),
      reminderSmsPerMonth: z.number().int().min(0).max(100000).optional(),
    })
    .optional(),
});

const templateEditSchema = z.object({
  id: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(80).optional(),
  short: z.string().trim().max(40).optional(),
  description: z.string().trim().max(400).optional(),
  requiredPlan: z.enum(['free', 'starter', 'pro', 'business']).optional(),
  badge: z.string().trim().max(24).optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
});

const settingsEditSchema = z.object({
  trialDays: z.number().int().min(1).max(90).optional(),
  trialPlan: z.enum(['starter', 'pro', 'business']).optional(),
  trialSmsFairUse: z.number().int().min(0).max(100000).optional(),
  trialEnabled: z.boolean().optional(),
  supportWhatsapp: z.string().trim().max(40).optional(),
  maintenance: z
    .object({ enabled: z.boolean().optional(), message: z.string().trim().max(400).optional() })
    .optional(),
  announcement: z
    .object({
      enabled: z.boolean().optional(),
      message: z.string().trim().max(300).optional(),
      type: z.enum(['info', 'success', 'warning', 'danger']).optional(),
      linkLabel: z.string().trim().max(60).optional(),
      linkUrl: z.string().trim().max(300).optional(),
    })
    .optional(),
  featureFlags: z
    .object({
      signupEnabled: z.boolean().optional(),
      buyerWalletEnabled: z.boolean().optional(),
      onlinePaymentsEnabled: z.boolean().optional(),
      automatedRemindersEnabled: z.boolean().optional(),
      teamManagementEnabled: z.boolean().optional(),
    })
    .optional(),
  notificationTemplates: z
    .object({
      reminderEmailSubject: z.string().trim().min(1).max(300).optional(),
      reminderEmailBody: z.string().trim().min(1).max(2000).optional(),
      reminderSms: z.string().trim().min(1).max(1000).optional(),
      shareEmailSubject: z.string().trim().min(1).max(300).optional(),
      shareEmailIntro: z.string().trim().min(1).max(2000).optional(),
    })
    .optional(),
});

const platformPublishSchema = z.object({
  plans: z
    .object({
      free: planEditSchema.optional(),
      starter: planEditSchema.optional(),
      pro: planEditSchema.optional(),
      business: planEditSchema.optional(),
    })
    .optional(),
  templates: z.array(templateEditSchema).max(20).optional(),
  settings: settingsEditSchema.optional(),
  note: z.string().trim().max(300).optional(),
});

/* GET /api/v1/admin/platform/config */
router.get(
  '/platform/config',
  asyncHandler(async (req, res) => {
    await platformConfig.initPlatformConfig();
    res.json({
      config: platformConfig.getAdminPayload(),
      revisions: await platformConfig.listRevisions(25),
    });
  })
);

/* PUT /api/v1/admin/platform/config - publish a new version */
router.put(
  '/platform/config',
  validate({ body: platformPublishSchema }),
  asyncHandler(async (req, res) => {
    const before = platformConfig.getAdminPayload();
    const { note, ...input } = req.body;
    const config = await platformConfig.publishConfig(input, req.user, note || '');
    resolvePricingCache();
    await auditAdmin(req, 'platform.config.publish', 'PlatformConfig', String(config.version), {
      version: config.version,
      note: note || '',
      previousVersion: before.version,
    });
    await logAudit({
      actor: req.user,
      action: 'admin.platform.update',
      entityType: 'PlatformConfig',
      entityId: String(config.version),
      meta: { version: config.version, note: note || '' },
    });
    res.json({ config, revisions: await platformConfig.listRevisions(25) });
  })
);

/* POST /api/v1/admin/platform/config/rollback */
router.post(
  '/platform/config/rollback',
  validate({
    body: z.object({ version: z.number().int().min(1), note: z.string().trim().max(300).optional() }),
  }),
  asyncHandler(async (req, res) => {
    const config = await platformConfig.restoreRevision(req.body.version, req.user, req.body.note || '');
    if (!config) throw new AppError(404, 'NOT_FOUND', 'That configuration version was not found.');
    resolvePricingCache();
    await auditAdmin(req, 'platform.config.rollback', 'PlatformConfig', String(config.version), {
      restoredFrom: req.body.version,
      newVersion: config.version,
    });
    res.json({ config, revisions: await platformConfig.listRevisions(25) });
  })
);

/* GET /api/v1/admin/platform/revisions/:version */
router.get(
  '/platform/revisions/:version',
  asyncHandler(async (req, res) => {
    const revision = await platformConfig.getRevision(Number(req.params.version));
    if (!revision) throw new AppError(404, 'NOT_FOUND', 'That configuration revision was not found.');
    res.json({ revision });
  })
);

/* ------------------------------------------------------------------ */
/* Billing: plan orders & payout accounts                              */
/* ------------------------------------------------------------------ */

function planOrderRow(order, owner) {
  return {
    id: String(order._id),
    reference: order.reference || '',
    userId: String(order.userId),
    ownerName: owner ? owner.fullName || '' : '',
    ownerEmail: owner ? owner.email || '' : '',
    ownerPhone: owner ? owner.phone || '' : '',
    changeType: order.changeType,
    fromTier: order.fromTier,
    fromPeriod: order.fromPeriod,
    toTier: order.toTier,
    toPeriod: order.toPeriod,
    listPriceMinor: order.listPriceMinor || 0,
    creditMinor: order.creditMinor || 0,
    amountDueMinor: order.amountDueMinor || 0,
    periodDays: order.periodDays || 0,
    preserveTrial: !!order.preserveTrial,
    currency: order.currency || 'NGN',
    status: order.status,
    providerReference: order.providerReference || '',
    processingAt: order.processingAt || null,
    appliedAt: order.appliedAt || null,
    newRenewsAt: order.newRenewsAt || null,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    olderThan15m: ['pending', 'processing'].includes(order.status) && order.createdAt && Date.now() - new Date(order.createdAt).getTime() > 15 * 60 * 1000,
  };
}

/* GET /api/v1/admin/billing/plan-orders */
router.get(
  '/billing/plan-orders',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req, 20, 100);
    const filter = {};
    const status = String(req.query.status || '').trim().toLowerCase();
    if (['pending', 'processing', 'applied', 'failed'].includes(status)) filter.status = status;
    const q = String(req.query.q || '').trim().slice(0, 80);
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      const users = await User.find({ $or: [{ fullName: rx }, { email: rx }, { phone: rx }] }).select('_id').lean();
      filter.$or = [{ reference: rx }, { providerReference: rx }, { userId: { $in: users.map((u) => u._id) } }];
    }
    const [rows, total, statusAgg] = await Promise.all([
      PlanOrder.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      PlanOrder.countDocuments(filter),
      PlanOrder.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);
    const ownerIds = [...new Set(rows.map((r) => String(r.userId)))];
    const owners = await User.find({ _id: { $in: ownerIds } }).select('fullName email phone').lean();
    const ownerById = new Map(owners.map((u) => [String(u._id), u]));
    const counts = { pending: 0, processing: 0, applied: 0, failed: 0 };
    for (const row of statusAgg) if (row._id in counts) counts[row._id] = row.count;
    res.json({
      items: rows.map((r) => planOrderRow(r, ownerById.get(String(r.userId)))),
      counts,
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  })
);

/* POST /api/v1/admin/billing/plan-orders/:id/verify */
router.post(
  '/billing/plan-orders/:id/verify',
  asyncHandler(async (req, res) => {
    const id = assertObjectId(req.params.id, 'plan order');
    const order = await PlanOrder.findById(id);
    if (!order) throw new AppError(404, 'NOT_FOUND', 'We could not find that plan order.');
    if (order.status === 'applied') throw new AppError(409, 'ALREADY_APPLIED', 'This plan order has already been applied.');
    const owner = await User.findById(order.userId);
    if (!owner) throw new AppError(404, 'NOT_FOUND', 'The account for this plan order no longer exists.');
    try {
      const result = await paymentService.verifyUpgrade(owner, order.providerReference || order.reference);
      await auditAdmin(req, 'admin.plan_order.verify', 'PlanOrder', String(order._id), {
        note: 'Provider verification triggered by admin',
        reference: order.reference,
        status: result.order ? result.order.status : undefined,
      });
      const fresh = await PlanOrder.findById(order._id).lean();
      res.json({ order: planOrderRow(fresh, owner), message: 'Plan order verified.' });
    } catch (err) {
      await auditAdmin(req, 'admin.plan_order.verify_failed', 'PlanOrder', String(order._id), {
        note: 'Provider verification failed',
        error: String(err.message || err).slice(0, 200),
      }).catch(() => {});
      throw err;
    }
  })
);

function paymentAccountRow(account, owner, business, currentFeeBps) {
  const last4 = String(account.accountNumber || '').slice(-4);
  return {
    id: String(account._id),
    provider: account.provider || 'paystack',
    status: account.status || 'active',
    subaccountCode: account.subaccountCode || '',
    businessId: account.businessId ? String(account.businessId) : null,
    businessName: (business && business.businessName) || account.businessName || '',
    bankName: account.bankName || '',
    bankCode: account.bankCode || '',
    accountName: account.accountName || '',
    accountNumberLast4: last4,
    feeBpsAtSync: account.feeBpsAtSync === null || account.feeBpsAtSync === undefined ? null : account.feeBpsAtSync,
    currentFeeBps,
    feeMismatch: account.feeBpsAtSync !== null && account.feeBpsAtSync !== undefined && currentFeeBps !== null && account.feeBpsAtSync !== currentFeeBps,
    ownerId: owner ? String(owner._id) : String(account.userId),
    ownerName: owner ? owner.fullName || '' : '',
    ownerEmail: owner ? owner.email || '' : '',
    ownerPhone: owner ? owner.phone || '' : '',
    connectedAt: account.connectedAt || account.createdAt,
    updatedAt: account.updatedAt,
  };
}

/* GET /api/v1/admin/billing/payment-accounts */
router.get(
  '/billing/payment-accounts',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req, 20, 100);
    const filter = {};
    const status = String(req.query.status || '').trim().toLowerCase();
    if (['active', 'disabled'].includes(status)) filter.status = status;
    const q = String(req.query.q || '').trim().slice(0, 80);
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      const [businesses, users] = await Promise.all([
        BusinessProfile.find({ businessName: rx }).select('_id').lean(),
        User.find({ $or: [{ fullName: rx }, { email: rx }, { phone: rx }] }).select('_id').lean(),
      ]);
      filter.$or = [
        { businessName: rx },
        { bankName: rx },
        { accountName: rx },
        { subaccountCode: rx },
        { businessId: { $in: businesses.map((b) => b._id) } },
        { userId: { $in: users.map((u) => u._id) } },
      ];
    }
    const [rows, total, statusAgg] = await Promise.all([
      PaymentAccount.find(filter).sort({ connectedAt: -1 }).skip(skip).limit(limit).lean(),
      PaymentAccount.countDocuments(filter),
      PaymentAccount.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);
    const ownerIds = [...new Set(rows.map((r) => String(r.userId)))];
    const bizIds = [...new Set(rows.map((r) => String(r.businessId)))];
    const [owners, businesses] = await Promise.all([
      User.find({ _id: { $in: ownerIds } })
        .select('fullName email phone plan planRenewsAt trialEndsAt trialUsedAt entitlementOverrides accountStatus trialStartedAt planPeriod')
        .lean(),
      BusinessProfile.find({ _id: { $in: bizIds } }).select('businessName').lean(),
    ]);
    const ownerById = new Map(owners.map((u) => [String(u._id), u]));
    const bizById = new Map(businesses.map((b) => [String(b._id), b]));
    const counts = { active: 0, disabled: 0 };
    for (const row of statusAgg) if (row._id in counts) counts[row._id] = row.count;
    res.json({
      items: rows.map((r) => {
        const owner = ownerById.get(String(r.userId));
        const feeBps = owner ? entitlements.resolveEntitlements(owner).features.onlineFeeBps : null;
        return paymentAccountRow(r, owner, bizById.get(String(r.businessId)), feeBps);
      }),
      counts,
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  })
);

/* POST /api/v1/admin/billing/payment-accounts/:id/sync-fee */
router.post(
  '/billing/payment-accounts/:id/sync-fee',
  asyncHandler(async (req, res) => {
    const id = assertObjectId(req.params.id, 'payout account');
    const account = await PaymentAccount.findById(id);
    if (!account) throw new AppError(404, 'NOT_FOUND', 'We could not find that payout account.');
    if (!account.subaccountCode) throw new AppError(422, 'VALIDATION_ERROR', 'This payout account has no Paystack subaccount code.');
    const owner = await User.findById(account.userId);
    if (!owner) throw new AppError(404, 'NOT_FOUND', 'The account owner no longer exists.');
    const ent = entitlements.resolveEntitlements(owner);
    const bps = ent.features.onlineFeeBps;
    if (!paystack.paystackConfigured()) {
      throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', 'Paystack is not configured in this environment.');
    }
    await paystack.updateSubaccount(account.subaccountCode, { percentage_charge: bps / 100 });
    const before = account.feeBpsAtSync;
    account.feeBpsAtSync = bps;
    await account.save();
    await auditAdmin(req, 'admin.payout.sync_fee', 'PaymentAccount', String(account._id), {
      before: { feeBpsAtSync: before },
      after: { feeBpsAtSync: bps },
      subaccountCode: account.subaccountCode,
    });
    const business = await BusinessProfile.findById(account.businessId).select('businessName').lean();
    res.json({ account: paymentAccountRow(account.toObject(), owner, business, bps) });
  })
);

/* POST /api/v1/admin/billing/payment-accounts/:id/status */
router.post(
  '/billing/payment-accounts/:id/status',
  validate({ body: z.object({ status: z.enum(['active', 'disabled']) }) }),
  asyncHandler(async (req, res) => {
    const id = assertObjectId(req.params.id, 'payout account');
    const account = await PaymentAccount.findById(id);
    if (!account) throw new AppError(404, 'NOT_FOUND', 'We could not find that payout account.');
    const before = account.status;
    if (account.subaccountCode && paystack.paystackConfigured()) {
      await paystack.updateSubaccount(account.subaccountCode, { active: req.body.status === 'active' });
    }
    account.status = req.body.status;
    await account.save();
    await auditAdmin(req, 'admin.payout.status', 'PaymentAccount', String(account._id), {
      before: { status: before },
      after: { status: account.status },
    });
    const owner = await User.findById(account.userId)
      .select('fullName email phone plan planRenewsAt trialEndsAt trialUsedAt entitlementOverrides accountStatus trialStartedAt planPeriod')
      .lean();
    const business = await BusinessProfile.findById(account.businessId).select('businessName').lean();
    const feeBps = owner ? entitlements.resolveEntitlements(owner).features.onlineFeeBps : null;
    res.json({ account: paymentAccountRow(account.toObject(), owner, business, feeBps) });
  })
);

/* ------------------------------------------------------------------ */
/* Invoice support operations                                          */
/* ------------------------------------------------------------------ */

function adminInvoiceSelect() {
  return 'userId invoiceNumber receiptNumber documentType status grandTotalMinor amountPaidMinor balanceDueMinor currencyCode finalizedAt isDeleted deletedAt publishedAt dueDate customer items discountMinor vatRate businessId publicSlug shareRevoked locationId locationName issuedBy businessSnapshot payments lastReminderSentAt paymentClaimedAt paymentClaimedBy admin notes accountDeleted csrfToken';
}

async function loadInvoiceForAdmin(req) {
  const id = assertObjectId(req.params.id, 'invoice');
  const invoice = await Invoice.findById(id);
  if (!invoice) throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');
  const owner = await User.findById(invoice.userId);
  return { invoice, owner };
}

function buildInvoiceAdminFilter(query = {}) {
  const filter = { isDraft: false };
  const and = [];
  const status = String(query.status || '').toUpperCase();
  if (['PAID', 'PARTIAL', 'UNPAID'].includes(status)) filter.status = status;
  const deleted = String(query.deleted || '').trim().toLowerCase();
  if (['1', 'true', 'yes'].includes(deleted)) filter.isDeleted = true;
  else if (['0', 'false', 'no'].includes(deleted)) filter.isDeleted = { $ne: true };
  const claimed = String(query.claimed || '').trim().toLowerCase();
  if (['1', 'true', 'yes'].includes(claimed)) {
    filter.paymentClaimedAt = { $ne: null };
    filter.status = filter.status || { $ne: 'PAID' };
  } else if (['0', 'false', 'no'].includes(claimed)) {
    filter.paymentClaimedAt = null;
  }
  const currency = String(query.currency || '').trim().toUpperCase().slice(0, 3);
  if (/^[A-Z]{3}$/.test(currency)) {
    and.push({ $or: [{ 'businessSnapshot.currencyCode': currency }, { currencyCode: currency }] });
  }
  const q = String(query.q || '').trim().slice(0, 80);
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    and.push({
      $or: [
        { invoiceNumber: rx },
        { receiptNumber: rx },
        { 'customer.name': rx },
        { 'customer.phone': rx },
        { locationName: rx },
        { 'issuedBy.fullName': rx },
        { 'businessSnapshot.location.name': rx },
        { 'businessSnapshot.businessName': rx },
      ],
    });
  }
  const location = String(query.location || '').trim().slice(0, 80);
  if (location) {
    const rx = new RegExp(escapeRegex(location), 'i');
    if (mongoose.isValidObjectId(location)) {
      and.push({ $or: [{ locationId: location }, { 'businessSnapshot.location.name': rx }, { locationName: rx }] });
    } else {
      and.push({ $or: [{ locationName: rx }, { 'businessSnapshot.location.name': rx }] });
    }
  }
  const issuer = String(query.issuer || '').trim().slice(0, 80);
  if (issuer) {
    const lower = issuer.toLowerCase();
    if (lower === 'staff' || lower === 'receptionist') and.push({ 'issuedBy.role': 'receptionist' });
    else if (lower === 'owner') and.push({ 'issuedBy.role': 'owner' });
    else if (mongoose.isValidObjectId(issuer)) and.push({ 'issuedBy.userId': issuer });
    else {
      const rx = new RegExp(escapeRegex(issuer), 'i');
      and.push({ $or: [{ 'issuedBy.fullName': rx }, { 'issuedBy.role': rx }] });
    }
  }
  const from = parseDateParam(query.from);
  const to = parseDateParam(query.to);
  if (from || to) {
    filter.finalizedAt = {};
    if (from) filter.finalizedAt.$gte = from;
    if (to) {
      const toDate = new Date(to);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(query.to || ''))) toDate.setUTCDate(toDate.getUTCDate() + 1);
      filter.finalizedAt.$lt = toDate;
    }
  }
  if (and.length) filter.$and = and;
  return filter;
}

/* GET /api/v1/admin/invoices/export.csv */
router.get(
  '/invoices/export.csv',
  asyncHandler(async (req, res) => {
    const filter = buildInvoiceAdminFilter(req.query);
    const docs = await Invoice.find(filter)
      .sort({ finalizedAt: -1 })
      .limit(10000)
      .select(
        'userId invoiceNumber receiptNumber documentType status grandTotalMinor amountPaidMinor balanceDueMinor currencyCode finalizedAt dueDate isDeleted deletedAt paymentClaimedAt shareRevoked publicSlug customer.name customer.phone customer.email businessSnapshot.businessName businessSnapshot.currencyCode businessSnapshot.location.name locationName issuedBy.fullName issuedBy.role'
      )
      .lean();
    const userIds = [...new Set(docs.map((d) => String(d.userId)))];
    const owners = await User.find({ _id: { $in: userIds } }).select('fullName phone email').lean();
    const ownerById = new Map(owners.map((o) => [String(o._id), o]));
    const header = [
      'Invoice Number',
      'Receipt Number',
      'Type',
      'Status',
      'Customer',
      'Customer Phone',
      'Customer Email',
      'Owner',
      'Owner Phone',
      'Owner Email',
      'Business',
      'Branch',
      'Issued By',
      'Issued By Role',
      'Currency',
      'Total (minor)',
      'Paid (minor)',
      'Balance (minor)',
      'Claimed',
      'Deleted',
      'Finalized At',
      'Due Date',
      'Public URL',
    ];
    const esc = (v) => `"${String(v === null || v === undefined ? '' : v).replace(/"/g, '""')}"`;
    const lines = docs.map((i) => {
      const owner = ownerById.get(String(i.userId));
      const loc = i.locationName || (i.businessSnapshot && i.businessSnapshot.location && i.businessSnapshot.location.name) || '';
      return [
        i.invoiceNumber || '',
        i.receiptNumber || '',
        i.documentType || '',
        i.status || '',
        (i.customer && i.customer.name) || '',
        (i.customer && i.customer.phone) || '',
        (i.customer && i.customer.email) || '',
        owner ? owner.fullName || '' : '',
        owner ? owner.phone || '' : '',
        owner ? owner.email || '' : '',
        (i.businessSnapshot && i.businessSnapshot.businessName) || '',
        loc,
        (i.issuedBy && i.issuedBy.fullName) || '',
        (i.issuedBy && i.issuedBy.role) || '',
        (i.businessSnapshot && i.businessSnapshot.currencyCode) || i.currencyCode || 'NGN',
        i.grandTotalMinor || 0,
        i.amountPaidMinor || 0,
        i.balanceDueMinor || 0,
        i.paymentClaimedAt ? 'yes' : 'no',
        i.isDeleted ? 'yes' : 'no',
        i.finalizedAt ? new Date(i.finalizedAt).toISOString() : '',
        i.dueDate || '',
        i.publicSlug && !i.shareRevoked && !i.isDeleted ? publicLink(i) : '',
      ]
        .map(esc)
        .join(',');
    });
    await auditAdmin(req, 'admin.invoices.export', 'Invoice', 'export', { filters: req.query, rows: docs.length });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="receipts-online-invoices.csv"');
    res.send([header.map(esc).join(','), ...lines].join('\n'));
  })
);

/* GET /api/v1/admin/invoices/:id */
router.get(
  '/invoices/:id',
  asyncHandler(async (req, res) => {
    const id = assertObjectId(req.params.id, 'invoice');
    const invoice = await Invoice.findById(id).lean();
    if (!invoice) throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');
    const [owner, audit] = await Promise.all([
      User.findById(invoice.userId).select('fullName email phone plan planPeriod planRenewsAt trialEndsAt trialUsedAt deletedAt accountStatus entitlementOverrides').lean(),
      AuditLog.find({ $or: [{ invoiceId: invoice._id }, { entityId: String(invoice._id) }] }).sort({ createdAt: -1 }).limit(25).lean(),
    ]);
    const publicUrl = invoice.publicSlug && !invoice.shareRevoked && !invoice.isDeleted && !invoice.accountDeleted ? publicLink(invoice) : '';
    res.json({
      invoice,
      publicUrl,
      owner: owner
        ? {
            id: String(owner._id),
            fullName: owner.fullName || '',
            email: owner.email || '',
            phone: owner.phone || '',
            plan: owner.plan,
            planName: entitlements.resolveEntitlements(owner).planName,
            deleted: !!owner.deletedAt,
            accountStatus: owner.accountStatus || 'active',
          }
        : null,
      audit: audit.map((a) => ({
        id: String(a._id),
        action: a.action,
        actorName: a.actorName || '',
        actorType: a.actorType || '',
        createdAt: a.createdAt,
        before: a.before || null,
        after: a.after || null,
        meta: a.meta || {},
      })),
    });
  })
);

/* GET /api/v1/admin/invoices/:id/pdf */
router.get(
  '/invoices/:id/pdf',
  asyncHandler(async (req, res) => {
    const id = assertObjectId(req.params.id, 'invoice');
    const invoice = await Invoice.findById(id);
    if (!invoice) throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');
    const { buffer, fileName } = await pdfService.generateInvoicePdf(invoice, { kind: 'owner' });
    await auditAdmin(req, 'admin.invoice.pdf', 'Invoice', String(invoice._id), { invoiceNumber: invoice.invoiceNumber });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${String(fileName || 'invoice.pdf').replace(/"/g, '')}"`);
    res.send(buffer);
  })
);

/* Helper: run an owner-scoped invoice service mutation as an admin support action. */
async function runInvoiceAction(req, res, actionName, fn) {
  const { invoice, owner } = await loadInvoiceForAdmin(req);
  if (!owner) throw new AppError(404, 'NOT_FOUND', 'The invoice owner no longer exists.');
  const result = await fn(invoice, owner);
  const fresh = await Invoice.findById(invoice._id).lean();
  await auditAdmin(req, `admin.invoice.${actionName}`, 'Invoice', String(invoice._id), {
    invoiceNumber: invoice.invoiceNumber,
    ownerId: String(owner._id),
    note: req.body && req.body.note ? String(req.body.note).slice(0, 200) : '',
  });
  res.json({ invoice: fresh, result });
}

/* POST /api/v1/admin/invoices/:id/revoke-link */
router.post('/invoices/:id/revoke-link', asyncHandler(async (req, res) => {
  await runInvoiceAction(req, res, 'revoke_link', async (_invoice, owner) => {
    const updated = await invoiceService.revokeLink(owner, req.params.id);
    return { shareRevoked: !!updated.shareRevoked };
  });
}));

/* POST /api/v1/admin/invoices/:id/regenerate-link */
router.post('/invoices/:id/regenerate-link', asyncHandler(async (req, res) => {
  await runInvoiceAction(req, res, 'regenerate_link', async (_invoice, owner) => {
    const updated = await invoiceService.regenerateLink(owner, req.params.id);
    return { shareRevoked: !!updated.shareRevoked, publicSlug: updated.publicSlug };
  });
}));

/* DELETE /api/v1/admin/invoices/:id - soft delete */
router.delete('/invoices/:id', asyncHandler(async (req, res) => {
  await runInvoiceAction(req, res, 'soft_delete', async (_invoice, owner) => invoiceService.softDeleteInvoice(owner, req.params.id));
}));

/* POST /api/v1/admin/invoices/:id/restore */
router.post('/invoices/:id/restore', asyncHandler(async (req, res) => {
  await runInvoiceAction(req, res, 'restore', async (_invoice, owner) => invoiceService.restoreInvoice(owner, req.params.id));
}));

/* POST /api/v1/admin/invoices/:id/payments/:paymentId/reverse */
router.post('/invoices/:id/payments/:paymentId/reverse', asyncHandler(async (req, res) => {
  await runInvoiceAction(req, res, 'reverse_payment', async (_invoice, owner) => {
    const out = await invoiceService.reversePayment(owner, req.params.id, req.params.paymentId);
    return out && out.invoice ? { paymentReversed: true } : out;
  });
}));

/* POST /api/v1/admin/invoices/:id/claim/resolve - mark an "I've sent payment" claim reviewed/cleared */
router.post('/invoices/:id/claim/resolve', asyncHandler(async (req, res) => {
  const id = assertObjectId(req.params.id, 'invoice');
  const invoice = await Invoice.findById(id);
  if (!invoice) throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');
  if (!invoice.paymentClaimedAt) throw new AppError(409, 'NO_CLAIM', 'This invoice has no pending payment claim.');
  const before = { paymentClaimedAt: invoice.paymentClaimedAt };
  invoice.paymentClaimedAt = null;
  await invoice.save();
  await logAudit({
    actor: req.user,
    actorType: 'admin',
    action: 'admin.invoice.claim_resolved',
    entityType: 'Invoice',
    entityId: invoice._id,
    invoiceId: invoice._id,
    invoiceNumber: invoice.invoiceNumber,
    businessId: invoice.businessId || null,
    ownerUserId: invoice.userId,
    before,
    after: { paymentClaimedAt: null },
    meta: { note: String((req.body && req.body.note) || '').slice(0, 200) },
  });
  await auditAdmin(req, 'admin.invoice.claim_resolved', 'Invoice', String(invoice._id), {
    invoiceNumber: invoice.invoiceNumber,
    note: String((req.body && req.body.note) || '').slice(0, 200),
  });
  res.json({ invoice: await Invoice.findById(invoice._id).lean() });
}));

/* ------------------------------------------------------------------ */
/* Reminders & queue operations (jobs / webhooks)                      */
/* ------------------------------------------------------------------ */

function reminderRow(log, extra = {}) {
  return {
    id: String(log._id),
    userId: log.userId ? String(log.userId) : null,
    businessId: log.businessId ? String(log.businessId) : null,
    invoiceId: log.invoiceId ? String(log.invoiceId) : null,
    kind: log.kind,
    channel: log.channel,
    status: log.status,
    provider: log.provider || '',
    messageId: log.messageId || '',
    error: log.error || '',
    sentAt: log.sentAt || null,
    createdAt: log.createdAt,
    ...extra,
  };
}

/* GET /api/v1/admin/reminders */
router.get(
  '/reminders',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req, 30, 100);
    const filter = {};
    const status = String(req.query.status || '').trim().toLowerCase();
    if (['pending', 'sent', 'failed'].includes(status)) filter.status = status;
    const channel = String(req.query.channel || '').trim().toLowerCase();
    if (['email', 'sms'].includes(channel)) filter.channel = channel;
    const kind = String(req.query.kind || '').trim().toLowerCase();
    if (['due', 'overdue'].includes(kind)) filter.kind = kind;
    const from = parseDateParam(req.query.from);
    const to = parseDateParam(req.query.to);
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = from;
      if (to) filter.createdAt.$lte = to;
    }
    const q = String(req.query.q || '').trim().slice(0, 80);
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      const [users, invoices] = await Promise.all([
        User.find({ $or: [{ fullName: rx }, { email: rx }, { phone: rx }] }).select('_id').lean(),
        Invoice.find({ $or: [{ invoiceNumber: rx }, { receiptNumber: rx }] }).select('_id').lean(),
      ]);
      filter.$or = [{ userId: { $in: users.map((u) => u._id) } }, { invoiceId: { $in: invoices.map((i) => i._id) } }];
    }
    const [rows, total, statusAgg, channelAgg] = await Promise.all([
      ReminderLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      ReminderLog.countDocuments(filter),
      ReminderLog.aggregate([{ $match: filter }, { $group: { _id: { status: '$status', channel: '$channel' }, count: { $sum: 1 } } }]),
      ReminderLog.aggregate([{ $match: filter }, { $group: { _id: '$channel', sent: { $sum: { $cond: [{ $eq: ['$status', 'sent'] }, 1, 0] } }, failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } } } }]),
    ]);
    const ownerIds = [...new Set(rows.map((r) => String(r.userId)))];
    const invoiceIds = [...new Set(rows.map((r) => String(r.invoiceId)))];
    const [owners, invoices] = await Promise.all([
      User.find({ _id: { $in: ownerIds } }).select('fullName email phone').lean(),
      Invoice.find({ _id: { $in: invoiceIds } }).select('invoiceNumber receiptNumber documentType customer.name').lean(),
    ]);
    const ownerById = new Map(owners.map((u) => [String(u._id), u]));
    const invById = new Map(invoices.map((i) => [String(i._id), i]));

    // Current WAT-month SMS usage across owner accounts (plan limits computed live).
    const month = monthRangeWAT().month;
    const ownersForSms = await User.find({ accountType: { $ne: 'staff' }, deletedAt: null })
      .select('fullName email reminderSmsMonth reminderSmsUsed plan planRenewsAt trialEndsAt trialUsedAt entitlementOverrides accountStatus trialStartedAt planPeriod')
      .lean();
    const smsRows = ownersForSms
      .map((u) => {
        const ent = entitlements.resolveEntitlements(u);
        const used = u.reminderSmsMonth === month ? u.reminderSmsUsed || 0 : 0;
        const cap = ent.limits.reminderSmsPerMonth || 0;
        return {
          userId: String(u._id),
          fullName: u.fullName || '',
          email: u.email || '',
          planName: ent.planName,
          used,
          cap,
          pct: cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : used > 0 ? 100 : 0,
          atCap: cap > 0 ? used >= cap : used > 0,
        };
      })
      .filter((r) => r.used > 0)
      .sort((a, b) => b.used - a.used || b.pct - a.pct)
      .slice(0, 15);
    const smsUsage = {
      month,
      totalUsed: smsRows.reduce((sum, r) => sum + r.used, 0),
      top: smsRows,
    };

    const counts = { sent: 0, failed: 0, pending: 0, email: { sent: 0, failed: 0 }, sms: { sent: 0, failed: 0 } };
    for (const row of statusAgg) {
      if (row._id.status in counts) counts[row._id.status] += row.count;
    }
    for (const row of channelAgg) {
      if (!row._id || !(row._id in counts)) continue;
      if (row._id === 'email' || row._id === 'sms') {
        counts[row._id].sent = row.sent || 0;
        counts[row._id].failed = row.failed || 0;
      }
    }
    res.json({
      items: rows.map((r) => {
        const owner = ownerById.get(String(r.userId));
        const inv = invById.get(String(r.invoiceId));
        return reminderRow(r, {
          ownerName: owner ? owner.fullName || '' : '',
          ownerEmail: owner ? owner.email || '' : '',
          ownerPhone: owner ? owner.phone || '' : '',
          invoiceNumber: inv ? inv.documentType === 'RECEIPT' ? inv.receiptNumber || inv.invoiceNumber : inv.invoiceNumber : '',
          customerName: inv && inv.customer ? inv.customer.name || '' : '',
        });
      }),
      counts,
      smsUsage,
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  })
);

/* POST /api/v1/admin/reminders/:id/retry */
router.post(
  '/reminders/:id/retry',
  asyncHandler(async (req, res) => {
    const id = assertObjectId(req.params.id, 'reminder');
    const log = await ReminderLog.findById(id);
    if (!log) throw new AppError(404, 'NOT_FOUND', 'We could not find that reminder.');
    if (log.status !== 'failed') throw new AppError(409, 'NOT_FAILED', 'Only failed reminders can be retried.');
    const invoice = await Invoice.findById(log.invoiceId);
    if (!invoice) throw new AppError(404, 'NOT_FOUND', 'The invoice for this reminder no longer exists.');
    if (invoice.isDraft || invoice.isDeleted || invoice.status === 'PAID') {
      throw new AppError(409, 'INVOICE_NOT_REMINDABLE', 'This invoice is already paid or no longer active.');
    }
    const owner = await User.findById(invoice.userId);
    if (!owner) throw new AppError(404, 'NOT_FOUND', 'The invoice owner no longer exists.');
    try {
      if (log.channel === 'email') {
        const email = invoice.customer && invoice.customer.email;
        if (!email) throw new AppError(422, 'EMAIL_REQUIRED', 'The customer has no email address on this invoice.');
        const content = reminderService.reminderEmailContent(invoice);
        const result = await sendMail({ to: email, subject: content.subject, text: content.text, html: content.html });
        log.status = 'sent';
        log.provider = result.delivery || '';
        log.error = '';
        log.sentAt = new Date();
      } else {
        const phone = invoice.customer && invoice.customer.phone;
        if (!phone) throw new AppError(422, 'PHONE_REQUIRED', 'The customer has no phone number on this invoice.');
        const ent = entitlements.resolveEntitlements(owner);
        const month = monthRangeWAT().month;
        const used = owner.reminderSmsMonth === month ? owner.reminderSmsUsed || 0 : 0;
        const cap = ent.limits.reminderSmsPerMonth || 0;
        if (used >= cap) throw new AppError(409, 'SMS_CAP_REACHED', 'This account has reached its monthly reminder SMS allowance.');
        const result = await sendSms(phone, reminderService.reminderSmsText(invoice), { kind: 'reminder' });
        log.status = 'sent';
        log.provider = result.provider || '';
        log.messageId = result.messageId || '';
        log.error = '';
        log.sentAt = new Date();
        owner.reminderSmsMonth = month;
        owner.reminderSmsUsed = used + 1;
        await owner.save();
      }
      await log.save();
      if (invoice.status !== 'PAID') {
        invoice.lastReminderSentAt = new Date();
        await invoice.save();
      }
      await auditAdmin(req, 'admin.reminder.retry', 'ReminderLog', String(log._id), {
        channel: log.channel,
        invoiceId: String(invoice._id),
        result: 'sent',
      });
      res.json({ reminder: reminderRow(log.toObject(), { invoiceNumber: invoice.invoiceNumber }) });
    } catch (err) {
      log.error = String(err.message || err).slice(0, 300);
      await log.save().catch(() => {});
      await auditAdmin(req, 'admin.reminder.retry_failed', 'ReminderLog', String(log._id), {
        channel: log.channel,
        error: log.error,
      }).catch(() => {});
      if (err instanceof AppError) throw err;
      throw new AppError(502, 'REMINDER_SEND_FAILED', 'The reminder could not be sent. Check the provider configuration and try again.');
    }
  })
);

/* POST /api/v1/admin/reminders/run - trigger the automated reminder sweep now */
router.post(
  '/reminders/run',
  asyncHandler(async (req, res) => {
    const summary = await reminderService.processAutomatedReminders(new Date());
    await auditAdmin(req, 'admin.reminders.run', 'ReminderLog', 'sweep', { summary });
    res.json({ summary });
  })
);

/* POST /api/v1/admin/jobs/:id/retry - requeue a failed/pending job */
router.post(
  '/jobs/:id/retry',
  asyncHandler(async (req, res) => {
    const id = assertObjectId(req.params.id, 'job');
    const job = await Job.findById(id);
    if (!job) throw new AppError(404, 'NOT_FOUND', 'We could not find that job.');
    if (job.status === 'done') throw new AppError(409, 'JOB_DONE', 'This job has already completed.');
    job.status = 'pending';
    job.attempts = 0;
    job.lockedAt = null;
    job.lastError = '';
    job.nextRunAt = new Date();
    await job.save();
    await auditAdmin(req, 'admin.job.retry', 'Job', String(job._id), { type: job.type });
    res.json({ job: job.toObject() });
  })
);

/* POST /api/v1/admin/jobs/:id/cancel */
router.post(
  '/jobs/:id/cancel',
  asyncHandler(async (req, res) => {
    const id = assertObjectId(req.params.id, 'job');
    const job = await Job.findById(id);
    if (!job) throw new AppError(404, 'NOT_FOUND', 'We could not find that job.');
    if (job.status === 'done') throw new AppError(409, 'JOB_DONE', 'This job has already completed.');
    job.status = 'failed';
    job.lockedAt = null;
    job.lastError = 'Cancelled by admin';
    await job.save();
    await auditAdmin(req, 'admin.job.cancel', 'Job', String(job._id), { type: job.type });
    res.json({ job: job.toObject() });
  })
);

/* POST /api/v1/admin/webhooks/:id/retry - replay one stored webhook payload */
router.post(
  '/webhooks/:id/retry',
  asyncHandler(async (req, res) => {
    const id = assertObjectId(req.params.id, 'webhook');
    const row = await WebhookEvent.findById(id);
    if (!row) throw new AppError(404, 'NOT_FOUND', 'We could not find that webhook event.');
    if (row.status === 'processed') throw new AppError(409, 'WEBHOOK_PROCESSED', 'This webhook has already been processed.');
    if (!row.payload) throw new AppError(422, 'WEBHOOK_NO_PAYLOAD', 'This webhook has no stored payload to replay.');
    row.status = 'processing';
    row.lockedAt = new Date();
    row.lastError = '';
    row.attempts = (row.attempts || 0) + 1;
    await row.save();
    try {
      await paymentService.handleWebhookEvent(row.payload);
      row.status = 'processed';
      row.processedAt = new Date();
      row.lockedAt = null;
      row.lastError = '';
      await row.save();
      await auditAdmin(req, 'admin.webhook.retry', 'WebhookEvent', String(row._id), { eventId: row.eventId, result: 'processed' });
      res.json({ event: row.toObject(), processed: true });
    } catch (err) {
      row.status = 'failed';
      row.lockedAt = null;
      row.lastError = String(err.message || err).slice(0, 300);
      await row.save();
      await auditAdmin(req, 'admin.webhook.retry_failed', 'WebhookEvent', String(row._id), {
        eventId: row.eventId,
        error: row.lastError,
      }).catch(() => {});
      throw new AppError(502, 'WEBHOOK_RETRY_FAILED', row.lastError || 'The webhook could not be processed.');
    }
  })
);

/* ------------------------------------------------------------------ */
/* Business moderation                                                 */
/* ------------------------------------------------------------------ */

const businessFlagsSchema = z
  .object({
    automatedReminders: z.boolean().optional(),
    onlinePaymentsEnabled: z.boolean().optional(),
    verified: z.boolean().optional(),
    verificationNote: z.string().trim().max(300).optional(),
    note: z.string().trim().max(200).optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'Nothing to update' });

/* PATCH /api/v1/admin/users/:id/business - support toggles + verification */
router.patch(
  '/users/:id/business',
  validate({ body: businessFlagsSchema }),
  asyncHandler(async (req, res) => {
    const user = await loadOwnerTarget(req);
    const business = await BusinessProfile.findOne({ userId: user._id });
    if (!business) throw new AppError(404, 'NOT_FOUND', 'This user has not set up a business profile yet.');
    const before = {
      automatedReminders: !!business.automatedReminders,
      onlinePaymentsEnabled: !!business.onlinePaymentsEnabled,
      verified: !!business.verifiedAt,
    };
    const body = req.body;
    if (body.automatedReminders !== undefined) business.automatedReminders = body.automatedReminders;
    if (body.onlinePaymentsEnabled !== undefined) business.onlinePaymentsEnabled = body.onlinePaymentsEnabled;
    if (body.verified !== undefined) {
      business.verifiedAt = body.verified ? new Date() : null;
      business.verifiedBy = body.verified ? req.user._id : null;
    }
    if (body.verificationNote !== undefined) business.verificationNote = body.verificationNote;
    await business.save();
    await auditAdmin(req, 'admin.business.update', 'BusinessProfile', String(business._id), {
      userId: String(user._id),
      before,
      after: {
        automatedReminders: !!business.automatedReminders,
        onlinePaymentsEnabled: !!business.onlinePaymentsEnabled,
        verified: !!business.verifiedAt,
      },
      note: body.note || '',
    });
    res.json({ business: adminBusinessPayload(user, business) });
  })
);

/* DELETE /api/v1/admin/users/:id/media/:kind - moderate/remove logo or stamp */
router.delete(
  '/users/:id/media/:kind',
  validate({ params: z.object({ kind: z.enum(['logo', 'stamp']) }) }),
  asyncHandler(async (req, res) => {
    const user = await loadOwnerTarget(req);
    const business = await BusinessProfile.findOne({ userId: user._id });
    if (!business) throw new AppError(404, 'NOT_FOUND', 'This user has not set up a business profile yet.');
    const kind = req.params.kind;
    const field = kind === 'logo' ? 'logoUrl' : 'stampOrSignatureUrl';
    const oldUrl = business[field];
    if (!oldUrl) throw new AppError(404, 'NOT_FOUND', `This business has no ${kind === 'logo' ? 'logo' : 'stamp/signature'} to remove.`);
    business[field] = null;
    await business.save();
    await cleanupReplacedMedia({ oldUrl, newUrl: null });
    await Invoice.updateMany({ businessId: business._id, isDraft: false }, { $set: { [`businessSnapshot.${field}`]: null } });
    await auditAdmin(req, `admin.business.remove_${kind}`, 'BusinessProfile', String(business._id), {
      userId: String(user._id),
      oldUrl,
      note: String((req.body && req.body.note) || '').slice(0, 200),
    });
    res.json({ business: adminBusinessPayload(user, business) });
  })
);

/* ------------------------------------------------------------------ */
/* Account & security controls                                         */
/* ------------------------------------------------------------------ */

const overrideFeaturesSchema = z
  .object({
    customBranding: z.boolean().optional(),
    smsSharing: z.boolean().optional(),
    automatedReminders: z.boolean().optional(),
    hideFooter: z.boolean().optional(),
    csvExport: z.boolean().optional(),
    prioritySupport: z.boolean().optional(),
    premiumTemplates: z.boolean().optional(),
    businessTemplates: z.boolean().optional(),
    teamManagement: z.boolean().optional(),
    onlinePayments: z.boolean().optional(),
    onlineFeeBps: z.number().min(0).max(10000).optional(),
  })
  .partial();

const overridesSchema = z
  .object({
    features: overrideFeaturesSchema.optional(),
    monthlyInvoiceLimit: z.union([z.number().int().min(0).max(1000000), z.null()]).optional(),
    reminderSmsPerMonth: z.number().int().min(0).max(100000).optional(),
    expiresAt: z.string().trim().max(40).nullable().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .refine(
    (data) =>
      (data.features && Object.keys(data.features).length > 0) ||
      Object.prototype.hasOwnProperty.call(data, 'monthlyInvoiceLimit') ||
      data.reminderSmsPerMonth !== undefined,
    { message: 'Add at least one feature or limit override.' }
  );

/* POST /api/v1/admin/users/:id/overrides */
router.post(
  '/users/:id/overrides',
  validate({ body: overridesSchema }),
  asyncHandler(async (req, res) => {
    const user = await loadOwnerTarget(req);
    const before = user.entitlementOverrides || null;
    let expiresAt = null;
    if (req.body.expiresAt) {
      const parsed = new Date(req.body.expiresAt);
      if (Number.isNaN(parsed.getTime())) throw new AppError(422, 'VALIDATION_ERROR', 'Expiry date is invalid.');
      expiresAt = parsed;
    }
    const overrides = {
      features: {},
      note: req.body.note || '',
      expiresAt,
      setBy: req.user._id,
      setByName: req.user.fullName || 'Admin',
      updatedAt: new Date(),
    };
    for (const [key, value] of Object.entries(req.body.features || {})) {
      if (value !== undefined) overrides.features[key] = value;
    }
    if (Object.keys(overrides.features).length === 0) delete overrides.features;
    if (Object.prototype.hasOwnProperty.call(req.body, 'monthlyInvoiceLimit')) {
      overrides.monthlyInvoiceLimit = req.body.monthlyInvoiceLimit;
    }
    if (req.body.reminderSmsPerMonth !== undefined) overrides.reminderSmsPerMonth = req.body.reminderSmsPerMonth;
    user.entitlementOverrides = overrides;
    await user.save();
    await auditAdmin(req, 'admin.user.overrides', 'User', String(user._id), {
      before,
      after: overrides,
    });
    res.json({ overrides, entitlements: entitlements.resolveEntitlements(user) });
  })
);

/* DELETE /api/v1/admin/users/:id/overrides */
router.delete(
  '/users/:id/overrides',
  asyncHandler(async (req, res) => {
    const user = await loadOwnerTarget(req);
    const before = user.entitlementOverrides || null;
    user.entitlementOverrides = null;
    await user.save();
    await auditAdmin(req, 'admin.user.overrides_clear', 'User', String(user._id), { before });
    res.json({ cleared: true });
  })
);

async function ownerStaffIds(user) {
  const business = await BusinessProfile.findOne({ userId: user._id }).select('_id').lean();
  if (!business) return [];
  const staff = await User.find({ accountType: 'staff', staffBusinessId: business._id }).select('_id').lean();
  return staff.map((s) => s._id);
}

/* POST /api/v1/admin/users/:id/suspend */
router.post(
  '/users/:id/suspend',
  validate({ body: z.object({ reason: z.string().trim().max(300).optional() }) }),
  asyncHandler(async (req, res) => {
    const user = await loadOwnerTarget(req);
    if (String(user._id) === String(req.user._id)) throw new AppError(422, 'VALIDATION_ERROR', 'You cannot suspend your own admin account.');
    const before = { accountStatus: user.accountStatus || 'active' };
    user.accountStatus = 'suspended';
    user.suspendedAt = new Date();
    user.suspendedReason = req.body.reason || '';
    user.suspendedBy = req.user._id;
    await user.save();
    const staffIds = await ownerStaffIds(user);
    await RefreshToken.deleteMany({ userId: { $in: [user._id, ...staffIds] } });
    await auditAdmin(req, 'admin.user.suspend', 'User', String(user._id), {
      before,
      after: { accountStatus: 'suspended' },
      reason: user.suspendedReason,
    });
    await logAudit({
      actor: req.user,
      actorType: 'admin',
      action: 'admin.user.suspend',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      before,
      after: { accountStatus: 'suspended' },
      meta: { reason: user.suspendedReason },
    });
    res.json({ suspended: true, userId: String(user._id) });
  })
);

/* POST /api/v1/admin/users/:id/reactivate */
router.post(
  '/users/:id/reactivate',
  asyncHandler(async (req, res) => {
    const user = await assertDeletedGuard(req);
    const before = { accountStatus: user.accountStatus || 'active' };
    user.accountStatus = 'active';
    user.suspendedAt = null;
    user.suspendedReason = '';
    user.suspendedBy = null;
    await user.save();
    await auditAdmin(req, 'admin.user.reactivate', 'User', String(user._id), {
      before,
      after: { accountStatus: 'active' },
    });
    res.json({ reactivated: true, userId: String(user._id) });
  })
);

async function assertDeletedGuard(req) {
  const user = await loadOwnerTarget(req);
  if (user.deletedAt) throw new AppError(409, 'ACCOUNT_DELETED', 'Deleted accounts cannot be reactivated.');
  return user;
}

/* POST /api/v1/admin/users/:id/revoke-sessions */
router.post(
  '/users/:id/revoke-sessions',
  validate({ body: z.object({ includeStaff: z.boolean().optional() }) }),
  asyncHandler(async (req, res) => {
    const user = await loadOwnerTarget(req);
    const ids = [user._id];
    if (req.body.includeStaff) ids.push(...(await ownerStaffIds(user)));
    const result = await RefreshToken.deleteMany({ userId: { $in: ids } });
    await auditAdmin(req, 'admin.user.revoke_sessions', 'User', String(user._id), {
      includeStaff: !!req.body.includeStaff,
      sessionsRevoked: result.deletedCount || 0,
    });
    res.json({ revoked: result.deletedCount || 0 });
  })
);

/* POST /api/v1/admin/users/:id/force-password-reset */
router.post(
  '/users/:id/force-password-reset',
  asyncHandler(async (req, res) => {
    const user = await loadOwnerTarget(req);
    user.mustChangePassword = true;
    await user.save();
    await RefreshToken.deleteMany({ userId: user._id });
    await auditAdmin(req, 'admin.user.force_password_reset', 'User', String(user._id), {});
    res.json({ forced: true, userId: String(user._id) });
  })
);

/* POST /api/v1/admin/users/:id/verify-contact */
router.post(
  '/users/:id/verify-contact',
  validate({
    body: z
      .object({ phone: z.boolean().optional(), email: z.boolean().optional() })
      .refine((d) => d.phone !== undefined || d.email !== undefined, { message: 'Nothing to update' }),
  }),
  asyncHandler(async (req, res) => {
    const user = await loadOwnerTarget(req);
    const before = { phoneVerified: !!user.phoneVerified, emailVerified: !!user.emailVerified };
    if (req.body.phone === true) user.phoneVerified = true;
    if (req.body.email === true) {
      if (!user.email) throw new AppError(422, 'EMAIL_REQUIRED', 'This account has no email address to verify.');
      user.emailVerified = true;
      user.emailVerifiedAt = new Date();
    }
    if (req.body.phone === false) user.phoneVerified = false;
    if (req.body.email === false) {
      user.emailVerified = false;
      user.emailVerifiedAt = null;
    }
    await user.save();
    await auditAdmin(req, 'admin.user.verify_contact', 'User', String(user._id), {
      before,
      after: { phoneVerified: !!user.phoneVerified, emailVerified: !!user.emailVerified },
    });
    res.json({ phoneVerified: !!user.phoneVerified, emailVerified: !!user.emailVerified });
  })
);

/* GET /api/v1/admin/users/:id/export - support data export */
router.get(
  '/users/:id/export',
  asyncHandler(async (req, res) => {
    const user = await loadOwnerTarget(req);
    const [business, invoices, receivedReceipts] = await Promise.all([
      BusinessProfile.findOne({ userId: user._id }).lean(),
      Invoice.find({ userId: user._id }).sort({ createdAt: 1 }).lean(),
      buyerReceiptsForExport(user),
    ]);
    await auditAdmin(req, 'admin.user.export', 'User', String(user._id), { invoices: invoices.length });
    const payload = {
      exportedAt: new Date().toISOString(),
      exportedByAdmin: true,
      app: 'Receipts.online',
      user: safeUser(user),
      business: adminBusinessPayload(user, business),
      invoices,
      receivedReceipts,
    };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="receipts-online-user-${String(user._id)}.json"`);
    res.send(JSON.stringify(payload, null, 2));
  })
);

/* DELETE /api/v1/admin/users/:id - admin soft-delete + anonymize (mirrors owner self-delete) */
router.delete(
  '/users/:id',
  asyncHandler(async (req, res) => {
    const user = await loadOwnerTarget(req);
    if (String(user._id) === String(req.user._id)) throw new AppError(422, 'VALIDATION_ERROR', 'You cannot delete your own admin account.');
    if (user.deletedAt) throw new AppError(409, 'ALREADY_DELETED', 'This account has already been deleted.');
    const note = String((req.body && req.body.note) || '').trim().slice(0, 200);
    const now = new Date();
    const business = await BusinessProfile.findOne({ userId: user._id });
    const staffMembers = business
      ? await User.find({ accountType: 'staff', staffBusinessId: business._id }).select('_id').lean()
      : [];
    const staffIds = staffMembers.map((s) => s._id);
    const before = { fullName: user.fullName, email: user.email || '', phone: user.phone, plan: user.plan, hasBusiness: !!business };
    await auditAdmin(req, 'admin.user.delete', 'User', String(user._id), {
      note,
      before: { plan: user.plan, hasBusiness: !!business },
      after: { deletedAt: now, anonymized: true },
    });
    await logAudit({
      actor: req.user,
      actorType: 'admin',
      action: 'account.delete',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      businessId: business ? business._id : null,
      before: { plan: user.plan, phoneVerified: !!user.phoneVerified, hasBusiness: !!business },
      after: { deletedAt: now, anonymized: true, softDeleted: true, byAdmin: true },
      meta: { note: note || 'Account soft-deleted by admin support; financial records retained.' },
    });
    await Promise.all([
      Invoice.updateMany({ userId: user._id }, { $set: { isDeleted: true, deletedAt: now, shareRevoked: true, accountDeleted: true } }),
      Invoice.updateMany({ savedByUserIds: user._id }, { $pull: { savedByUserIds: user._id } }),
      business ? Counter.deleteMany({ businessId: business._id }) : Promise.resolve(),
      RefreshToken.deleteMany({ userId: { $in: [user._id, ...staffIds] } }),
      staffIds.length ? User.deleteMany({ _id: { $in: staffIds }, accountType: 'staff' }) : Promise.resolve(),
    ]);
    if (business) {
      await removeBusinessImages(business);
      await BusinessProfile.updateOne(
        { _id: business._id },
        {
          $set: {
            businessName: 'Deleted account',
            tagline: '',
            address: '-',
            phones: [],
            email: '',
            rcNumber: '',
            logoUrl: null,
            stampOrSignatureUrl: null,
            savedItems: [],
            savedCustomers: [],
            locations: [],
            automatedReminders: false,
            onlinePaymentsEnabled: false,
            deletedAt: now,
          },
        }
      );
    }
    user.fullName = 'Deleted account';
    user.phone = `deleted_${String(user._id)}`;
    user.email = undefined;
    user.emailVerified = false;
    user.emailVerifiedAt = null;
    user.phoneVerified = false;
    user.passwordHash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 12);
    user.trialEndsAt = null;
    user.trialStartedAt = null;
    user.resetTokenHash = undefined;
    user.resetTokenExpiresAt = undefined;
    user.otpHash = undefined;
    user.otpExpiresAt = undefined;
    user.deletedAt = now;
    user.entitlementOverrides = null;
    await user.save();
    res.json({ deleted: true, userId: String(user._id) });
  })
);

/* ------------------------------------------------------------------ */
/* Audit explorer (AdminAudit âˆª AuditLog) with filters + CSV           */
/* ------------------------------------------------------------------ */

function auditExplorerFilter(query) {
  const clauses = [];
  const source = String(query.source || '').trim().toLowerCase();
  if (['admin', 'adminaudit'].includes(source)) clauses.push({ source: 'admin' });
  if (['activity', 'auditlog', 'user', 'system'].includes(source)) clauses.push({ source: 'activity' });
  const category = String(query.category || '').trim().toLowerCase();
  if (category) clauses.push({ category });
  const action = String(query.action || '').trim().slice(0, 80);
  if (action) clauses.push({ action: new RegExp(escapeRegex(action), 'i') });
  const q = String(query.q || '').trim().slice(0, 80);
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    clauses.push({
      $or: [
        { action: rx },
        { actorName: rx },
        { entityType: rx },
        { entityId: rx },
        { invoiceNumber: rx },
        { 'meta.note': rx },
      ],
    });
  }
  const userId = String(query.userId || '').trim();
  if (mongoose.isValidObjectId(userId)) {
    const uid = new mongoose.Types.ObjectId(userId);
    clauses.push({
      $or: [{ userId: uid }, { actorId: uid }, { targetType: 'User', targetId: userId }],
    });
  }
  const businessId = String(query.businessId || '').trim();
  if (mongoose.isValidObjectId(businessId)) {
    clauses.push({ businessId: new mongoose.Types.ObjectId(businessId) });
  }
  const invoiceId = String(query.invoiceId || '').trim();
  if (mongoose.isValidObjectId(invoiceId)) {
    clauses.push({ $or: [{ invoiceId: new mongoose.Types.ObjectId(invoiceId) }, { entityId: invoiceId }] });
  }
  const from = parseDateParam(query.from);
  const to = parseDateParam(query.to);
  if (from) clauses.push({ createdAt: { $gte: from } });
  if (to) clauses.push({ createdAt: { $lte: to } });
  return clauses.length ? { $and: clauses } : {};
}

function auditCategory(action) {
  const a = String(action || '');
  if (a.startsWith('auth.') || a.includes('password') || a.includes('suspend') || a.includes('session')) return 'security';
  if (a.startsWith('team.')) return 'team';
  if (a.startsWith('payment.') || a.startsWith('payout') || a.startsWith('plan.') || a.includes('invoice') || a.startsWith('admin.payout') || a.startsWith('admin.plan') || a.startsWith('admin.reminder')) return 'finance';
  if (a.startsWith('team.') || a.startsWith('account.') || a.startsWith('admin.user') || a.startsWith('admin.business')) return 'account';
  if (a.startsWith('platform.') || a.startsWith('admin.platform')) return 'platform';
  if (a.startsWith('admin.webhook') || a.startsWith('admin.job')) return 'system';
  return 'other';
}

function buildAuditExplorerPipeline(match, skip, limit) {
  const adminCollection = AdminAudit.collection.name;
  const activityCollection = AuditLog.collection.name;
  return [
    {
      $addFields: {
        source: 'admin',
        actorId: '$adminId',
        actorName: '$adminName',
        actorPhone: '$adminPhone',
        actorType: 'admin',
        entityType: '$targetType',
        entityId: '$targetId',
        userId: { $cond: [{ $eq: ['$targetType', 'User'] }, { $convert: { input: '$targetId', to: 'objectId', onError: null, onNull: null } }, null] },
        businessId: null,
        invoiceId: null,
        invoiceNumber: '',
        amountMinor: null,
        currencyCode: 'NGN',
        before: null,
        after: null,
        requestId: '',
        category: { $literal: 'admin' },
      },
    },
    {
      $unionWith: {
        coll: activityCollection,
        pipeline: [
          {
            $addFields: {
              source: 'activity',
              actorId: '$actorId',
              actorName: { $ifNull: ['$actorName', '$actorType'] },
              actorPhone: { $ifNull: ['$actorPhone', ''] },
              actorType: { $ifNull: ['$actorType', 'user'] },
              entityType: { $ifNull: ['$entityType', ''] },
              entityId: { $ifNull: ['$entityId', ''] },
              userId: { $ifNull: ['$ownerUserId', { $cond: [{ $eq: ['$actorType', 'user'] }, '$actorId', null] }] },
              businessId: { $ifNull: ['$businessId', null] },
              invoiceId: { $ifNull: ['$invoiceId', null] },
              invoiceNumber: { $ifNull: ['$invoiceNumber', ''] },
              amountMinor: { $ifNull: ['$amountMinor', null] },
              currencyCode: { $ifNull: ['$currencyCode', 'NGN'] },
              before: { $ifNull: ['$before', null] },
              after: { $ifNull: ['$after', null] },
              requestId: { $ifNull: ['$requestId', ''] },
              meta: { $ifNull: ['$meta', {}] },
            },
          },
        ],
      },
    },
    {
      $addFields: {
        category: {
          $switch: {
            branches: [
              { case: { $regexMatch: { input: '$action', regex: '^(auth\\.|.*password.*|.*suspend.*|.*session.*)' } }, then: 'security' },
              { case: { $regexMatch: { input: '$action', regex: '^team\\.' } }, then: 'team' },
              { case: { $regexMatch: { input: '$action', regex: '^(payment\\.|payout|plan\\.|admin\\.payout|admin\\.plan|admin\\.reminder|.*invoice.*)' } }, then: 'finance' },
              { case: { $regexMatch: { input: '$action', regex: '^(account\\.|admin\\.user|admin\\.business)' } }, then: 'account' },
              { case: { $regexMatch: { input: '$action', regex: '^(platform\\.|admin\\.platform)' } }, then: 'platform' },
              { case: { $regexMatch: { input: '$action', regex: '^(admin\\.webhook|admin\\.job)' } }, then: 'system' },
            ],
            default: 'other',
          },
        },
      },
    },
    { $match: match },
    { $sort: { createdAt: -1, _id: -1 } },
    {
      $facet: {
        items: [{ $skip: skip }, { $limit: limit }],
        total: [{ $count: 'count' }],
      },
    },
  ];
}

function normalizeExplorerRow(row) {
  return {
    id: String(row._id),
    source: row.source,
    category: row.category || 'other',
    actorId: row.actorId ? String(row.actorId) : null,
    actorName: row.actorName || '',
    actorPhone: row.actorPhone || '',
    actorType: row.actorType || '',
    action: row.action || '',
    entityType: row.entityType || '',
    entityId: row.entityId ? String(row.entityId) : '',
    userId: row.userId ? String(row.userId) : null,
    businessId: row.businessId ? String(row.businessId) : null,
    invoiceId: row.invoiceId ? String(row.invoiceId) : null,
    invoiceNumber: row.invoiceNumber || '',
    amountMinor: row.amountMinor === null || row.amountMinor === undefined ? null : row.amountMinor,
    currencyCode: row.currencyCode || 'NGN',
    before: row.before || null,
    after: row.after || null,
    meta: row.meta || {},
    requestId: row.requestId || '',
    createdAt: row.createdAt,
  };
}

/* GET /api/v1/admin/audit/explorer */
router.get(
  '/audit/explorer',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req, 50, 200);
    const match = auditExplorerFilter(req.query);
    const result = await AdminAudit.aggregate(buildAuditExplorerPipeline(match, skip, limit));
    const facet = result[0] || { items: [], total: [] };
    const total = facet.total[0] ? facet.total[0].count : 0;
    if (String(req.query.format || '').toLowerCase() === 'csv') {
      const csvLimit = Math.min(5000, Math.max(limit, Number(req.query.csvLimit) || 2000));
      const all = await AdminAudit.aggregate(buildAuditExplorerPipeline(match, 0, csvLimit));
      const rows = ((all[0] && all[0].items) || []).map(normalizeExplorerRow);
      const header = ['when', 'source', 'category', 'actor', 'actorType', 'action', 'entityType', 'entityId', 'invoice', 'amountMinor', 'currency', 'details'];
      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = rows.map((r) =>
        [
          r.createdAt ? new Date(r.createdAt).toISOString() : '',
          r.source,
          r.category,
          r.actorName,
          r.actorType,
          r.action,
          r.entityType,
          r.entityId,
          r.invoiceNumber,
          r.amountMinor === null ? '' : r.amountMinor,
          r.currencyCode,
          JSON.stringify({ meta: r.meta, before: r.before, after: r.after }).slice(0, 500),
        ]
          .map(esc)
          .join(',')
      );
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="receipts-online-audit.csv"');
      return res.send([header.join(','), ...lines].join('\n'));
    }
    res.json({
      items: facet.items.map(normalizeExplorerRow),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  })
);

module.exports = router;
