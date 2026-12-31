const mongoose = require('mongoose');

/**
 * Append-only audit trail for every money / ownership action (payments, reversals, online credits,
 * refunds, payout accounts, plan changes, invoice finalize/delete/restore). Evidence for disputes:
 * who did it, when, how much, and the before/after balances.
 */
const auditLogSchema = new mongoose.Schema(
  {
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    actorType: { type: String, enum: ['user', 'admin', 'system', 'public'], default: 'user' },
    actorName: { type: String, default: '' },
    actorPhone: { type: String, default: '' },
    action: { type: String, required: true, index: true },
    entityType: { type: String, default: 'Invoice' },
    entityId: { type: String, default: '' },
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', default: null },
    invoiceNumber: { type: String, default: '' },
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessProfile', default: null },
    ownerUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    amountMinor: { type: Number, default: null },
    currencyCode: { type: String, default: 'NGN' },
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },
    requestId: { type: String, default: '' },
    ip: { type: String, default: '' },
  },
  { timestamps: true }
);

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ ownerUserId: 1, createdAt: -1 });
auditLogSchema.index({ invoiceId: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });

module.exports = mongoose.model('AuditLog', auditLogSchema);
