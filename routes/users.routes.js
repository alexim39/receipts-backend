const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const User = require('../models/User');
const BusinessProfile = require('../models/BusinessProfile');
const Invoice = require('../models/Invoice');
const Counter = require('../models/Counter');
const RefreshToken = require('../models/RefreshToken');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/AppError');
const { safeUserFor } = require('../utils/user');
const { isStaff } = require('../services/team.service');
const { removeBusinessImages } = require('../utils/storage');
const { normalizePhone, maskPhone } = require('../utils/phone');
const { issueOtp, verifyOtp } = require('../utils/otp');
const { issueSession, revokeAllForUser } = require('../utils/tokens');
const { isProd, clientUrl } = require('../utils/constants');
const { logAudit } = require('../utils/audit');
const { buyerReceiptsForExport } = require('../services/buyer.service');

const router = express.Router();

function maskEmail(email) {
  const [local, domain] = String(email || '').split('@');
  if (!local || !domain) return '';
  return `${local.slice(0, 2)}***@${domain}`;
}

const optionalEmailField = z.preprocess(
  (value) => {
    if (value === undefined) return undefined;
    if (value === null) return '';
    return String(value).trim().toLowerCase();
  },
  z.union([z.literal(''), z.string().email('Enter a valid email address').max(120)]).optional()
);

const patchMeSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Enter your full name').max(120).optional(),
    email: optionalEmailField,
    largeTextMode: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'Nothing to update' });

const passwordSchema = z.object({
  currentPassword: z.string().min(1, 'Enter your current password'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters').max(100),
});

const changePhoneRequestSchema = z.object({
  newPhone: z
    .string()
    .trim()
    .min(7, 'Enter your new phone number like 08031234567')
    .max(25)
    .transform((value, ctx) => {
      const normalized = normalizePhone(value);
      if (!normalized) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter a valid phone number like 08031234567' });
        return z.NEVER;
      }
      return normalized;
    }),
});
const changePhoneVerifySchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') });
const emailVerifyCodeSchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') });
const deleteSchema = z.object({ password: z.string().min(1, 'Enter your password to confirm') });

/* PATCH /api/v1/users/me */
router.patch(
  '/me',
  validate({ body: patchMeSchema }),
  asyncHandler(async (req, res) => {
    const user = req.user;
    const { fullName, email, largeTextMode } = req.body;
    const before = { fullName: user.fullName || '', email: user.email || '', largeTextMode: !!user.largeTextMode };
    if (isStaff(user) && email !== undefined) {
      throw new AppError(403, 'STAFF_FORBIDDEN', 'Only the business owner can change the account email. Your login email is managed by your employer.');
    }
    if (fullName !== undefined) user.fullName = fullName;
    if (largeTextMode !== undefined) user.largeTextMode = !!largeTextMode;
    if (email !== undefined) {
      const nextEmail = email === '' ? undefined : email;
      if (nextEmail) {
        const owner = await User.findOne({ email: nextEmail, _id: { $ne: user._id } });
        if (owner) {
          throw new AppError(409, 'EMAIL_TAKEN', 'That email is already used by another account.', {
            fields: { email: 'That email is already used by another account' },
          });
        }
      }
      const previousEmail = user.email || '';
      if ((nextEmail || '') !== previousEmail) {
        user.email = nextEmail;
        // A new/changed email must be verified again before email-matched receipts appear in My receipts.
        user.emailVerified = false;
        user.emailVerifiedAt = null;
        if (user.otpPurpose === 'verify-email') {
          user.otpHash = undefined;
          user.otpExpiresAt = undefined;
          user.otpAttempts = 0;
          user.otpPurpose = undefined;
        }
      }
    }
    try {
      await user.save();
    } catch (err) {
      if (err && err.code === 11000) {
        throw new AppError(409, 'EMAIL_TAKEN', 'That email is already used by another account.', {
          fields: { email: 'That email is already used by another account' },
        });
      }
      throw err;
    }
    await logAudit({
      actor: user,
      action: 'account.update',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      before,
      after: { fullName: user.fullName || '', email: user.email || '', largeTextMode: !!user.largeTextMode },
      meta: {
        emailChanged: (before.email || '') !== (user.email || ''),
        fullNameChanged: before.fullName !== (user.fullName || ''),
      },
    });
    res.json({ user: await safeUserFor(user) });
  })
);

/* POST /api/v1/users/me/email/verify/request — send a 6-digit code to the account email */
router.post(
  '/me/email/verify/request',
  asyncHandler(async (req, res) => {
    const user = req.user;
    if (isStaff(user)) {
      throw new AppError(403, 'STAFF_FORBIDDEN', 'Staff accounts do not need email verification.');
    }
    if (!user.email) {
      throw new AppError(422, 'EMAIL_REQUIRED', 'Add an email address first, then verify it.', {
        fields: { email: 'Add an email address first, then verify it' },
      });
    }
    if (user.emailVerified) {
      return res.json({ sent: false, alreadyVerified: true, emailHint: maskEmail(user.email) });
    }
    let otp;
    try {
      otp = await issueOtp(user, 'verify-email', { channel: 'email' });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(502, 'EMAIL_SEND_FAILED', "We couldn't send the verification email right now. Please try again in a moment.");
    }
    res.json({
      sent: true,
      channel: 'email',
      emailHint: maskEmail(user.email),
      ...(!isProd() && otp.devOtp ? { devOtp: otp.devOtp } : {}),
    });
  })
);

