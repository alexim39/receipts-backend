const ReferralVisit = require('../models/ReferralVisit');
const Invoice = require('../models/Invoice');
const BusinessProfile = require('../models/BusinessProfile');
const { resolveAcquisition, visitTouchKey } = require('../utils/acquisition');
const { todayWAT } = require('../utils/dates');

const VISITOR_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Record an anonymous attributed visit (called by POST /api/v1/public/visits).
 *
 * The same attribution rules as signup attribution apply (receipt slug → referring business,
 * other `?ref=` → campaign code, UTM / external referrer). One visit is counted per
 * visitorId × touch bucket × WAT day; repeat loads on the same day are ignored.
 *
 * Never throws for bad input — returns `{ recorded: false, reason }` instead so analytics
 * can never break a page.
 */
async function recordVisit({ attribution, visitorId, now = new Date() } = {}) {
  const visitor = String(visitorId || '').trim();
  if (!VISITOR_ID_RE.test(visitor)) return { recorded: false, reason: 'invalid_visitor' };

  const acq = await resolveAcquisition(attribution, { Invoice, BusinessProfile });
  if (!acq) return { recorded: false, reason: 'no_attribution' };

  const touchKey = visitTouchKey(acq);
  if (!touchKey) return { recorded: false, reason: 'no_attribution' };

  const day = todayWAT(now);
  try {
    const res = await ReferralVisit.updateOne(
      { visitorId: visitor, touchKey, day },
      {
        $setOnInsert: {
          visitorId: visitor,
          touchKey,
          day,
          ref: acq.ref || '',
          kind: acq.kind,
          referrerUserId: acq.referrerUserId || null,
          referrerBusinessId: acq.referrerBusinessId || null,
          referrerBusinessName: acq.referrerBusinessName || '',
          referrerSlug: acq.referrerSlug || '',
          utmSource: acq.utmSource || '',
          utmMedium: acq.utmMedium || '',
          utmCampaign: acq.utmCampaign || '',
          landingPath: acq.landingPath || '',
          externalReferrer: acq.externalReferrer || '',
          createdAt: now,
        },
      },
      { upsert: true }
    );
    return { recorded: res.upsertedCount > 0, touchKey, day };
  } catch (err) {
    // Concurrent identical upsert (unique index race): the other request counted the visit.
    if (err && err.code === 11000) return { recorded: false, reason: 'duplicate' };
    throw err;
  }
}

module.exports = { VISITOR_ID_RE, recordVisit };
