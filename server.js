require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('./config/db');
const { createApp } = require('./app');
const { startReminderJob } = require('./utils/reminderJob');
const { startHourlyReconcile, stopHourlyReconcile } = require('./utils/reconcileJob');
const { processDueJobs } = require('./services/job.service');
const logger = require('./utils/logger');
const { smsConfigured } = require('./utils/sms');
const { smtpConfigured } = require('./utils/emailService');
const { paystackConfigured } = require('./services/payment.service');
const { isCloudinaryEnabled } = require('./utils/storage');
const { pdfHealthLabel, closeBrowser, warmUpPdf } = require('./services/pdf.service');

const PORT = Number(process.env.PORT || 5000);

/**
 * Boot-time configuration check.
 * Production refuses to start without the essentials; missing optional integrations
 * (SMS, email, Paystack, Cloudinary, admin) produce loud warnings instead of silent failures.
 */
function validateConfig(env = process.env) {
  const isProduction = env.NODE_ENV === 'production';
  const errors = [];
  const warnings = [];
  const has = (key) => !!String(env[key] || '').trim();

  if (!has('MONGO_URI')) errors.push('MONGO_URI is required.');
  if (!has('JWT_SECRET')) errors.push('JWT_SECRET is required.');
  if (!has('JWT_REFRESH_SECRET')) errors.push('JWT_REFRESH_SECRET is required.');
  if (!has('APP_BASE_URL') && !has('CLIENT_URL')) errors.push('APP_BASE_URL (or CLIENT_URL) is required.');

  if (isProduction) {
    for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET']) {
      if (/replace-with|change-me|dev-secret|dev-otp|example/i.test(String(env[key] || ''))) {
        errors.push(`${key} still uses a placeholder value — set a long random secret.`);
      }
    }
    if (!isCloudinaryEnabled()) {
      errors.push('CLOUDINARY_URL is required in production — local uploads/ storage is ephemeral.');
    }
  }

  if (!smsConfigured()) {
    warnings.push('SMS provider not configured (BULKSMS_API_TOKEN / BULKSMS_SENDER_ID) — OTP delivery will fail in production unless email fallback is available.');
  }
  if (!smtpConfigured()) {
    warnings.push('SMTP not configured — email OTP fallback, automated reminders and email sharing will not deliver in production.');
  }
  if (!paystackConfigured()) {
    warnings.push('Paystack not configured — online card upgrades are disabled.');
  }
  if (!isCloudinaryEnabled()) {
    warnings.push('Cloudinary not configured — images are stored on local disk (development only).');
  }
  if (!has('ADMIN_EMAILS') && !has('ADMIN_PHONES')) {
    warnings.push('ADMIN_EMAILS / ADMIN_PHONES not set — the /admin console cannot be accessed.');
  }
  if (pdfHealthLabel() === 'unavailable') {
    warnings.push('Server-side PDF renderer unavailable (no Chrome/Edge/Chromium found) — set PDF_BROWSER_EXECUTABLE. The app will fall back to on-device PDF generation.');
  }
  return { errors, warnings };
}

async function main() {
  const { errors, warnings } = validateConfig();
  for (const warning of warnings) console.warn(`[config] ${warning}`);
  if (errors.length) {
    for (const error of errors) console.error(`[config] ${error}`);
    throw new Error('Invalid configuration — refusing to start.');
  }

  await connectDB();
  const app = createApp();

  let jobWorkerTimer = null;
  const cronEnabled = process.env.NODE_ENV !== 'test' && process.env.DISABLE_CRON !== 'true';
  if (cronEnabled) {
    startReminderJob();
    startHourlyReconcile();
    // Durable outbox worker: delivers queued side-effects (owner notification emails, …) with retries.
    let workerBusy = false;
    jobWorkerTimer = setInterval(async () => {
      if (workerBusy) return;
      workerBusy = true;
      try {
        await processDueJobs();
      } catch (err) {
        logger.error('job worker error', { event: 'job_worker', error: err.message });
      } finally {
        workerBusy = false;
      }
    }, Number(process.env.JOB_WORKER_INTERVAL_MS || 5000));
    if (jobWorkerTimer.unref) jobWorkerTimer.unref();
  }

  const server = app.listen(PORT, () => {
    console.log(`Receipts.online API listening on http://localhost:${PORT}`);
    // Pre-launch the headless browser + warm the print route so the first PDF download is fast.
    if (pdfHealthLabel() === 'chromium' && String(process.env.PDF_WARMUP || 'true').toLowerCase() !== 'false') {
      setTimeout(() => {
        warmUpPdf().catch(() => {});
      }, 800);
    }
  });

  const shutdown = () => {
    if (jobWorkerTimer) clearInterval(jobWorkerTimer);
    stopHourlyReconcile();
    server.close(async () => {
      await closeBrowser();
      await mongoose.disconnect().catch(() => {});
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
}

module.exports = { validateConfig };
