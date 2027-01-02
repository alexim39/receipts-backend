const express = require('express');
const sharp = require('sharp');
const { z } = require('zod');
const BusinessProfile = require('../models/BusinessProfile');
const Invoice = require('../models/Invoice');
const { validate } = require('../middleware/validate');
const { requireOwner } = require('../middleware/auth');
const { moneyLimiter, bankResolveLimiter } = require('../middleware/rateLimit');
const { loadActorContext } = require('../services/team.service');
const { idempotency } = require('../middleware/idempotency');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { normalizePhone } = require('../utils/phone');
const { businessJson, buildSignatureSnapshot } = require('../utils/signature');
const { uploadBusinessImage, cleanupReplacedMedia } = require('../utils/storage');
const { canUse, resolveEntitlements } = require('../services/entitlements');
const { logAudit } = require('../utils/audit');
const { canUseTemplate, templateById, requiredPlanLabel } = require('../utils/templates');
const onlinePayments = require('../services/onlinePayment.service');
const {
  CURRENCY_CODES,
  LAYOUT_STYLES,
  HEADER_ALIGNMENTS,
  MAX_MEDIA_BYTES,
  SAVED_ITEMS_MAX,
  SAVED_CUSTOMERS_MAX,
  FOOTER_DEFAULT,
} = require('../utils/constants');

const router = express.Router();

const phoneListItem = z
  .string()
  .trim()
  .min(7, 'Enter a valid phone number like 08031234567')
  .max(25, 'Enter a valid phone number like 08031234567')
  .transform((value, ctx) => {
    const normalized = normalizePhone(value);
    if (!normalized) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter a valid phone number like 08031234567' });
      return z.NEVER;
    }
    return normalized;
  });

/** Only our own stored media URLs are accepted — blocks hot-linking arbitrary external hosts. */
function isAllowedMediaUrl(value) {
  if (typeof value !== 'string') return false;
  if (value.startsWith('/uploads/')) return !value.includes('..');
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'res.cloudinary.com';
  } catch {
    return false;
  }
}

const mediaUrlSchema = z.preprocess(
  (value) => (value === '' || value === null ? null : value),
  z
    .string()
    .max(2048)
    .refine(isAllowedMediaUrl, 'Please upload the image again.')
    .nullable()
    .optional()
);

const optionalEmail = z.preprocess(
  (value) => {
    if (value === undefined || value === null) return '';
    return String(value).trim().toLowerCase();
  },
  z.union([z.literal(''), z.string().email('Enter a valid email address').max(120)]).optional()
);

const bankSchema = z.object({
  bankName: z.string().trim().max(100).optional(),
  accountName: z.string().trim().max(120).optional(),
  accountNumber: z.string().trim().max(30).optional(),
});

const templateSchema = z.object({
  layoutStyle: z.enum(LAYOUT_STYLES).optional(),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Pick a colour like #008751').optional(),
  headerAlignment: z.enum(HEADER_ALIGNMENTS).optional(),
  showBorderGrid: z.boolean().optional(),
  showWatermark: z.boolean().optional(),
  bankDetails: bankSchema.optional(),
  footerNote: z.string().trim().max(300, 'Footer note is too long').optional(),
});

const signatureSchema = z.object({
  enabled: z.boolean().optional(),
  displayName: z.string().trim().max(120, 'Signature name is too long').optional(),
  title: z.string().trim().max(120, 'Title is too long').optional(),
  email: z.union([z.literal(''), z.string().email('Enter a valid email address').max(120)]).optional(),
  phone: z.string().trim().max(30).optional(),
  showEmail: z.boolean().optional(),
  showPhone: z.boolean().optional(),
  style: z.enum(['classic', 'casual', 'minimal']).optional(),
  imagePlacement: z.enum(['above', 'instead']).optional(),
});

