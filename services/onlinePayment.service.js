/**
 * Online invoice payments — customers pay the outstanding balance on the public invoice link.
 *
 * Money flow (Paystack split payments):
 *  - Each business connects a Nigerian payout bank account once. We verify the account with
 *    Paystack, then create (or update) a Paystack subaccount for the business.
 *  - At checkout, Paystack charges the customer the invoice balance and splits it:
 *      • Receipts.online keeps its platform fee for the owner's current plan (tier fee bps) via
 *        `transaction_charge` (flat kobo amount), falling back to the subaccount's percentage.
 *      • The business receives the rest directly in its bank account — we never hold merchant funds.
 *      • `bearer: 'subaccount'` makes the merchant's share cover Paystack's transaction fee.
 *  - Payments are credited to the invoice only from a server-verified Paystack transaction
 *    (verify endpoint or signed webhook), never from client input. One reference → one credit
 *    (unique index on payments.providerReference), partial payments are supported and full
 *    payment converts the invoice into a numbered receipt exactly like a manual payment.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const BusinessProfile = require('../models/BusinessProfile');
const User = require('../models/User');
const PaymentAccount = require('../models/PaymentAccount');
const PaymentFlag = require('../models/PaymentFlag');
const notifications = require('./notification.service');
const { AppError } = require('../utils/AppError');
const { summarizePayments } = require('../utils/money');
const { nextNumber } = require('../utils/counter');
const { paystackCallbackBaseUrl } = require('../utils/constants');
const { resolveEntitlements } = require('./entitlements');
const { logAudit } = require('../utils/audit');
const paystack = require('./paystack.service');
const { getPublicState, plainPayments } = require('./invoice.service');

const SUPPORTED_CURRENCY = 'NGN';

const platformConfig = require('./platformConfig.service');

function onlinePaymentsGloballyEnabled() {
  if (!platformConfig.getFeatureFlag('onlinePaymentsEnabled')) return false;
  return String(process.env.ONLINE_PAYMENTS_ENABLED || 'true').toLowerCase() !== 'false';
}

/** Feature is usable: switch on + Paystack configured. */
function onlinePaymentsReady() {
  return onlinePaymentsGloballyEnabled() && paystack.paystackConfigured();
}

function minOnlineAmountMinor() {
  const n = Number(process.env.ONLINE_PAYMENT_MIN_MINOR);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 10000; // ₦100 default
}

function mapProviderError(err) {
  if (err instanceof AppError) return err;
  if (err instanceof paystack.PaystackError) {
    if (err.httpStatus === 401 || err.httpStatus === 403) {
      console.error(`[online-payment] Paystack rejected our credentials (${err.httpStatus}): ${err.message}`);
      return new AppError(503, 'PAYMENT_PROVIDER_ERROR', 'Online payments are temporarily unavailable. Please use bank transfer or contact the business.');
    }
    return new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not reach the payment provider. Please try again.');
  }
  return new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not reach the payment provider. Please try again.');
}

function feeBpsForUser(user) {
  return resolveEntitlements(user).features.onlineFeeBps;
}

/** Receipts.online fee for an amount, in minor units (kobo). */
function platformFeeMinor(amountMinor, feeBps) {
  if (!Number.isFinite(amountMinor) || amountMinor <= 0 || !Number.isFinite(feeBps) || feeBps <= 0) return 0;
  return Math.max(1, Math.round((amountMinor * feeBps) / 10000));
}

/**
 * Record a payment that needs an admin decision (overpayment / mismatched metadata / invalid).
 * One flag per Paystack reference; best-effort — never throws, never blocks settlement logic.
 */
async function flagPayment({ kind, reference, invoiceId = null, invoiceNumber = '', businessId = null, userId = null, customerName = '', amountMinor = 0, currency = 'NGN', details = {} }) {
  const ref = String(reference || '').trim();
  if (!ref) return null;
  try {
    const flag = await PaymentFlag.create({
      kind,
      provider: 'paystack',
      reference: ref,
      invoiceId: mongoose.isValidObjectId(invoiceId) ? invoiceId : null,
      invoiceNumber: String(invoiceNumber || ''),
      businessId: mongoose.isValidObjectId(businessId) ? businessId : null,
      userId: mongoose.isValidObjectId(userId) ? userId : null,
      customerName: String(customerName || ''),
      amountMinor: Number.isInteger(amountMinor) && amountMinor > 0 ? amountMinor : 0,
      currency: String(currency || ''),
      details: details && typeof details === 'object' ? details : {},
      status: 'open',
    });
    console.warn(`[online-payment] flagged ${kind} ref=${ref} amount=${amountMinor} — review in the admin console`);
    return flag;
  } catch (err) {
    if (err && err.code === 11000) return null; // already flagged
    console.error(`[online-payment] could not record flag for ref=${ref}: ${err.message}`);
    return null;
  }
}

