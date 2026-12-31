/**
 * Buyer wallet ("My receipts").
 *
 * One account can both SELL (its own invoices are managed in the seller dashboard) and BUY
 * (receipts issued to it by other businesses on Receipts.online). A receipt belongs to the
 * buyer's wallet when:
 *   1. customer.phone matches the buyer's OTP-verified phone number (normalized E.164), or
 *   2. customer.email matches the buyer's OTP-verified email address, or
 *   3. the buyer explicitly saved it from its public link (savedByUserIds).
 * Only finalized, non-deleted invoices issued by another account are ever included.
 */
const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const { AppError } = require('../utils/AppError');
const { currencySymbol, paystackCallbackBaseUrl } = require('../utils/constants');
const { dueState } = require('../utils/dates');
const {
  publicInvoicePayload,
  claimInvoicePayment,
  encodeCursor,
  decodeCursor,
  logSearchMiss,
} = require('./invoice.service');
const onlinePayments = require('./onlinePayment.service');

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buyerMatchFilter(user) {
  const or = [{ savedByUserIds: user._id }];
  if (user.phone) or.push({ 'customer.phone': user.phone });
  if (user.email && user.emailVerified) or.push({ 'customer.email': user.email });
  return {
    isDraft: false,
    isDeleted: false,
    finalizedAt: { $ne: null },
    userId: { $ne: user._id },
    $or: or,
  };
}

/** 'phone' | 'email' | null — how the receipt auto-matches the buyer's verified contacts. */
function autoMatchSource(inv, user) {
  const c = inv.customer || {};
  if (user.phone && c.phone && c.phone === user.phone) return 'phone';
  if (user.email && user.emailVerified && c.email && c.email === user.email) return 'email';
  return null;
}

function isSavedBy(inv, user) {
  return Array.isArray(inv.savedByUserIds) && inv.savedByUserIds.some((id) => String(id) === String(user._id));
}

/** Count finalized receipts sent to the buyer's email while it is still unverified (not already phone-matched). */
async function countPendingEmailReceipts(user) {
  if (!user.email || user.emailVerified) return 0;
  const filter = {
    isDraft: false,
    isDeleted: false,
    finalizedAt: { $ne: null },
    userId: { $ne: user._id },
    'customer.email': user.email,
  };
  if (user.phone) filter['customer.phone'] = { $ne: user.phone };
  return Invoice.countDocuments(filter);
}

/** Compact frozen branding/layout summary for My receipts grid thumbnails. */
function previewFromSnapshot(snap, fallbackName = 'Business') {
  const t = (snap && snap.templateConfig) || {};
  return {
    businessName: String((snap && snap.businessName) || fallbackName || 'Business').slice(0, 160),
    tagline: String((snap && snap.tagline) || '').slice(0, 120),
    logoUrl: (snap && snap.logoUrl) || null,
    layoutStyle: t.layoutStyle || 'classic-booklet',
    primaryColor: t.primaryColor || '#008751',
    headerAlignment: t.headerAlignment === 'left' ? 'left' : 'center',
    showWatermark: t.showWatermark !== false,
    showBorderGrid: t.showBorderGrid !== false,
  };
}

function listItem(doc, user) {
  const snap = doc.businessSnapshot || {};
  const code = snap.currencyCode || 'NGN';
  const auto = autoMatchSource(doc, user);
  const savedManually = isSavedBy(doc, user);
  return {
    id: String(doc._id),
    documentType: doc.documentType,
    invoiceNumber: doc.invoiceNumber || '',
    receiptNumber: doc.receiptNumber || null,
    status: doc.status,
    issueDate: doc.issueDate || '',
    dueDate: doc.dueDate || null,
    dueState: doc.status === 'PAID' ? null : dueState(doc.dueDate),
    grandTotalMinor: doc.grandTotalMinor || 0,
    amountPaidMinor: doc.amountPaidMinor || 0,
    balanceDueMinor: doc.balanceDueMinor || 0,
    currencyCode: code,
    currencySymbol: currencySymbol(code),
    businessName: snap.businessName || 'Business',
    businessLogoUrl: snap.logoUrl || null,
    /** Frozen seller branding/layout for the receipt thumbnail (grid view). */
    preview: previewFromSnapshot(snap),
    autoMatched: !!auto,
    savedManually,
    source: auto || 'saved',
    publicSlug: doc.shareRevoked ? null : doc.publicSlug || null,
    linkActive: !!doc.publicSlug && !doc.shareRevoked,
    finalizedAt: doc.finalizedAt || doc.createdAt || null,
  };
}

