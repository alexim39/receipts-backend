const { ensureQuota, startTrialIfEligible } = require('../services/plan.service');
const { hasUnlimitedInvoices } = require('../services/entitlements');

/**
 * Enforces the monthly invoice allowance before an invoice is finalized.
 * Idempotent replays / draft finalizations skip the fast-path check and are
 * re-checked inside invoice.service.finalizeInvoice after replay detection.
 * Eligible free accounts also auto-start their 14-day Pro trial on first value.
 */
async function requireInvoiceQuota(req, res, next) {
  try {
    if (req.user) {
      const isReplay = !!(req.body && (req.body.clientRequestId || req.body.draftKey));
      if (!isReplay) {
        // Starting the trial only takes effect for accounts that have never finalized before.
        if (req.user.plan === 'free' && !req.user.trialUsedAt) {
          const existing = await require('../models/Invoice').exists({
            userId: req.user._id,
            isDraft: false,
            finalizedAt: { $ne: null },
          });
          if (!existing) await startTrialIfEligible(req.user);
        }
        if (hasUnlimitedInvoices(req.user)) return next();
        await ensureQuota(req.user);
      }
    }
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { requireInvoiceQuota };