function ownerViewPaymentAccount(account) {
  if (!account) return null;
  return {
    status: account.status || 'active',
    provider: account.provider || 'paystack',
    subaccountCode: account.subaccountCode || '',
    businessName: account.businessName || '',
    bankName: account.bankName || '',
    bankCode: account.bankCode || '',
    accountNumber: account.accountNumber || '',
    accountName: account.accountName || '',
    connectedAt: account.connectedAt || null,
    updatedAt: account.updatedAt || null,
  };
}

/* ------------------------------------------------------------------ */
/* Owner payout account management                                     */
/* ------------------------------------------------------------------ */

async function getPaymentAccountSummary(user) {
  const business = await BusinessProfile.findOne({ userId: user._id })
    .select('_id businessName onlinePaymentsEnabled')
    .lean();
  const account = business ? await PaymentAccount.findOne({ businessId: business._id }).lean() : null;
  const ent = resolveEntitlements(user);
  return {
    paymentAccount: ownerViewPaymentAccount(account),
    configured: onlinePaymentsReady(),
    providerReady: paystack.paystackConfigured(),
    featureEnabled: onlinePaymentsGloballyEnabled(),
    acceptOnlinePayments: business ? business.onlinePaymentsEnabled !== false : true,
    feeBps: ent.features.onlineFeeBps,
  };
}

async function listBankOptions() {
  if (!paystack.paystackConfigured()) return { banks: [], configured: false };
  try {
    const banks = await paystack.listBanks();
    return { banks, configured: true };
  } catch (err) {
    throw mapProviderError(err);
  }
}

/**
 * Resolve (and validate) a Nigerian bank account name with Paystack.
 * Shared by the payout-account connect flow and the printed invoice bank-details form
 * (/settings/mirror), which auto-fills the account name as soon as bank + 10-digit NUBAN are known.
 * Never creates a Paystack subaccount or saves anything.
 */
async function resolveBankAccountName({ bankCode, accountNumber }) {
  const code = String(bankCode || '').trim();
  const number = String(accountNumber || '').trim();
  if (!code) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Choose your bank.', {
      fields: { bankCode: 'Choose your bank' },
    });
  }
  if (!/^\d{10}$/.test(number)) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Enter a valid 10-digit account number.', {
      fields: { accountNumber: 'Enter a valid 10-digit account number' },
    });
  }

  let resolved;
  try {
    resolved = await paystack.resolveAccount(number, code);
  } catch (err) {
    if (err instanceof paystack.PaystackError && [400, 404, 422].includes(err.httpStatus)) {
      throw new AppError(422, 'VALIDATION_ERROR', "We couldn't verify that account number for the selected bank. Check the bank and 10-digit account number and try again.", {
        fields: { accountNumber: 'Check the bank and account number and try again' },
      });
    }
    throw mapProviderError(err);
  }

  const accountName = String((resolved && resolved.account_name) || '').trim();
  if (!accountName) {
    throw new AppError(422, 'VALIDATION_ERROR', "We couldn't verify that account number for the selected bank. Check the bank and 10-digit account number and try again.", {
      fields: { accountNumber: 'Check the bank and account number and try again' },
    });
  }
  return {
    bankCode: code,
    accountNumber: number,
    accountName: accountName.slice(0, 160),
  };
}

