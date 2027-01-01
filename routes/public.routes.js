const express = require('express');
const { z } = require('zod');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { validate } = require('../middleware/validate');
const { pdfLimiter, publicLimiter, moneyLimiter } = require('../middleware/rateLimit');
const { optionalAuth } = require('../middleware/auth');
const { idempotency } = require('../middleware/idempotency');
const { cache } = require('../utils/cache');
const { isQueryTimeoutError } = require('../utils/dbErrors');
const pdfService = require('../services/pdf.service');
const { pricingPayload } = require('../services/plan.service');
const { paystackConfigured } = require('../services/payment.service');
const { resolveEntitlements } = require('../services/entitlements');
const User = require('../models/User');
const { getPublicState, publicInvoicePayload, claimPayment, signCustomerInvoice } = require('../services/invoice.service');
const onlinePayments = require('../services/onlinePayment.service');
const { recordVisit } = require('../services/visit.service');
const { recordAppEvent } = require('../services/appInstall.service');

const router = express.Router();

const signatureSchema = z.object({
  displayName: z.string().trim().min(1, 'Enter your name').max(120, 'Name is too long'),
  email: z.preprocess(
    (value) => (value === undefined || value === null ? '' : String(value).trim().toLowerCase()),
    z.union([z.literal(''), z.string().email('Enter a valid email address').max(120)]).optional()
  ),
  phone: z.string().trim().max(30).optional().default(''),
  style: z.enum(['classic', 'casual', 'minimal']).optional().default('classic'),
});

const publicPdfSchema = z.object({
  customerSignature: signatureSchema.optional(),
});

/* GET /api/v1/public/pricing */
router.get(
  '/pricing',
  asyncHandler(async (req, res) => {
    try {
      const payload = pricingPayload(paystackConfigured());
      cache.set('public:pricing', payload, 60 * 1000);
      res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=300');
      res.json(payload);
    } catch (err) {
      if (isQueryTimeoutError(err)) {
        const cached = cache.get('public:pricing');
        if (cached) {
          res.setHeader('Cache-Control', 'no-store');
          return res.json({ ...cached, status: 'slow', cached: true });
        }
      }
      throw err;
    }
  })
);

/* GET /api/v1/public/platform — live announcement / maintenance / feature flags */
router.get(
  '/platform',
  asyncHandler(async (req, res) => {
    const platformConfig = require('../services/platformConfig.service');
    res.setHeader('Cache-Control', 'no-store');
    res.json(platformConfig.getPublicPlatformConfig());
  })
);

/** Build the public payload + live plan-dependent flags (footer visibility, online pay button). */
async function publicPayloadFor(invoice) {
  const owner = await User.findById(invoice.userId)
    .select('plan planRenewsAt planPeriod trialEndsAt trialStartedAt trialUsedAt entitlementOverrides accountStatus')
    .lean();
  const showFooter = owner ? !resolveEntitlements(owner).features.hideFooter : true;
  const canPayOnline = await onlinePayments.canPayInvoiceOnline(invoice);
  return publicInvoicePayload(invoice, { showFooter, canPayOnline });
}

/* GET /api/v1/public/invoices/:slug */
router.get(
  '/invoices/:slug',
  asyncHandler(async (req, res) => {
    const slug = String(req.params.slug || '');
    try {
      const state = await getPublicState(slug);
      if (state.state === 'not_found') {
        throw new AppError(404, 'NOT_FOUND', "We couldn't find this invoice. Please check the link and try again.");
      }
      if (state.state === 'gone') {
        throw new AppError(410, 'LINK_UNAVAILABLE', 'This link is no longer available. Please contact the business for a new link.');
      }
      const payload = await publicPayloadFor(state.invoice);
      cache.set(`public:invoice:${slug}`, payload, 30 * 1000);
      res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
      res.json(payload);
    } catch (err) {
      // Slow DB query → serve the last good payload marked as stale instead of hanging the customer.
      if (isQueryTimeoutError(err)) {
        const cached = cache.get(`public:invoice:${slug}`);
        if (cached) {
          res.setHeader('Cache-Control', 'no-store');
          return res.json({ ...cached, status: 'slow', cached: true });
        }
      }
      throw err;
    }
  })
);

