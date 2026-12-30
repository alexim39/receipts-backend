const express = require('express');
const { z } = require('zod');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { validate } = require('../middleware/validate');
const { pricingPayload } = require('../services/plan.service');
const { paystackConfigured } = require('../services/payment.service');
const { getPublicState, publicInvoicePayload, claimPayment, signCustomerInvoice } = require('../services/invoice.service');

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

/* GET /api/v1/public/pricing */
router.get(
  '/pricing',
  asyncHandler(async (req, res) => {
    res.json(pricingPayload(paystackConfigured()));
  })
);

/* GET /api/v1/public/invoices/:slug */
router.get(
  '/invoices/:slug',
  asyncHandler(async (req, res) => {
    const state = await getPublicState(String(req.params.slug || ''));
    if (state.state === 'not_found') {
      throw new AppError(404, 'NOT_FOUND', "We couldn't find this invoice. Please check the link and try again.");
    }
    if (state.state === 'gone') {
      throw new AppError(410, 'LINK_UNAVAILABLE', 'This link is no longer available. Please contact the business for a new link.');
    }
    res.json(publicInvoicePayload(state.invoice));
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

module.exports = router;
