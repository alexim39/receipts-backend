const AppInstallEvent = require('../models/AppInstallEvent');
const User = require('../models/User');
const BusinessProfile = require('../models/BusinessProfile');
const { todayWAT, addDays } = require('../utils/dates');

const {
  APP_INSTALL_EVENTS,
  APP_INSTALL_PLATFORMS,
  APP_INSTALL_SOURCES,
} = AppInstallEvent;

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PLATFORM_ORDER = ['android', 'ios', 'desktop-chromium', 'macos-safari', 'desktop-other', 'unknown'];
const INSTALL_EVENTS = ['installed', 'standalone_launch'];
const WAT_TZ = 'Africa/Lagos';

/** UTC Date for 00:00 WAT (Africa/Lagos, UTC+1, no DST) on the given YYYY-MM-DD day. */
function watDayStart(day) {
  return new Date(`${day}T00:00:00+01:00`);
}

function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function pct(numerator, denominator) {
  const n = Number(numerator) || 0;
  const d = Number(denominator) || 0;
  if (d <= 0) return null;
  return Math.round((n / d) * 1000) / 10;
}

/**
 * Record a download/install analytics event from the PWA frontend.
 *
 * Best-effort: never throws for bad input — returns `{ recorded: false, reason }` so analytics
 * can never break a page. One event is counted per device × event × WAT day (the `installed`
 * event is counted once per device ever) via a unique dedupe key.
 */
async function recordAppEvent({ event, deviceId, platform, source, path, userId, now = new Date() } = {}) {
  const device = String(deviceId || '').trim();
  if (!DEVICE_ID_RE.test(device)) return { recorded: false, reason: 'invalid_device' };

  const safeEvent = oneOf(String(event || ''), APP_INSTALL_EVENTS, null);
  if (!safeEvent) return { recorded: false, reason: 'invalid_event' };

  const safePlatform = oneOf(String(platform || ''), APP_INSTALL_PLATFORMS, 'unknown');
  const safeSource = oneOf(String(source || ''), APP_INSTALL_SOURCES, 'unknown');
  const safePath = String(path || '').split('?')[0].split('#')[0].slice(0, 200);
  const day = todayWAT(now);
  const dedupeKey = safeEvent === 'installed' ? `${device}:installed` : `${device}:${safeEvent}:${day}`;

  let ownerId = null;
  if (userId && /^[a-f0-9]{24}$/i.test(String(userId))) ownerId = String(userId);

  try {
    const res = await AppInstallEvent.updateOne(
      { dedupeKey },
      {
        $setOnInsert: {
          event: safeEvent,
          deviceId: device,
          platform: safePlatform,
          source: safeSource,
          userId: ownerId,
          path: safePath,
          day,
          dedupeKey,
          createdAt: now,
        },
      },
      { upsert: true }
    );
    return { recorded: res.upsertedCount > 0, duplicate: res.upsertedCount === 0, event: safeEvent };
  } catch (err) {
    // Concurrent identical upsert (unique index race): the other request counted the event.
    if (err && err.code === 11000) return { recorded: false, duplicate: true, reason: 'duplicate' };
    throw err;
  }
}

function emptyEventBucket() {
  return { total: 0, today: 0, last7d: 0, last30d: 0, uniqueDevices: 0 };
}

/**
 * Aggregate admin app-install statistics:
 *  - summary counts for download clicks, installs, standalone launches, prompts and guides
 *  - per-platform breakdown
 *  - last 30 WAT days of daily activity (zero-filled)
 *  - latest raw events enriched with signed-in user / business names when available
 */