async function connectPaymentAccount(user, { bankCode, accountNumber, bankName }) {
  if (!onlinePaymentsReady()) {
    throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', "Online payments aren't set up yet. Please try again later or contact support.");
  }
  const business = await BusinessProfile.findOne({ userId: user._id });
  if (!business) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Save your business profile first, then connect your bank account.', {
      fields: { business: 'Save your business profile first' },
    });
  }

  const code = String(bankCode || '').trim();
  const number = String(accountNumber || '').trim();
  if (!/^\d{10}$/.test(number)) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Enter a valid 10-digit account number.', {
      fields: { accountNumber: 'Enter a valid 10-digit account number' },
    });
  }

  // 1) Verify the account name with Paystack before saving anything.
  let resolved;
  try {
    resolved = await paystack.resolveAccount(number, code);
  } catch (err) {
    if (err instanceof paystack.PaystackError && [400, 404, 422].includes(err.httpStatus)) {
      throw new AppError(422, 'VALIDATION_ERROR', "We couldn't verify that account number for the selected bank. Check the bank and 10-digit account number and try again.", {
        fields: { accountNumber: 'Check the bank and account number and try again' },
      });
    }
    throw mapProviderError(err);
  }
  const accountName = String(resolved.account_name || '').trim();
  if (!accountName) {
    throw new AppError(422, 'VALIDATION_ERROR', "We couldn't verify that account number for the selected bank. Check the bank and 10-digit account number and try again.", {
      fields: { accountNumber: 'Check the bank and account number and try again' },
    });
  }

  // 2) Best-effort bank name lookup (never blocks connecting if the bank list call fails).
  let resolvedBankName = String(bankName || '').trim();
  try {
    const banks = await paystack.listBanks();
    const found = banks.find((b) => b.code === code);
    if (found) resolvedBankName = found.name;
  } catch {
    /* keep the client-provided name or the code */
  }
  if (!resolvedBankName) resolvedBankName = `Bank ${code}`;

  // 3) Create or update the Paystack subaccount. Default percentage mirrors the owner's current plan;
  //    each checkout sends an explicit per-plan `transaction_charge` so plan changes apply immediately.
  const ent = resolveEntitlements(user);
  const percentageCharge = Math.max(0, ent.features.onlineFeeBps / 100);
  const contactEmail = user.email || business.email || undefined;
  const contactPhone = (Array.isArray(business.phones) && business.phones[0]) || user.phone || undefined;

  const existing = await PaymentAccount.findOne({ businessId: business._id });
  let subaccount;
  try {
    if (existing && existing.subaccountCode) {
      try {
        subaccount = await paystack.updateSubaccount(existing.subaccountCode, {
          business_name: business.businessName,
          bank_code: code,
          account_number: number,
          percentage_charge: percentageCharge,
          active: true,
        });
      } catch (err) {
        // Subaccount may not exist on this Paystack integration (e.g. domain switch) → create a fresh one.
        if (err instanceof paystack.PaystackError && err.httpStatus === 404) {
          subaccount = await paystack.createSubaccount({
            businessName: business.businessName,
            bankCode: code,
            accountNumber: number,
            percentageCharge,
            email: contactEmail,
            phone: contactPhone,
          });
        } else {
          throw err;
        }
      }
    } else {
      subaccount = await paystack.createSubaccount({
        businessName: business.businessName,
        bankCode: code,
        accountNumber: number,
        percentageCharge,
        email: contactEmail,
        phone: contactPhone,
      });
    }
  } catch (err) {
    throw mapProviderError(err);
  }

  const subaccountCode = String((subaccount && subaccount.subaccount_code) || '').trim();
  if (!subaccountCode) throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not set up your payout account. Please try again.');

  const data = {
    userId: user._id,
    businessId: business._id,
    provider: 'paystack',
    status: 'active',
    subaccountCode,
    businessName: business.businessName || '',
    bankName: resolvedBankName.slice(0, 120),
    bankCode: code,
    accountNumber: number,
    accountName: accountName.slice(0, 160),
    feeBpsAtSync: ent.features.onlineFeeBps,
    connectedAt: new Date(),
  };

  let saved;
  if (existing) {
    Object.assign(existing, data);
    saved = await existing.save();
  } else {
    saved = await PaymentAccount.create(data);
  }

  // Connecting an account turns online payments on for the business's invoice links.
  if (business.onlinePaymentsEnabled === false) {
    business.onlinePaymentsEnabled = true;
    await business.save();
  }
  await logAudit({
    actor: user,
    action: existing ? 'payout_account.update' : 'payout_account.connect',
    entityType: 'PaymentAccount',
    entityId: saved._id,
    businessId: business._id,
    ownerUserId: user._id,
    before: existing ? { subaccountCode: existing.subaccountCode || '', status: existing.status || '' } : null,
    after: { subaccountCode, status: 'active', bankName: data.bankName, accountNumberLast4: number.slice(-4) },
    meta: { provider: 'paystack', feeBps: ent.features.onlineFeeBps },
  });
  return ownerViewPaymentAccount(saved);
}

async function disconnectPaymentAccount(user) {
  const business = await BusinessProfile.findOne({ userId: user._id }).select('_id').lean();
  const account = business ? await PaymentAccount.findOne({ businessId: business._id }) : null;
  if (!account) throw new AppError(404, 'NOT_FOUND', 'No payout account is connected yet.');
  account.status = 'disabled';
  await account.save();
  if (account.subaccountCode) {
    // Best-effort deactivation on Paystack; local state is authoritative if this fails.
    try {
      await paystack.updateSubaccount(account.subaccountCode, { active: false });
    } catch (err) {
      console.warn(`[online-payment] could not deactivate subaccount ${account.subaccountCode}: ${err.message}`);
    }
  }
  await logAudit({
    actor: user,
    action: 'payout_account.disconnect',
    entityType: 'PaymentAccount',
    entityId: account._id,
    businessId: business._id,
    ownerUserId: user._id,
    before: { status: 'active', subaccountCode: account.subaccountCode || '' },
    after: { status: 'disabled' },
    meta: { provider: 'paystack' },
  });
  return ownerViewPaymentAccount(account);
}