/* POST /api/v1/public/invoices/:slug/pay — start a Paystack checkout for the outstanding balance */
router.post(
  '/invoices/:slug/pay',
  moneyLimiter,
  idempotency(),
  asyncHandler(async (req, res) => {
    const result = await onlinePayments.startOnlinePayment(String(req.params.slug || ''));
    res.json(result);
  })
);

/* GET /api/v1/public/invoices/:slug/payments/verify/:reference — confirm a checkout & update the receipt */
router.get(
  '/invoices/:slug/payments/verify/:reference',
  asyncHandler(async (req, res) => {
    const slug = String(req.params.slug || '');
    const reference = String(req.params.reference || '');
    const result = await onlinePayments.verifyPublicPayment(slug, reference);
    const payment = {
      reference: result.reference,
      amountMinor: result.creditMinor,
      creditedMinor: result.creditMinor,
      status: result.invoice.status,
      alreadyProcessed: result.replayed,
      alreadyPaid: result.alreadyPaid,
      ...(result.extraMinor ? { extraMinor: result.extraMinor } : {}),
    };
    const state = await getPublicState(slug);
    if (state.state !== 'ok') {
      // The link may have been revoked/deleted in the meantime; the payment was still processed.
      res.json({ payment });
      return;
    }
    res.json({ ...(await publicPayloadFor(state.invoice)), payment });
  })
);

/* POST /api/v1/public/invoices/:slug/pdf — server-rendered receipt PDF (optional download-only signature) */
router.post(
  '/invoices/:slug/pdf',
  pdfLimiter,
  validate({ body: publicPdfSchema }),
  asyncHandler(async (req, res) => {
    const state = await getPublicState(String(req.params.slug || ''));
    if (state.state === 'not_found') {
      throw new AppError(404, 'NOT_FOUND', "We couldn't find this invoice. Please check the link and try again.");
    }
    if (state.state === 'gone') {
      throw new AppError(410, 'LINK_UNAVAILABLE', 'This link is no longer available. Please contact the business for a new link.');
    }
    const sigInput = req.body && req.body.customerSignature;
    const signature = sigInput
      ? {
          displayName: sigInput.displayName,
          email: sigInput.email || '',
          phone: sigInput.phone || '',
          style: sigInput.style || 'classic',
        }
      : null;
    const { buffer, fileName, cached } = await pdfService.generateInvoicePdf(state.invoice, { kind: 'public', signature });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-PDF-Cached', cached ? 'true' : 'false');
    res.send(buffer);
  })
);

/* POST /api/v1/public/invoices/:slug/claim-payment */
router.post(
  '/invoices/:slug/claim-payment',
  asyncHandler(async (req, res) => {
    const result = await claimPayment(String(req.params.slug || ''));
    res.json(result);
  })
);

/* POST /api/v1/public/invoices/:slug/signature — optional customer signature saved to the receipt */
router.post(
  '/invoices/:slug/signature',
  validate({ body: signatureSchema }),
  asyncHandler(async (req, res) => {
    const result = await signCustomerInvoice(String(req.params.slug || ''), req.body);
    res.json(result);
  })
);

/* POST /api/v1/public/visits — anonymous first-touch visit from a ?ref= / UTM / external-referrer link.
 * Body: { attribution: { ref?, utmSource?, utmMedium?, utmCampaign?, landingPath?, externalReferrer? }, visitorId }
 * Best-effort analytics: always answers 200 { recorded: boolean } (deduped per visitor × touch × WAT day)
 * and never fails a page load. No IP address, user agent or account id is stored. */
router.post(
  '/visits',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const result = await recordVisit({ attribution: body.attribution, visitorId: body.visitorId });
    res.json({ recorded: !!result.recorded });
  })
);

/* POST /api/v1/public/app-events - PWA download/install analytics from the frontend.
 * Body: { event, deviceId, platform?, source?, path? }
 * Best-effort analytics: always answers 200 { recorded: boolean } and never fails a page.
 * Deduped per device × event × WAT day (the `installed` event is once per device ever).
 * No IP address or user agent is stored; signed-in users are linked via the optional Bearer token. */
router.post(
  '/app-events',
  publicLimiter,
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const result = await recordAppEvent({
      event: body.event,
      deviceId: body.deviceId,
      platform: body.platform,
      source: body.source,
      path: body.path,
      userId: req.user ? req.user._id : null,
    });
    res.json({ recorded: !!result.recorded });
  })
);

module.exports = router;