async function getInstallStats({ now = new Date(), days = 30, recentLimit = 40 } = {}) {
  const safeDays = Math.min(90, Math.max(7, Number(days) || 30));
  const today = todayWAT(now);
  const startToday = watDayStart(today);
  const start7 = watDayStart(addDays(today, -6));
  const start30 = watDayStart(addDays(today, -29));

  const [eventAgg, installAgg, dailyAgg, platformEventAgg, platformDeviceAgg, recentRows, deviceIds, downloadDeviceIds, installDeviceIds] = await Promise.all([
    // Per-event totals + unique devices.
    AppInstallEvent.aggregate([
      {
        $group: {
          _id: '$event',
          total: { $sum: 1 },
          today: { $sum: { $cond: [{ $gte: ['$createdAt', startToday] }, 1, 0] } },
          last7d: { $sum: { $cond: [{ $gte: ['$createdAt', start7] }, 1, 0] } },
          last30d: { $sum: { $cond: [{ $gte: ['$createdAt', start30] }, 1, 0] } },
          devices: { $addToSet: '$deviceId' },
        },
      },
      { $project: { total: 1, today: 1, last7d: 1, last30d: 1, uniqueDevices: { $size: '$devices' } } },
    ]),
    // Install devices: first install evidence per device (appinstalled OR first standalone launch).
    AppInstallEvent.aggregate([
      { $match: { event: { $in: INSTALL_EVENTS } } },
      {
        $group: {
          _id: '$deviceId',
          firstAt: { $min: '$createdAt' },
          lastAt: { $max: '$createdAt' },
        },
      },
      {
        $facet: {
          total: [{ $count: 'n' }],
          today: [{ $match: { firstAt: { $gte: startToday } } }, { $count: 'n' }],
          last7d: [{ $match: { firstAt: { $gte: start7 } } }, { $count: 'n' }],
          last30d: [{ $match: { firstAt: { $gte: start30 } } }, { $count: 'n' }],
          daily: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$firstAt', timezone: WAT_TZ } },
                count: { $sum: 1 },
              },
            },
          ],
        },
      },
    ]),
    // Daily event counts for the recent window (by WAT calendar day).
    AppInstallEvent.aggregate([
      { $match: { createdAt: { $gte: watDayStart(addDays(today, -(safeDays - 1))) } } },
      {
        $group: {
          _id: {
            day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: WAT_TZ } },
            event: '$event',
          },
          count: { $sum: 1 },
        },
      },
    ]),
    // Per-platform event counts + latest activity time.
    AppInstallEvent.aggregate([
      {
        $group: {
          _id: { platform: '$platform', event: '$event' },
          count: { $sum: 1 },
          lastAt: { $max: '$createdAt' },
        },
      },
    ]),
    // Unique devices per platform.
    AppInstallEvent.aggregate([
      { $group: { _id: { platform: '$platform', deviceId: '$deviceId' } } },
      { $group: { _id: '$_id.platform', devices: { $sum: 1 } } },
    ]),
    recentLimit > 0
      ? AppInstallEvent.find({}).sort({ createdAt: -1 }).limit(recentLimit).lean()
      : Promise.resolve([]),
    AppInstallEvent.distinct('deviceId'),
    AppInstallEvent.distinct('deviceId', { event: 'download_click' }),
    AppInstallEvent.distinct('deviceId', { event: { $in: INSTALL_EVENTS } }),
  ]);

  const byEvent = new Map();
  for (const row of eventAgg) {
    byEvent.set(row._id, {
      total: row.total || 0,
      today: row.today || 0,
      last7d: row.last7d || 0,
      last30d: row.last30d || 0,
      uniqueDevices: row.uniqueDevices || 0,
    });
  }
  const bucket = (event) => ({ ...emptyEventBucket(), ...(byEvent.get(event) || {}) });

  const installFacet = installAgg[0] || {};
  const countOf = (arr) => (arr && arr[0] && arr[0].n) || 0;
  const installs = {
    total: countOf(installFacet.total),
    today: countOf(installFacet.today),
    last7d: countOf(installFacet.last7d),
    last30d: countOf(installFacet.last30d),
    uniqueDevices: countOf(installFacet.total),
  };

  const downloads = bucket('download_click');
  const guideOpens = bucket('guide_open');
  const standaloneLaunches = bucket('standalone_launch');
  const accepted = bucket('prompt_accepted');
  const dismissed = bucket('prompt_dismissed');

  const prompts = {
    accepted: accepted.total,
    dismissed: dismissed.total,
    accepted30d: accepted.last30d,
    dismissed30d: dismissed.last30d,
    acceptRate: pct(accepted.total, accepted.total + dismissed.total),
  };

  // Daily series (zero-filled) for the selected window.
  const dailyMap = new Map();
  for (let i = safeDays - 1; i >= 0; i -= 1) {
    const day = addDays(today, -i);
    dailyMap.set(day, {
      day,
      downloadClicks: 0,
      guideOpens: 0,
      promptAccepted: 0,
      promptDismissed: 0,
      installs: 0,
      standaloneLaunches: 0,
    });
  }
  const eventField = {
    download_click: 'downloadClicks',
    guide_open: 'guideOpens',
    prompt_accepted: 'promptAccepted',
    prompt_dismissed: 'promptDismissed',
    standalone_launch: 'standaloneLaunches',
  };
  for (const row of dailyAgg) {
    const day = row._id && row._id.day;
    const field = eventField[row._id && row._id.event];
    if (day && field && dailyMap.has(day)) dailyMap.get(day)[field] = row.count || 0;
  }
  for (const row of installFacet.daily || []) {
    if (dailyMap.has(row._id)) dailyMap.get(row._id).installs = row.count || 0;
  }
  const daily = Array.from(dailyMap.values());

  // Per-platform breakdown (canonical order, zeros included).
  const platformDevices = new Map(platformDeviceAgg.map((r) => [r._id || 'unknown', r.devices || 0]));
  const platformRows = new Map(
    PLATFORM_ORDER.map((platform) => [
      platform,
      {
        platform,
        downloadClicks: 0,
        guideOpens: 0,
        promptAccepted: 0,
        promptDismissed: 0,
        installed: 0,
        standaloneLaunches: 0,
        uniqueDevices: platformDevices.get(platform) || 0,
        lastEventAt: null,
      },
    ])
  );
  const platformField = {
    download_click: 'downloadClicks',
    guide_open: 'guideOpens',
    prompt_accepted: 'promptAccepted',
    prompt_dismissed: 'promptDismissed',
    installed: 'installed',
    standalone_launch: 'standaloneLaunches',
  };
  for (const row of platformEventAgg) {
    const platform = oneOf(String((row._id && row._id.platform) || 'unknown'), APP_INSTALL_PLATFORMS, 'unknown');
    const field = platformField[row._id && row._id.event];
    const target = platformRows.get(platform);
    if (!field || !target) continue;
    target[field] += row.count || 0;
    const last = row.lastAt ? new Date(row.lastAt) : null;
    if (last && (!target.lastEventAt || last > target.lastEventAt)) target.lastEventAt = last;
  }
  const platformAny = platformEventAgg.reduce((acc, row) => {
    const last = row.lastAt ? new Date(row.lastAt) : null;
    if (last && (!acc || last > acc)) return last;
    return acc;
  }, null);
  for (const row of platformRows.values()) {
    if (!row.lastEventAt && platformAny && row.uniqueDevices > 0) row.lastEventAt = platformAny;
  }
  const byPlatform = PLATFORM_ORDER.map((platform) => platformRows.get(platform));

  // Recent events with signed-in account/business names (when present).
  const userIds = [...new Set(recentRows.map((r) => r.userId).filter(Boolean).map(String))];
  let usersById = new Map();
  let bizByUser = new Map();
  if (userIds.length) {
    const [users, biz] = await Promise.all([
      User.find({ _id: { $in: userIds } }).select('fullName phone').lean(),
      BusinessProfile.find({ userId: { $in: userIds } }).select('userId businessName').lean(),
    ]);
    usersById = new Map(users.map((u) => [String(u._id), u]));
    bizByUser = new Map(biz.map((b) => [String(b.userId), b.businessName]));
  }
  const recentEvents = recentRows.map((r) => {
    const uid = r.userId ? String(r.userId) : null;
    const u = uid ? usersById.get(uid) : null;
    return {
      id: String(r._id),
      event: r.event,
      platform: r.platform || 'unknown',
      source: r.source || 'unknown',
      path: r.path || '',
      userId: uid,
      userName: u ? u.fullName : '',
      userPhone: u ? u.phone : '',
      businessName: uid ? bizByUser.get(uid) || '' : '',
      createdAt: r.createdAt,
    };
  });

  // Download → install conversion: devices that clicked Download AND have install evidence,
  // over all unique devices that clicked Download (always ≤ 100%; devices installed via the
  // browser menu without clicking our button still count as installs, just not as conversions).
  const downloadDeviceSet = new Set(downloadDeviceIds);
  const convertedDevices = installDeviceIds.filter((id) => downloadDeviceSet.has(id)).length;
  const installRate = pct(convertedDevices, downloadDeviceSet.size);

  return {
    generatedAt: now.toISOString(),
    summary: {
      downloads,
      installs,
      standaloneLaunches,
      guideOpens,
      prompts,
      uniqueDevices: deviceIds.length,
      convertedDevices,
      installRate,
    },
    byPlatform,
    daily,
    recentEvents,
    note:
      'Installs are counted per device from browser signals: Chromium fires “appinstalled” after the native install dialog (and our Download buttons record accepted prompts); iPhone/iPad and Safari have no install event, so the first time the installed app is opened in standalone mode counts as the install. Download clicks, guide opens, prompt results and standalone launches are deduped per device per WAT day. No IP address or user agent is stored.',
  };
}

module.exports = {
  recordAppEvent,
  getInstallStats,
  DEVICE_ID_RE,
  PLATFORM_ORDER,
  INSTALL_EVENTS,
};
