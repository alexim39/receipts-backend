const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const User = require('../models/User');
const Invoice = require('../models/Invoice');
const BusinessProfile = require('../models/BusinessProfile');
const { resolveAcquisition } = require('../utils/acquisition');
const { validate } = require('../middleware/validate');
const { requireAuth } = require('../middleware/auth');
const { loginLimiter, otpLimiter } = require('../middleware/rateLimit');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { normalizePhone, maskPhone } = require('../utils/phone');
const { safeUser } = require('../utils/user');
const { isStaff, loadActorContext } = require('../services/team.service');
const { issueOtp, verifyOtp } = require('../utils/otp');
const {
  sha256,
  issueSession,
  rotateRefresh,
  revokeRefresh,
  revokeAllForUser,
} = require('../utils/tokens');
const { isProd } = require('../utils/constants');
const { expireIfNeeded, startTrialIfEligible } = require('../services/plan.service');
const { promoteIfConfigured } = require('../utils/admin');
const { logAudit } = require('../utils/audit');
const platformConfig = require('../services/platformConfig.service');

const channelField = z.enum(['sms', 'email']).optional();

function maskEmail(email) {
  const [local, domain] = String(email || '').split('@');
  if (!local || !domain) return '';
  return `${local.slice(0, 2)}***@${domain}`;
}

function channelHint(otp) {
  if (otp.channel === 'email') return { channel: 'email' };
  return { channel: 'sms' };
}

const router = express.Router();

// Constant-cost dummy hash so a missing account takes as long as a wrong password (no timing enumeration).
let dummyPasswordHash = null;
function getDummyPasswordHash() {
  if (!dummyPasswordHash) dummyPasswordHash = bcrypt.hashSync('receipts-online-timing-equalizer', 12);
  return dummyPasswordHash;
}

const phoneField = z
  .string({ required_error: 'Enter your phone number', invalid_type_error: 'Enter your phone number' })
  .trim()
  .min(7, 'Enter your phone number like 08031234567')
  .max(25, 'Enter your phone number like 08031234567')
  .transform((value, ctx) => {
    const normalized = normalizePhone(value);
    if (!normalized) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter a valid phone number like 08031234567' });
      return z.NEVER;
    }
    return normalized;
  });

const codeField = z
  .string({ required_error: 'Enter the 6-digit code' })
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit code');

const passwordField = z
  .string({ required_error: 'Enter a password' })
  .min(8, 'Password must be at least 8 characters')
  .max(100, 'Password is too long');

const optionalEmailField = z.preprocess(
  (value) => {
    if (value === undefined || value === null) return undefined;
    const s = String(value).trim().toLowerCase();
    return s === '' ? undefined : s;
  },
  z.string().email('Enter a valid email address').max(120).optional()
);

const identifierField = z
  .string({ required_error: 'Enter your phone number or email' })
  .trim()
  .min(3, 'Enter your phone number or email')
  .max(120, 'Enter your phone number or email');

const registerSchema = z.object({
  fullName: z.string().trim().min(2, 'Enter your full name').max(120, 'Name is too long'),
  phone: phoneField,
  password: passwordField,
  email: optionalEmailField,
  // Optional referral / campaign metadata (?ref=, utm_*, landing page, external referrer).
  // Deliberately loose: attribution is sanitised by utils/acquisition.js and must never block signup.
  attribution: z.unknown().optional(),
});

const verifyOtpSchema = z.object({ phone: phoneField, code: codeField });
const resendOtpSchema = z.object({
  phone: phoneField,
  purpose: z.enum(['verify', 'login']).default('verify'),
  channel: channelField,
});
const loginSchema = z.object({ identifier: identifierField, password: z.string().min(1, 'Enter your password') });
const otpRequestSchema = z.object({ phone: phoneField, channel: channelField });
const forgotSchema = z.object({ identifier: identifierField, channel: channelField });
const verifyResetSchema = z.object({ identifier: identifierField, code: codeField });
const resetSchema = z.object({ resetToken: z.string().min(10, 'Invalid reset link'), password: passwordField });
const refreshSchema = z.object({ refreshToken: z.string().min(10) });
const logoutSchema = z.object({ refreshToken: z.string().optional() });

function devOtpField(devOtp) {
  return !isProd() && devOtp ? { devOtp } : {};
}

async function findByIdentifier(identifier) {
  const raw = String(identifier || '').trim();
  if (raw.includes('@')) {
    return User.findOne({ email: raw.toLowerCase(), deletedAt: null });
  }
  const phone = normalizePhone(raw) || raw;
  return User.findOne({ phone, deletedAt: null });
}

