const crypto = require('crypto');
const { AppError } = require('./AppError');
const { sendSms } = require('./sms');

const OTP_TTL_MINUTES = 10;
const OTP_COOLDOWN_SECONDS = 30;
const OTP_MAX_ATTEMPTS = 5;

function otpSecret() {
  return process.env.OTP_SECRET || process.env.JWT_SECRET || 'dev-otp-secret-change-me';
}

function hashOtp(code) {
  return crypto.createHmac('sha256', otpSecret()).update(String(code)).digest('hex');
}

/**
 * Generate, persist (hashed) and deliver a 6-digit OTP for the given purpose.
 * Returns { phone, devOtp? } — devOtp is only produced when SMS fell back to console.
 */
async function issueOtp(user, purpose, codeOverride) {
  const now = new Date();
  if (user.otpLastSentAt) {
    const elapsedMs = now.getTime() - user.otpLastSentAt.getTime();
    if (elapsedMs < OTP_COOLDOWN_SECONDS * 1000) {
      const retryAfterSeconds = Math.max(1, Math.ceil((OTP_COOLDOWN_SECONDS * 1000 - elapsedMs) / 1000));
      throw new AppError(429, 'OTP_COOLDOWN', `Please wait ${retryAfterSeconds} seconds before requesting another code.`, {
        meta: { retryAfterSeconds },
      });
    }
  }

  const code = codeOverride || String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const phone = purpose === 'change-phone' && user.otpNewPhone ? user.otpNewPhone : user.phone;

  user.otpHash = hashOtp(code);
  user.otpExpiresAt = new Date(now.getTime() + OTP_TTL_MINUTES * 60 * 1000);
  user.otpAttempts = 0;
  user.otpLastSentAt = now;
  user.otpPurpose = purpose;
  await user.save();

  const sms = await sendSms(
    phone,
    `${code} is your Receipts.online verification code. It expires in ${OTP_TTL_MINUTES} minutes.`
  );
  return { phone, devOtp: sms.dev ? code : undefined };
}

/**
 * Verify a code for the given purpose. Clears OTP fields on success, but the
 * caller is responsible for saving the user document (to persist any other changes).
 */
async function verifyOtp(user, code, purpose) {
  if (!user.otpHash || !user.otpExpiresAt || user.otpPurpose !== purpose) {
    throw new AppError(400, 'OTP_INVALID', 'That code is not valid. Please request a new code.');
  }
  if (user.otpAttempts >= OTP_MAX_ATTEMPTS) {
    throw new AppError(429, 'OTP_LOCKED', 'Too many wrong attempts. Please request a new code.');
  }
  if (user.otpExpiresAt.getTime() < Date.now()) {
    throw new AppError(400, 'OTP_EXPIRED', 'That code has expired. Please request a new code.');
  }
  if (hashOtp(String(code || '').trim()) !== user.otpHash) {
    user.otpAttempts = (user.otpAttempts || 0) + 1;
    await user.save();
    throw new AppError(400, 'OTP_INVALID', 'That code is not correct. Please check and try again.');
  }

  user.otpHash = undefined;
  user.otpExpiresAt = undefined;
  user.otpAttempts = 0;
  user.otpLastSentAt = undefined;
  user.otpPurpose = undefined;
  return true;
}

module.exports = {
  issueOtp,
  verifyOtp,
  hashOtp,
  OTP_TTL_MINUTES,
  OTP_COOLDOWN_SECONDS,
  OTP_MAX_ATTEMPTS,
};
