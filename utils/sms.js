/**
 * SMS delivery — BulkSMSNigeria REST API v2 (https://www.bulksmsnigeria.com/api/v2).
 *
 * Docs summary (verified against the live account):
 *  - POST /api/v2/sms   Headers: Authorization: Bearer <token>, Content-Type + Accept: application/json
 *    Body: { from, to (digits, e.g. 2348031234567), body, gateway, unicode: false }
 *  - OTP / transactional messages MUST use the transactional route (`otp` or `corporate`).
 *    If the account has no access to that route, BulkSMSNigeria auto-falls back to `direct-refund`.
 *    Recipients skipped on the requested route are listed in `skipped_recipients` (not charged);
 *    for OTP codes we retry once on `direct-refund` so the user still gets the code.
 *  - Sandbox: https://www.bulksmsnigeria.com/api/sandbox/v2/sms (same token, no real SMS, no cost).
 *  - Config errors (BSNG-2012 duplicate within 1 min, BSNG-2013 wrong route, BSNG-2002 empty body)
 *    are never billed. We never log the token or message bodies.
 */
const { isProd } = require('./constants');
const { maskPhone, normalizePhone } = require('./phone');
const { CircuitOpenError, smsBreaker } = require('./circuitBreaker');

const BULKSMS_PROD_URL = 'https://www.bulksmsnigeria.com/api/v2/sms';
const BULKSMS_SANDBOX_URL = 'https://www.bulksmsnigeria.com/api/sandbox/v2/sms';
const BULKSMS_PROD_BASE = 'https://www.bulksmsnigeria.com/api/v2';
const BULKSMS_SANDBOX_BASE = 'https://www.bulksmsnigeria.com/api/sandbox/v2';

class SmsError extends Error {
  constructor(message, { code = 'SMS_FAILED', httpStatus = 0, providerCode = '', gateway = '', skipped = [] } = {}) {
    super(message);
    this.name = 'SmsError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.providerCode = providerCode;
    this.gateway = gateway;
    this.skipped = skipped;
  }
}

function apiToken() {
  return (process.env.BULKSMS_API_TOKEN || '').trim();
}

function senderId() {
  return (process.env.BULKSMS_SENDER_ID || '').trim() || 'ASYNC';
}

function isSandbox() {
  return String(process.env.BULKSMS_SANDBOX || '').toLowerCase() === 'true';
}

function timeoutMs() {
  const raw = Number(process.env.BULKSMS_HTTP_TIMEOUT_MS || process.env.SMS_HTTP_TIMEOUT_MS || 15000);
  return Number.isFinite(raw) && raw >= 1000 ? raw : 15000;
}

/** True when a real provider (BulkSMSNigeria) is configured with a token and sender ID. */
function smsConfigured() {
  return !!(apiToken() && senderId());
}

function smsEndpoint() {
  if (isSandbox()) return BULKSMS_SANDBOX_URL;
  return (process.env.BULKSMS_API_URL || process.env.SMS_HTTP_URL || BULKSMS_PROD_URL).trim();
}

function apiBase() {
  return isSandbox() ? BULKSMS_SANDBOX_BASE : BULKSMS_PROD_BASE;
}

function gatewayFor(kind) {
  if (kind === 'otp') return (process.env.BULKSMS_OTP_GATEWAY || 'otp').trim() || 'otp';
  return (process.env.BULKSMS_REMINDER_GATEWAY || 'direct-refund').trim() || 'direct-refund';
}

function digitsOf(phone) {
  return String(phone || '').replace(/\D/g, '');
}

/** True when two phone representations (local 0803…, E.164 +234803…, 234803…) are the same recipient. */
function sameRecipient(a, b) {
  const na = normalizePhone(a);
  const nb = normalizePhone(b);
  if (na && nb) return na === nb;
  return digitsOf(a) === digitsOf(b);
}

