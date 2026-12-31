const { ensureQuota, startTrialIfEligible } = require('../services/plan.service');
const { hasUnlimitedInvoices } = require('../services/entitlements');

/**
 * Enforces the monthly invoice allowance before an invoice is finalized.
 * Idempotent replays / draft finalizations skip the fast-path check and are
 * re-checked inside invoice.service.finalizeInvoice after replay detection.
 * New accounts already start their 14-day Pro trial at sign-up; the first-invoice
 * startTrialIfEligible call below is only a fallback for legacy free accounts.
 */
async function requireInvoiceQuota(req, res, next) {
  try {
    if (req.user) {
      // Staff issue receipts under the business owner's plan (unlimited on Business / trial).
      const ctx = req.teamContext;
      const isStaff = !!(ctx && ctx.isStaff);
      const owner = isStaff ? ctx.ownerUser : req.user;
      const isReplay = !!(req.body && (req.body.clientRequestId || req.body.draftKey));
      if (!isReplay && owner) {
        // Starting the trial only takes effect for accounts that have never finalized before.
        // Staff never start a trial (their owner's plan governs the business).
        if (!isStaff && owner.plan === 'free' && !owner.trialUsedAt) {
          const existing = await require('../models/Invoice').exists({
            userId: owner._id,
            isDraft: false,
            finalizedAt: { $ne: null },
          });
          if (!existing) await startTrialIfEligible(owner);
        }
        if (hasUnlimitedInvoices(owner)) return next();
        await ensureQuota(owner);
      }
    }
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { requireInvoiceQuota };
