/**
 * Shared health snapshot used by GET /health, GET /api/v1/health and the admin overview.
 * Pings MongoDB (not just readyState) and reports provider configuration + circuit breaker state.
 */
const mongoose = require('mongoose');
const { smsStatus } = require('./sms');
const { smtpConfigured } = require('./emailService');
const { isCloudinaryEnabled } = require('./storage');
const { pdfHealthLabel } = require('../services/pdf.service');
const { paystackConfigured } = require('../services/payment.service');
const { snapshotAll } = require('./circuitBreaker');

async function pingDb(timeoutMs = 1500) {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) return false;
  try {
    return await Promise.race([
      mongoose.connection.db
        .admin()
        .ping()
        .then((r) => !!(r && r.ok === 1))
        .catch(() => false),
      new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
  } catch {
    return false;
  }
}

function breakerView(b) {
  return b
    ? {
        status: b.status,
        failures: b.failures,
        lastError: b.lastError,
        lastSuccessAt: b.lastSuccessAt,
        nextAttemptAt: b.nextAttemptAt,
      }
    : null;
}

function circuitBreakerViews() {
  const breakers = snapshotAll();
  return {
    paystack: breakerView(breakers.paystack),
    sms: breakerView(breakers.sms),
    smtp: breakerView(breakers.smtp),
  };
}

async function buildHealthPayload() {
  const dbOk = await pingDb();
  return {
    ok: dbOk,
    status: dbOk ? 'ok' : 'degraded',
    service: 'receipts-online',
    time: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    services: {
      db: dbOk,
      dbState: dbOk ? 'up' : 'down',
      sms: smsStatus(),
      email: smtpConfigured() ? 'smtp' : 'console',
      payments: paystackConfigured() ? 'configured' : 'disabled',
      storage: isCloudinaryEnabled() ? 'cloudinary' : 'local',
      pdf: pdfHealthLabel(),
      // Lazy require avoids a load-order cycle through onlinePayment -> invoice services.
      onlinePayments: require('../services/onlinePayment.service').onlinePaymentsReady(),
      circuitBreakers: circuitBreakerViews(),
    },
  };
}

module.exports = { pingDb, breakerView, circuitBreakerViews, buildHealthPayload };
