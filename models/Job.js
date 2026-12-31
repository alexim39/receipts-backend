const mongoose = require('mongoose');

/**
 * Durable background job (Mongo-backed outbox/queue). Side-effects that do not need to finish
 * inside the HTTP request (owner notification emails, etc.) are enqueued here and retried with
 * exponential backoff by the job worker.
 */
const jobSchema = new mongoose.Schema(
  {
    type: { type: String, required: true, index: true },
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['pending', 'processing', 'done', 'failed'], default: 'pending' },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 5 },
    nextRunAt: { type: Date, default: Date.now },
    lockedAt: { type: Date, default: null },
    lastError: { type: String, default: '' },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

jobSchema.index({ status: 1, nextRunAt: 1 });
jobSchema.index({ status: 1, lockedAt: 1 });

module.exports = mongoose.model('Job', jobSchema);