/* POST /api/v1/users/me/email/verify { code } — confirm ownership of the email address */
router.post(
  '/me/email/verify',
  validate({ body: emailVerifyCodeSchema }),
  asyncHandler(async (req, res) => {
    const user = req.user;
    if (isStaff(user)) {
      throw new AppError(403, 'STAFF_FORBIDDEN', 'Staff accounts do not need email verification.');
    }
    if (!user.email) {
      throw new AppError(422, 'EMAIL_REQUIRED', 'Add an email address first, then verify it.', {
        fields: { email: 'Add an email address first, then verify it' },
      });
    }
    if (user.emailVerified) return res.json({ user: await safeUserFor(user) });
    await verifyOtp(user, req.body.code, 'verify-email');
    user.emailVerified = true;
    user.emailVerifiedAt = new Date();
    await user.save();
    await logAudit({
      actor: user,
      action: 'account.email_verified',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      before: { emailVerified: false },
      after: { emailVerified: true },
    });
    res.json({ user: await safeUserFor(user) });
  })
);

/* POST /api/v1/users/me/password */
router.post(
  '/me/password',
  validate({ body: passwordSchema }),
  asyncHandler(async (req, res) => {
    const user = req.user;
    const { currentPassword, newPassword } = req.body;
    const ok = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!ok) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Your current password is not correct.', {
        fields: { currentPassword: 'Your current password is not correct' },
      });
    }
    user.passwordHash = await bcrypt.hash(newPassword, 12);
    // Completing a forced first-login / owner-issued reset clears the temporary-password flag.
    user.mustChangePassword = false;
    await user.save();
    await revokeAllForUser(user._id);
    const tokens = await issueSession(user);
    await logAudit({
      actor: user,
      action: 'account.password_change',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      meta: { staff: isStaff(user) },
    });
    res.json({ user: await safeUserFor(user), ...tokens });
  })
);

/* POST /api/v1/users/me/change-phone/request */
router.post(
  '/me/change-phone/request',
  validate({ body: changePhoneRequestSchema }),
  asyncHandler(async (req, res) => {
    const user = req.user;
    if (isStaff(user)) {
      throw new AppError(403, 'STAFF_FORBIDDEN', 'Staff accounts sign in with email; ask the business owner to update your phone number.');
    }
    const newPhone = req.body.newPhone;
    if (newPhone === user.phone) {
      throw new AppError(422, 'VALIDATION_ERROR', 'That is already your phone number.', {
        fields: { newPhone: 'That is already your phone number' },
      });
    }
    const owner = await User.findOne({ phone: newPhone, _id: { $ne: user._id } });
    if (owner) {
      throw new AppError(409, 'PHONE_TAKEN', 'That phone number is already used by another account.', {
        fields: { newPhone: 'That phone number is already used by another account' },
      });
    }
    // Cooldown check first (inside issueOtp) to avoid mutating otpNewPhone on failure.
    if (user.otpLastSentAt && Date.now() - user.otpLastSentAt.getTime() < 30 * 1000) {
      const retryAfterSeconds = Math.max(1, Math.ceil((30 * 1000 - (Date.now() - user.otpLastSentAt.getTime())) / 1000));
      throw new AppError(429, 'OTP_COOLDOWN', `Please wait ${retryAfterSeconds} seconds before requesting another code.`, {
        meta: { retryAfterSeconds },
      });
    }
    user.otpNewPhone = newPhone;
    const otp = await issueOtp(user, 'change-phone');
    res.json({ sent: true, phoneHint: maskPhone(newPhone), ...(!isProd() && otp.devOtp ? { devOtp: otp.devOtp } : {}) });
  })
);

/* POST /api/v1/users/me/change-phone/verify */
router.post(
  '/me/change-phone/verify',
  validate({ body: changePhoneVerifySchema }),
  asyncHandler(async (req, res) => {
    const user = req.user;
    if (isStaff(user)) {
      throw new AppError(403, 'STAFF_FORBIDDEN', 'Staff accounts cannot change their phone number.');
    }
    if (!user.otpNewPhone) {
      throw new AppError(400, 'OTP_INVALID', 'Request a code for your new number first.');
    }
    await verifyOtp(user, req.body.code, 'change-phone');
    const owner = await User.findOne({ phone: user.otpNewPhone, _id: { $ne: user._id } });
    if (owner) {
      throw new AppError(409, 'PHONE_TAKEN', 'That phone number is already used by another account.');
    }
    const previousPhone = user.phone;
    user.phone = user.otpNewPhone;
    user.otpNewPhone = undefined;
    user.phoneVerified = true;
    await user.save();
    await logAudit({
      actor: user,
      action: 'account.phone_change',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      before: { phone: previousPhone },
      after: { phone: user.phone },
      meta: {},
    });
    res.json({ user: await safeUserFor(user) });
  })
);

