const crypto = require('crypto');
const { AppError } = require('./AppError');
const { sendSms } = require('./sms');
const { sendMail, smtpConfigured } = require('./emailService');
const { todayWAT } = require('./dates');
const { isProd, OTP_DAILY_LIMIT } = require('./constants');
const { escapeHtml } = require('./ogMeta');

const OTP_TTL_MINUTES = 10;
const OTP_COOLDOWN_SECONDS = 30;
const OTP_MAX_ATTEMPTS = 5;

const PURPOSE_TEXT = {
  verify: 'verify your phone number',
  login: 'log in to your account',
  reset: 'reset your password',
  'verify-email': 'verify your email address',
};

function otpSecret() {
  return process.env.OTP_SECRET || process.env.JWT_SECRET || 'dev-otp-secret-change-me';
}

function hashOtp(code) {
  return crypto.createHmac('sha256', otpSecret()).update(String(code)).digest('hex');
}

/** Constant-time comparison so OTP verification does not leak the hash through response timing. */
function hashesEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function otpMessage(code) {
  return `${code} is your Receipts.online verification code. It expires in ${OTP_TTL_MINUTES} minutes.`;
}

/** Deliver the code by email (alternative channel when SMS is delayed/unavailable). */
async function deliverOtpEmail(user, code, purpose) {
  // Never pretend an email was sent in production when no SMTP server is configured.
  if (isProd() && !smtpConfigured()) throw new Error('Email delivery is not configured');
  const action = PURPOSE_TEXT[purpose] || 'verify your identity';
  await sendMail({
    to: user.email,
    subject: `Your Receipts.online code: ${code}`,
    text: [
      `Hello ${user.fullName || 'there'},`,
      '',
      `Your Receipts.online code is ${code}. Use it to ${action}.`,
      `It expires in ${OTP_TTL_MINUTES} minutes.`,
      '',
      "If you didn't request this, you can ignore this email.",
    ].join('\n'),
    html: `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#1F2933">
      <h2 style="color:#008751;margin:0 0 8px">Receipts.online</h2>
      <p style="margin:0 0 12px">Hello ${escapeHtml(user.fullName || 'there')},</p>
      <p style="margin:0 0 12px">Your code to ${escapeHtml(action)} is:</p>
      <p style="font-size:30px;font-weight:800;letter-spacing:6px;margin:8px 0 16px">${escapeHtml(code)}</p>
      <p style="margin:0 0 16px;color:#475569">It expires in ${OTP_TTL_MINUTES} minutes. If you didn't request this, you can ignore this email.</p>
    </div>`,
  });
}

/**
 * Generate, persist (hashed) and deliver a 6-digit OTP for the given purpose.
 * Channel order: requested channel → SMS (BulkSMSNigeria) → email fallback (when the user has an email).
 *
 * @returns {Promise<{ phone: string, channel: 'sms' | 'email', devOtp?: string }>}
 *          devOtp is only produced in non-production environments.
 */
async function issueOtp(user, purpose, opts = {}) {
  const now = new Date();
  const requestedChannel = opts.channel === 'email' ? 'email' : 'sms';
  const canEmail = !!(user.email && purpose !== 'change-phone');

  if (requestedChannel === 'email' && !canEmail) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Add an email address to your account first, or get the code by SMS.', {
      fields: { channel: 'Add an email address to your account first' },
    });
  }

  if (user.otpLastSentAt) {
    const elapsedMs = now.getTime() - user.otpLastSentAt.getTime();
    if (elapsedMs < OTP_COOLDOWN_SECONDS * 1000) {
      const retryAfterSeconds = Math.max(1, Math.ceil((OTP_COOLDOWN_SECONDS * 1000 - elapsedMs) / 1000));
      throw new AppError(429, 'OTP_COOLDOWN', `Please wait ${retryAfterSeconds} seconds before requesting another code.`, {
        meta: { retryAfterSeconds },
      });
    }
  }

  // Per-account daily cap (phone-first accounts; also limits SMS spend abuse).
  const today = todayWAT(now);
  const dailyCount = user.otpDailyDate === today ? user.otpDailyCount || 0 : 0;
  const dailyLimit = Number(process.env.OTP_DAILY_LIMIT) > 0 ? Number(process.env.OTP_DAILY_LIMIT) : OTP_DAILY_LIMIT;
  if (dailyCount >= dailyLimit) {
    throw new AppError(429, 'OTP_DAILY_LIMIT', 'Too many codes requested today. Please try again tomorrow or contact support.');
  }

  const code = opts.codeOverride || String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const phone = purpose === 'change-phone' && user.otpNewPhone ? user.otpNewPhone : user.phone;

  user.otpHash = hashOtp(code);
  user.otpExpiresAt = new Date(now.getTime() + OTP_TTL_MINUTES * 60 * 1000);
  user.otpAttempts = 0;
  user.otpLastSentAt = now;
  user.otpPurpose = purpose;
  user.otpDailyDate = today;
  user.otpDailyCount = dailyCount + 1;
  await user.save();

  const devOtp = () => (!isProd() ? code : undefined);

  if (requestedChannel === 'email') {
    try {
      await deliverOtpEmail(user, code, purpose);
    } catch (err) {
      console.error(`[otp] email delivery failed (${err.message})`);
      throw new AppError(502, 'EMAIL_DELIVERY_FAILED', "We couldn't send your code by email right now. Please try again or choose SMS.", {
        fix: 'Try again in a moment, or request the code by SMS instead.',
      });
    }
    return { phone: user.phone, channel: 'email', devOtp: devOtp() };
  }

  try {
    const sms = await sendSms(phone, otpMessage(code), { kind: 'otp' });
    return { phone, channel: 'sms', devOtp: sms.dev ? code : undefined };
  } catch (smsErr) {
    console.error(`[otp] SMS delivery failed (${smsErr.code || 'error'}): ${smsErr.message}`);
    if (canEmail) {
      try {
        await deliverOtpEmail(user, code, purpose);
        console.warn(`[otp] delivered code by email fallback to=${user.email.replace(/(.).+(@.*)/, '$1***$2')}`);
        return { phone: user.phone, channel: 'email', devOtp: devOtp() };
      } catch (mailErr) {
        console.error(`[otp] email fallback failed: ${mailErr.message}`);
      }
    }
    throw new AppError(502, 'SMS_DELIVERY_FAILED', "We couldn't send your code right now. Please try again in a moment.");
  }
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
  if (!hashesEqual(hashOtp(String(code || '').trim()), user.otpHash)) {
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