/* POST /api/v1/auth/register */
router.post(
  '/register',
  otpLimiter,
  validate({ body: registerSchema }),
  asyncHandler(async (req, res) => {
    if (!platformConfig.getFeatureFlag('signupEnabled')) {
      throw new AppError(403, 'SIGNUP_DISABLED', 'New sign-ups are temporarily paused. Please try again later.');
    }
    const { fullName, phone, password, email, attribution } = req.body;

    let user = await User.findOne({ phone, deletedAt: null });
    if (user && (user.phoneVerified || user.accountType === 'staff')) {
      throw new AppError(409, 'PHONE_TAKEN', 'This phone number is already registered. Try logging in instead.');
    }
    if (email) {
      const emailOwner = await User.findOne({ email, deletedAt: null });
      if (emailOwner && (!user || String(emailOwner._id) !== String(user._id))) {
        throw new AppError(409, 'EMAIL_TAKEN', 'That email is already used by another account.', {
          fields: { email: 'That email is already used by another account' },
        });
      }
    }

    const acquisition = await resolveAcquisition(attribution, { Invoice, BusinessProfile });
    const passwordHash = await bcrypt.hash(password, 12);
    if (user) {
      user.fullName = fullName;
      user.passwordHash = passwordHash;
      if ((user.email || '') !== (email || '')) {
        user.email = email || undefined;
        // A changed email must be verified again before email-matched receipts appear.
        user.emailVerified = false;
        user.emailVerifiedAt = null;
      }
      user.phoneVerified = false;
      // First touch wins: keep attribution from an earlier registration attempt if present.
      if (acquisition && !user.acquisition?.capturedAt) user.acquisition = acquisition;
    } else {
      user = new User({
        fullName,
        phone,
        passwordHash,
        email: email || undefined,
        ...(acquisition ? { acquisition } : {}),
      });
    }

    let otp;
    try {
      otp = await issueOtp(user, 'verify');
    } catch (err) {
      if (err && err.code === 11000) {
        throw new AppError(409, 'PHONE_TAKEN', 'This phone number is already registered. Try logging in instead.');
      }
      throw err;
    }

    res.status(201).json({
      requiresOtp: true,
      phone: user.phone,
      ...channelHint(otp),
      ...(otp.channel === 'email' ? { emailHint: maskEmail(user.email) } : {}),
      ...devOtpField(otp.devOtp),
    });
    await logAudit({
      actor: user,
      action: 'auth.register',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      meta: { channel: otp.channel || 'sms', hasEmail: !!email },
    });
  })
);

/* POST /api/v1/auth/verify-otp */
router.post(
  '/verify-otp',
  loginLimiter,
  validate({ body: verifyOtpSchema }),
  asyncHandler(async (req, res) => {
    const { phone, code } = req.body;
    const user = await User.findOne({ phone });
    if (!user) throw new AppError(400, 'OTP_INVALID', 'That code is not valid. Please request a new code.');

    await verifyOtp(user, code, 'verify');
    user.phoneVerified = true;
    user.lastLoginAt = new Date();
    await user.save();
    await promoteIfConfigured(user);
    // Every new account gets the one-time Pro trial from sign-up (first successful
    // verification) — all app features are unlocked immediately, no invoice required.
    await startTrialIfEligible(user);

    const tokens = await issueSession(user);
    res.json({ user: safeUser(user), ...tokens });
    await logAudit({
      actor: user,
      action: 'auth.login',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      meta: { method: 'verify_otp' },
    });
  })
);

/* POST /api/v1/auth/resend-otp */
router.post(
  '/resend-otp',
  otpLimiter,
  validate({ body: resendOtpSchema }),
  asyncHandler(async (req, res) => {
    const { phone, purpose } = req.body;
    const user = await User.findOne({ phone });
    if (!user) {
      throw new AppError(404, 'PHONE_NOT_REGISTERED', 'No account uses this phone number yet. Please create one.');
    }
    if (isStaff(user)) {
      throw new AppError(403, 'STAFF_EMAIL_LOGIN_ONLY', 'Staff accounts sign in with their email address and password.');
    }
    const otp = await issueOtp(user, purpose, { channel: req.body.channel });
    res.json({
      sent: true,
      phone: user.phone,
      ...channelHint(otp),
      ...(otp.channel === 'email' ? { emailHint: maskEmail(user.email) } : {}),
      ...devOtpField(otp.devOtp),
    });
  })
);

