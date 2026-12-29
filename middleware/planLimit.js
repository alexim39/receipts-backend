const { ensureQuota } = require('../services/plan.service');

/**
 * Enforces the free-plan monthly quota before an invoice is finalized.
 * Idempotent replays / draft finalizations skip the fast-path check and are
 * re-checked inside invoice.service.finalizeInvoice after replay detection.
 */
async function requireInvoiceQuota(req, res, next) {
  try {
    if (req.user && req.user.plan === 'pro') return next();
    const body = req.body || {};
    if (body.clientRequestId || body.draftKey) return next();
    await ensureQuota(req.user);
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { requireInvoiceQuota };
