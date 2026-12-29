const nodemailer = require('nodemailer');

let transporter = null;

function smtpConfigured() {
  return !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function getTransporter() {
  if (!smtpConfigured()) return null;
  if (!transporter) {
    const port = Number(process.env.SMTP_PORT || 587);
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transporter;
}

/**
 * Send an email via SMTP when configured; otherwise log to console.
 * Returns { delivery: 'smtp' | 'console' }.
 */
async function sendMail({ to, subject, text, html }) {
  if (smtpConfigured()) {
    const t = getTransporter();
    const from = process.env.SMTP_FROM || process.env.SMTP_USER;
    await t.sendMail({ from, to, subject, text, html });
    return { delivery: 'smtp' };
  }
  console.log(`[email:console] to=${to} subject=${subject}\n${text}`);
  return { delivery: 'console' };
}

module.exports = { sendMail, smtpConfigured };
