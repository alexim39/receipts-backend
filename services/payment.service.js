const crypto = require('crypto');
const WebhookEvent = require('../models/WebhookEvent');
const User = require('../models/User');
const { activatePro } = require('./plan.service');
const { AppError } = require('../utils/AppError');
const { proPriceMinor, proPriceNgn, clientUrl, PRO_PERIOD_DAYS } = require('../utils/constants');

/** Paystack secret key — accepts both PAYSTACK_SECRET_KEY and the legacy PAYSTACKTOKEN name. */
function paystackKey() {
  return (process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACKTOKEN || '').trim();
}

function paystackConfigured() {
  return !!paystackKey();
}

function paystackHeaders() {
  return {
    Authorization: `Bearer ${paystackKey()}`,
    'Content-Type': 'application/json',
  };
}

/**
 * Initialize a Paystack transaction for the Pro plan.
 * Returns { authorizationUrl, reference }.
 */
async function initializeUpgrade(user) {
  if (!paystackConfigured()) {
    throw new AppError(
      503,
      'PAYMENTS_NOT_CONFIGURED',
      "Online card payments aren't set up yet. Please contact support on WhatsApp to upgrade to Pro.",
      { meta: { supportWhatsapp: process.env.SUPPORT_WHATSAPP || '' } }
    );
  }
  const reference = `ro_${String(user._id).slice(-8)}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const email = user.email || `user${String(user.phone).replace(/\D/g, '')}@receipts.online`;

  let response;
  try {
    response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: paystackHeaders(),
      body: JSON.stringify({
        email,
        amount: proPriceMinor(),
        currency: 'NGN',
        reference,
        metadata: { userId: String(user._id), purpose: 'receipts-online-pro' },
        callback_url: `${clientUrl()}/upgrade?reference=${reference}`,
      }),
    });
  } catch (err) {
    console.error('[paystack] initialize network error:', err.message);
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not reach the payment provider. Please try again.');
  }

  const data = await response.json().catch(() => null);
  if (!response.ok || !data || !data.status || !data.data || !data.data.authorization_url) {
    console.error('[paystack] initialize failed:', data && data.message);
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not start the payment. Please try again.');
  }
  return { authorizationUrl: data.data.authorization_url, reference: data.data.reference || reference };
}

/**
 * Verify a transaction server-side with Paystack and activate Pro when valid.
 */
async function verifyUpgrade(user, reference) {
  if (!paystackConfigured()) {
    throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', "Online card payments aren't set up yet. Please contact support on WhatsApp to upgrade to Pro.");
  }
  if (!reference || typeof reference !== 'string' || !/^[A-Za-z0-9_\-]{3,100}$/.test(reference)) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'We could not verify this payment. Please contact support if you were charged.');
  }

  let response;
  try {
    response = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${paystackKey()}` },
    });
  } catch (err) {
    console.error('[paystack] verify network error:', err.message);
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not reach the payment provider. Please try again.');
  }

  const data = await response.json().catch(() => null);
  const tx = data && data.data;
  if (!response.ok || !data || !data.status || !tx || tx.status !== 'success') {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'We could not confirm this payment yet. If you were charged, please contact support.');
  }

  const metaUserId = tx.metadata && String(tx.metadata.userId || '');
  if (metaUserId !== String(user._id)) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'This payment does not belong to your account.');
  }
  if (Number(tx.amount) < proPriceMinor()) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'The amount paid does not match the Pro plan price.');
  }

  return activatePro(user, PRO_PERIOD_DAYS);
}

function verifyWebhookSignature(rawBody, signature) {
  if (!paystackConfigured() || !signature || !rawBody) return false;
  const expected = crypto.createHmac('sha512', paystackKey()).update(rawBody).digest('hex');
  const a = Buffer.from(String(signature));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Process a verified Paystack webhook event. Returns { received: true }.
 * Only charge.success events that belong to a Receipts.online user activate Pro.
 */
async function processWebhookEvent(event) {
  if (!event || !event.event) return { received: true };
  const eventId = String(event.data && event.data.id ? `${event.event}:${event.data.id}` : event.event + ':' + (event.data && event.data.reference || 'unknown'));

  // Dedupe by event id (unique index). Ignore duplicates quietly.
  try {
    await WebhookEvent.create({ eventId, provider: 'paystack', type: event.event });
  } catch (err) {
    if (err && err.code === 11000) return { received: true };
    throw err;
  }

  if (event.event === 'charge.success' && event.data) {
    const data = event.data;
    const meta = data.metadata || {};
    const userId = meta.userId;
    if (meta.purpose === 'receipts-online-pro' && userId && Number(data.amount) >= proPriceMinor()) {
      const user = await User.findById(userId);
      if (user) await activatePro(user, PRO_PERIOD_DAYS);
    }
  }
  return { received: true };
}

module.exports = {
  paystackConfigured,
  initializeUpgrade,
  verifyUpgrade,
  verifyWebhookSignature,
  processWebhookEvent,
  proPriceNgn,
};
