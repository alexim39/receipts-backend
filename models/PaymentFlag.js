const mongoose = require('mongoose');

/**
 * A provider payment that needs a human decision (overpayment after the invoice was already paid,
 * payment metadata that doesn't match the invoice, or a payment that failed validation).
 * One flag per Paystack reference; resolved by an admin from the admin console (audited).
 */
const paymentFlagSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['overpayment', 'invoice_mismatch', 'invalid_payment'], required: true },
    provider: { type: String, default: 'paystack' },
    /** Paystack transaction reference — unique so retries/webhooks never duplicate a flag. */
    reference: { type: String, required: true, unique: true },
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', default: null },
    invoiceNumber: { type: String, default: '' },
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessProfile', default: null },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    customerName: { type: String, default: '' },
    amountMinor: { type: Number, default: 0 },
    currency: { type: String, default: 'NGN' },
    details: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['open', 'resolved'], default: 'open', index: true },
    resolution: { type: String, enum: ['', 'refunded', 'ignored'], default: '' },
    note: { type: String, default: '', maxlength: 300 },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    resolvedByName: { type: String, default: '' },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

paymentFlagSchema.index({ createdAt: -1 });

module.exports = mongoose.model('PaymentFlag', paymentFlagSchema);
