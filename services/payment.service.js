const crypto = require('crypto');
const WebhookEvent = require('../models/WebhookEvent');
const User = require('../models/User');
const PlanOrder = require('../models/PlanOrder');
const planService = require('./plan.service');
const { tierPriceMinor, tierPeriodDays } = require('./entitlements');
const { AppError } = require('../utils/AppError');
const { proPriceNgn, paystackCallbackBaseUrl, PAID_PLAN_IDS } = require('../utils/constants');
const { safeUser } = require('../utils/user');
const paystack = require('./paystack.service');
const onlinePayments = require('./onlinePayment.service');

function normalizeOrder(body = {}) {
  const tier = PAID_PLAN_IDS.includes(body.tier) ? body.tier : 'pro';
  const period = body.period === 'annual' ? 'annual' : 'monthly';
  return { tier, period };
}

const paystackConfigured = paystack.paystackConfigured;
const verifyWebhookSignature = paystack.verifyWebhookSignature;
const verifyWebhookRequest = paystack.verifyWebhookRequest;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Safe order summary returned to the client / stored in logs. */
function orderSummary(order) {
  if (!order) return null;
  const obj = typeof order.toObject === 'function' ? order.toObject() : order;
  return {
    reference: obj.reference,
    changeType: obj.changeType,
    fromTier: obj.fromTier,
    fromPeriod: obj.fromPeriod,
    toTier: obj.toTier,
    toPeriod: obj.toPeriod,
    tierName: obj.toTier ? obj.toTier.charAt(0).toUpperCase() + obj.toTier.slice(1) : '',
    listPriceMinor: obj.listPriceMinor,
    creditMinor: obj.creditMinor || 0,
    amountDueMinor: obj.amountDueMinor || 0,
    periodDays: obj.periodDays,
    currency: obj.currency || 'NGN',
    status: obj.status,
    newRenewsAt: obj.newRenewsAt || null,
    appliedAt: obj.appliedAt || null,
    createdAt: obj.createdAt || null,
  };
}

async function findOrderByReference(reference) {
  const ref = String(reference || '').trim();
  if (!ref) return null;
  return PlanOrder.findOne({ $or: [{ reference: ref }, { providerReference: ref }] });
}

function createOrderFromQuote(user, quote, reference) {
  return PlanOrder.create({
    reference,
    userId: user._id,
    changeType: quote.changeType,
    fromTier: quote.fromTier,
    fromPeriod: quote.fromPeriod,
    fromRenewsAt: quote.fromRenewsAt,
    toTier: quote.tier,
    toPeriod: quote.period,
    listPriceMinor: quote.listPriceMinor,
    creditMinor: quote.creditMinor,
    amountDueMinor: quote.amountDueMinor,
    periodDays: quote.periodDays,
    preserveTrial: !!quote.preserveTrial,
    trialEndsAt: quote.trialEndsAt || null,
  });
}

/**
 * Atomically apply a pending PlanOrder exactly once.
 * Only the worker that wins `pending → processing` mutates the user; concurrent verify/webhook
 * calls either wait for the applied order or return without doing anything (wait: false).
 */
async function settlePlanOrder(orderId, { wait = true } = {}) {
  let order = await PlanOrder.findById(orderId);
  if (!order) throw new AppError(404, 'NOT_FOUND', 'We could not find that checkout.');
  if (order.status === 'applied') {
    return { order, user: await User.findById(order.userId) };
  }
  if (order.status === 'failed') {
    throw new AppError(409, 'CHECKOUT_INACTIVE', 'This checkout is no longer active. Please start the upgrade again.');
  }

  let claimed = await PlanOrder.findOneAndUpdate(
    { _id: order._id, status: 'pending' },
    { $set: { status: 'processing', processingAt: new Date() } },
    { new: true }
  );

  if (!claimed) {
    if (!wait) return null; // another worker is already applying it
    for (let i = 0; i < 40; i += 1) {
      await sleep(100);
      const fresh = await PlanOrder.findById(order._id);
      if (!fresh) break;
      if (fresh.status === 'applied') return { order: fresh, user: await User.findById(fresh.userId) };
      if (fresh.status === 'failed') {
        throw new AppError(409, 'CHECKOUT_INACTIVE', 'This checkout is no longer active. Please start the upgrade again.');
      }
      if (fresh.status === 'pending') {
        claimed = await PlanOrder.findOneAndUpdate(
          { _id: fresh._id, status: 'pending' },
          { $set: { status: 'processing', processingAt: new Date() } },
          { new: true }
        );
        if (claimed) break;
      }
    }
    if (!claimed) {
      throw new AppError(409, 'PAYMENT_PROCESSING', 'We are still activating your plan — please wait a moment and refresh this page.');
    }
  }

  try {
    const user = await User.findById(claimed.userId);
    if (!user) throw new AppError(404, 'NOT_FOUND', 'We could not find the account for this checkout.');
    await planService.applyPlanOrder(user, claimed, new Date());
    claimed.status = 'applied';
    claimed.appliedAt = new Date();
    claimed.newRenewsAt = user.planRenewsAt;
    claimed.processingAt = null;
    await claimed.save();
    return { order: claimed, user };
  } catch (err) {
    // Release the claim so a retry can apply the already-paid order.
    await PlanOrder.updateOne({ _id: claimed._id, status: 'processing' }, { $set: { status: 'pending', processingAt: null } }).catch(() => {});
    throw err;
  }
}

