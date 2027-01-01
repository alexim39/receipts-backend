const mongoose = require('mongoose');

/**
 * A business's connected payout account for online invoice payments.
 * Funds settle directly to the merchant's bank account through a Paystack subaccount;
 * Receipts.online only keeps its platform fee per transaction (see services/onlinePayment.service.js).
 * Never exposed on public endpoints.
 */
const paymentAccountSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessProfile', required: true, unique: true },
    provider: { type: String, enum: ['paystack'], default: 'paystack' },
    status: { type: String, enum: ['active', 'disabled'], default: 'active' },
    subaccountCode: { type: String, default: '' },
    businessName: { type: String, trim: true, default: '', maxlength: 160 },
    bankName: { type: String, trim: true, default: '', maxlength: 120 },
    bankCode: { type: String, trim: true, default: '', maxlength: 20 },
    accountNumber: { type: String, trim: true, default: '', maxlength: 20 },
    accountName: { type: String, trim: true, default: '', maxlength: 160 },
    /** Plan online fee (basis points) last pushed to the Paystack subaccount — used to flag fee drift. */
    feeBpsAtSync: { type: Number, default: null },
    connectedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

module.exports = mongoose.model('PaymentAccount', paymentAccountSchema);
