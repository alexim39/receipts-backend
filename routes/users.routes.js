const express = require('express');
const fs = require('fs');
const path = require('path');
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
const { safeUser } = require('../utils/user');
const { normalizePhone, maskPhone } = require('../utils/phone');
const { issueOtp, verifyOtp } = require('../utils/otp');
const { issueSession, revokeAllForUser } = require('../utils/tokens');
const { isProd, clientUrl } = require('../utils/constants');

const router = express.Router();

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
const deleteSchema = z.object({ password: z.string().min(1, 'Enter your password to confirm') });

function uploadsDir() {
  return path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'));
}

function removeLocalUpload(url) {
  if (typeof url !== 'string' || !url.startsWith('/uploads/')) return;
  const file = path.basename(url);
  if (!file || file.includes('..')) return;
  try {
    fs.unlinkSync(path.join(uploadsDir(), file));
  } catch (err) {
    /* best effort */
  }
}

/* PATCH /api/v1/users/me */
router.patch(
  '/me',
  validate({ body: patchMeSchema }),
  asyncHandler(async (req, res) => {
    const user = req.user;
    const { fullName, email, largeTextMode } = req.body;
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
      user.email = nextEmail;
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
    res.json({ user: safeUser(user) });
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
    await user.save();
    await revokeAllForUser(user._id);
    const tokens = await issueSession(user);
    res.json({ user: safeUser(user), ...tokens });
  })
);

/* POST /api/v1/users/me/change-phone/request */
router.post(
  '/me/change-phone/request',
  validate({ body: changePhoneRequestSchema }),
  asyncHandler(async (req, res) => {
    const user = req.user;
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
    if (!user.otpNewPhone) {
      throw new AppError(400, 'OTP_INVALID', 'Request a code for your new number first.');
    }
    await verifyOtp(user, req.body.code, 'change-phone');
    const owner = await User.findOne({ phone: user.otpNewPhone, _id: { $ne: user._id } });
    if (owner) {
      throw new AppError(409, 'PHONE_TAKEN', 'That phone number is already used by another account.');
    }
    user.phone = user.otpNewPhone;
    user.otpNewPhone = undefined;
    user.phoneVerified = true;
    await user.save();
    res.json({ user: safeUser(user) });
  })
);

/* GET /api/v1/users/me/export */
router.get(
  '/me/export',
  asyncHandler(async (req, res) => {
    const user = req.user;
    const [business, invoices] = await Promise.all([
      BusinessProfile.findOne({ userId: user._id }).lean(),
      Invoice.find({ userId: user._id, isDraft: false }).sort({ createdAt: 1 }).lean(),
    ]);
    const payload = {
      exportedAt: new Date().toISOString(),
      app: 'Receipts.online',
      user: safeUser(user),
      business: business || null,
      invoices,
    };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="receipts-online-export.json"');
    res.send(JSON.stringify(payload, null, 2));
  })
);

/* DELETE /api/v1/users/me */
router.delete(
  '/me',
  validate({ body: deleteSchema }),
  asyncHandler(async (req, res) => {
    const user = req.user;
    const ok = await bcrypt.compare(req.body.password, user.passwordHash);
    if (!ok) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Your password is not correct.');
    }

    const business = await BusinessProfile.findOne({ userId: user._id });
    const uploadUrls = [];
    if (business) {
      if (business.logoUrl) uploadUrls.push(business.logoUrl);
      if (business.stampOrSignatureUrl) uploadUrls.push(business.stampOrSignatureUrl);
    }

    await Promise.all([
      Invoice.deleteMany({ userId: user._id }),
      business ? Counter.deleteMany({ businessId: business._id }) : Promise.resolve(),
      business ? BusinessProfile.deleteOne({ _id: business._id }) : Promise.resolve(),
      RefreshToken.deleteMany({ userId: user._id }),
      User.deleteOne({ _id: user._id }),
    ]);

    for (const url of uploadUrls) removeLocalUpload(url);

    res.json({ deleted: true });
  })
);

module.exports = router;
