const express = require('express');
const { z } = require('zod');
const { requireAuth, requireOwner } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { moneyLimiter } = require('../middleware/rateLimit');
const { idempotency } = require('../middleware/idempotency');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { safeUser } = require('../utils/user');
const { isProd, PAID_PLAN_IDS } = require('../utils/constants');
const { initializeUpgrade, verifyUpgrade } = require('../services/payment.service');
const { activatePlan, startTrialIfEligible, expireIfNeeded, quotesForPeriod } = require('../services/plan.service');

const router = express.Router();

/* GET /api/v1/payments/quotes?period=monthly|annual — transparent upgrade/extension quote per paid tier */
router.get(
  '/quotes',
  requireAuth,
  requireOwner,
  asyncHandler(async (req, res) => {
    const period = req.query.period === 'annual' ? 'annual' : 'monthly';
    res.json(quotesForPeriod(req.user, period));
  })
);

const upgradeSchema = z.object({
  tier: z.enum(PAID_PLAN_IDS).optional(),
  period: z.enum(['monthly', 'annual']).optional(),
});

/* POST /api/v1/payments/upgrade  { tier?, period? } — defaults to Pro monthly */
router.post(
  '/upgrade',
  requireAuth,
  requireOwner,
  moneyLimiter,
  validate({ body: upgradeSchema }),
  idempotency(),
  asyncHandler(async (req, res) => {
    const result = await initializeUpgrade(req.user, req.body || {});
    res.json(result);
  })
);

/* GET /api/v1/payments/verify/:reference */
router.get(
  '/verify/:reference',
  requireAuth,
  requireOwner,
  asyncHandler(async (req, res) => {
    const result = await verifyUpgrade(req.user, req.params.reference);
    res.json({ user: safeUser(result.user), order: result.order || null });
  })
);

/* POST /api/v1/payments/trial — legacy/manual entry point. New accounts already start the one-time
   14-day Pro trial automatically at sign-up (verify-otp), so for them this is a no-op (`started: false`). */
router.post(
  '/trial',
  requireAuth,
  requireOwner,
  asyncHandler(async (req, res) => {
    const started = await startTrialIfEligible(req.user);
    await expireIfNeeded(req.user);
    res.json({ started, user: safeUser(req.user) });
  })
);

/* POST /api/v1/payments/dev-upgrade — local testing only (kept for backwards compatibility) */
router.post(
  '/dev-upgrade',
  requireAuth,
  requireOwner,
  asyncHandler(async (req, res) => {
    if (isProd()) throw new AppError(404, 'NOT_FOUND', 'We could not find what you were looking for.');
    const user = await activatePlan(req.user, 'pro', { period: 'monthly' });
    res.json({ user: safeUser(user) });
  })
);

/* POST /api/v1/payments/dev-set-plan — local testing only: simulate any plan/trial state */
router.post(
  '/dev-set-plan',
  requireAuth,
  requireOwner,
  asyncHandler(async (req, res) => {
    if (isProd()) throw new AppError(404, 'NOT_FOUND', 'We could not find what you were looking for.');
    const body = req.body || {};
    const user = req.user;
    if (body.plan === 'free') {
      user.plan = 'free';
      user.planRenewsAt = null;
      user.planPeriod = 'monthly';
      await user.save();
    } else if (PAID_PLAN_IDS.includes(body.plan)) {
      await activatePlan(user, body.plan, { period: body.period, days: body.days });
    }
    if (body.trialUsed !== undefined) user.trialUsedAt = !!body.trialUsed;
    if (body.trialEndsAt !== undefined) user.trialEndsAt = body.trialEndsAt ? new Date(body.trialEndsAt) : null;
    if (body.trialStartedAt !== undefined) user.trialStartedAt = body.trialStartedAt ? new Date(body.trialStartedAt) : null;
    await user.save();
    res.json({ user: safeUser(user) });
  })
);

module.exports = router;
