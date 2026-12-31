const mongoose = require('mongoose');
const {
  CURRENCY_CODES,
  LAYOUT_STYLES,
  HEADER_ALIGNMENTS,
  PAYMENT_METHODS,
  currencySymbol,
} = require('../utils/constants');
const { todayWAT } = require('../utils/dates');

const customerSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 160 },
    phone: { type: String, trim: true, default: '' },
    email: { type: String, trim: true, lowercase: true, default: '' },
    address: { type: String, trim: true, default: '', maxlength: 300 },
  },
  { _id: false }
);

const itemSchema = new mongoose.Schema(
  {
    description: { type: String, required: true, trim: true, maxlength: 200 },
    quantity: { type: Number, required: true, min: 0.01 },
    unitPriceMinor: {
      type: Number,
      required: true,
      min: 0,
      validate: { validator: Number.isInteger, message: 'Price must be a whole amount.' },
    },
    totalMinor: {
      type: Number,
      required: true,
      min: 0,
      validate: { validator: Number.isInteger, message: 'Total must be a whole amount.' },
    },
  },
  { _id: false }
);

const paymentSchema = new mongoose.Schema({
  amountMinor: {
    type: Number,
    required: true,
    min: 0,
    validate: { validator: Number.isInteger, message: 'Amount must be a whole amount.' },
  },
  type: { type: String, enum: ['payment', 'reversal'], default: 'payment' },
  method: { type: String, enum: PAYMENT_METHODS, default: 'transfer' },
  reference: { type: String, trim: true, maxlength: 120, default: '' },
  clientRequestId: { type: String },
  reversalOf: { type: mongoose.Schema.Types.ObjectId },
  // Provider-verified online payments only (method: 'online'). No defaults so the partial
  // unique index below only covers payments that actually carry a provider reference.
  provider: { type: String },
  providerReference: { type: String },
  providerEventId: { type: String },
  /** Platform fee (minor units) expected for this online payment — used by admin reconciliation. */
  platformFeeMinor: { type: Number, min: 0 },
  paidAt: { type: Date, default: Date.now },
});

const snapshotBankSchema = new mongoose.Schema(
  {
    bankName: { type: String, default: '' },
    accountName: { type: String, default: '' },
    accountNumber: { type: String, default: '' },
  },
  { _id: false }
);

const snapshotTemplateSchema = new mongoose.Schema(
  {
    layoutStyle: { type: String, enum: LAYOUT_STYLES, default: 'classic-booklet' },
    primaryColor: { type: String, default: '#008751' },
    headerAlignment: { type: String, enum: HEADER_ALIGNMENTS, default: 'center' },
    showBorderGrid: { type: Boolean, default: true },
    showWatermark: { type: Boolean, default: true },
    bankDetails: { type: snapshotBankSchema, default: () => ({}) },
    footerNote: { type: String, default: '' },
  },
  { _id: false }
);

const signatureSnapshotSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: true },
    displayName: { type: String, default: '' },
    title: { type: String, default: '' },
    email: { type: String, default: '' },
    phone: { type: String, default: '' },
    style: { type: String, enum: ['classic', 'casual', 'minimal'], default: 'classic' },
    imagePlacement: { type: String, enum: ['above', 'instead'], default: 'above' },
    signedAt: { type: Date, default: null },
    ref: { type: String, default: '' },
  },
  { _id: false }
);

const customerSignatureSchema = new mongoose.Schema(
  {
    displayName: { type: String, required: true, trim: true, maxlength: 120 },
    email: { type: String, trim: true, lowercase: true, default: '', maxlength: 120 },
    phone: { type: String, trim: true, default: '', maxlength: 30 },
    style: { type: String, enum: ['classic', 'casual', 'minimal'], default: 'classic' },
    signedAt: { type: Date, default: Date.now },
    ref: { type: String, default: '' },
  },
  { _id: false }
);

/** Frozen branch/location details shown on receipts issued from a Business location. */
const locationSnapshotSchema = new mongoose.Schema(
  {
    name: { type: String, default: '', maxlength: 80 },
    address: { type: String, default: '', maxlength: 300 },
    phone: { type: String, default: '', maxlength: 30 },
  },
  { _id: false }
);

/**
 * Internal attribution of who issued the receipt (owner or receptionist). Deliberately kept
 * out of the public payload — customers only see the business/branch details.
 */
const issuedBySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    fullName: { type: String, default: '', maxlength: 120 },
    role: { type: String, enum: ['owner', 'receptionist'], default: 'owner' },
  },
  { _id: false }
);

