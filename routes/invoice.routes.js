const express = require('express');
const { z } = require('zod');
const { validate } = require('../middleware/validate');
const { requireInvoiceQuota } = require('../middleware/planLimit');
const { emailLimiter } = require('../middleware/rateLimit');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { isValidDateOnly } = require('../utils/dates');
const { PAYMENT_METHODS, isProd } = require('../utils/constants');
const { sendMail, smtpConfigured } = require('../utils/emailService');
const { emailContent } = require('../services/share.service');
const {
  findOwnedInvoice,
  upsertDraft,
  getDraft,
  deleteDraft,
  finalizeInvoice,
  updateInvoice,
  recordPayment,
  reversePayment,
  listInvoices,
  getStats,
  softDeleteInvoice,
  restoreInvoice,
  markReminded,
  revokeLink,
  regenerateLink,
  searchSuggestions,
} = require('../services/invoice.service');

const router = express.Router();

const emailField = z.preprocess(
  (value) => {
    if (value === undefined || value === null) return '';
    return String(value).trim().toLowerCase();
  },
  z.union([z.literal(''), z.string().email('Enter a valid email address').max(120)]).optional()
);

const dateOnlyOptional = z.preprocess(
  (value) => (value === '' || value === null ? undefined : value),
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date')
    .refine(isValidDateOnly, 'Enter a valid date')
    .optional()
);

const itemSchema = z.object({
  description: z.string().trim().min(1, 'Describe this item').max(200, 'Description is too long'),
  quantity: z.coerce
    .number({ invalid_type_error: 'Enter a quantity' })
    .positive('Quantity must be more than zero')
    .max(1000000, 'Quantity is too large'),
  unitPriceMinor: z
    .number({ required_error: 'Enter a price', invalid_type_error: 'Enter a valid price' })
    .int('Enter a valid price')
    .min(0, 'Enter a valid price'),
});

const customerSchema = z.object({
  name: z.string().trim().min(1, 'Enter the customer name').max(160, 'Customer name is too long'),
  phone: z.string().trim().max(30).optional().default(''),
  email: emailField,
  address: z.string().trim().max(300).optional().default(''),
});

const invoiceSchema = z.object({
  draftKey: z.string().trim().max(80).optional(),
  clientRequestId: z.string().trim().max(80).optional(),
  documentType: z.enum(['INVOICE', 'RECEIPT']).optional().default('INVOICE'),
  customer: customerSchema,
  issueDate: dateOnlyOptional,
  dueDate: dateOnlyOptional,
  items: z.array(itemSchema).min(1, 'Add at least one item with a price').max(200, 'Too many items'),
  discountMinor: z.number().int('Enter a valid discount amount').min(0, 'Enter a valid discount amount').optional().default(0),
  vatRate: z.number().min(0, 'VAT must be between 0 and 100').max(100, 'VAT must be between 0 and 100').optional().default(0),
  notes: z.string().max(500, 'Notes are too long').optional().default(''),
  saveCustomer: z.boolean().optional(),
  saveItems: z.boolean().optional(),
});

const draftSchema = z.object({
  draftKey: z.string().trim().min(1, 'Draft key is missing').max(80),
  data: z.record(z.any()).optional().default({}),
});

const draftKeySchema = z.object({ draftKey: z.string().trim().min(1).max(80) });

const listQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(['UNPAID', 'PARTIAL', 'PAID']).optional(),
  q: z.string().max(80).optional(),
  sort: z.enum(['newest', 'due']).optional(),
  trash: z.enum(['0', '1', 'true', 'false']).optional(),
});

const statsQuerySchema = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() });
const suggestionsQuerySchema = z.object({ q: z.string().max(80).optional().default('') });

const paymentSchema = z
  .object({
    full: z.boolean().optional(),
    amountMinor: z.number().int('Enter a whole amount').positive('Enter an amount greater than zero').optional(),
    method: z.enum(PAYMENT_METHODS).optional().default('transfer'),
    reference: z.string().trim().max(120).optional().default(''),
    clientRequestId: z.string().trim().max(80).optional(),
  })
  .refine((data) => data.full === true || (Number.isInteger(data.amountMinor) && data.amountMinor > 0), {
    message: 'Enter an amount greater than zero',
    path: ['amountMinor'],
  });

const emailSchema = z.object({ to: emailField });

/* GET /api/v1/invoices */
router.get(
  '/',
  validate({ query: listQuerySchema }),
  asyncHandler(async (req, res) => {
    const result = await listInvoices(req.user, req.query);
    res.json(result);
  })
);

/* GET /api/v1/invoices/stats */
router.get(
  '/stats',
  validate({ query: statsQuerySchema }),
  asyncHandler(async (req, res) => {
    const stats = await getStats(req.user, req.query.month);
    res.json(stats);
  })
);

/* GET /api/v1/invoices/suggestions?q= — typo-tolerant search suggestions ("Did you mean …?") */
router.get(
  '/suggestions',
  validate({ query: suggestionsQuerySchema }),
  asyncHandler(async (req, res) => {
    const suggestions = await searchSuggestions(req.user, req.query.q);
    res.json({ suggestions });
  })
);