/* ------------------------------------------------------------------ */
/* Public payable-invoice checks                                       */
/* ------------------------------------------------------------------ */

async function loadPaymentContext(inv) {
  const [business, owner] = await Promise.all([
    inv.businessId
      ? BusinessProfile.findById(inv.businessId).select('_id businessName onlinePaymentsEnabled').lean()
      : Promise.resolve(null),
    User.findById(inv.userId).select('plan planRenewsAt planPeriod trialEndsAt trialStartedAt trialUsedAt').lean(),
  ]);
  const account = business ? await PaymentAccount.findOne({ businessId: business._id }).lean() : null;
  return { business, owner, account, ent: owner ? resolveEntitlements(owner) : null };
}

function onlineAvailability(inv, ctx) {
  if (!inv) return { ok: false, reason: 'unavailable' };
  if (inv.status === 'PAID' || (inv.balanceDueMinor || 0) <= 0) return { ok: false, reason: 'paid' };
  if (!onlinePaymentsReady()) return { ok: false, reason: 'unconfigured' };
  const currency = (inv.businessSnapshot && inv.businessSnapshot.currencyCode) || 'NGN';
  if (currency !== SUPPORTED_CURRENCY) return { ok: false, reason: 'currency' };
  if ((inv.balanceDueMinor || 0) < minOnlineAmountMinor()) return { ok: false, reason: 'too_small' };
  if (!ctx || !ctx.business || ctx.business.onlinePaymentsEnabled === false) return { ok: false, reason: 'disabled' };
  if (!ctx.account || ctx.account.status !== 'active' || !ctx.account.subaccountCode) return { ok: false, reason: 'no_account' };
  return { ok: true };
}