/* POST /api/v1/auth/login */
router.post(
  '/login',
  loginLimiter,
  validate({ body: loginSchema }),
  asyncHandler(async (req, res) => {
    const { identifier, password } = req.body;
    const user = await findByIdentifier(identifier);
    const ok = await bcrypt.compare(password, user ? user.passwordHash : getDummyPasswordHash());
    if (!user || !ok) {
      await logAudit({
        actorType: 'public',
        actorName: String(identifier || '').slice(0, 80),
        action: 'auth.login_failed',
        entityType: 'User',
        meta: { reason: 'invalid_credentials' },
      });
      throw new AppError(401, 'INVALID_CREDENTIALS', 'That phone/email or password is not correct.');
    }
    if (user.accountStatus === 'suspended') {
      await logAudit({
        actor: user,
        action: 'auth.login_blocked',
        entityType: 'User',
        entityId: user._id,
        ownerUserId: user._id,
        meta: { reason: 'account_suspended' },
      });
      throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended. Contact support for help.');
    }

    if (isStaff(user)) {
      // Staff sign in with the email address + password set by the business owner. They inherit the
      // owner's Business plan (or active 14-day trial) and never verify a phone via OTP.
      if (!String(identifier || '').includes('@')) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Staff accounts sign in with their email address and password.');
      }
      if (user.staffStatus === 'disabled') {
        throw new AppError(403, 'STAFF_DISABLED', 'This staff account has been disabled by the business owner.');
      }
      const ctx = await loadActorContext(user);
      if (!ctx || !ctx.active) {
        throw new AppError(
          403,
          'TEAM_INACTIVE',
          "Your business's team access isn't active right now. Ask the business owner to renew the Business plan."
        );
      }
      user.lastLoginAt = new Date();
      await user.save();
      const tokens = await issueSession(user);
      res.json({ user: safeUser(user, { ownerUser: ctx.ownerUser, business: ctx.business }), ...tokens });
      await logAudit({
        actor: user,
        action: 'auth.login',
        entityType: 'User',
        entityId: user._id,
        ownerUserId: ctx.ownerUser ? ctx.ownerUser._id : user._id,
        businessId: ctx.business ? ctx.business._id : null,
        meta: { method: 'password', accountType: 'staff' },
      });
      return;
    }

    if (!user.phoneVerified) {
      let devOtp;
      try {
        const otp = await issueOtp(user, 'verify');
        devOtp = otp.devOtp;
      } catch (err) {
        if (!(err instanceof AppError && err.code === 'OTP_COOLDOWN')) throw err;
      }
      throw new AppError(403, 'PHONE_NOT_VERIFIED', 'Verify your phone number to continue. We sent a new code.', {
        meta: { phone: user.phone, ...devOtpField(devOtp) },
      });
    }

    await expireIfNeeded(user);
    await promoteIfConfigured(user);
    user.lastLoginAt = new Date();
    await user.save();
    const tokens = await issueSession(user);
    res.json({ user: safeUser(user), ...tokens });
    await logAudit({
      actor: user,
      action: 'auth.login',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      meta: { method: 'password' },
    });
  })
);

/* POST /api/v1/auth/otp/request */
router.post(
  '/otp/request',
  otpLimiter,
  validate({ body: otpRequestSchema }),
  asyncHandler(async (req, res) => {
    const { phone } = req.body;
    const user = await User.findOne({ phone });
    if (!user) {
      throw new AppError(404, 'PHONE_NOT_REGISTERED', 'No account uses this phone number yet. Please create one.');
    }
    if (isStaff(user)) {
      throw new AppError(403, 'STAFF_EMAIL_LOGIN_ONLY', 'Staff accounts sign in with their email address and password.');
    }
    const otp = await issueOtp(user, 'login', { channel: req.body.channel });
    res.json({
      sent: true,
      phoneHint: maskPhone(user.phone),
      ...channelHint(otp),
      ...(otp.channel === 'email' ? { emailHint: maskEmail(user.email) } : {}),
      ...devOtpField(otp.devOtp),
    });
  })
);

