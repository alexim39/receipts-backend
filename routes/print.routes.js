const express = require('express');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const Invoice = require('../models/Invoice');
const { verifyPrintToken, buildPrintPayload } = require('../services/pdf.service');

const router = express.Router();

/**
 * GET /api/v1/print/invoice?token=…
 * Optional debug/manual entry point for the Angular print route (/print/invoice?token=…).
 * Access is granted only by a short-lived HMAC token created by the server for one invoice.
 * (The headless PDF renderer normally injects the payload directly into a worker page.)
 * Public payload only — customer phone/email stay private. When the token carries a
 * download-only customer signature it is attached with a CS- reference (never stored).
 */
router.get(
  '/invoice',
  asyncHandler(async (req, res) => {
    const token = verifyPrintToken(String(req.query.token || ''));
    if (!token) throw new AppError(401, 'UNAUTHORIZED', 'This print link is invalid or has expired.');
    const inv = await Invoice.findOne({ _id: token.invoiceId, isDraft: false }).lean();
    if (!inv) throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildPrintPayload(inv, token.sig || null));
  })
);

module.exports = router;
