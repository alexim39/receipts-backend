const express = require('express');
const { requireAdmin } = require('../middleware/admin');
const { asyncHandler } = require('../utils/asyncHandler');
const { buildAnalytics } = require('../services/adminAnalytics.service');

const router = express.Router();
router.use(requireAdmin);

/* GET /api/v1/admin/analytics?days=30 — live decision-support analytics + advice */
router.get(
  '/analytics',
  asyncHandler(async (req, res) => {
    const days = Math.min(180, Math.max(1, parseInt(req.query.days || '30', 10) || 30));
    const payload = await buildAnalytics({ days, now: new Date() });
    res.setHeader('Cache-Control', 'no-store');
    res.json(payload);
  })
);

module.exports = router;
