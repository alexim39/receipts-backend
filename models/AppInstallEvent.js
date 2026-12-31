const mongoose = require('mongoose');

/**
 * Device-level app download / install analytics for the installable Receipts.online PWA.
 *
 * Events are sent by the frontend (POST /api/v1/public/app-events) when a visitor interacts with
 * the Download app experience:
 *   - download_click    clicked a Download/Install app button
 *   - guide_open        platform install instructions were shown (iOS/Safari/Firefox or after prompt dismissal)
 *   - prompt_accepted   accepted the browser's native install dialog (Chromium)
 *   - prompt_dismissed  dismissed the browser's native install dialog
 *   - installed         the browser fired `appinstalled` (Chromium)
 *   - standalone_launch the app was opened in standalone/installed mode (once per session)
 *
 * Privacy: no IP address or user agent is stored. `deviceId` is a random id generated in the
 * browser's localStorage and is used to count unique devices and dedupe repeat events.
 * `userId` is only present when the visitor was signed in at the time.
 */
const APP_INSTALL_EVENTS = ['download_click', 'guide_open', 'prompt_accepted', 'prompt_dismissed', 'installed', 'standalone_launch'];
const APP_INSTALL_PLATFORMS = ['android', 'ios', 'desktop-chromium', 'macos-safari', 'desktop-other', 'unknown'];
const APP_INSTALL_SOURCES = ['topbar', 'hero', 'banner', 'band', 'account', 'guide', 'app_launch', 'unknown'];

const appInstallEventSchema = new mongoose.Schema(
  {
    event: { type: String, enum: APP_INSTALL_EVENTS, required: true },
    deviceId: { type: String, required: true, maxlength: 64 },
    platform: { type: String, enum: APP_INSTALL_PLATFORMS, default: 'unknown' },
    source: { type: String, enum: APP_INSTALL_SOURCES, default: 'unknown' },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    path: { type: String, default: '', maxlength: 200 },
    /** WAT calendar day (YYYY-MM-DD) for the event. */
    day: { type: String, required: true, maxlength: 10 },
    /**
     * Dedupe key: one counted event per device × event × WAT day, except `installed`
     * which is once per device ever (install evidence for unique-device metrics).
     */
    dedupeKey: { type: String, required: true, maxlength: 180, unique: true },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

appInstallEventSchema.index({ createdAt: -1 });
appInstallEventSchema.index({ event: 1, createdAt: -1 });
appInstallEventSchema.index({ platform: 1, createdAt: -1 });
appInstallEventSchema.index({ deviceId: 1, event: 1 });
appInstallEventSchema.index({ userId: 1, createdAt: -1 });

const AppInstallEvent = mongoose.model('AppInstallEvent', appInstallEventSchema);

module.exports = AppInstallEvent;
module.exports.APP_INSTALL_EVENTS = APP_INSTALL_EVENTS;
module.exports.APP_INSTALL_PLATFORMS = APP_INSTALL_PLATFORMS;
module.exports.APP_INSTALL_SOURCES = APP_INSTALL_SOURCES;
