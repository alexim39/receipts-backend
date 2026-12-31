const mongoose = require('mongoose');
const { PLAN_IDS } = require('../utils/constants');

/**
 * First-touch signup attribution captured from `?ref=` / UTM params / external referrer.
 * Written once on registration (see utils/acquisition.js) and read by the admin console.
 * `ref` is either a receipt public slug (kind 'receipt') or a campaign/partner code (kind 'campaign').
 */
const acquisitionSchema = new mongoose.Schema(
  {
    ref: { type: String, default: '', maxlength: 64 },
    kind: { type: String, enum: ['receipt', 'campaign', 'none'], default: 'none' },
    referrerUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    referrerBusinessId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessProfile', default: null },
    referrerBusinessName: { type: String, default: '', maxlength: 160 },
    /** Receipt link slug that brought the signup (kept even if the link is later revoked/regenerated). */
    referrerSlug: { type: String, default: '', maxlength: 64 },
    utmSource: { type: String, default: '', maxlength: 80 },
    utmMedium: { type: String, default: '', maxlength: 80 },
    utmCampaign: { type: String, default: '', maxlength: 80 },
    landingPath: { type: String, default: '', maxlength: 200 },
    externalReferrer: { type: String, default: '', maxlength: 200 },
    capturedAt: { type: Date, default: null },
  },
  { _id: false }
);

const userSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true, trim: true, maxlength: 120 },
    phone: { type: String, required: true, unique: true, trim: true },
    phoneVerified: { type: Boolean, default: false },
    email: { type: String, lowercase: true, trim: true },
    /** True only after the user confirms a 6-digit code sent to this email (needed to auto-link email receipts). */
    emailVerified: { type: Boolean, default: false },
    emailVerifiedAt: { type: Date, default: null },
    passwordHash: { type: String, required: true },
    /** 'user' sees the app; 'admin' can use the /api/v1/admin endpoints and the /admin app. */
    role: { type: String, enum: ['user', 'admin'], default: 'user' },
    /**
     * Account type: 'owner' is a normal business account; 'staff' is a receptionist login created
     * by a Business-plan owner (no own business, plan or trial — inherits the owner's entitlements).
     */
    accountType: { type: String, enum: ['owner', 'staff'], default: 'owner', index: true },
    /** Staff accounts only: the business they work for, their role, assigned location ids and status. */
    staffBusinessId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessProfile', default: null, index: true },
    staffRole: { type: String, enum: ['receptionist', null], default: null },
    staffLocationIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    staffStatus: { type: String, enum: ['active', 'disabled'], default: 'active' },
    /** Staff accounts: force a password change on first login / after an owner-issued reset. */
    mustChangePassword: { type: Boolean, default: false },
    lastLoginAt: { type: Date, default: null },
    plan: { type: String, enum: PLAN_IDS, default: 'free' },
    planPeriod: { type: String, enum: ['monthly', 'annual'], default: 'monthly' },
    planRenewsAt: { type: Date, default: null },
    /** 14-day Pro trial (starts on first finalized invoice or manual opt-in; one per phone). */
    trialStartedAt: { type: Date, default: null },
    trialEndsAt: { type: Date, default: null },
    trialUsedAt: { type: Boolean, default: false },
    otpHash: { type: String },
    otpExpiresAt: { type: Date },
    otpAttempts: { type: Number, default: 0 },
    otpLastSentAt: { type: Date },
    otpPurpose: { type: String, enum: ['verify', 'login', 'reset', 'change-phone', 'verify-email'] },
    otpNewPhone: { type: String },
    /** Daily OTP send cap keyed by WAT date (YYYY-MM-DD). */
    otpDailyDate: { type: String, default: '' },
    otpDailyCount: { type: Number, default: 0 },
    resetTokenHash: { type: String },
    resetTokenExpiresAt: { type: Date },
    onboardingCompleted: { type: Boolean, default: false },
    largeTextMode: { type: Boolean, default: false },
    /** Automated reminder SMS fair-use counter keyed by WAT month (YYYY-MM). */
    reminderSmsMonth: { type: String, default: '' },
    reminderSmsUsed: { type: Number, default: 0 },
    /** Where this account came from (receipt-link referral, campaign ?ref=, UTM, external referrer). */
    acquisition: { type: acquisitionSchema, default: undefined },
    /** Short-lived per-user mutex so invoice finalize (quota check + create) is serialized per account. */
    finalizeLockAt: { type: Date, default: null },
    finalizeLockId: { type: String, default: '' },
    /** Soft-delete marker: set when the owner deletes their account (row anonymized + retained for audit/records). */
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

userSchema.index({ 'acquisition.referrerUserId': 1 });
userSchema.index({ 'acquisition.kind': 1 });
userSchema.index({ email: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('User', userSchema);
