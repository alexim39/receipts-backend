const crypto = require('crypto');
const WebhookEvent = require('../models/WebhookEvent');
const User = require('../models/User');
const { activatePlan } = require('./plan.service');
const { tierPriceMinor, tierPeriodDays } = require('./entitlements');
const { AppError } = require('../utils/AppError');
const { proPriceNgn, clientUrl, PAID_PLAN_IDS } = require('../utils/constants');
const paystack = require('./paystack.service');
const onlinePayments = require('./onlinePayment.service');

function normalizeOrder(body = {}) {
  const tier = PAID_PLAN_IDS.includes(body.tier) ? body.tier : 'pro';
  const period = body.period === 'annual' ? 'annual' : 'monthly';
  return { tier, period };
}

const paystackConfigured = paystack.paystackConfigured;
const verifyWebhookSignature = paystack.verifyWebhookSignature;

/**
 * Initialize a Paystack transaction for a paid tier (defaults to Pro monthly).
 * Returns { authorizationUrl, reference, tier, period }.
 */
async function initializeUpgrade(user, body = {}) {
  const { tier, period } = normalizeOrder(body);
  if (!paystackConfigured()) {
    throw new AppError(
      503,
      'PAYMENTS_NOT_CONFIGURED',
      "Online card payments aren't set up yet. Please contact support on WhatsApp to upgrade.",
      { meta: { supportWhatsapp: process.env.SUPPORT_WHATSAPP || '' } }
    );
  }
  const amountMinor = tierPriceMinor(tier, period);
  const reference = `ro_${String(user._id).slice(-8)}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const email = user.email || `user${String(user.phone).replace(/\D/g, '')}@receipts.online`;

  let data;
  try {
    data = await paystack.initializeTransaction({
      email,
      amount: amountMinor,
      currency: 'NGN',
      reference,
      metadata: { userId: String(user._id), purpose: 'receipts-online-pro', tier, period },
      callback_url: `${clientUrl()}/upgrade?reference=${reference}`,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[paystack] initialize failed:', err.message);
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not start the payment. Please try again.');
  }
  if (!data || !data.authorization_url) {
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not start the payment. Please try again.');
  }
  return {
    authorizationUrl: data.authorization_url,
    reference: data.reference || reference,
    tier,
    period,
  };
}

/**
 * Verify a transaction server-side with Paystack and activate the purchased tier when valid.
 */
async function verifyUpgrade(user, reference) {
  if (!paystackConfigured()) {
    throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', "Online card payments aren't set up yet. Please contact support on WhatsApp to upgrade.");
  }
  if (!reference || typeof reference !== 'string' || !/^[A-Za-z0-9_\-]{3,100}$/.test(reference)) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'We could not verify this payment. Please contact support if you were charged.');
  }

  let tx;
  try {
    tx = await paystack.verifyTransaction(reference);
  } catch (err) {
    if (err instanceof paystack.PaystackError) {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'We could not confirm this payment yet. If you were charged, please contact support.');
    }
    if (err instanceof AppError) throw err;
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not reach the payment provider. Please try again.');
  }
  if (!tx || tx.status !== 'success') {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'We could not confirm this payment yet. If you were charged, please contact support.');
  }

  const metaUserId = tx.metadata && String(tx.metadata.userId || '');
  if (metaUserId !== String(user._id)) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'This payment does not belong to your account.');
  }
  const { tier, period } = normalizeOrder(tx.metadata || {});
  if (Number(tx.amount) < tierPriceMinor(tier, period)) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'The amount paid does not match the plan price.');
  }

  return activatePlan(user, tier, { period, days: tierPeriodDays(tier, period) });
}

/**
 * Process a verified Paystack webhook event. Returns { received: true }.
 * Handles:
 *  - charge.success with purpose 'receipts-online-pro' → activate/extend the purchased plan
 *  - charge.success with purpose 'invoice-payment' → credit the invoice (receipt conversion on full payment)
 *  - refund.processed / charge.refunded → reverse the matching online payment
 *  - dispute events → logged for manual review (no automatic reversal)
 */
async function processWebhookEvent(event) {
  if (!event || !event.event) return { received: true };
  const dataObj = event.data || {};
  const eventId = String(
    dataObj.id ? `${event.event}:${dataObj.id}` : `${event.event}:${dataObj.reference || dataObj.transaction_reference || 'unknown'}`
  );

  // Dedupe by event id (unique index). Ignore duplicates quietly.
  try {
    await WebhookEvent.create({ eventId, provider: 'paystack', type: event.event });
  } catch (err) {
    if (err && err.code === 11000) return { received: true };
    throw err;
  }

  try {
    if (event.event === 'charge.success' && event.data) {
      const data = event.data;
      const meta = data.metadata || {};
      if (meta.purpose === 'receipts-online-pro') {
        const userId = meta.userId;
        const { tier, period } = normalizeOrder(meta);
        if (userId && Number(data.amount) >= tierPriceMinor(tier, period)) {
          const user = await User.findById(userId);
          if (user) await activatePlan(user, tier, { period, days: tierPeriodDays(tier, period) });
        }
      } else if (meta.purpose === 'invoice-payment') {
        const result = await onlinePayments.settleOnlinePaymentFromData(data);
        console.log(
          `[paystack] online invoice payment ref=${result.reference} invoice=${result.invoice && result.invoice.invoiceNumber} status=${result.invoice && result.invoice.status}${result.replayed ? ' (already credited)' : ''}`
        );
      }
    } else if (event.event === 'refund.processed' || event.event === 'charge.refunded') {
      const reference =
        dataObj.transaction_reference ||
        dataObj.reference ||
        (dataObj.transaction && dataObj.transaction.reference) ||
        '';
      if (reference) {
        await onlinePayments.reverseOnlinePaymentByReference(reference, event.event);
      }
    } else if (String(event.event).startsWith('charge.dispute')) {
      const reference = (dataObj.transaction && dataObj.transaction.reference) || dataObj.reference || '';
      console.warn(`[paystack] dispute event ${event.event} reference=${reference} — review in the Paystack dashboard`);
    }
  } catch (err) {
    // Never fail the webhook acknowledgement for a business-rule mismatch; log for follow-up.
    console.error(`[paystack] webhook ${event.event} processing error: ${err.message}`);
    try {
      const meta = (event.data && event.data.metadata) || {};
      if (event.event === 'charge.success' && meta.purpose === 'invoice-payment' && event.data && event.data.reference) {
        await onlinePayments.flagPayment({
          kind: 'invalid_payment',
          reference: String(event.data.reference),
          invoiceId: meta.invoiceId,
          invoiceNumber: meta.invoiceNumber || '',
          businessId: meta.businessId,
          userId: meta.userId,
          amountMinor: Number(event.data.amount) || 0,
          currency: event.data.currency || '',
          details: { event: event.event, error: String(err.message || err).slice(0, 200) },
        });
      }
    } catch (flagErr) {
      console.error(`[paystack] webhook flag error: ${flagErr.message}`);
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
