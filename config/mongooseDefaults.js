/**
 * Global Mongoose read-query safeguards.
 *  - Every read query / aggregation gets a hard `maxTimeMS` (default 2000ms, env QUERY_TIMEOUT_MS).
 *  - Writes (findOneAndUpdate / create / updateOne / delete) are not capped so money writes are
 *    never silently cut off mid-flight; callers of read endpoints handle the timeout error.
 * Must be required BEFORE any model is compiled.
 */
const mongoose = require('mongoose');

let installed = false;

function queryTimeoutMs() {
  const n = Number(process.env.QUERY_TIMEOUT_MS);
  if (process.env.QUERY_TIMEOUT_MS === '0') return 0;
  return Number.isFinite(n) && n > 0 ? n : 2000;
}

function installMongooseDefaults() {
  if (installed) return;
  installed = true;
  mongoose.plugin((schema) => {
    // `find`/`findOne`/`countDocuments`/`distinct` are read queries. findOneAndUpdate/Delete are
    // deliberately excluded by the negative lookahead so writes keep their own retry semantics.
    schema.pre(/^find(?!OneAnd)|^countDocuments|^distinct/, function applyQueryTimeout() {
      const ms = queryTimeoutMs();
      if (ms > 0 && this && typeof this.maxTimeMS === 'function') this.maxTimeMS(ms);
    });
    schema.pre('aggregate', function applyAggregateTimeout() {
      const ms = queryTimeoutMs();
      if (ms > 0 && this && typeof this.option === 'function') this.option({ maxTimeMS: ms });
    });
  });
}

installMongooseDefaults();

module.exports = { installMongooseDefaults, queryTimeoutMs };
