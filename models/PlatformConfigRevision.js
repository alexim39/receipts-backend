const mongoose = require('mongoose');

/** Append-only history of published platform configurations (for rollback/audit). */
const platformConfigRevisionSchema = new mongoose.Schema(
  {
    version: { type: Number, required: true, index: true },
    plans: { type: mongoose.Schema.Types.Mixed, default: {} },
    settings: { type: mongoose.Schema.Types.Mixed, default: {} },
    templates: { type: [mongoose.Schema.Types.Mixed], default: [] },
    note: { type: String, default: '', maxlength: 300 },
    publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    publishedByName: { type: String, default: '' },
    publishedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

platformConfigRevisionSchema.index({ createdAt: -1 });

module.exports =
  mongoose.models.PlatformConfigRevision ||
  mongoose.model('PlatformConfigRevision', platformConfigRevisionSchema);