/* GET /api/v1/users/me/export — owner only */
router.get(
  '/me/export',
  asyncHandler(async (req, res) => {
    const user = req.user;
    if (isStaff(user)) {
      throw new AppError(403, 'STAFF_FORBIDDEN', 'Only the business owner can export business data.');
    }
    const [business, invoices, receivedReceipts] = await Promise.all([
      BusinessProfile.findOne({ userId: user._id }).lean(),
      Invoice.find({ userId: user._id, isDraft: false }).sort({ createdAt: 1 }).lean(),
      buyerReceiptsForExport(user),
    ]);
    const payload = {
      exportedAt: new Date().toISOString(),
      app: 'Receipts.online',
      user: await safeUserFor(user),
      business: business || null,
      invoices,
      receivedReceipts,
    };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="receipts-online-export.json"');
    res.send(JSON.stringify(payload, null, 2));
  })
);

/* DELETE /api/v1/users/me — soft delete + anonymize (financial records & audit trail are retained) */
router.delete(
  '/me',
  validate({ body: deleteSchema }),
  asyncHandler(async (req, res) => {
    const user = req.user;
    if (isStaff(user)) {
      throw new AppError(403, 'STAFF_FORBIDDEN', 'Staff accounts are managed by the business owner and cannot delete the account here.');
    }
    const ok = await bcrypt.compare(req.body.password, user.passwordHash);
    if (!ok) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Your password is not correct.');
    }

    const now = new Date();
    const business = await BusinessProfile.findOne({ userId: user._id });
    const staffMembers = business
      ? await User.find({ accountType: 'staff', staffBusinessId: business._id }).select('_id').lean()
      : [];
    const staffIds = staffMembers.map((s) => s._id);

    await logAudit({
      actor: user,
      action: 'account.delete',
      entityType: 'User',
      entityId: user._id,
      ownerUserId: user._id,
      businessId: business ? business._id : null,
      before: { plan: user.plan, phoneVerified: !!user.phoneVerified, hasBusiness: !!business },
      after: { deletedAt: now, anonymized: true, softDeleted: true },
      meta: { note: 'Account soft-deleted; financial records retained for counterparties and audit.' },
    });

    // Hide the account's invoices from public links without deleting financial history.
    await Promise.all([
      Invoice.updateMany(
        { userId: user._id },
        { $set: { isDeleted: true, deletedAt: now, shareRevoked: true, accountDeleted: true } }
      ),
      // Remove the deleted account from other sellers' receipts it had explicitly saved.
      Invoice.updateMany({ savedByUserIds: user._id }, { $pull: { savedByUserIds: user._id } }),
      business ? Counter.deleteMany({ businessId: business._id }) : Promise.resolve(),
      RefreshToken.deleteMany({ userId: user._id }),
      // Owner deletion also removes the business's staff logins (receipts keep their issued-by snapshot).
      staffIds.length ? User.deleteMany({ _id: { $in: staffIds }, accountType: 'staff' }) : Promise.resolve(),
      staffIds.length ? RefreshToken.deleteMany({ userId: { $in: staffIds } }) : Promise.resolve(),
    ]);

    // Remove uploaded logo + stamp/signature from Cloudinary (or legacy local uploads) and anonymize the profile.
    if (business) {
      await removeBusinessImages(business);
      await BusinessProfile.updateOne(
        { _id: business._id },
        {
          $set: {
            businessName: 'Deleted account',
            tagline: '',
            address: '-',
            phones: [],
            email: '',
            rcNumber: '',
            logoUrl: null,
            stampOrSignatureUrl: null,
            savedItems: [],
            savedCustomers: [],
            locations: [],
            automatedReminders: false,
            onlinePaymentsEnabled: false,
            deletedAt: now,
          },
        }
      );
    }

    // Anonymize the account row (retained so audit logs / invoices / plan orders keep a valid reference).
    user.fullName = 'Deleted account';
    user.phone = `deleted_${String(user._id)}`;
    user.email = undefined;
    user.emailVerified = false;
    user.emailVerifiedAt = null;
    user.phoneVerified = false;
    user.passwordHash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 12);
    user.trialEndsAt = null;
    user.trialStartedAt = null;
    user.resetTokenHash = undefined;
    user.resetTokenExpiresAt = undefined;
    user.otpHash = undefined;
    user.otpExpiresAt = undefined;
    user.deletedAt = now;
    await user.save();

    res.json({ deleted: true });
  })
);

module.exports = router;