const businessSchema = z.object({
  businessName: z.string().trim().min(1, 'Enter your business name').max(160, 'Business name is too long'),
  tagline: z.string().trim().max(200, 'Tagline is too long').optional().default(''),
  address: z.string().trim().min(1, 'Enter your business address').max(300, 'Address is too long'),
  phones: z.array(phoneListItem).max(5, 'Add up to 5 phone numbers').optional().default([]),
  email: optionalEmail,
  rcNumber: z.string().trim().max(60).optional().default(''),
  currencyCode: z.enum(CURRENCY_CODES).optional().default('NGN'),
  logoUrl: mediaUrlSchema,
  stampOrSignatureUrl: mediaUrlSchema,
  templateConfig: templateSchema.optional(),
  savedItems: z
    .array(
      z.object({
        description: z.string().trim().min(1, 'Describe this item').max(200),
        defaultUnitPriceMinor: z.number().int('Enter a valid price').min(0, 'Enter a valid price'),
      })
    )
    .max(SAVED_ITEMS_MAX, `You can save up to ${SAVED_ITEMS_MAX} items`)
    .optional(),
  savedCustomers: z
    .array(
      z.object({
        name: z.string().trim().min(1, 'Enter the customer name').max(160),
        phone: z.string().trim().max(30).optional().default(''),
        email: z.string().trim().max(120).optional().default(''),
        address: z.string().trim().max(300).optional().default(''),
      })
    )
    .max(SAVED_CUSTOMERS_MAX, `You can save up to ${SAVED_CUSTOMERS_MAX} customers`)
    .optional(),
  onboardingCompleted: z.boolean().optional(),
  signatureConfig: signatureSchema.optional(),
  automatedReminders: z.boolean().optional(),
  onlinePaymentsEnabled: z.boolean().optional(),
});

const paymentAccountSchema = z.object({
  bankCode: z.string().trim().min(1, 'Choose your bank').max(12, 'Choose your bank'),
  accountNumber: z
    .string()
    .trim()
    .regex(/^\d{10}$/, 'Enter a valid 10-digit account number like 0123456789'),
  bankName: z.string().trim().max(120).optional().default(''),
});

const bankResolveSchema = z.object({
  bankCode: z.string().trim().min(1, 'Choose your bank').max(12, 'Choose your bank'),
  accountNumber: z
    .string()
    .trim()
    .regex(/^\d{10}$/, 'Enter a valid 10-digit account number like 0123456789'),
});

const mediaSchema = z.object({
  kind: z.enum(['logo', 'stamp']),
  dataUrl: z.string().min(30, 'Please choose an image').max(900000, 'That image is too large. Please choose one under 500KB.'),
});

function mergeTemplateConfig(existing, incoming) {
  const base = existing && typeof existing.toObject === 'function' ? existing.toObject() : existing || {};
  const t = incoming || {};
  const baseBank = base.bankDetails || {};
  const incomingBank = t.bankDetails || {};
  return {
    layoutStyle: t.layoutStyle ?? base.layoutStyle ?? 'classic-booklet',
    primaryColor: t.primaryColor ?? base.primaryColor ?? '#008751',
    headerAlignment: t.headerAlignment ?? base.headerAlignment ?? 'center',
    showBorderGrid: t.showBorderGrid ?? base.showBorderGrid ?? true,
    showWatermark: t.showWatermark ?? base.showWatermark ?? true,
    bankDetails: {
      bankName: incomingBank.bankName ?? baseBank.bankName ?? '',
      accountName: incomingBank.accountName ?? baseBank.accountName ?? '',
      accountNumber: incomingBank.accountNumber ?? baseBank.accountNumber ?? '',
    },
    footerNote: t.footerNote ?? base.footerNote ?? FOOTER_DEFAULT,
  };
}

