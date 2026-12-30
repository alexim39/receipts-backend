const mongoose = require('mongoose');

/**
 * Anonymous first-touch visit attributed to a receipt-link referrer, campaign `?ref=` code,
 * UTM parameters or an external referrer host. Written by POST /api/v1/public/visits when the
 * frontend AttributionService captures a new attribution touch (e.g. landing on `/?ref=<slug>`
 * from a public receipt's referral footer, or on `/?ref=instagram-bio`).
 *
 * Privacy: no IP address or user agent is stored here. `visitorId` is a random id generated in
 * the visitor's browser (localStorage) and is used only to dedupe repeat visits — one counted
 * visit per visitor × touch bucket × WAT calendar day. Documents expire automatically (TTL).
 */
const referralVisitSchema = new mongoose.Schema(
  {
    visitorId: { type: String, required: true, maxlength: 64 },
    /** Dedupe bucket: "refbiz:<ownerId>" | "campaign:<code>" | "utm:<s>|<m>|<c>" | "web:<host>". */
    touchKey: { type: String, required: true, maxlength: 220 },
    /** WAT calendar day (YYYY-MM-DD). */
    day: { type: String, required: true, maxlength: 10 },
    ref: { type: String, default: '', maxlength: 64 },
    kind: { type: String, enum: ['receipt', 'campaign', 'none'], default: 'none' },
    referrerUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    referrerBusinessId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessProfile', default: null },
    referrerBusinessName: { type: String, default: '', maxlength: 160 },
    referrerSlug: { type: String, default: '', maxlength: 64 },
    utmSource: { type: String, default: '', maxlength: 80 },
    utmMedium: { type: String, default: '', maxlength: 80 },
    utmCampaign: { type: String, default: '', maxlength: 80 },
    landingPath: { type: String, default: '', maxlength: 200 },
    externalReferrer: { type: String, default: '', maxlength: 200 },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

// One counted visit per visitor × touch bucket × day (dedupes reloads and repeat clicks).
referralVisitSchema.index({ visitorId: 1, touchKey: 1, day: 1 }, { unique: true });
referralVisitSchema.index({ kind: 1, referrerUserId: 1 });
referralVisitSchema.index({ kind: 1, ref: 1 });
referralVisitSchema.index({ utmSource: 1 });
// Keep anonymous visit data bounded: purge automatically 400 days after the visit.
referralVisitSchema.index({ createdAt: 1 }, { expireAfterSeconds: 400 * 24 * 60 * 60 });

module.exports = mongoose.model('ReferralVisit', referralVisitSchema);