const businessSnapshotSchema = new mongoose.Schema(
  {
    businessName: { type: String, default: '' },
    tagline: { type: String, default: '' },
    address: { type: String, default: '' },
    phones: { type: [String], default: [] },
    email: { type: String, default: '' },
    rcNumber: { type: String, default: '' },
    currencyCode: { type: String, enum: CURRENCY_CODES, default: 'NGN' },
    logoUrl: { type: String, default: null },
    stampOrSignatureUrl: { type: String, default: null },
    templateConfig: { type: snapshotTemplateSchema, default: () => ({}) },
    signature: { type: signatureSnapshotSchema, default: null },
    /** Branch/office details frozen at issue time (null for main-office receipts). */
    location: { type: locationSnapshotSchema, default: null },
    capturedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const invoiceSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessProfile', default: null },

    // Draft & idempotency
    isDraft: { type: Boolean, default: false },
    draftKey: { type: String },
    draftData: { type: mongoose.Schema.Types.Mixed },
    clientRequestId: { type: String },
    finalizedAt: { type: Date },

    documentType: { type: String, enum: ['INVOICE', 'RECEIPT'], default: 'INVOICE' },
    invoiceNumber: { type: String },
    receiptNumber: { type: String },
    publicSlug: { type: String },
    shareRevoked: { type: Boolean, default: false },

    /** Branch/location this receipt was issued from (Business plan staff & locations). */
    locationId: { type: mongoose.Schema.Types.ObjectId, default: null },
    /** Denormalised location name for fast list/filter/CSV (full details live in businessSnapshot.location). */
    locationName: { type: String, default: '', maxlength: 120 },
    /** Internal only: who issued the receipt (owner or receptionist). Never exposed publicly. */
    issuedBy: { type: issuedBySchema, default: null },

    customer: { type: customerSchema, default: () => ({ name: '' }) },
    issueDate: { type: String, default: () => todayWAT() },
    dueDate: { type: String, default: null },

    items: { type: [itemSchema], default: [] },
    subTotalMinor: { type: Number, default: 0 },
    discountMinor: { type: Number, default: 0 },
    vatRate: { type: Number, default: 0 },
    vatAmountMinor: { type: Number, default: 0 },
    grandTotalMinor: { type: Number, default: 0 },
    amountPaidMinor: { type: Number, default: 0 },
    balanceDueMinor: { type: Number, default: 0 },
    status: { type: String, enum: ['UNPAID', 'PARTIAL', 'PAID'], default: 'UNPAID' },

    payments: { type: [paymentSchema], default: [] },
    /** Method of the latest active payment (e.g. 'online') — drives "Paid online" badges. */
    lastPaymentMethod: { type: String, default: '', maxlength: 20 },
    paymentClaimedAt: { type: Date, default: null },
    lastReminderSentAt: { type: Date, default: null },

    businessSnapshot: { type: businessSnapshotSchema, default: null },
    /** Optional customer signature (only when the customer chooses “Save to this receipt”). */
    customerSignature: { type: customerSignatureSchema, default: null },
    /**
     * Buyer accounts that explicitly saved this receipt from its public link ("Save to my receipts").
     * Auto-matched buyer receipts (by verified phone / verified email) are resolved at query time.
     */
    savedByUserIds: { type: [mongoose.Schema.Types.ObjectId], ref: 'User', default: [] },
    notes: { type: String, trim: true, default: '', maxlength: 500 },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    /** True when the issuing account deleted itself — hidden from public links (404) but retained for audit. */
    accountDeleted: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// Partial unique indexes (only apply when the field is actually a string)
invoiceSchema.index(
  { businessId: 1, invoiceNumber: 1 },
  { unique: true, partialFilterExpression: { invoiceNumber: { $type: 'string' } } }
);
invoiceSchema.index(
  { userId: 1, draftKey: 1 },
  { unique: true, partialFilterExpression: { draftKey: { $type: 'string' } } }
);
invoiceSchema.index(
  { userId: 1, clientRequestId: 1 },
  { unique: true, partialFilterExpression: { clientRequestId: { $type: 'string' } } }
);
invoiceSchema.index(
  { publicSlug: 1 },
  { unique: true, partialFilterExpression: { publicSlug: { $type: 'string' } } }
);
invoiceSchema.index({ userId: 1, isDeleted: 1, finalizedAt: -1 });
// Cursor-paginated dashboard list: filter userId + isDeleted, sort finalizedAt/_id descending.
invoiceSchema.index({ userId: 1, isDeleted: 1, finalizedAt: -1, _id: -1 });
// Automated reminder scanner: due/overdue, non-draft, non-deleted, non-revoked invoices by dueDate.
invoiceSchema.index({ isDraft: 1, isDeleted: 1, shareRevoked: 1, status: 1, dueDate: 1 });
invoiceSchema.index({ userId: 1, status: 1 });
invoiceSchema.index({ userId: 1, dueDate: 1 });
invoiceSchema.index({ userId: 1, isDraft: 1, finalizedAt: 1 });
// Team / multi-location lists: staff are scoped to businessId + their assigned location ids.
// Owner dashboards filter by location and issuedBy within the owner's userId scope.
invoiceSchema.index({ businessId: 1, locationId: 1, isDeleted: 1, finalizedAt: -1 });
invoiceSchema.index({ businessId: 1, 'issuedBy.userId': 1, isDeleted: 1, finalizedAt: -1 });
// Buyer wallet ("My receipts"): cross-seller lookup by the buyer's verified phone / verified email / explicit saves.
invoiceSchema.index({ 'customer.phone': 1, isDraft: 1, isDeleted: 1, finalizedAt: -1 });
invoiceSchema.index({ 'customer.email': 1, isDraft: 1, isDeleted: 1, finalizedAt: -1 });
invoiceSchema.index({ savedByUserIds: 1, isDraft: 1, isDeleted: 1, finalizedAt: -1 });
// One provider payment reference can only ever be credited to one invoice/payment entry.
invoiceSchema.index(
  { 'payments.providerReference': 1 },
  { unique: true, partialFilterExpression: { 'payments.providerReference': { $type: 'string' } } }
);

invoiceSchema.set('toJSON', {
  transform: (doc, ret) => {
    ret.id = String(ret._id);
    delete ret._id;
    delete ret.__v;
    const code = (ret.businessSnapshot && ret.businessSnapshot.currencyCode) || 'NGN';
    ret.currencyCode = code;
    ret.currencySymbol = currencySymbol(code);
    ret.dueDate = ret.dueDate || null;
    ret.receiptNumber = ret.receiptNumber || null;
    ret.isOverdue =
      !ret.isDraft &&
      !!ret.dueDate &&
      (ret.status === 'UNPAID' || ret.status === 'PARTIAL') &&
      ret.dueDate < todayWAT();
    ret.paymentClaimed = !!ret.paymentClaimedAt;
    return ret;
  },
});

module.exports = mongoose.model('Invoice', invoiceSchema);
