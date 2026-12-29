const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { safeUser } = require('../utils/user');
const { isProd } = require('../utils/constants');
const { initializeUpgrade, verifyUpgrade } = require('../services/payment.service');
const { activatePro } = require('../services/plan.service');

const router = express.Router();

/* POST /api/v1/payments/upgrade */
router.post(
  '/upgrade',
  requireAuth,
  asyncHandler(async (req, res) => {
    const result = await initializeUpgrade(req.user);
    res.json(result);
  })
);

/* GET /api/v1/payments/verify/:reference */
router.get(
  '/verify/:reference',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = await verifyUpgrade(req.user, req.params.reference);
    res.json({ user: safeUser(user) });
  })
);

/* POST /api/v1/payments/dev-upgrade — local testing only */
router.post(
  '/dev-upgrade',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (isProd()) throw new AppError(404, 'NOT_FOUND', 'We could not find what you were looking for.');
    const user = await activatePro(req.user);
    res.json({ user: safeUser(user) });
  })
);

module.exports = router;