function mergeSignatureConfig(existing, incoming) {
  const base = existing && typeof existing.toObject === 'function' ? existing.toObject() : existing || {};
  const inc = incoming || {};
  const pick = (incVal, baseVal) => (incVal !== undefined ? incVal : baseVal);
  const phoneRaw = pick(inc.phone, base.phone);
  return {
    enabled: pick(inc.enabled, base.enabled) !== false,
    displayName: String(pick(inc.displayName, base.displayName) || '').trim(),
    title: String(pick(inc.title, base.title) || '').trim(),
    email: String(pick(inc.email, base.email) || '').trim().toLowerCase(),
    phone: phoneRaw ? normalizePhone(String(phoneRaw)) || String(phoneRaw).trim() : '',
    showEmail: pick(inc.showEmail, base.showEmail) !== false,
    showPhone: pick(inc.showPhone, base.showPhone) !== false,
    style: pick(inc.style, base.style) || 'classic',
    imagePlacement: pick(inc.imagePlacement, base.imagePlacement) || 'above',
  };
}

/* GET /api/v1/business — owners get their profile; staff get the (read-only) business they work for.
   Staff only receive the locations they are assigned to. */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    if (req.user.accountType === 'staff') {
      const ctx = req.teamContext || (await loadActorContext(req.user));
      if (!ctx || !ctx.business) return res.json({ business: null });
      return res.json({
        business: businessJson(ctx.ownerUser || req.user, ctx.business, { locationIds: ctx.staffLocationIds || [] }),
      });
    }
    const business = await BusinessProfile.findOne({ userId: req.user._id });
    res.json({ business: business ? businessJson(req.user, business) : null });
  })
);

