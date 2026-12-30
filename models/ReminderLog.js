const mongoose = require('mongoose');

/**
 * Idempotency + audit log for automated payment reminders.
 * `dedupeKey` guarantees at most one automated reminder per invoice, kind and channel
 * even if the daily job runs twice (restarts, overlapping schedules).
 */
const reminderLogSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessProfile', required: true, index: true },
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', required: true, index: true },
    kind: { type: String, enum: ['due', 'overdue'], required: true },
    channel: { type: String, enum: ['email', 'sms'], required: true },
    status: { type: String, enum: ['pending', 'sent', 'failed'], default: 'pending' },
    provider: { type: String, default: '' },
    messageId: { type: String, default: '' },
    error: { type: String, default: '' },
    dedupeKey: { type: String, required: true, unique: true },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

reminderLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 });

module.exports = mongoose.model('ReminderLog', reminderLogSchema);