async function postBulkSms(digits, text, gateway) {
  try {
    return await smsBreaker.exec(
      async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs());
        let response;
        let rawText = '';
        try {
          response = await fetch(smsEndpoint(), {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiToken()}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({
              from: senderId(),
              to: digits,
              body: String(text || ''),
              gateway,
              unicode: false,
            }),
            signal: controller.signal,
          });
          rawText = await response.text();
        } catch (err) {
          const aborted = err && (err.name === 'AbortError' || /aborted/i.test(String(err.message || '')));
          throw new SmsError(aborted ? 'SMS provider timed out' : 'SMS provider unreachable', {
            code: aborted ? 'SMS_TIMEOUT' : 'SMS_NETWORK',
            gateway,
          });
        } finally {
          clearTimeout(timer);
        }

        let json = null;
        try {
          json = rawText ? JSON.parse(rawText) : null;
        } catch {
          json = null;
        }

        if (response.ok && json && json.status === 'success') {
          const data = json.data || {};
          const skippedRaw = json.skipped_recipients || data.skipped_recipients || [];
          return {
            provider: 'bulksms',
            dev: false,
            messageId: data.message_id || '',
            cost: typeof data.cost === 'number' ? data.cost : null,
            gatewayUsed: data.gateway_used || gateway,
            requestedGateway: data.requested_gateway || gateway,
            routeNotice: json.route_notice || data.route_notice || '',
            skipped: Array.isArray(skippedRaw) ? skippedRaw : [],
          };
        }

        const providerCode = (json && (json.code || (json.error && json.error.code))) || '';
        const providerMessage = (json && (json.message || (json.error && json.error.message))) || '';
        throw new SmsError(providerMessage || `SMS provider responded with HTTP ${response.status}`, {
          code: 'SMS_PROVIDER_ERROR',
          httpStatus: response.status,
          providerCode,
          gateway,
        });
      },
      {
        // Only provider outages count; validation/route errors mean the provider is reachable.
        shouldCount: (err) =>
          !(err instanceof SmsError) ||
          err.code === 'SMS_TIMEOUT' ||
          err.code === 'SMS_NETWORK' ||
          err.httpStatus === 401 ||
          err.httpStatus === 403 ||
          err.httpStatus === 429 ||
          err.httpStatus >= 500,
      }
    );
  } catch (err) {
    if (err instanceof CircuitOpenError) {
      console.warn('[sms] circuit breaker open — skipping provider call');
      throw new SmsError('SMS provider is temporarily unavailable', { code: 'SMS_PROVIDER_DOWN', gateway });
    }
    throw err;
  }
}

/**
 * Send one SMS.
 * @param {string} phone recipient phone (any Nigerian/international format)
 * @param {string} text message body
 * @param {{ kind?: 'otp' | 'reminder' | 'notification' }} options
 * @returns {Promise<{ provider: 'bulksms' | 'console', dev: boolean, messageId?: string, cost?: number | null, gatewayUsed?: string }>}
 */
