const express = require('express');
const { z } = require('zod');
const { validate } = require('../middleware/validate');
const { requireOwner } = require('../middleware/auth');
const { requireInvoiceQuota } = require('../middleware/planLimit');
const { emailLimiter, pdfLimiter, invoiceLimiter, moneyLimiter } = require('../middleware/rateLimit');
const { idempotency } = require('../middleware/idempotency');
const pdfService = require('../services/pdf.service');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { isValidDateOnly, todayWAT } = require('../utils/dates');
const { MANUAL_PAYMENT_METHODS, isProd } = require('../utils/constants');
const { sendMail, smtpConfigured } = require('../utils/emailService');
const { emailContent, publicLink } = require('../services/share.service');
const { canUse } = require('../services/entitlements');
const Invoice = require('../models/Invoice');
const {
  findAccessibleInvoice,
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
  buildNextSteps,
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

const locationIdField = z
  .preprocess(
    (value) => (value === '' || value === null || value === undefined ? null : value),
    z.string().regex(/^[a-f0-9]{24}$/i, 'Choose a valid location').nullable()
  )
  .optional();

const invoiceSchema = z.object({
  draftKey: z.string().trim().max(80).optional(),
  clientRequestId: z.string().trim().max(80).optional(),
  documentType: z.enum(['INVOICE', 'RECEIPT']).optional().default('INVOICE'),
  /** Branch/location the receipt is issued from (required for staff, optional for owners). */
  locationId: locationIdField,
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
  cursor: z.string().max(400).optional(),
  status: z.enum(['UNPAID', 'PARTIAL', 'PAID']).optional(),
  q: z.string().max(80).optional(),
  sort: z.enum(['newest', 'due']).optional(),
  trash: z.enum(['0', '1', 'true', 'false']).optional(),
  /** Owner/team filters: branch id, and staff user id or 'me'. */
  locationId: z.string().max(40).optional(),
  issuedBy: z.string().max(40).optional(),
});

const statsQuerySchema = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() });
const suggestionsQuerySchema = z.object({ q: z.string().max(80).optional().default('') });

const paymentSchema = z
  .object({
    full: z.boolean().optional(),
    amountMinor: z.number().int('Enter a whole amount').positive('Enter an amount greater than zero').optional(),
    // 'online' is intentionally excluded: online payments are only recorded by the verified provider flow.
    method: z.enum(MANUAL_PAYMENT_METHODS).optional().default('transfer'),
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
    // Private, revalidate-every-time: browsers may keep a copy + ETag (304 saves bandwidth) but must check.
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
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
    const body = { suggestions };
    if (!suggestions.length) {
      body.meta = {
        reason: req.query.q ? 'no_suggestions' : 'empty_query',
        next_action: req.query.q ? 'clear_search' : 'type_to_search',
      };
    }
    res.json(body);
  })
);

