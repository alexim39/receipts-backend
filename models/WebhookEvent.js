const mongoose = require('mongoose');

/**
 * Webhook inbox (idempotency + reliability).
 * - eventId is unique: a provider event is processed at most once while `processed`.
 * - A failed processing attempt is kept with status `failed` + lastError + payload so the hourly
 *   reconcile job can retry it; events are only marked `processed` after the handler succeeds.
 */
const webhookEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true },
    provider: { type: String, default: 'paystack' },
    type: { type: String, default: '' },
    status: { type: String, enum: ['received', 'processing', 'processed', 'failed'], default: 'received' },
    attempts: { type: Number, default: 0 },
    lockedAt: { type: Date, default: null },
    lastError: { type: String, default: '' },
    payload: { type: mongoose.Schema.Types.Mixed, default: null },
    processedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

webhookEventSchema.index({ status: 1, createdAt: 1 });
webhookEventSchema.index({ type: 1, createdAt: -1 });

module.exports = mongoose.model('WebhookEvent', webhookEventSchema);
