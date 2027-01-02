const rateLimit = require('express-rate-limit');

function isDisabled() {
  return process.env.NODE_ENV === 'test' || process.env.RATE_LIMIT_DISABLED === 'true';
}

function envNumber(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Key per authenticated user (prevents one user from burning another's/IP's quota); falls back to IP. */
function userOrIpKey(req) {
  if (req.user && req.user._id) return `user:${String(req.user._id)}`;
  return `ip:${req.ip || (req.socket && req.socket.remoteAddress) || 'unknown'}`;
}

/**
 * @param {object} cfg
 * @param {number} cfg.windowMs
 * @param {number} cfg.limit
 * @param {string} [cfg.code]
 * @param {string} [cfg.message]
 * @param {(req: import('express').Request) => string} [cfg.keyGenerator] per-user / custom key
 */
function makeLimiter({ windowMs, limit, code = 'RATE_LIMITED', message, keyGenerator }) {
  const options = {
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => isDisabled(),
    handler: (req, res) => {
      const resetAt =
        req.rateLimit && req.rateLimit.resetTime ? new Date(req.rateLimit.resetTime).getTime() : Date.now() + windowMs;
      const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: {
          code,
          message: message || 'Too many requests. Please slow down and try again shortly.',
          fix: `Wait ${retryAfter} second${retryAfter === 1 ? '' : 's'} and try again.`,
          retry_after: retryAfter,
          meta: { retry_after: retryAfter },
        },
      });
    },
  };
  if (keyGenerator) options.keyGenerator = keyGenerator;
  return rateLimit(options);
}

const HOUR_MS = 60 * 60 * 1000;
const MIN15_MS = 15 * 60 * 1000;

const generalLimiter = makeLimiter({
  windowMs: MIN15_MS,
  limit: envNumber('RATE_LIMIT_GENERAL_PER_15_MIN', 600),
  code: 'RATE_LIMITED',
});

const authLimiter = makeLimiter({
  windowMs: MIN15_MS,
  limit: envNumber('RATE_LIMIT_AUTH_PER_15_MIN', 60),
  message: 'Too many attempts. Please wait a few minutes and try again.',
});

// Login / OTP-verify brute-force protection: 30 attempts per hour per IP (md: login 30/hr/IP).
const loginLimiter = makeLimiter({
  windowMs: HOUR_MS,
  limit: envNumber('RATE_LIMIT_LOGIN_PER_HOUR', 30),
  code: 'LOGIN_RATE_LIMITED',
  message: 'Too many login attempts. Please wait and try again.',
});

const otpLimiter = makeLimiter({
  windowMs: MIN15_MS,
  limit: envNumber('RATE_LIMIT_OTP_PER_15_MIN', 30),
  code: 'OTP_RATE_LIMITED',
  message: 'Too many code requests. Please wait a few minutes and try again.',
});

const publicLimiter = makeLimiter({
  windowMs: MIN15_MS,
  limit: envNumber('RATE_LIMIT_PUBLIC_PER_15_MIN', 300),
  code: 'RATE_LIMITED',
});

const emailLimiter = makeLimiter({
  windowMs: HOUR_MS,
  limit: envNumber('RATE_LIMIT_EMAIL_PER_HOUR', 30),
  code: 'EMAIL_RATE_LIMITED',
  message: 'Too many emails sent. Please try again later.',
});

// PDF rendering uses a headless browser — cap requests per IP.
const pdfLimiter = makeLimiter({
  windowMs: MIN15_MS,
  limit: envNumber('RATE_LIMIT_PDF_PER_15_MIN', 40),
  code: 'PDF_RATE_LIMITED',
  message: 'Too many PDF requests. Please wait a few minutes and try again.',
});

// Invoice creation is the "listing" equivalent: 10 per hour per user (plan monthly quota still applies).
const invoiceLimiter = makeLimiter({
  windowMs: HOUR_MS,
  limit: envNumber('RATE_LIMIT_INVOICE_PER_HOUR', 10),
  code: 'INVOICE_RATE_LIMITED',
  message: 'You are creating invoices too quickly. Please wait a little and try again.',
  keyGenerator: userOrIpKey,
});

// Paystack bank-account name lookups (printed invoice bank details on /settings/mirror).
// Generous enough for retries while typing, but caps provider calls per user.
const bankResolveLimiter = makeLimiter({
  windowMs: HOUR_MS,
  limit: envNumber('RATE_LIMIT_BANK_RESOLVE_PER_HOUR', 60),
  code: 'BANK_LOOKUP_RATE_LIMITED',
  message: 'Too many account lookups. Please wait a little and try again.',
  keyGenerator: userOrIpKey,
});

// Money-changing actions (record/reverse payments, payout account changes, checkout/upgrade starts).
const moneyLimiter = makeLimiter({
  windowMs: HOUR_MS,
  limit: envNumber('RATE_LIMIT_MONEY_PER_HOUR', 5),
  code: 'MONEY_RATE_LIMITED',
  message: 'Too many payment changes in a short time. Please wait and try again.',
  keyGenerator: userOrIpKey,
});

module.exports = {
  generalLimiter,
  authLimiter,
  loginLimiter,
  otpLimiter,
  publicLimiter,
  emailLimiter,
  pdfLimiter,
  invoiceLimiter,
  bankResolveLimiter,
  moneyLimiter,
  makeLimiter,
  userOrIpKey,
};