async function buyerSummary(user) {
  const base = buyerMatchFilter(user);
  const [totalReceipts, sellerIds, totals, pendingEmailReceipts, paidReceipts] = await Promise.all([
    Invoice.countDocuments(base),
    Invoice.distinct('businessId', base),
    Invoice.aggregate([
      { $match: { ...base, status: 'PAID' } },
      {
        $group: {
          _id: { $ifNull: ['$businessSnapshot.currencyCode', 'NGN'] },
          totalPaidMinor: { $sum: '$grandTotalMinor' },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ]),
    countPendingEmailReceipts(user),
    Invoice.countDocuments({ ...base, status: 'PAID' }),
  ]);

  return {
    totalReceipts,
    paidReceipts,
    sellersCount: sellerIds.filter(Boolean).length,
    totalsByCurrency: totals.map((t) => ({
      currencyCode: t._id,
      currencySymbol: currencySymbol(t._id),
      totalPaidMinor: t.totalPaidMinor,
      count: t.count,
    })),
    pendingEmailReceipts,
    identity: {
      phone: user.phone || '',
      phoneVerified: !!user.phoneVerified,
      email: user.email || '',
      emailVerified: !!user.emailVerified,
    },
  };
}

async function listBuyerReceipts(user, query = {}) {
  const page = Math.max(1, parseInt(query.page || '1', 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(query.limit || '20', 10) || 20));
  const oldest = query.sort === 'oldest';
  const and = [buyerMatchFilter(user)];

  if (query.status && ['UNPAID', 'PARTIAL', 'PAID'].includes(query.status)) {
    and.push({ status: query.status });
  }
  const q = String(query.q || '').trim().slice(0, 80);
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    and.push({
      $or: [{ 'businessSnapshot.businessName': rx }, { invoiceNumber: rx }, { receiptNumber: rx }],
    });
  }
  const baseFilter = { $and: and };
  const sort = oldest ? { finalizedAt: 1, createdAt: 1, _id: 1 } : { finalizedAt: -1, createdAt: -1, _id: -1 };

  const cursor = !oldest ? decodeCursor(query.cursor) : null;
  const filter = cursor
    ? {
        $and: [
          baseFilter,
          {
            $or: [
              { finalizedAt: { $lt: cursor.finalizedAt } },
              { finalizedAt: cursor.finalizedAt, _id: { $lt: cursor.id } },
            ],
          },
        ],
      }
    : baseFilter;

  const docsQuery = Invoice.find(filter)
    .sort(sort)
    .limit(limit + 1)
    .select(
      'documentType invoiceNumber receiptNumber status issueDate dueDate grandTotalMinor amountPaidMinor balanceDueMinor customer.phone customer.email businessSnapshot.businessName businessSnapshot.tagline businessSnapshot.logoUrl businessSnapshot.currencyCode businessSnapshot.templateConfig.layoutStyle businessSnapshot.templateConfig.primaryColor businessSnapshot.templateConfig.headerAlignment businessSnapshot.templateConfig.showWatermark businessSnapshot.templateConfig.showBorderGrid publicSlug shareRevoked savedByUserIds finalizedAt createdAt'
    )
    .lean();
  if (!cursor) docsQuery.skip((page - 1) * limit);

  const [fetched, total] = await Promise.all([docsQuery, Invoice.countDocuments(baseFilter)]);
  const hasMore = fetched.length > limit;
  const docs = hasMore ? fetched.slice(0, limit) : fetched;
  const nextCursor = hasMore && !oldest && docs.length ? encodeCursor(docs[docs.length - 1]) : null;

  const response = {
    items: docs.map((d) => listItem(d, user)),
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    hasMore,
    nextCursor,
  };
  if (!docs.length) {
    if (q) {
      await logSearchMiss(user._id, 'buyer_receipts', q);
      response.meta = { reason: 'no_matches', next_action: 'clear_search' };
    } else {
      response.meta = { reason: 'no_receipts_yet', next_action: 'none' };
    }
  }
  return response;
}

async function findBuyerInvoice(user, id) {
  if (!mongoose.Types.ObjectId.isValid(String(id || ''))) {
    throw new AppError(404, 'NOT_FOUND', 'We could not find that receipt in your account.');
  }
  const inv = await Invoice.findOne({ _id: id, ...buyerMatchFilter(user) });
  if (!inv) throw new AppError(404, 'NOT_FOUND', 'We could not find that receipt in your account.');
  return inv;
}

async function getBuyerReceipt(user, id) {
  const inv = await findBuyerInvoice(user, id);
  // Same live "Pay online" capability as the public link — the seller's payout setup, plan fee and
  // invoice balance decide it; the buyer's access to this receipt is already verified above.
  const canPayOnline = await onlinePayments.canPayInvoiceOnline(inv);
  const base = publicInvoicePayload(inv, { showFooter: false, canPayOnline });
  const auto = autoMatchSource(inv, user);
  const savedManually = isSavedBy(inv, user);
  return {
    invoice: base.invoice,
    business: base.business,
    receipt: {
      id: String(inv._id),
      autoMatched: !!auto,
      savedManually,
      source: auto || 'saved',
      publicSlug: inv.shareRevoked ? null : inv.publicSlug || null,
      linkActive: !!inv.publicSlug && !inv.shareRevoked,
      finalizedAt: inv.finalizedAt || null,
    },
  };
}

async function buyerReceiptPdf(user, id) {
  const inv = await findBuyerInvoice(user, id);
  // Lazy require to avoid loading the PDF/browser module unless a PDF is actually requested.
  const pdfService = require('./pdf.service');
  return pdfService.generateInvoicePdf(inv, { kind: 'public' });
}

/* ------------------------------------------------------------------ */
/* Buyer-wallet payment actions (same Paystack flow as /v/:slug)       */
/* ------------------------------------------------------------------ */

/** Start a Paystack checkout for a receipt in My receipts; Paystack returns to /receipts/:id. */
async function startBuyerReceiptPayment(user, id) {
  const inv = await findBuyerInvoice(user, id);
  if (inv.status === 'PAID' || (inv.balanceDueMinor || 0) <= 0) {
    throw new AppError(409, 'INVOICE_ALREADY_PAID', 'This invoice has already been paid. Thank you!');
  }
  return onlinePayments.startOnlinePaymentForInvoice(inv, {
    callbackUrl: `${paystackCallbackBaseUrl()}/receipts/${inv._id}`,
    payerEmail: user.email || '',
  });
}

/** Verify the Paystack reference after checkout and return the refreshed buyer receipt + payment result. */
async function verifyBuyerReceiptPayment(user, id, reference) {
  const inv = await findBuyerInvoice(user, id);
  const result = await onlinePayments.verifyPaymentForInvoice(inv._id, reference);
  const detail = await getBuyerReceipt(user, id);
  const payment = {
    reference: result.reference,
    amountMinor: result.creditMinor,
    creditedMinor: result.creditMinor,
    status: result.invoice.status,
    alreadyProcessed: result.replayed,
    alreadyPaid: result.alreadyPaid,
    ...(result.extraMinor ? { extraMinor: result.extraMinor } : {}),
  };
  return { ...detail, payment };
}

/** "I've sent payment" for a receipt in My receipts (works even if the seller stopped the public link). */
async function claimBuyerReceiptPayment(user, id) {
  const inv = await findBuyerInvoice(user, id);
  return claimInvoicePayment(inv);
}

/** Status for the public link page: is this receipt already in the signed-in viewer's wallet? */
async function buyerLookup(user, slug) {
  const clean = String(slug || '').slice(0, 60);
  const inv = await Invoice.findOne({ publicSlug: clean, isDraft: false, isDeleted: false })
    .select('userId customer savedByUserIds publicSlug shareRevoked businessSnapshot')
    .lean();
  if (!inv) {
    return { exists: false, ownInvoice: false, autoMatched: false, savedManually: false, inWallet: false, id: null };
  }
  const ownInvoice = String(inv.userId) === String(user._id);
  const auto = autoMatchSource(inv, user);
  const savedManually = isSavedBy(inv, user);
  const inWallet = !ownInvoice && (!!auto || savedManually);
  return {
    exists: true,
    ownInvoice,
    autoMatched: !!auto,
    savedManually,
    inWallet,
    id: inWallet ? String(inv._id) : null,
  };
}

async function saveBuyerReceipt(user, slug) {
  const clean = String(slug || '').slice(0, 60);
  const inv = await Invoice.findOne({ publicSlug: clean, isDraft: false });
  if (!inv || inv.isDeleted) {
    throw new AppError(404, 'NOT_FOUND', "We couldn't find that receipt. Please check the link and try again.");
  }
  if (inv.shareRevoked) {
    throw new AppError(410, 'LINK_UNAVAILABLE', 'This link is no longer available. Please contact the business for a new link.');
  }
  if (String(inv.userId) === String(user._id)) {
    // Selling invoices live in the seller dashboard, not in "My receipts".
    return { saved: false, own: true, autoIncluded: false, invoiceId: String(inv._id) };
  }
  const auto = autoMatchSource(inv, user);
  await Invoice.updateOne({ _id: inv._id }, { $addToSet: { savedByUserIds: user._id } });
  return { saved: true, own: false, autoIncluded: !!auto, invoiceId: String(inv._id) };
}

async function unsaveBuyerReceipt(user, id) {
  const inv = await findBuyerInvoice(user, id);
  const auto = autoMatchSource(inv, user);
  await Invoice.updateOne({ _id: inv._id }, { $pull: { savedByUserIds: user._id } });
  return { removed: true, autoMatched: !!auto };
}

/** Allowlisted receipts for the data-export endpoint (received from other sellers). */
async function buyerReceiptsForExport(user) {
  const docs = await Invoice.find(buyerMatchFilter(user)).sort({ finalizedAt: -1 }).lean();
  return docs.map((d) => {
    const base = publicInvoicePayload(d, { showFooter: false });
    const auto = autoMatchSource(d, user);
    return {
      ...base,
      receipt: {
        id: String(d._id),
        source: auto || 'saved',
        autoMatched: !!auto,
        savedManually: isSavedBy(d, user),
        finalizedAt: d.finalizedAt || null,
      },
    };
  });
}

module.exports = {
  buyerMatchFilter,
  buyerSummary,
  listBuyerReceipts,
  getBuyerReceipt,
  buyerReceiptPdf,
  startBuyerReceiptPayment,
  verifyBuyerReceiptPayment,
  claimBuyerReceiptPayment,
  buyerLookup,
  saveBuyerReceipt,
  unsaveBuyerReceipt,
  buyerReceiptsForExport,
};
