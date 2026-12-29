const mongoose = require('mongoose');

const counterSchema = new mongoose.Schema({
  businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessProfile', required: true },
  series: { type: String, enum: ['INV', 'RCT'], required: true },
  seq: { type: Number, default: 0 },
});

counterSchema.index({ businessId: 1, series: 1 }, { unique: true });

module.exports = mongoose.model('Counter', counterSchema);