/* POST /api/v1/invoices/drafts */
router.post(
  '/drafts',
  validate({ body: draftSchema }),
  asyncHandler(async (req, res) => {
    const result = await upsertDraft(req.user, req.body.draftKey, req.body.data);
    res.json(result);
  })
);

/* GET /api/v1/invoices/drafts/:draftKey */
router.get(
  '/drafts/:draftKey',
  validate({ params: draftKeySchema }),
  asyncHandler(async (req, res) => {
    const result = await getDraft(req.user, req.params.draftKey);
    res.json(result);
  })
);

/* DELETE /api/v1/invoices/drafts/:draftKey */
router.delete(
  '/drafts/:draftKey',
  validate({ params: draftKeySchema }),
  asyncHandler(async (req, res) => {
    const result = await deleteDraft(req.user, req.params.draftKey);
    res.json(result);
  })
);

/* POST /api/v1/invoices — create or finalize (idempotent) */
router.post(
  '/',
  validate({ body: invoiceSchema }),
  requireInvoiceQuota,
  asyncHandler(async (req, res) => {
    const { invoice, created } = await finalizeInvoice(req.user, req.body);
    res.status(created ? 201 : 200).json({ invoice });
  })
);

/* GET /api/v1/invoices/:id */
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const invoice = await findOwnedInvoice(req.user._id, req.params.id);
    res.json({ invoice });
  })
);

/* PUT /api/v1/invoices/:id */
router.put(
  '/:id',
  validate({ body: invoiceSchema }),
  asyncHandler(async (req, res) => {
    const invoice = await updateInvoice(req.user, req.params.id, req.body);
    res.json({ invoice });
  })
);

/* DELETE /api/v1/invoices/:id — soft delete */
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const result = await softDeleteInvoice(req.user, req.params.id);
    res.json(result);
  })
);

/* POST /api/v1/invoices/:id/restore */
router.post(
  '/:id/restore',
  asyncHandler(async (req, res) => {
    const invoice = await restoreInvoice(req.user, req.params.id);
    res.json({ invoice });
  })
);

/* POST /api/v1/invoices/:id/payments */
router.post(
  '/:id/payments',
  validate({ body: paymentSchema }),
  asyncHandler(async (req, res) => {
    const { invoice, replayed } = await recordPayment(req.user, req.params.id, req.body);
    res.status(replayed ? 200 : 201).json({ invoice });
  })
);

/* POST /api/v1/invoices/:id/payments/:paymentId/reverse */
router.post(
  '/:id/payments/:paymentId/reverse',
  asyncHandler(async (req, res) => {
    const invoice = await reversePayment(req.user, req.params.id, req.params.paymentId);
    res.json({ invoice });
  })
);

/* POST /api/v1/invoices/:id/mark-reminded */
router.post(
  '/:id/mark-reminded',
  asyncHandler(async (req, res) => {
    const invoice = await markReminded(req.user, req.params.id);
    res.json({ invoice });
  })
);

/* POST /api/v1/invoices/:id/revoke-link */
router.post(
  '/:id/revoke-link',
  asyncHandler(async (req, res) => {
    const invoice = await revokeLink(req.user, req.params.id);
    res.json({ invoice });
  })
);

/* POST /api/v1/invoices/:id/regenerate-link */
router.post(
  '/:id/regenerate-link',
  asyncHandler(async (req, res) => {
    const invoice = await regenerateLink(req.user, req.params.id);
    res.json({ invoice });
  })
);

/* POST /api/v1/invoices/:id/email */
router.post(
  '/:id/email',
  emailLimiter,
  validate({ body: emailSchema }),
  asyncHandler(async (req, res) => {
    const invoice = await findOwnedInvoice(req.user._id, req.params.id);
    if (invoice.isDeleted || invoice.shareRevoked) {
      throw new AppError(410, 'LINK_UNAVAILABLE', 'This link is no longer available. Regenerate the link before sending it.');
    }
    const to = req.body.to || (invoice.customer && invoice.customer.email) || '';
    if (!to) {
      throw new AppError(422, 'VALIDATION_ERROR', "Add the customer's email address first, or use WhatsApp or Copy Link.", {
        fields: { to: "Add the customer's email address first" },
      });
    }
    if (!smtpConfigured() && isProd()) {
      throw new AppError(503, 'EMAIL_NOT_CONFIGURED', "Email isn't set up yet — please use WhatsApp or Copy Link instead.");
    }
    const content = emailContent(invoice);
    let result;
    try {
      result = await sendMail({ to, subject: content.subject, text: content.text, html: content.html });
    } catch (err) {
      console.error('[email] send failed:', err.message);
      throw new AppError(502, 'EMAIL_SEND_FAILED', "We couldn't send the email right now. Please try WhatsApp or Copy link instead.");
    }
    res.json({ delivery: result.delivery });
  })
);

module.exports = router;
