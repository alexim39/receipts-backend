const mongoose = require('mongoose');

/**
 * Zero-result search log — shows what users looked for but could not find.
 * TTL: 90 days.
 */
const searchMissSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  scope: { type: String, default: 'invoices' },
  query: { type: String, default: '', maxlength: 120 },
  normalized: { type: String, default: '', maxlength: 120 },
  createdAt: { type: Date, default: Date.now },
});

searchMissSchema.index({ query: 1, createdAt: -1 });
searchMissSchema.index({ userId: 1, createdAt: -1 });
searchMissSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });

module.exports = mongoose.model('SearchMiss', searchMissSchema);
