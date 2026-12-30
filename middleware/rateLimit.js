const rateLimit = require('express-rate-limit');

function isDisabled() {
  return process.env.NODE_ENV === 'test' || process.env.RATE_LIMIT_DISABLED === 'true';
}

function makeLimiter({ windowMs, limit, code = 'RATE_LIMITED', message }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => isDisabled(),
    handler: (req, res) =>
      res.status(429).json({
        error: {
          code,
          message: message || 'Too many requests. Please slow down and try again shortly.',
        },
      }),
  });
}

const generalLimiter = makeLimiter({ windowMs: 15 * 60 * 1000, limit: 600 });
const authLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  message: 'Too many attempts. Please wait a few minutes and try again.',
});
const otpLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: 'Too many code requests. Please wait a few minutes and try again.',
});
const publicLimiter = makeLimiter({ windowMs: 15 * 60 * 1000, limit: 300 });
const emailLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  limit: 30,
  message: 'Too many emails sent. Please try again later.',
});
// PDF rendering uses a headless browser — cap requests per IP.
const pdfLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 40,
  message: 'Too many PDF requests. Please wait a few minutes and try again.',
});

module.exports = { generalLimiter, authLimiter, otpLimiter, publicLimiter, emailLimiter, pdfLimiter, makeLimiter };
