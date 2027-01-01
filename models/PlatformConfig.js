const mongoose = require('mongoose');

/**
 * Published platform configuration (singleton key = 'published').
 * Holds editable plan catalogue, template availability/rules and platform settings.
 * The backend always falls back to config/platformDefaults.js when no row exists.
 */
const platformConfigSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'published' },
    version: { type: Number, default: 1 },
    plans: { type: mongoose.Schema.Types.Mixed, default: {} },
    settings: { type: mongoose.Schema.Types.Mixed, default: {} },
    templates: { type: [mongoose.Schema.Types.Mixed], default: [] },
    publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    publishedByName: { type: String, default: '' },
    publishedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, minimize: false }
);

module.exports = mongoose.models.PlatformConfig || mongoose.model('PlatformConfig', platformConfigSchema);
