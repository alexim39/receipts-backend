const mongoose = require('mongoose');

/**
 * Idempotency-Key store (24h TTL): one record per (scope, key) capturing the request fingerprint
 * and the completed response so a retried/double-tapped request replays the first result instead
 * of charging or creating twice.
 */
const idempotencyKeySchema = new mongoose.Schema({
  key: { type: String, required: true },
  /** "user:<id>" for authenticated callers, "anon:<ip>" for public endpoints. */
  scope: { type: String, required: true },
  method: { type: String, default: '' },
  path: { type: String, default: '' },
  requestHash: { type: String, required: true },
  status: { type: String, enum: ['processing', 'completed'], default: 'processing' },
  statusCode: { type: Number, default: null },
  responseBody: { type: mongoose.Schema.Types.Mixed, default: null },
  createdAt: { type: Date, default: Date.now },
  completedAt: { type: Date, default: null },
});

idempotencyKeySchema.index({ scope: 1, key: 1 }, { unique: true });
const ttlSeconds = (() => {
  const hours = Number(process.env.IDEMPOTENCY_TTL_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3600;
})();
idempotencyKeySchema.index({ createdAt: 1 }, { expireAfterSeconds: ttlSeconds });

module.exports = mongoose.model('IdempotencyKey', idempotencyKeySchema);
