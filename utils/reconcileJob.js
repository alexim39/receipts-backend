/**
 * Hourly reconciliation job (cron at :20 every hour, Africa/Lagos):
 *  1. Retries failed/stale Paystack webhook events (durable inbox).
 *  2. Releases stale PlanOrder processing locks, and for checkouts still pending after 30 minutes
 *     re-checks Paystack: successful payment → settle the order exactly once; failed/abandoned → mark failed.
 *  3. Sweeps the last 2 hours of successful Paystack transactions and credits any invoice payment
 *     whose webhook never arrived ("I paid but my receipt didn't update").
 * Everything is idempotent (same reference guard as webhook/verify), so overlapping runs are safe.
 */
const cron = require('node-cron');
const PlanOrder = require('../models/PlanOrder');
const logger = require('./logger');
const paystack = require('../services/paystack.service');
const paymentService = require('../services/payment.service');

let task = null;
let running = false;

async function settleStalePlanOrders(now = new Date()) {
  const result = { reset: 0, checked: 0, settled: 0, failed: 0 };
  const staleBefore = new Date(now.getTime() - 5 * 60 * 1000);
  const reset = await PlanOrder.updateMany(
    { status: 'processing', processingAt: { $lt: staleBefore } },
    { $set: { status: 'pending', processingAt: null } }
  );
  result.reset = reset.modifiedCount || 0;

  if (!paystack.paystackConfigured()) return result;
  const cutoff = new Date(now.getTime() - 30 * 60 * 1000);
  const pending = await PlanOrder.find({
    status: 'pending',
    amountDueMinor: { $gt: 0 },
    providerReference: { $ne: '' },
    createdAt: { $lt: cutoff },
  })
    .sort({ createdAt: 1 })
    .limit(25);

  for (const order of pending) {
    result.checked += 1;
    try {
      const tx = await paystack.verifyTransaction(order.providerReference || order.reference);
      const status = String((tx && tx.status) || '').toLowerCase();
      if (status === 'success') {
        const meta = tx.metadata || {};
        const ok =
          Number(tx.amount) >= Number(order.amountDueMinor) &&
          (!meta.userId || String(meta.userId) === String(order.userId)) &&
          (!meta.orderReference || String(meta.orderReference) === String(order.reference)) &&
          (!tx.currency || String(tx.currency).toUpperCase() === 'NGN');
        if (ok) {
          await paymentService.settlePlanOrder(order._id, { wait: false });
          result.settled += 1;
        }
      } else if (['failed', 'abandoned', 'reversed'].includes(status)) {
        const upd = await PlanOrder.updateOne(
          { _id: order._id, status: 'pending' },
          { $set: { status: 'failed', processingAt: null } }
        );
        if (upd.modifiedCount) result.failed += 1;
      }
    } catch (err) {
      logger.warn('plan order reconcile check failed', {
        event: 'reconcile_plan_order',
        reference: order.reference,
        error: err.message,
      });
    }
  }
  return result;
}

async function sweepRecentTransactions(now = new Date()) {
  const result = { scanned: 0, applied: 0, errors: 0 };
  if (!paystack.paystackConfigured()) return result;
  const from = new Date(now.getTime() - 2 * 60 * 60 * 1000);
  let txs;
  try {
    txs = await paystack.listTransactions({ from, to: now, perPage: 100 });
  } catch (err) {
    logger.warn('transaction sweep skipped', { event: 'reconcile_tx_list', error: err.message });
    return { ...result, skipped: true };
  }
  result.scanned = txs.length;
  for (const tx of txs) {
    const meta = (tx && tx.metadata) || {};
    if (meta.purpose !== 'invoice-payment' && meta.purpose !== 'receipts-online-pro') continue;
    try {
      if (meta.purpose === 'receipts-online-pro') {
        // Only settle plan orders that exist and are not applied yet (never double-extend legacy plans).
        const order = await PlanOrder.findOne({
          $or: [{ reference: meta.orderReference || tx.reference }, { providerReference: tx.reference }],
        });
        if (!order || order.status === 'applied') continue;
      }
      await paymentService.handleWebhookEvent({ event: 'charge.success', data: tx });
      result.applied += 1;
    } catch (err) {
      result.errors += 1;
      logger.warn('transaction sweep failed for transaction', {
        event: 'reconcile_tx',
        reference: tx && tx.reference,
        error: err.message,
      });
    }
  }
  return result;
}

async function runHourlyReconcile(now = new Date()) {
  const webhooks = await paymentService
    .retryFailedWebhooks()
    .catch((err) => ({ retried: 0, recovered: 0, error: err.message }));
  const planOrders = await settleStalePlanOrders(now).catch((err) => ({ error: err.message }));
  const transactions = await sweepRecentTransactions(now).catch((err) => ({ error: err.message }));
  return { ranAt: now.toISOString(), webhooks, planOrders, transactions };
}

function startHourlyReconcile() {
  if (task) return task;
  task = cron.schedule(
    '20 * * * *',
    async () => {
      if (running) return;
      running = true;
      try {
        const summary = await runHourlyReconcile();
        logger.info('hourly reconcile', { event: 'reconcile_hourly', ...summary });
      } catch (err) {
        logger.error('hourly reconcile failed', { event: 'reconcile_hourly', error: err.message });
      } finally {
        running = false;
      }
    },
    { timezone: 'Africa/Lagos' }
  );
  return task;
}

function stopHourlyReconcile() {
  if (task) {
    task.stop();
    task = null;
  }
}

module.exports = {
  startHourlyReconcile,
  stopHourlyReconcile,
  runHourlyReconcile,
  settleStalePlanOrders,
  sweepRecentTransactions,
};