/** True when the public invoice should show a "Pay online" button. Never throws. */
async function canPayInvoiceOnline(inv) {
  try {
    if (!inv) return false;
    if (!inv.isDeleted && !inv.shareRevoked) {
      // fast pre-checks before touching the DB
      if (inv.status === 'PAID' || (inv.balanceDueMinor || 0) <= 0) return false;
    }
    const ctx = await loadPaymentContext(inv);
    return onlineAvailability(inv, ctx).ok;
  } catch (err) {
    console.error('[online-payment] availability check failed:', err.message);
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Checkout + settlement                                               */
/* ------------------------------------------------------------------ */

async function startOnlinePayment(slug) {
  const state = await getPublicState(slug);
  if (state.state === 'not_found') {
    throw new AppError(404, 'NOT_FOUND', "We couldn't find this invoice. Please check the link and try again.");
  }
  if (state.state === 'gone') {
    throw new AppError(410, 'LINK_UNAVAILABLE', 'This link is no longer available. Please contact the business for a new link.');
  }
  return startOnlinePaymentForInvoice(state.invoice);
}

/**
 * Start a Paystack checkout for an already-authorized invoice (public link or buyer wallet).
 * `callbackUrl` controls where Paystack returns the payer (Paystack appends ?reference=…&trxref=…).
 */
async function startOnlinePaymentForInvoice(inv, options = {}) {
  if (!inv) throw new AppError(404, 'NOT_FOUND', "We couldn't find this invoice.");
  const ctx = await loadPaymentContext(inv);
  const avail = onlineAvailability(inv, ctx);
  if (!avail.ok) {
    if (avail.reason === 'paid') {
      throw new AppError(409, 'INVOICE_ALREADY_PAID', 'This invoice has already been paid. Thank you!');
    }
    if (avail.reason === 'too_small') {
      throw new AppError(409, 'ONLINE_PAYMENT_UNAVAILABLE', 'Online payment is only available for balances of ₦100 or more. Please pay by bank transfer or contact the business.');
    }
    if (avail.reason === 'currency') {
      throw new AppError(409, 'ONLINE_PAYMENT_UNAVAILABLE', 'Online payment is only available for Naira invoices. Please use the bank transfer details or contact the business.');
    }
    throw new AppError(409, 'ONLINE_PAYMENT_UNAVAILABLE', "Online payment isn't available for this invoice right now. Please use the bank transfer details or contact the business.");
  }

  const amountMinor = inv.balanceDueMinor;
  const feeBps = ctx.ent ? ctx.ent.features.onlineFeeBps : 125;
  const feeMinor = platformFeeMinor(amountMinor, feeBps);
  const reference = `roip_${String(inv._id).slice(-8)}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const email =
    options.payerEmail ||
    (inv.customer && inv.customer.email) ||
    `payer-${String(inv.publicSlug || 'invoice').slice(0, 16)}@receipts.online`;
  const callbackUrl = options.callbackUrl || `${paystackCallbackBaseUrl()}/v/${inv.publicSlug}`;

  const payload = {
    email,
    amount: amountMinor,
    currency: SUPPORTED_CURRENCY,
    reference,
    callback_url: callbackUrl,
    metadata: {
      purpose: 'invoice-payment',
      invoiceId: String(inv._id),
      businessId: String(inv.businessId),
      userId: String(inv.userId),
      invoiceNumber: inv.invoiceNumber || '',
      slug: inv.publicSlug,
    },
    subaccount: ctx.account.subaccountCode,
    // The merchant's share covers Paystack's transaction fee; our fee is the flat transaction_charge.
    bearer: 'subaccount',
    ...(feeMinor > 0 ? { transaction_charge: feeMinor } : {}),
    channels: ['card', 'bank', 'ussd', 'bank_transfer', 'qr', 'mobile_money'],
  };

  let data;
  try {
    data = await paystack.initializeTransaction(payload);
  } catch (err) {
    // Very small invoices can leave the subaccount unable to bear Paystack's fee (400 split error).
    // Fall back once to the default bearer without a flat charge so the customer can still pay.
    if (err instanceof paystack.PaystackError && [400, 422].includes(err.httpStatus) && /bearer|split|charge|subaccount|insufficient/i.test(err.message)) {
      console.warn(`[online-payment] subaccount bearer rejected (${err.message}); retrying with default bearer`);
      const fallback = { ...payload, bearer: 'account' };
      delete fallback.transaction_charge;
      try {
        data = await paystack.initializeTransaction(fallback);
      } catch (err2) {
        throw mapProviderError(err2);
      }
    } else {
      throw mapProviderError(err);
    }
  }
  if (!data || !data.authorization_url) {
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'We could not start the payment. Please try again.');
  }
  return {
    authorizationUrl: data.authorization_url,
    reference: data.reference || reference,
    amountMinor,
    feeBps,
    currency: SUPPORTED_CURRENCY,
    next_steps: {
      action: 'redirect_to_paystack',
      authorization_url: data.authorization_url,
      reference: data.reference || reference,
    },
  };
}

function validatePaymentTx(tx) {
  if (!tx || typeof tx !== 'object') {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', "We couldn't confirm this payment yet. If you were charged, please contact support.");
  }
  const status = String(tx.status || '').toLowerCase();
  if (status !== 'success') {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', "We couldn't confirm this payment yet. If you were charged, please contact support.");
  }
  if (String(tx.currency || '').toUpperCase() !== SUPPORTED_CURRENCY) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'Unsupported payment currency.');
  }
  const meta = tx.metadata || {};
  if (meta.purpose !== 'invoice-payment') {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', "This payment isn't an invoice payment.");
  }
  const amount = Number(tx.amount);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'Invalid payment amount.');
  }
  if (!meta.invoiceId || !mongoose.isValidObjectId(meta.invoiceId)) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', "We couldn't match this payment to an invoice.");
  }
  const reference = String(tx.reference || '').trim();
  if (!reference) throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'Missing payment reference.');
  return { meta, amount, reference };
}

/**
 * Credit a verified Paystack transaction to its invoice: supports partial payments,
 * converts to a RECEIPT when fully paid, and is strictly idempotent per provider reference.
 */
async function applyOnlineCredit(invInput, { reference, amountPaidMinor, providerEventId, platformFeeMinor }) {
  const ref = String(reference || '').trim();
  if (!ref) throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'Missing payment reference.');
  if (!Number.isInteger(amountPaidMinor) || amountPaidMinor <= 0) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', 'Invalid payment amount.');
  }
  const invoiceId = invInput && invInput._id ? invInput._id : invInput;

  // Compare-and-swap retry loop: concurrent verify/webhook calls for the same invoice (even with
  // different references) serialize on the invoice __v, so partial payments are never lost.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const inv = await Invoice.findById(invoiceId);
    if (!inv) throw new AppError(404, 'NOT_FOUND', "We couldn't find the invoice for this payment.");

    // Already credited to this invoice (verify call + webhook, or a retried request).
    const existing = (inv.payments || []).find((p) => p.type === 'payment' && p.providerReference === ref);
    if (existing) {
      return { invoice: inv, replayed: true, creditMinor: existing.amountMinor, alreadyPaid: inv.status === 'PAID' };
    }

    // This reference was already credited to some other invoice — never double-credit.
    const elsewhere = await Invoice.findOne({ 'payments.providerReference': ref }).select('_id').lean();
    if (elsewhere) {
      return { invoice: inv, replayed: true, creditMinor: 0, alreadyPaid: (inv.balanceDueMinor || 0) <= 0 };
    }

    const balance = inv.balanceDueMinor || 0;
    if (balance <= 0) {
      console.warn(
        `[online-payment] payment received for already-paid invoice ${inv.invoiceNumber || inv._id} ref=${ref} amount=${amountPaidMinor} — flagged for manual review/refund`
      );
      await flagPayment({
        kind: 'overpayment',
        reference: ref,
        invoiceId: inv._id,
        invoiceNumber: inv.invoiceNumber || '',
        businessId: inv.businessId,
        userId: inv.userId,
        customerName: (inv.customer && inv.customer.name) || '',
        amountMinor: amountPaidMinor,
        currency: (inv.businessSnapshot && inv.businessSnapshot.currencyCode) || 'NGN',
        details: { reason: 'invoice_already_paid', invoiceStatus: inv.status, invoiceNumber: inv.invoiceNumber || '' },
      });
      return { invoice: inv, replayed: false, creditMinor: 0, alreadyPaid: true, extraMinor: amountPaidMinor };
    }

    const creditMinor = Math.min(amountPaidMinor, balance);
    const extraMinor = Math.max(0, amountPaidMinor - balance);
    const feeMinor =
      Number.isInteger(platformFeeMinor) && platformFeeMinor >= 0 ? Math.min(platformFeeMinor, creditMinor) : undefined;
    const before = {
      amountPaidMinor: inv.amountPaidMinor,
      balanceDueMinor: inv.balanceDueMinor,
      status: inv.status,
      documentType: inv.documentType,
    };

    inv.payments.push({
      amountMinor: creditMinor,
      type: 'payment',
      method: 'online',
      reference: ref.slice(0, 120),
      provider: 'paystack',
      providerReference: ref,
      ...(providerEventId ? { providerEventId: String(providerEventId) } : {}),
      ...(feeMinor !== undefined ? { platformFeeMinor: feeMinor } : {}),
    });

    const summary = summarizePayments(inv.grandTotalMinor, inv.payments);
    inv.amountPaidMinor = summary.amountPaidMinor;
    inv.balanceDueMinor = summary.balanceDueMinor;
    inv.status = summary.status;
    inv.lastPaymentMethod = 'online';
    if (inv.status === 'PAID' && inv.documentType === 'INVOICE') {
      inv.documentType = 'RECEIPT';
      inv.receiptNumber = await nextNumber(inv.businessId, 'RCT');
    }

    let updated;
    try {
      updated = await Invoice.findOneAndUpdate(
        { _id: inv._id, __v: inv.__v || 0 },
        {
          $set: {
            payments: plainPayments(inv),
            amountPaidMinor: inv.amountPaidMinor,
            balanceDueMinor: inv.balanceDueMinor,
            status: inv.status,
            lastPaymentMethod: inv.lastPaymentMethod,
            documentType: inv.documentType,
            receiptNumber: inv.receiptNumber || null,
          },
          $inc: { __v: 1 },
        },
        { new: true }
      );
    } catch (err) {
      if (err && err.code === 11000) {
        // Concurrent verify/webhook for the same reference: the other request already credited it.
        const creditedInvoice = await Invoice.findOne({ 'payments.providerReference': ref });
        if (creditedInvoice) {
          return {
            invoice: creditedInvoice,
            replayed: true,
            creditMinor: 0,
            alreadyPaid: creditedInvoice.status === 'PAID',
          };
        }
      }
      throw err;
    }
    if (!updated) continue; // another credit/payment changed the invoice — reread and re-evaluate

    if (extraMinor > 0) {
      console.warn(
        `[online-payment] overpayment on ${updated.invoiceNumber}: paid=${amountPaidMinor} credited=${creditMinor} extra=${extraMinor} ref=${ref} — review/refund`
      );
      await flagPayment({
        kind: 'overpayment',
        reference: ref,
        invoiceId: updated._id,
        invoiceNumber: updated.invoiceNumber || '',
        businessId: updated.businessId,
        userId: updated.userId,
        customerName: (updated.customer && updated.customer.name) || '',
        amountMinor: extraMinor,
        currency: (updated.businessSnapshot && updated.businessSnapshot.currencyCode) || 'NGN',
        details: { reason: 'partial_overpayment', paidMinor: amountPaidMinor, creditedMinor: creditMinor, extraMinor, invoiceNumber: updated.invoiceNumber || '' },
      });
    }

    // Tell the business owner money arrived (durable queue; never blocks settlement).
    notifications
      .notifyPaymentReceived(updated, {
        amountMinor: creditMinor,
        method: 'online',
        reference: ref,
        status: updated.status,
      })
      .catch(() => {});

    await logAudit({
      actorType: 'system',
      actorName: 'paystack-verify',
      action: 'payment.online_credit',
      entityType: 'Invoice',
      entityId: updated._id,
      invoiceId: updated._id,
      invoiceNumber: updated.invoiceNumber,
      businessId: updated.businessId,
      ownerUserId: updated.userId,
      amountMinor: creditMinor,
      currencyCode: (updated.businessSnapshot && updated.businessSnapshot.currencyCode) || 'NGN',
      before,
      after: {
        amountPaidMinor: updated.amountPaidMinor,
        balanceDueMinor: updated.balanceDueMinor,
        status: updated.status,
        documentType: updated.documentType,
        receiptNumber: updated.receiptNumber || null,
      },
      meta: { reference: ref, providerEventId: providerEventId || '', extraMinor, platformFeeMinor: feeMinor ?? null },
    });

    return { invoice: updated, replayed: false, creditMinor, alreadyPaid: false, ...(extraMinor > 0 ? { extraMinor } : {}) };
  }
  throw new AppError(409, 'CONFLICT', 'This invoice was updated by another request at the same time.', {
    fix: 'Retry in a moment.',
    meta: { retry_after: 1 },
  });
}

/** Validate + credit a Paystack transaction object (from verify API or a signed webhook). */
async function settleOnlinePaymentFromData(tx, { expectedInvoiceId } = {}) {
  const { meta, amount, reference } = validatePaymentTx(tx);
  const inv = await Invoice.findOne({ _id: meta.invoiceId, isDraft: false });
  let mismatch = '';
  if (expectedInvoiceId && String(meta.invoiceId) !== String(expectedInvoiceId)) mismatch = 'invoice_mismatch';
  else if (!inv) mismatch = 'invoice_not_found';
  else if (meta.userId && String(inv.userId) !== String(meta.userId)) mismatch = 'user_mismatch';
  else if (meta.businessId && inv.businessId && String(inv.businessId) !== String(meta.businessId)) mismatch = 'business_mismatch';
  if (mismatch) {
    await flagPayment({
      kind: 'invoice_mismatch',
      reference,
      invoiceId: meta.invoiceId,
      invoiceNumber: (inv && inv.invoiceNumber) || meta.invoiceNumber || '',
      businessId: meta.businessId,
      userId: meta.userId,
      customerName: (inv && inv.customer && inv.customer.name) || '',
      amountMinor: amount,
      currency: tx.currency || '',
      details: { reason: mismatch, invoiceId: meta.invoiceId },
    });
    if (!inv) throw new AppError(404, 'NOT_FOUND', "We couldn't find the invoice for this payment.");
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', "This payment doesn't match this invoice.");
  }

  // Expected platform fee for reconciliation (uses the owner's current plan fee; the actual split is done by Paystack).
  const owner = await User.findById(inv.userId)
    .select('plan planRenewsAt planPeriod trialEndsAt trialStartedAt trialUsedAt')
    .lean();
  const feeBps = owner ? resolveEntitlements(owner).features.onlineFeeBps : 0;
  const feeMinor = platformFeeMinor(amount, feeBps);

  const result = await applyOnlineCredit(inv, {
    reference,
    amountPaidMinor: amount,
    providerEventId: tx.id ? String(tx.id) : reference,
    platformFeeMinor: feeMinor,
  });
  return { ...result, reference };
}

/**
 * Re-verify a Paystack reference for an already-authorized invoice and credit it. Used by both
 * the public link return flow and the signed-in buyer wallet (My receipts) return flow.
 */
async function verifyPaymentForInvoice(invoiceId, reference) {
  const ref = String(reference || '').trim();
  if (!/^[A-Za-z0-9_\-]{6,100}$/.test(ref)) {
    throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', "We couldn't verify this payment. If you were charged, please contact the business.");
  }
  let tx;
  try {
    tx = await paystack.verifyTransaction(ref);
  } catch (err) {
    if (err instanceof paystack.PaystackError && [400, 404].includes(err.httpStatus)) {
      throw new AppError(400, 'PAYMENT_NOT_SUCCESSFUL', "We couldn't confirm this payment yet. If you were charged, please wait a moment and try again.");
    }
    throw mapProviderError(err);
  }
  const result = await settleOnlinePaymentFromData(tx, { expectedInvoiceId: String(invoiceId) });
  return { ...result, reference: String(tx.reference || ref) };
}

/** Public "verify after checkout" call: re-verifies the reference with Paystack, then credits the invoice. */
async function verifyPublicPayment(slug, reference) {
  const state = await getPublicState(slug);
  if (state.state === 'not_found') {
    throw new AppError(404, 'NOT_FOUND', "We couldn't find this invoice. Please check the link and try again.");
  }
  if (state.state === 'gone') {
    throw new AppError(410, 'LINK_UNAVAILABLE', 'This link is no longer available. Please contact the business for a new link.');
  }
  return verifyPaymentForInvoice(state.invoice._id, reference);
}

/**
 * Reverse an online payment (refund/dispute webhook): appends a reversal entry and reverts
 * receipt → invoice when money is still owed, mirroring the owner's "Undo payment" behaviour.
 */
async function reverseOnlinePaymentByReference(reference, reason = 'Refund') {
  const ref = String(reference || '').trim();
  if (!ref) return null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const inv = await Invoice.findOne({ 'payments.providerReference': ref });
    if (!inv) return null;
    const payment = (inv.payments || []).find((p) => p.type === 'payment' && p.providerReference === ref);
    if (!payment) return null;
    const already = inv.payments.some(
      (p) => p.type === 'reversal' && p.reversalOf && String(p.reversalOf) === String(payment._id)
    );
    if (already) return inv;

    const before = {
      amountPaidMinor: inv.amountPaidMinor,
      balanceDueMinor: inv.balanceDueMinor,
      status: inv.status,
      documentType: inv.documentType,
    };

    inv.payments.push({
      amountMinor: payment.amountMinor,
      type: 'reversal',
      method: 'online',
      reversalOf: payment._id,
      reference: String(reason || 'Refund').slice(0, 120),
    });
    const summary = summarizePayments(inv.grandTotalMinor, inv.payments);
    inv.amountPaidMinor = summary.amountPaidMinor;
    inv.balanceDueMinor = summary.balanceDueMinor;
    inv.status = summary.status;
    const reversedIds = new Set(
      inv.payments.filter((p) => p.type === 'reversal' && p.reversalOf).map((p) => String(p.reversalOf))
    );
    const active = inv.payments.filter((p) => p.type === 'payment' && !reversedIds.has(String(p._id)));
    inv.lastPaymentMethod = active.length ? active[active.length - 1].method || '' : '';
    if (inv.status !== 'PAID' && inv.documentType === 'RECEIPT') {
      inv.documentType = 'INVOICE';
      inv.receiptNumber = undefined;
    }

    const updated = await Invoice.findOneAndUpdate(
      { _id: inv._id, __v: inv.__v || 0 },
      {
        $set: {
          payments: plainPayments(inv),
          amountPaidMinor: inv.amountPaidMinor,
          balanceDueMinor: inv.balanceDueMinor,
          status: inv.status,
          lastPaymentMethod: inv.lastPaymentMethod,
          documentType: inv.documentType,
          receiptNumber: inv.receiptNumber || null,
        },
        $inc: { __v: 1 },
      },
      { new: true }
    );
    if (!updated) continue;

    console.warn(`[online-payment] reversed ref=${ref} on ${updated.invoiceNumber} (${reason})`);
    await logAudit({
      actorType: 'system',
      actorName: 'paystack-webhook',
      action: 'payment.online_reversal',
      entityType: 'Invoice',
      entityId: updated._id,
      invoiceId: updated._id,
      invoiceNumber: updated.invoiceNumber,
      businessId: updated.businessId,
      ownerUserId: updated.userId,
      amountMinor: payment.amountMinor,
      currencyCode: (updated.businessSnapshot && updated.businessSnapshot.currencyCode) || 'NGN',
      before,
      after: {
        amountPaidMinor: updated.amountPaidMinor,
        balanceDueMinor: updated.balanceDueMinor,
        status: updated.status,
        documentType: updated.documentType,
        receiptNumber: updated.receiptNumber || null,
      },
      meta: { reference: ref, reason: String(reason || 'Refund') },
    });
    return updated;
  }
  throw new AppError(409, 'CONFLICT', 'This invoice was updated by another request at the same time.', {
    fix: 'Retry in a moment.',
    meta: { retry_after: 1 },
  });
}

module.exports = {
  SUPPORTED_CURRENCY,
  onlinePaymentsGloballyEnabled,
  onlinePaymentsReady,
  minOnlineAmountMinor,
  mapProviderError,
  feeBpsForUser,
  platformFeeMinor,
  flagPayment,
  ownerViewPaymentAccount,
  getPaymentAccountSummary,
  listBankOptions,
  resolveBankAccountName,
  connectPaymentAccount,
  disconnectPaymentAccount,
  loadPaymentContext,
  onlineAvailability,
  canPayInvoiceOnline,
  startOnlinePayment,
  startOnlinePaymentForInvoice,
  applyOnlineCredit,
  settleOnlinePaymentFromData,
  verifyPaymentForInvoice,
  verifyPublicPayment,
  reverseOnlinePaymentByReference,
};
