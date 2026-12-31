const mongoose = require('mongoose');

/**
 * A plan purchase/change checkout (new subscription, upgrade, monthly→annual or extension).
 * Created at checkout with a frozen quote snapshot so the amount charged, credit applied and
 * resulting renewal date can never drift if prices/plans change while the user is on Paystack.
 *
 * Status flow: pending -> processing -> applied (or failed when Paystack initialization fails).
 * Exactly one worker can move pending -> processing, which makes verify + webhook idempotent.
 */
const planOrderSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    /** new = free/trial → paid; upgrade = higher tier (credit applied); period_upgrade = monthly→annual; extend = same tier+period renewal */
    changeType: { type: String, enum: ['new', 'upgrade', 'period_upgrade', 'extend'], required: true },
    fromTier: { type: String, enum: ['free', 'starter', 'pro', 'business'], default: 'free' },
    fromPeriod: { type: String, enum: ['monthly', 'annual'], default: 'monthly' },
    fromRenewsAt: { type: Date, default: null },
    toTier: { type: String, enum: ['starter', 'pro', 'business'], required: true },
    toPeriod: { type: String, enum: ['monthly', 'annual'], required: true },
    /** Full price of the target tier/period at checkout. */
    listPriceMinor: { type: Number, required: true },
    /** Unused-time value credited from the current paid plan. */
    creditMinor: { type: Number, default: 0 },
    /** What Paystack charges today (listPriceMinor − creditMinor, never below 0). */
    amountDueMinor: { type: Number, required: true, min: 0 },
    periodDays: { type: Number, required: true },
    /** When true, the paid plan starts after the still-active free trial instead of now. */
    preserveTrial: { type: Boolean, default: false },
    trialEndsAt: { type: Date, default: null },
    currency: { type: String, default: 'NGN' },
    status: { type: String, enum: ['pending', 'processing', 'applied', 'failed'], default: 'pending', index: true },
    providerReference: { type: String, default: '' },
    processingAt: { type: Date, default: null },
    appliedAt: { type: Date, default: null },
    newRenewsAt: { type: Date, default: null },
  },
  { timestamps: true }
);

planOrderSchema.index({ userId: 1, status: 1 });

module.exports = mongoose.model('PlanOrder', planOrderSchema);