async function sendSms(phone, text, options = {}) {
  const kind = options.kind || 'otp';
  const digits = digitsOf(phone);

  if (!smsConfigured()) {
    if (isProd()) {
      throw new SmsError('SMS provider is not configured', { code: 'SMS_NOT_CONFIGURED' });
    }
    console.log(`[sms:console] to=${maskPhone(phone)} :: ${text}`);
    return { provider: 'console', dev: true };
  }
  if (!digits) {
    throw new SmsError('A valid phone number is required', { code: 'SMS_INVALID_RECIPIENT' });
  }

  const primaryGateway = gatewayFor(kind);
  let primaryError = null;
  try {
    const res = await postBulkSms(digits, text, primaryGateway);
    const skippedMe = Array.isArray(res.skipped) && res.skipped.some((n) => sameRecipient(n, phone));
    if (skippedMe) {
      primaryError = new SmsError(`Recipient not reachable on ${primaryGateway}`, {
        code: 'SMS_ROUTE_SKIPPED',
        providerCode: 'SKIPPED',
        gateway: primaryGateway,
        skipped: res.skipped,
      });
    } else {
      console.log(
        `[sms] sent kind=${kind} to=${maskPhone(phone)} gateway=${res.gatewayUsed} messageId=${res.messageId || 'n/a'}`
      );
      return res;
    }
  } catch (err) {
    primaryError = err;
  }

  // OTP fallback: transactional route may skip a network/recipient — retry once on the bulk route.
  const fallbackGateway = (process.env.BULKSMS_OTP_FALLBACK_GATEWAY || 'direct-refund').trim() || 'direct-refund';
  const retryable = primaryError.code === 'SMS_ROUTE_SKIPPED' || primaryError.providerCode === 'ROUTE_UNAVAILABLE' || primaryError.code === 'SMS_TIMEOUT';
  if (kind === 'otp' && primaryGateway !== fallbackGateway && retryable && primaryError.providerCode !== 'BSNG-2013') {
    try {
      const res = await postBulkSms(digits, text, fallbackGateway);
      const skippedMe = Array.isArray(res.skipped) && res.skipped.some((n) => sameRecipient(n, phone));
      if (!skippedMe) {
        console.warn(
          `[sms] OTP delivered via fallback gateway=${fallbackGateway} after ${primaryError.code} on ${primaryGateway}`
        );
        return res;
      }
    } catch (fallbackErr) {
      console.error(
        `[sms] OTP fallback failed for ${maskPhone(phone)} gateway=${fallbackGateway}: ${fallbackErr.message}${
          fallbackErr.providerCode ? ` (${fallbackErr.providerCode})` : ''
        }`
      );
    }
  }

  console.error(
    `[sms] failed kind=${kind} to=${maskPhone(phone)} gateway=${primaryGateway}: ${primaryError.message}${
      primaryError.providerCode ? ` (${primaryError.providerCode})` : ''
    }`
  );
  throw primaryError;
}

/** Low-level read helpers used by `npm run sms:check` and diagnostics. */
async function bulkSmsGet(pathname) {
  if (!apiToken()) throw new SmsError('BULKSMS_API_TOKEN is not configured', { code: 'SMS_NOT_CONFIGURED' });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  try {
    const res = await fetch(`${apiBase()}${pathname}`, {
      headers: { Authorization: `Bearer ${apiToken()}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.status === 'error') {
      const msg = (json && (json.message || (json.error && json.error.message))) || `HTTP ${res.status}`;
      throw new SmsError(msg, { code: 'SMS_PROVIDER_ERROR', httpStatus: res.status, providerCode: (json && json.code) || '' });
    }
    return json;
  } catch (err) {
    if (err instanceof SmsError) throw err;
    const aborted = err && (err.name === 'AbortError' || /aborted/i.test(String(err.message || '')));
    throw new SmsError(aborted ? 'BulkSMSNigeria request timed out' : 'BulkSMSNigeria is unreachable', {
      code: aborted ? 'SMS_TIMEOUT' : 'SMS_NETWORK',
    });
  } finally {
    clearTimeout(timer);
  }
}

async function getBulkSmsAccount() {
  return bulkSmsGet('/account');
}

async function getBulkSmsBalance() {
  return bulkSmsGet('/balance');
}

async function getBulkSmsSenderIds() {
  return bulkSmsGet('/sender-ids');
}

/** Masked, secret-free provider status for /api/v1/health and admin. */
function smsStatus() {
  return {
    provider: smsConfigured() ? 'bulksms' : 'console',
    configured: smsConfigured(),
    senderId: senderId(),
    sandbox: isSandbox(),
    otpGateway: gatewayFor('otp'),
    reminderGateway: gatewayFor('reminder'),
  };
}

module.exports = {
  sendSms,
  smsConfigured,
  smsEndpoint,
  gatewayFor,
  senderId,
  isSandbox,
  smsStatus,
  SmsError,
  getBulkSmsAccount,
  getBulkSmsBalance,
  getBulkSmsSenderIds,
};
