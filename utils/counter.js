const Counter = require('../models/Counter');

/**
 * Atomically allocate the next human-readable number for a business and series.
 * e.g. nextNumber(businessId, 'INV') -> 'INV-0001'
 */
async function nextNumber(businessId, series) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const doc = await Counter.findOneAndUpdate(
        { businessId, series },
        { $inc: { seq: 1 } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      return `${series}-${String(doc.seq).padStart(4, '0')}`;
    } catch (err) {
      // Concurrent first-upsert race: retry once the row exists.
      if (err && err.code === 11000 && attempt < 2) continue;
      throw err;
    }
  }
  throw new Error('Could not allocate invoice number');
}

module.exports = { nextNumber };