/* PUT /api/v1/business — owner only (staff cannot change business settings) */
router.put(
  '/',
  requireOwner,
  validate({ body: businessSchema }),
  asyncHandler(async (req, res) => {
    const body = req.body;
    let business = await BusinessProfile.findOne({ userId: req.user._id });
    const auditBefore = business
      ? {
          businessName: business.businessName || '',
          layoutStyle: business.templateConfig ? business.templateConfig.layoutStyle : null,
          hasLogo: !!business.logoUrl,
          hasStamp: !!business.stampOrSignatureUrl,
          automatedReminders: !!business.automatedReminders,
          onlinePaymentsEnabled: business.onlinePaymentsEnabled !== false,
        }
      : null;

    // Premium-template gating: selecting a Pro/Business design requires the matching effective plan
    // (Pro, Business, or an active Pro trial for Pro designs). A downgraded account may keep an
    // already-saved design (so re-upgrading restores it instantly and other profile edits still save),
    // but cannot newly switch to a locked design; new invoices fall back to Classic server-side.
    const incomingLayout = body.templateConfig && body.templateConfig.layoutStyle;
    const savedLayout = business && business.templateConfig ? business.templateConfig.layoutStyle : null;
    if (incomingLayout && incomingLayout !== savedLayout) {
      const ent = resolveEntitlements(req.user);
      if (!canUseTemplate(incomingLayout, ent.effectivePlan)) {
        const template = templateById(incomingLayout);
        const requiredPlan = (template && template.requiredPlan) || 'pro';
        const planLabel = requiredPlanLabel(requiredPlan);
        throw new AppError(
          403,
          'PRO_FEATURE',
          `${template ? template.name : 'This design'} is a ${planLabel} design. Upgrade to ${planLabel} to use it on your receipts.`,
          { meta: { feature: 'template', template: incomingLayout, requiredPlan } }
        );
      }
    }

    // Custom-branding gating: adding/changing a custom logo or stamp/signature on Free is rejected
    // (Starter and above, or an active Pro trial, are allowed). Existing uploads are preserved
    // unchanged if the account later downgrades to Free.
    if (!canUse(req.user, 'customBranding')) {
      const existingLogo = business ? business.logoUrl || null : null;
      const incomingLogo = body.logoUrl !== undefined ? body.logoUrl : existingLogo;
      if (incomingLogo && incomingLogo !== existingLogo) {
        throw new AppError(403, 'PRO_FEATURE', 'Custom logo is available on the Starter plan and above. Upgrade to add yours.', {
          meta: { feature: 'logo', requiredPlan: 'starter' },
        });
      }
      const existingStamp = business ? business.stampOrSignatureUrl || null : null;
      const incomingStamp = body.stampOrSignatureUrl !== undefined ? body.stampOrSignatureUrl : existingStamp;
      if (incomingStamp && incomingStamp !== existingStamp) {
        throw new AppError(403, 'PRO_FEATURE', 'Custom stamp or signature is available on the Starter plan and above. Upgrade to add yours.', {
          meta: { feature: 'stamp', requiredPlan: 'starter' },
        });
      }
    }

    const phones = [];
    for (const p of body.phones || []) {
      if (!phones.includes(p)) phones.push(p);
    }

    const savedCustomers = (body.savedCustomers || []).map((c) => ({
      name: c.name,
      phone: c.phone ? normalizePhone(c.phone) || c.phone : '',
      email: (c.email || '').toLowerCase(),
      address: c.address || '',
    }));

    const data = {
      businessName: body.businessName,
      tagline: body.tagline || '',
      address: body.address,
      phones,
      email: body.email || '',
      rcNumber: body.rcNumber || '',
      currencyCode: body.currencyCode || 'NGN',
      templateConfig: mergeTemplateConfig(business && business.templateConfig, body.templateConfig),
    };
    if (body.logoUrl !== undefined) data.logoUrl = body.logoUrl;
    if (body.stampOrSignatureUrl !== undefined) data.stampOrSignatureUrl = body.stampOrSignatureUrl;
    if (body.savedItems !== undefined) data.savedItems = body.savedItems;
    if (body.savedCustomers !== undefined) data.savedCustomers = savedCustomers;
    if (body.automatedReminders !== undefined) data.automatedReminders = !!body.automatedReminders;
    if (body.onlinePaymentsEnabled !== undefined) data.onlinePaymentsEnabled = !!body.onlinePaymentsEnabled;
    const oldLogo = business ? business.logoUrl || null : null;
    const oldStamp = business ? business.stampOrSignatureUrl || null : null;
    const oldSigRaw = business && business.signatureConfig ? business.signatureConfig : null;
    let signatureChanged = false;
    if (body.signatureConfig !== undefined) {
      data.signatureConfig = mergeSignatureConfig(oldSigRaw, body.signatureConfig);
      const beforeSig = mergeSignatureConfig(oldSigRaw, {});
      signatureChanged = JSON.stringify(beforeSig) !== JSON.stringify(data.signatureConfig);
    }

    if (business) {
      Object.assign(business, data);
      await business.save();
    } else {
      business = await BusinessProfile.create({ userId: req.user._id, ...data });
    }

    // ---- Keep existing invoices' branding in sync + clean up replaced media ----
    const newLogo = business.logoUrl || null;
    const newStamp = business.stampOrSignatureUrl || null;
    if (business && (oldLogo !== newLogo || oldStamp !== newStamp)) {
      const snapshotSet = {};
      if (oldLogo !== newLogo) snapshotSet['businessSnapshot.logoUrl'] = newLogo;
      if (oldStamp !== newStamp) snapshotSet['businessSnapshot.stampOrSignatureUrl'] = newStamp;
      await Invoice.updateMany({ businessId: business._id, isDraft: false }, { $set: snapshotSet });
      if (oldLogo !== newLogo) await cleanupReplacedMedia({ oldUrl: oldLogo, newUrl: newLogo });
      if (oldStamp !== newStamp) await cleanupReplacedMedia({ oldUrl: oldStamp, newUrl: newStamp });
    }
    if (business && signatureChanged) {
      // Signature details changed → refresh the frozen signature on existing invoices,
      // keeping each invoice's original signed timestamp.
      const invoices = await Invoice.find({ businessId: business._id, isDraft: false })
        .select('_id invoiceNumber grandTotalMinor finalizedAt businessSnapshot.signature')
        .lean();
      const ops = invoices.map((inv) => {
        const prevSignedAt = inv.businessSnapshot && inv.businessSnapshot.signature && inv.businessSnapshot.signature.signedAt;
        const signedAt = prevSignedAt ? new Date(prevSignedAt) : inv.finalizedAt || new Date();
        return {
          updateOne: {
            filter: { _id: inv._id },
            update: {
              $set: {
                'businessSnapshot.signature': buildSignatureSnapshot(req.user, business, {
                  invoiceNumber: inv.invoiceNumber,
                  grandTotalMinor: inv.grandTotalMinor || 0,
                  finalizedAt: signedAt,
                }),
              },
            },
          },
        };
      });
      if (ops.length) await Invoice.bulkWrite(ops);
    }

    if (body.onboardingCompleted !== undefined) {
      req.user.onboardingCompleted = !!body.onboardingCompleted;
      await req.user.save();
    }

    await logAudit({
      actor: req.user,
      action: 'business.update',
      entityType: 'BusinessProfile',
      entityId: business._id,
      ownerUserId: req.user._id,
      businessId: business._id,
      before: auditBefore,
      after: {
        businessName: business.businessName || '',
        layoutStyle: business.templateConfig ? business.templateConfig.layoutStyle : null,
        hasLogo: !!business.logoUrl,
        hasStamp: !!business.stampOrSignatureUrl,
        automatedReminders: !!business.automatedReminders,
        onlinePaymentsEnabled: business.onlinePaymentsEnabled !== false,
      },
      meta: { signatureChanged },
    });

    res.json({ business: businessJson(req.user, business) });
  })
);