/**
 * Initialize a plan purchase/change checkout.
 *
 * - Computes a fair quote (prorated unused-time credit for upgrades, trial preservation, etc.).
 * - Rejects mid-cycle downshifts (lower tier, annual→monthly) with 409 PLAN_CHANGE_NOT_ALLOWED.
 * - Stores the frozen quote as a PlanOrder so the charged amount and renewal date cannot drift.
 * - Calls Paystack for the amount due today (may be less than the list price, or ₦0 when the
 *   unused credit fully covers the new plan — in that case the change is applied immediately).
 */
async function initializeUpgrade(user, body = {}) {
  const quote = planService.quotePlanChange(user, body);
  if (!quote.allowed) {
    throw new AppError(409, 'PLAN_CHANGE_NOT_ALLOWED', quote.blockedReason || 'This plan change is not available right now.', {
      meta: { quote },
    });
  }

  const reference = `ro_${String(user._id).slice(-8)}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const order = await createOrderFromQuote(user, quote, reference);

  // Credit covers the new plan in full: no payment needed — apply immediately.
  if (quote.amountDueMinor === 0) {
    try {
      const settled = await settlePlanOrder(order._id, { wait: true });
      return {
        applied: true,
        authorizationUrl: null,
        reference,
        tier: quote.tier,
        period: quote.period,
        amountDueMinor: 0,
        creditMinor: quote.creditMinor,
        quote,
        order: orderSummary(settled.order),
        user: safeUser(settled.user),
      };
    } catch (err) {
      await PlanOrder.updateOne({ _id: order._id, status: { $in: ['pending', 'processing'] } }, { $set: { status: 'failed', processingAt: null } }).catch(() => {});
      throw err;
    }
  }

  if (!paystackConfigured()) {
    order.status = 'failed';
    await order.save().catch(() => {});
    throw new AppError(
      503,
      'PAYMENTS_NOT_CONFIGURED',
      "Online card payments aren't set up yet. Please contact support on WhatsApp to upgrade.",
      { meta: { supportWhatsapp: process.env.SUPPORT_WHATSAPP || '' } }
    );
  }

  const email = user.email || `user${String(user.phone).replace(/\D/g, '')}@receipts.online`;
  let data;
  try {
    data = await paystack.initializeTransaction({
      email,
      amount: quote.amountDueMinor,
      currency: 'NGN',
      reference,
      metadata: {
        userId: String(user._id),
        purpose: 'receipts-online-pro',
        tier: quote.tier,
        period: quote.period,
        orderReference: reference,
        amountDueMinor: quote.amountDueMinor,
        creditMinor: quote.creditMinor,
      },
      callback_url: `${paystackCallbackBaseUrl()}/upgrade?reference=${reference}`,
    });
    if (!data || !data.authorization_url) {
      throw new Error('Paystack did not return an authorization_url');
    }
  } catch (err) {
    order.status = 'failed';
    await order.save().catch(() => {});
    if (err instanceof AppError) throw err;
    console.error('[paystack] initialize failed:', err.message);
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not start the payment. Please try again.');
  }

  const providerReference = data.reference || reference;
  order.providerReference = providerReference;
  await order.save();

  return {
    applied: false,
    authorizationUrl: data.authorization_url,
    reference: providerReference,
    tier: quote.tier,
    period: quote.period,
    amountDueMinor: quote.amountDueMinor,
    creditMinor: quote.creditMinor,
    quote,
    order: orderSummary(order),
  };
}

/**
 * Verify a checkout reference with Paystack and apply the frozen PlanOrder exactly once.
 * Idempotent: repeated verify calls or a verify + webhook race never extend a plan twice.
 * Falls back to the legacy direct-activation path when no PlanOrder exists for the reference
 * (e.g. older webhooks/tests without an order record).
 */
async function verifyUpgrade(user, reference) {
  if (!reference || typeof reference !== 'string' || !/^[A-Za-z0-9_\-]{3,100}$/.test(reference)) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'We could not verify this payment. Please contact support if you were charged.');
  }

  const order = await findOrderByReference(reference);
  if (order) {
    if (String(order.userId) !== String(user._id)) {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'This payment does not belong to your account.');
    }
    if (order.status === 'applied') {
      const freshUser = (await User.findById(user._id)) || user;
      return { user: freshUser, order: orderSummary(order) };
    }
    if (order.status === 'failed') {
      throw new AppError(409, 'CHECKOUT_INACTIVE', 'This checkout is no longer active. Please start the upgrade again.');
    }
    if (Number(order.amountDueMinor) === 0) {
      const settled = await settlePlanOrder(order._id, { wait: true });
      return { user: settled.user, order: orderSummary(settled.order) };
    }
    if (!paystackConfigured()) {
      throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', "Online card payments aren't set up yet. Please contact support on WhatsApp to upgrade.");
    }

    let tx;
    try {
      tx = await paystack.verifyTransaction(order.providerReference || reference);
    } catch (err) {
      if (err instanceof paystack.PaystackError) {
        throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'We could not confirm this payment yet. Please contact support.');
      }
      if (err instanceof AppError) throw err;
      throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not reach the payment provider. Please try again.');
    }
    if (!tx || tx.status !== 'success') {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'We could not confirm this payment yet. Please contact support.');
    }
    if (String(tx.currency || 'NGN').toUpperCase() !== 'NGN') {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'Unsupported payment currency.');
    }
    const meta = tx.metadata || {};
    if (String(meta.userId || '') !== String(user._id)) {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'This payment does not belong to your account.');
    }
    if (String(meta.orderReference || '') !== String(order.reference)) {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'This payment does not match this checkout.');
    }
    if (meta.tier && meta.tier !== order.toTier) {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'This payment does not match this checkout.');
    }
    if (meta.period && meta.period !== order.toPeriod) {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'This payment does not match this checkout.');
    }
    if (Number(tx.amount) < Number(order.amountDueMinor)) {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'The amount paid does not match this checkout.');
    }
    const settled = await settlePlanOrder(order._id, { wait: true });
    return { user: settled.user, order: orderSummary(settled.order) };
  }

  /* Legacy path: no PlanOrder record (direct full-price activation / old tests). */
  if (!paystackConfigured()) {
    throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', "Online card payments aren't set up yet. Please contact support on WhatsApp to upgrade.");
  }
  let tx;
  try {
    tx = await paystack.verifyTransaction(reference);
  } catch (err) {
    if (err instanceof paystack.PaystackError) {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'We could not confirm this payment yet. Please contact support.');
    }
    if (err instanceof AppError) throw err;
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not reach the payment provider. Please try again.');
  }
  if (!tx || tx.status !== 'success') {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'We could not confirm this payment yet. Please contact support.');
  }
  const metaUserId = tx.metadata && String(tx.metadata.userId || '');
  if (metaUserId !== String(user._id)) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'This payment does not belong to your account.');
  }
  const { tier, period } = normalizeOrder(tx.metadata || {});
  if (Number(tx.amount) < tierPriceMinor(tier, period)) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'The amount paid does not match the plan price.');
  }
  const updated = await planService.activatePlan(user, tier, { period, days: tierPeriodDays(tier, period) });
  return { user: updated, order: null };
}

/**
 * Process a verified Paystack webhook event. Returns { received: true }.
 * Handles:
 *  - charge.success with purpose 'receipts-online-pro' → settle the matching PlanOrder (idempotent)
 *    or legacy direct activation when no order exists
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
        const orderRef = String(meta.orderReference || data.reference || '');
        const order = orderRef ? await findOrderByReference(orderRef) : null;
        if (order) {
          const amountOk = Number(data.amount) >= Number(order.amountDueMinor);
          const currencyOk = !data.currency || String(data.currency).toUpperCase() === 'NGN';
          const userOk = String(userId || '') === String(order.userId);
          const refOk = !meta.orderReference || String(meta.orderReference) === String(order.reference);
          const tierOk = !meta.tier || meta.tier === order.toTier;
          const periodOk = !meta.period || meta.period === order.toPeriod;
          if (amountOk && currencyOk && userOk && refOk && tierOk && periodOk) {
            const settled = await settlePlanOrder(order._id, { wait: false });
            if (settled) {
              console.log(`[paystack] plan order applied ref=${order.reference} user=${order.userId} ${order.changeType} → ${order.toTier}/${order.toPeriod}`);
            }
          } else {
            console.warn(`[paystack] plan webhook mismatch for ref=${orderRef} — not applied`);
          }
        } else {
          // Legacy direct webhook (no order record): full-price activation.
          const { tier, period } = normalizeOrder(meta);
          if (userId && Number(data.amount) >= tierPriceMinor(tier, period)) {
            const user = await User.findById(userId);
            if (user) await planService.activatePlan(user, tier, { period, days: tierPeriodDays(tier, period) });
          }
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
  verifyWebhookRequest,
  processWebhookEvent,
  orderSummary,
  proPriceNgn,
};