/* GET /api/v1/invoices/export.csv — Business plan CSV export of invoices/payments (owner only) */
router.get(
  '/export.csv',
  requireOwner,
  asyncHandler(async (req, res) => {
    if (!canUse(req.user, 'csvExport')) {
      throw new AppError(403, 'PRO_FEATURE', 'CSV export is a Business plan feature. Upgrade to Business to export your invoices.', {
        meta: { feature: 'csvExport', requiredPlan: 'business' },
      });
    }
    const invoices = await Invoice.find({ userId: req.user._id, isDraft: false, isDeleted: false })
      .sort({ finalizedAt: 1 })
      .lean();
    const money = (minor) => ((Number(minor) || 0) / 100).toFixed(2);
    const cell = (value) => {
      let s = String(value == null ? '' : value);
      // Neutralise spreadsheet formula injection (=, +, -, @ at the start of a cell).
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const header = [
      'Invoice Number',
      'Receipt Number',
      'Type',
      'Status',
      'Customer',
      'Items',
      'Issue Date',
      'Due Date',
      'Currency',
      'Subtotal',
      'Discount',
      'VAT',
      'Total',
      'Amount Paid',
      'Balance Due',
      'Payments',
      'Public Link',
      'Finalized At',
      'Location',
      'Issued By',
      'Issued By Role',
    ];
    const rows = [header.map(cell).join(',')];
    for (const inv of invoices) {
      const snap = inv.businessSnapshot || {};
      const payments = (inv.payments || [])
        .map((p) => {
          const label = `${p.type === 'reversal' ? 'reversal' : 'payment'} ${p.method || ''} ${money(p.amountMinor)}`;
          return p.reference ? `${label} (${p.reference})` : label;
        })
        .join('; ');
      rows.push(
        [
          inv.invoiceNumber,
          inv.receiptNumber || '',
          inv.documentType,
          inv.status,
          (inv.customer && inv.customer.name) || '',
          (inv.items || []).map((item) => `${item.description} x${item.quantity} @ ${money(item.unitPriceMinor)}`).join('; '),
          inv.issueDate || '',
          inv.dueDate || '',
          snap.currencyCode || 'NGN',
          money(inv.subTotalMinor),
          money(inv.discountMinor),
          money(inv.vatAmountMinor),
          money(inv.grandTotalMinor),
          money(inv.amountPaidMinor),
          money(inv.balanceDueMinor),
          payments,
          inv.publicSlug && !inv.shareRevoked ? publicLink(inv) : '',
          inv.finalizedAt ? new Date(inv.finalizedAt).toISOString() : '',
          inv.locationName || (inv.businessSnapshot && inv.businessSnapshot.location && inv.businessSnapshot.location.name) || '',
          (inv.issuedBy && inv.issuedBy.fullName) || '',
          (inv.issuedBy && inv.issuedBy.role) || '',
        ]
          .map(cell)
          .join(',')
      );
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="receipts-online-invoices-${todayWAT()}.csv"`);
    // UTF-8 BOM so Excel opens ₦/accented names correctly.
    res.send(`\uFEFF${rows.join('\r\n')}\r\n`);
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
  invoiceLimiter,
  validate({ body: invoiceSchema }),
  idempotency(),
  requireInvoiceQuota,
  asyncHandler(async (req, res) => {
    const { invoice, created } = await finalizeInvoice(req.user, req.body);
    res.status(created ? 201 : 200).json({ invoice, next_steps: buildNextSteps(invoice) });
  })
);

/* GET /api/v1/invoices/:id */
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const invoice = await findAccessibleInvoice(req.user, req.params.id);
    res.json({ invoice });
  })
);

/* PUT /api/v1/invoices/:id — owner only (staff cannot edit finalized receipts) */
router.put(
  '/:id',
  requireOwner,
  validate({ body: invoiceSchema }),
  asyncHandler(async (req, res) => {
    const invoice = await updateInvoice(req.user, req.params.id, req.body);
    res.json({ invoice });
  })
);

/* DELETE /api/v1/invoices/:id — soft delete (owner only) */
router.delete(
  '/:id',
  requireOwner,
  asyncHandler(async (req, res) => {
    const result = await softDeleteInvoice(req.user, req.params.id);
    res.json(result);
  })
);

/* POST /api/v1/invoices/:id/restore — owner only */
router.post(
  '/:id/restore',
  requireOwner,
  asyncHandler(async (req, res) => {
    const invoice = await restoreInvoice(req.user, req.params.id);
    res.json({ invoice });
  })
);

/* POST /api/v1/invoices/:id/payments */
router.post(
  '/:id/payments',
  moneyLimiter,
  validate({ body: paymentSchema }),
  idempotency(),
  asyncHandler(async (req, res) => {
    const { invoice, replayed } = await recordPayment(req.user, req.params.id, req.body);
    res.status(replayed ? 200 : 201).json({
      invoice,
      next_steps: buildNextSteps(invoice, replayed ? { payment_replayed: true } : {}),
    });
  })
);

/* POST /api/v1/invoices/:id/payments/:paymentId/reverse — owner only */
router.post(
  '/:id/payments/:paymentId/reverse',
  requireOwner,
  moneyLimiter,
  idempotency(),
  asyncHandler(async (req, res) => {
    const invoice = await reversePayment(req.user, req.params.id, req.params.paymentId);
    res.json({ invoice, next_steps: buildNextSteps(invoice) });
  })
);

/* POST /api/v1/invoices/:id/pdf — server-rendered PDF (headless Chromium); client falls back to on-device PDF on error */
router.post(
  '/:id/pdf',
  pdfLimiter,
  asyncHandler(async (req, res) => {
    const invoice = await findAccessibleInvoice(req.user, req.params.id);
    if (invoice.isDeleted) throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');
    const { buffer, fileName, cached } = await pdfService.generateInvoicePdf(invoice, { kind: 'owner' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-PDF-Cached', cached ? 'true' : 'false');
    res.send(buffer);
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

/* POST /api/v1/invoices/:id/revoke-link — owner only */
router.post(
  '/:id/revoke-link',
  requireOwner,
  asyncHandler(async (req, res) => {
    const invoice = await revokeLink(req.user, req.params.id);
    res.json({ invoice });
  })
);

/* POST /api/v1/invoices/:id/regenerate-link — owner only */
router.post(
  '/:id/regenerate-link',
  requireOwner,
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
    const invoice = await findAccessibleInvoice(req.user, req.params.id);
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