function detectImageType(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'webp';
  }
  return null;
}

/* POST /api/v1/business/media — owner only */
router.post(
  '/media',
  requireOwner,
  validate({ body: mediaSchema }),
  asyncHandler(async (req, res) => {
    const { kind, dataUrl } = req.body;

    const business = await BusinessProfile.findOne({ userId: req.user._id });
    if (!business) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Save your business details first, then add your logo or stamp.', {
        fields: { business: 'Save your business details first' },
      });
    }

    if (!canUse(req.user, 'customBranding')) {
      const message =
        kind === 'logo'
          ? 'Custom logo is available on the Starter plan and above. Upgrade to add yours.'
          : 'Custom stamp or signature is available on the Starter plan and above. Upgrade to add yours.';
      throw new AppError(403, 'PRO_FEATURE', message, { meta: { feature: kind, requiredPlan: 'starter' } });
    }

    const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl).trim());
    if (!match) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Please choose a JPEG, PNG or WebP image.', {
        fields: { dataUrl: 'Please choose a JPEG, PNG or WebP image' },
      });
    }

    let buf;
    try {
      buf = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
    } catch (err) {
      buf = null;
    }
    if (!buf || !buf.length) {
      throw new AppError(422, 'VALIDATION_ERROR', 'That image could not be read. Please try another photo.', {
        fields: { dataUrl: 'That image could not be read' },
      });
    }
    if (buf.length > MAX_MEDIA_BYTES) {
      throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'That image is larger than 500KB. Please choose a smaller image.');
    }
    if (!detectImageType(buf)) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Only JPEG, PNG or WebP images are allowed.', {
        fields: { dataUrl: 'Only JPEG, PNG or WebP images are allowed' },
      });
    }

    let processed;
    try {
      processed = await sharp(buf, { failOn: 'none' })
        .rotate()
        .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer();
    } catch (err) {
      console.error('[media] sharp processing failed:', err.message);
      throw new AppError(500, 'UPLOAD_FAILED', 'We could not process that image. Please try another photo.');
    }

    // Store on Cloudinary when configured (CLOUDINARY_URL); local /uploads fallback otherwise.
    const uploaded = await uploadBusinessImage({ businessId: business._id, kind, buffer: processed });

    const field = kind === 'logo' ? 'logoUrl' : 'stampOrSignatureUrl';
    const oldUrl = business[field];
    business[field] = uploaded.url;
    await business.save();
    // Clean up the previous file when it lived at a different storage location
    // (re-uploads to the same deterministic Cloudinary public id overwrite in place).
    if (oldUrl && oldUrl !== business[field]) {
      await cleanupReplacedMedia({ oldUrl, newUrl: business[field] });
    }
    // Existing invoices (public links, PDFs, previews) show the new branding too.
    await Invoice.updateMany(
      { businessId: business._id, isDraft: false },
      { $set: { [`businessSnapshot.${field}`]: business[field] } }
    );

    await logAudit({
      actor: req.user,
      action: 'business.media.upload',
      entityType: 'BusinessProfile',
      entityId: business._id,
      ownerUserId: req.user._id,
      businessId: business._id,
      before: { kind, url: oldUrl || null },
      after: { kind, url: business[field] },
      meta: { provider: uploaded.provider },
    });
    res.status(201).json({ kind, url: business[field], size: processed.length, provider: uploaded.provider });
  })
);

