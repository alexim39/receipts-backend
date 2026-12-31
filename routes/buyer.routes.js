const express = require('express');
const { z } = require('zod');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/asyncHandler');
const { pdfLimiter, moneyLimiter } = require('../middleware/rateLimit');
const { idempotency } = require('../middleware/idempotency');
const {
  buyerSummary,
  listBuyerReceipts,
  getBuyerReceipt,
  buyerReceiptPdf,
  startBuyerReceiptPayment,
  verifyBuyerReceiptPayment,
  claimBuyerReceiptPayment,
  buyerLookup,
  saveBuyerReceipt,
  unsaveBuyerReceipt,
} = require('../services/buyer.service');

const router = express.Router();

const saveSchema = z.object({ slug: z.string().trim().min(4, 'Invalid receipt link').max(60) });
const lookupQuerySchema = z.object({ slug: z.string().trim().min(1).max(60) });

/* GET /api/v1/buyer/summary — My receipts overview + verified contact identity */
router.get(
  '/summary',
  asyncHandler(async (req, res) => {
    res.json(await buyerSummary(req.user));
  })
);

/* GET /api/v1/buyer/receipts?page=&limit=&q=&status=&sort= — paginated receipts from all sellers */
router.get(
  '/receipts',
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    res.json(await listBuyerReceipts(req.user, req.query || {}));
  })
);

/* GET /api/v1/buyer/lookup?slug= — is this public receipt already in my receipts? */
router.get(
  '/lookup',
  validate({ query: lookupQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await buyerLookup(req.user, String(req.query.slug || '')));
  })
);

/* POST /api/v1/buyer/save { slug } — explicitly save a receipt opened from its public link */
router.post(
  '/save',
  validate({ body: saveSchema }),
  asyncHandler(async (req, res) => {
    res.json(await saveBuyerReceipt(req.user, req.body.slug));
  })
);

/* DELETE /api/v1/buyer/saved/:id — remove a manually saved receipt (auto-matched receipts stay) */
router.delete(
  '/saved/:id',
  asyncHandler(async (req, res) => {
    res.json(await unsaveBuyerReceipt(req.user, req.params.id));
  })
);

/* GET /api/v1/buyer/receipts/:id — full buyer-safe receipt detail */
router.get(
  '/receipts/:id',
  asyncHandler(async (req, res) => {
    res.json(await getBuyerReceipt(req.user, req.params.id));
  })
);

/* POST /api/v1/buyer/receipts/:id/pay — start a Paystack checkout for this wallet receipt */
router.post(
  '/receipts/:id/pay',
  moneyLimiter,
  idempotency(),
  asyncHandler(async (req, res) => {
    res.json(await startBuyerReceiptPayment(req.user, req.params.id));
  })
);

/* GET /api/v1/buyer/receipts/:id/payments/verify/:reference — confirm checkout + refresh wallet receipt */
router.get(
  '/receipts/:id/payments/verify/:reference',
  asyncHandler(async (req, res) => {
    res.json(await verifyBuyerReceiptPayment(req.user, req.params.id, req.params.reference));
  })
);

/* POST /api/v1/buyer/receipts/:id/claim-payment — "I've sent payment" from My receipts */
router.post(
  '/receipts/:id/claim-payment',
  asyncHandler(async (req, res) => {
    res.json(await claimBuyerReceiptPayment(req.user, req.params.id));
  })
);

/* POST /api/v1/buyer/receipts/:id/pdf — server-rendered receipt PDF for a wallet receipt */
router.post(
  '/receipts/:id/pdf',
  pdfLimiter,
  asyncHandler(async (req, res) => {
    const { buffer, fileName, cached } = await buyerReceiptPdf(req.user, req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-PDF-Cached', cached ? 'true' : 'false');
    res.send(buffer);
  })
);

module.exports = router;