/* POST /api/v1/auth/otp/login */
router.post(
  '/otp/login',
  loginLimiter,
  validate({ body: verifyOtpSchema }),
  asyncHandler(async (req, res) => {
    const { phone, code } = req.body;
    const user = await User.findOne({ phone });
    if (!user) throw new AppError(400, 'OTP_INVALID', 'That code is not valid. Please request a new code.');
    if (user.accountStatus === 'suspended') {
      throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended. Contact support for help.');
    }
    if (isStaff(user)) {
      throw new AppError(403, 'STAFF_EMAIL_LOGIN_ONLY', 'Staff accounts sign in with their email address and password.');
    }

    await verifyOtp(user, code, 'login');
    user.phoneVerified = true;
    user.lastLoginAt = new Date();
    await user.save();
    await expireIfNeeded(user);
    await promoteIfConfigured(user);
    // Accounts that verify for the first time via OTP login also start their sign-up trial.
    await startTrialIfEligible(user);

    const tokens = await issueSession(user);
    res.json({ user: safeUser(user), ...tokens });
    await logAudit({
      actor: user,
      action: 'auth.login',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      meta: { method: 'otp' },
    });
  })
);

/* POST /api/v1/auth/forgot-password */
router.post(
  '/forgot-password',
  otpLimiter,
  validate({ body: forgotSchema }),
  asyncHandler(async (req, res) => {
    const user = await findByIdentifier(req.body.identifier);
    if (!user) {
      throw new AppError(404, 'ACCOUNT_NOT_FOUND', "We couldn't find an account with that phone number or email.");
    }
    // Auto-generated staff emails are login identifiers only (not real inboxes): the owner resets
    // their password from Team & locations instead of sending an email reset code.
    const usedEmailIdentifier = String(req.body.identifier || '').includes('@') || req.body.channel === 'email';
    if (user.accountType === 'staff' && user.emailAutoGenerated && usedEmailIdentifier) {
      throw new AppError(
        422,
        'STAFF_EMAIL_AUTO',
        'This is an auto-generated staff login email. Ask your business owner to reset your password in Team & locations.'
      );
    }
    // If they entered an email address, send the code by email by default; otherwise SMS.
    const defaultChannel = String(req.body.identifier || '').includes('@') && user.email ? 'email' : 'sms';
    const otp = await issueOtp(user, 'reset', { channel: req.body.channel || defaultChannel });
    res.json({
      sent: true,
      phoneHint: maskPhone(user.phone),
      ...channelHint(otp),
      ...(otp.channel === 'email' ? { emailHint: maskEmail(user.email) } : {}),
      ...devOtpField(otp.devOtp),
    });
  })
);

/* POST /api/v1/auth/verify-reset-otp */
router.post(
  '/verify-reset-otp',
  loginLimiter,
  validate({ body: verifyResetSchema }),
  asyncHandler(async (req, res) => {
    const user = await findByIdentifier(req.body.identifier);
    if (!user) throw new AppError(400, 'OTP_INVALID', 'That code is not valid. Please request a new code.');

    await verifyOtp(user, req.body.code, 'reset');
    const resetToken = crypto.randomBytes(32).toString('hex');
    user.resetTokenHash = sha256(resetToken);
    user.resetTokenExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
    await user.save();

    res.json({ resetToken });
  })
);

/* POST /api/v1/auth/reset-password */
router.post(
  '/reset-password',
  validate({ body: resetSchema }),
  asyncHandler(async (req, res) => {
    const { resetToken, password } = req.body;
    const user = await User.findOne({
      resetTokenHash: sha256(resetToken),
      resetTokenExpiresAt: { $gt: new Date() },
    });
    if (!user) {
      throw new AppError(400, 'INVALID_RESET_TOKEN', 'This reset request has expired. Please request a new code.');
    }
    user.passwordHash = await bcrypt.hash(password, 12);
    user.resetTokenHash = undefined;
    user.resetTokenExpiresAt = undefined;
    // A staff member who chose a new password via reset has completed the first-login step.
    user.mustChangePassword = false;
    await user.save();
    await revokeAllForUser(user._id);
    await logAudit({
      actor: user,
      action: 'auth.password_reset',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      meta: { method: 'reset_otp' },
    });

    res.json({ reset: true });
  })
);

/* POST /api/v1/auth/refresh */
router.post(
  '/refresh',
  validate({ body: refreshSchema }),
  asyncHandler(async (req, res) => {
    const { accessToken, refreshToken } = await rotateRefresh(req.body.refreshToken);
    res.json({ accessToken, refreshToken });
  })
);

/* POST /api/v1/auth/logout */
router.post(
  '/logout',
  validate({ body: logoutSchema }),
  asyncHandler(async (req, res) => {
    await revokeRefresh(req.body.refreshToken);
    res.json({ loggedOut: true });
  })
);

/* GET /api/v1/auth/me */
router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const ctx = req.teamContext;
    res.json({
      user: safeUser(req.user, ctx ? { ownerUser: ctx.ownerUser, business: ctx.business } : {}),
    });
  })
);

module.exports = router;