/* DELETE /api/v1/business/media/:kind — owner only */
router.delete(
  '/media/:kind',
  requireOwner,
  validate({ params: z.object({ kind: z.enum(['logo', 'stamp']) }) }),
  asyncHandler(async (req, res) => {
    const business = await BusinessProfile.findOne({ userId: req.user._id });
    if (!business) throw new AppError(404, 'NOT_FOUND', 'We could not find your business profile.');
    const kind = req.params.kind;
    const field = kind === 'logo' ? 'logoUrl' : 'stampOrSignatureUrl';
    const oldUrl = business[field];
    business[field] = null;
    await business.save();
    // Delete the stored file (Cloudinary or local) so nothing redundant stays in storage.
    if (oldUrl) await cleanupReplacedMedia({ oldUrl, newUrl: null });
    // Existing invoices stop showing the removed image too.
    await Invoice.updateMany({ businessId: business._id, isDraft: false }, { $set: { [`businessSnapshot.${field}`]: null } });
    await logAudit({
      actor: req.user,
      action: 'business.media.remove',
      entityType: 'BusinessProfile',
      entityId: business._id,
      ownerUserId: req.user._id,
      businessId: business._id,
      before: { kind, url: oldUrl },
      after: { kind, url: null },
      meta: {},
    });
    res.json({ business: businessJson(req.user, business) });
  })
);

/* ------------------------------------------------------------------ */
/* Online payments — payout (settlement) account management            */
/* ------------------------------------------------------------------ */

/* GET /api/v1/business/payment-account — owner only */
router.get(
  '/payment-account',
  requireOwner,
  asyncHandler(async (req, res) => {
    res.json(await onlinePayments.getPaymentAccountSummary(req.user));
  })
);

/* GET /api/v1/business/payment-account/banks — Nigerian banks for the payout account form (owner only) */
router.get(
  '/payment-account/banks',
  requireOwner,
  asyncHandler(async (req, res) => {
    res.json(await onlinePayments.listBankOptions());
  })
);

/* POST /api/v1/business/bank/resolve — Paystack account-name lookup for bank details forms (owner only).
   Returns { bankCode, accountNumber, accountName }; does not connect a payout account or save anything. */
router.post(
  '/bank/resolve',
  requireOwner,
  bankResolveLimiter,
  validate({ body: bankResolveSchema }),
  asyncHandler(async (req, res) => {
    res.json(await onlinePayments.resolveBankAccountName(req.body));
  })
);

/* PUT /api/v1/business/payment-account — verify the bank account & connect it for online payments (owner only) */
router.put(
  '/payment-account',
  requireOwner,
  moneyLimiter,
  validate({ body: paymentAccountSchema }),
  idempotency(),
  asyncHandler(async (req, res) => {
    const paymentAccount = await onlinePayments.connectPaymentAccount(req.user, req.body);
    const summary = await onlinePayments.getPaymentAccountSummary(req.user);
    res.json({ ...summary, paymentAccount });
  })
);

/* DELETE /api/v1/business/payment-account — stop online payments (account is kept for re-connecting, owner only) */
router.delete(
  '/payment-account',
  requireOwner,
  moneyLimiter,
  asyncHandler(async (req, res) => {
    const paymentAccount = await onlinePayments.disconnectPaymentAccount(req.user);
    const summary = await onlinePayments.getPaymentAccountSummary(req.user);
    res.json({ ...summary, paymentAccount });
  })
);

module.exports = router;
