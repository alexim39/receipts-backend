const mongoose = require('mongoose');
const {
  CURRENCY_CODES,
  LAYOUT_STYLES,
  HEADER_ALIGNMENTS,
  FOOTER_DEFAULT,
  SAVED_ITEMS_MAX,
  SAVED_CUSTOMERS_MAX,
  currencySymbol,
} = require('../utils/constants');

const bankDetailsSchema = new mongoose.Schema(
  {
    bankName: { type: String, trim: true, default: '', maxlength: 100 },
    accountName: { type: String, trim: true, default: '', maxlength: 120 },
    accountNumber: { type: String, trim: true, default: '', maxlength: 30 },
  },
  { _id: false }
);

const templateConfigSchema = new mongoose.Schema(
  {
    layoutStyle: { type: String, enum: LAYOUT_STYLES, default: 'classic-booklet' },
    primaryColor: { type: String, default: '#008751', maxlength: 20 },
    headerAlignment: { type: String, enum: HEADER_ALIGNMENTS, default: 'center' },
    showBorderGrid: { type: Boolean, default: true },
    showWatermark: { type: Boolean, default: true },
    bankDetails: { type: bankDetailsSchema, default: () => ({}) },
    footerNote: { type: String, default: FOOTER_DEFAULT, maxlength: 300 },
  },
  { _id: false }
);

const signatureConfigSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: true },
    displayName: { type: String, trim: true, default: '', maxlength: 120 },
    title: { type: String, trim: true, default: '', maxlength: 120 },
    email: { type: String, trim: true, lowercase: true, default: '', maxlength: 120 },
    phone: { type: String, trim: true, default: '', maxlength: 30 },
    showEmail: { type: Boolean, default: true },
    showPhone: { type: Boolean, default: true },
    style: { type: String, enum: ['classic', 'casual', 'minimal'], default: 'classic' },
    imagePlacement: { type: String, enum: ['above', 'instead'], default: 'above' },
  },
  { _id: false }
);

const savedItemSchema = new mongoose.Schema(
  {
    description: { type: String, required: true, trim: true, maxlength: 200 },
    defaultUnitPriceMinor: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const savedCustomerSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 160 },
    phone: { type: String, trim: true, default: '' },
    email: { type: String, trim: true, lowercase: true, default: '' },
    address: { type: String, trim: true, default: '', maxlength: 300 },
  },
  { _id: false }
);

/** A physical office/shop branch where receipts can be issued (Business plan & trial). */
const locationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    address: { type: String, trim: true, default: '', maxlength: 300 },
    phone: { type: String, trim: true, default: '', maxlength: 30 },
  },
  { timestamps: true }
);

const businessProfileSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    businessName: { type: String, required: true, trim: true, maxlength: 160 },
    tagline: { type: String, trim: true, default: '', maxlength: 200 },
    address: { type: String, required: true, trim: true, maxlength: 300 },
    phones: { type: [String], default: [] },
    email: { type: String, trim: true, lowercase: true, default: '' },
    rcNumber: { type: String, trim: true, default: '', maxlength: 60 },
    currencyCode: { type: String, enum: CURRENCY_CODES, default: 'NGN' },
    logoUrl: { type: String, default: null },
    stampOrSignatureUrl: { type: String, default: null },
    savedItems: {
      type: [savedItemSchema],
      default: [],
      validate: [(v) => v.length <= SAVED_ITEMS_MAX, `You can save up to ${SAVED_ITEMS_MAX} frequently sold items.`],
    },
    savedCustomers: {
      type: [savedCustomerSchema],
      default: [],
      validate: [(v) => v.length <= SAVED_CUSTOMERS_MAX, `You can save up to ${SAVED_CUSTOMERS_MAX} customers.`],
    },
    templateConfig: {
      type: templateConfigSchema,
      default: () => ({}),
    },
    /** Digital signature details — defaults derived from the owner's filled-in profile. */
    signatureConfig: {
      type: signatureConfigSchema,
      default: () => ({}),
    },
    /** Opt-in: automatic email/SMS payment reminders before/after the due date (paid tiers). */
    automatedReminders: { type: Boolean, default: false },
    /** Whether public invoice links show a "Pay online" button when a payout account is connected. */
    onlinePaymentsEnabled: { type: Boolean, default: true },
    /** Branches/offices for staff-issued receipts (Business plan & active 14-day trial; max 3). */
    locations: { type: [locationSchema], default: [] },
    /** Soft-delete marker (account deletion anonymizes the profile but keeps the row). */
    deletedAt: { type: Date, default: null },
    /** Admin verification of the business profile (RC/details reviewed). */
    verifiedAt: { type: Date, default: null },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    verificationNote: { type: String, default: '', maxlength: 300 },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

businessProfileSchema.virtual('currencySymbol').get(function () {
  return currencySymbol(this.currencyCode);
});

module.exports = mongoose.model('BusinessProfile', businessProfileSchema);
