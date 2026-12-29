const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true, trim: true, maxlength: 120 },
    phone: { type: String, required: true, unique: true, trim: true },
    phoneVerified: { type: Boolean, default: false },
    email: { type: String, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    plan: { type: String, enum: ['free', 'pro'], default: 'free' },
    planRenewsAt: { type: Date, default: null },
    otpHash: { type: String },
    otpExpiresAt: { type: Date },
    otpAttempts: { type: Number, default: 0 },
    otpLastSentAt: { type: Date },
    otpPurpose: { type: String, enum: ['verify', 'login', 'reset', 'change-phone'] },
    otpNewPhone: { type: String },
    resetTokenHash: { type: String },
    resetTokenExpiresAt: { type: Date },
    onboardingCompleted: { type: Boolean, default: false },
    largeTextMode: { type: Boolean, default: false },
  },
  { timestamps: true }
);

userSchema.index({ email: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('User', userSchema);
