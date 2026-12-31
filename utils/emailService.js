const nodemailer = require('nodemailer');
const { CircuitOpenError, emailBreaker } = require('./circuitBreaker');

let transporter = null;
let transporterKey = null;

/**
 * SMTP configuration. Supports both SMTP_* and EMAIL_* env names:
 *   SMTP_HOST | EMAIL_HOST, SMTP_PORT | EMAIL_PORT (587 default; 465 → TLS),
 *   SMTP_USER | EMAIL_USER, SMTP_PASS | EMAIL_PASS, SMTP_FROM | EMAIL_FROM.
 */
function smtpConfig() {
  const host = (process.env.SMTP_HOST || process.env.EMAIL_HOST || '').trim();
  const user = (process.env.SMTP_USER || process.env.EMAIL_USER || '').trim();
  const pass = process.env.SMTP_PASS || process.env.EMAIL_PASS || '';
  const port = Number(process.env.SMTP_PORT || process.env.EMAIL_PORT || 587);
  const secureFlag = String(process.env.SMTP_SECURE || '').toLowerCase();
  const secure = secureFlag ? secureFlag === 'true' : port === 465;
  const from = (process.env.SMTP_FROM || process.env.EMAIL_FROM || user || '').trim();
  return { host, user, pass, port, secure, from };
}

function smtpConfigured() {
  const cfg = smtpConfig();
  return !!(cfg.host && cfg.user && cfg.pass);
}

function getTransporter() {
  if (!smtpConfigured()) return null;
  const cfg = smtpConfig();
  const key = JSON.stringify({ host: cfg.host, port: cfg.port, user: cfg.user, passLength: cfg.pass.length });
  if (!transporter || transporterKey !== key) {
    transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: { user: cfg.user, pass: cfg.pass },
    });
    transporterKey = key;
  }
  return transporter;
}

/**
 * Send an email via SMTP when configured; otherwise log to console.
 * Returns { delivery: 'smtp' | 'console' }.
 */
async function sendMail({ to, subject, text, html }) {
  if (smtpConfigured()) {
    try {
      return await emailBreaker.exec(async () => {
        const t = getTransporter();
        const cfg = smtpConfig();
        await t.sendMail({ from: cfg.from || cfg.user, to, subject, text, html });
        return { delivery: 'smtp' };
      });
    } catch (err) {
      if (err instanceof CircuitOpenError) {
        console.warn('[email] circuit breaker open — skipping SMTP call');
        throw new Error('Email provider is temporarily unavailable');
      }
      throw err;
    }
  }
  console.log(`[email:console] to=${to} subject=${subject}\n${text}`);
  return { delivery: 'console' };
}

/** Optional connectivity check used when verifying mail configuration. */
async function verifySmtp() {
  if (!smtpConfigured()) return { ok: false, reason: 'SMTP not configured' };
  const cfg = smtpConfig();
  try {
    await getTransporter().verify();
    return { ok: true, host: cfg.host, port: cfg.port, secure: cfg.secure };
  } catch (err) {
    return { ok: false, host: cfg.host, port: cfg.port, secure: cfg.secure, reason: err.message };
  }
}

module.exports = { sendMail, smtpConfigured, smtpConfig, verifySmtp };
