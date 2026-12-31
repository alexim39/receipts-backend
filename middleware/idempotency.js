/**
 * Idempotency-Key middleware.
 *
 * Usage: router.post('/path', idempotency(), handler)
 * - Reads the `Idempotency-Key` header (optional; requests without it behave exactly as before).
 * - Scopes the key to the authenticated user (or IP for public endpoints).
 * - Fingerprints method + path + body: reusing the same key with a different body → 409 IDEMPOTENCY_CONFLICT.
 * - While the first request is in flight → 409 IDEMPOTENCY_IN_PROGRESS (retry after a moment).
 * - After completion the stored status + JSON body is replayed with header `Idempotent-Replayed: true`.
 * - 5xx responses release the key so the client can safely retry. Records expire after 24h (TTL).
 */
const crypto = require('crypto');
const IdempotencyKey = require('../models/IdempotencyKey');
const { AppError } = require('../utils/AppError');
const { asyncHandler } = require('../utils/asyncHandler');

const STALE_PROCESSING_MS = 60 * 1000;

function requestHash(req) {
  const body = req.body === undefined ? null : req.body;
  return crypto.createHash('sha256').update(JSON.stringify({ m: req.method, u: req.originalUrl, b: body })).digest('hex');
}

function scopeFor(req) {
  if (req.user && req.user._id) return `user:${String(req.user._id)}`;
  return `anon:${req.ip || (req.socket && req.socket.remoteAddress) || 'unknown'}`;
}

function attachResponseCapture(res, doc) {
  const originalJson = res.json.bind(res);
  let finalized = false;
  res.json = (body) => {
    if (finalized) return res;
    finalized = true;
    if (res.statusCode < 500) {
      // Snapshot as plain JSON (Mongoose documents in the body are serialized exactly as sent).
      let snapshot = body;
      try {
        snapshot = JSON.parse(JSON.stringify(body === undefined ? null : body));
      } catch {
        snapshot = body;
      }
      IdempotencyKey.updateOne(
        { _id: doc._id },
        { $set: { status: 'completed', statusCode: res.statusCode, responseBody: snapshot, completedAt: new Date() } }
      )
        .catch(() => {})
        .finally(() => originalJson(body));
    } else {
      // Never persist a server error — let the client retry with the same key.
      IdempotencyKey.deleteOne({ _id: doc._id })
        .catch(() => {})
        .finally(() => originalJson(body));
    }
    return res;
  };
}

function idempotency() {
  return asyncHandler(async (req, res, next) => {
    const header = req.headers['idempotency-key'];
    if (!header) return next();
    const key = Array.isArray(header) ? String(header[0]) : String(header);
    if (!key || key.length > 160 || !/^[A-Za-z0-9._:\-]+$/.test(key)) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Idempotency-Key header is not valid.', {
        fix: 'Use a unique key of 1–160 letters, digits, dashes, dots, underscores or colons.',
        fields: { 'Idempotency-Key': 'Invalid idempotency key' },
      });
    }

    const scope = scopeFor(req);
    const hash = requestHash(req);

    let doc;
    try {
      doc = await IdempotencyKey.create({
        key,
        scope,
        method: req.method,
        path: req.originalUrl,
        requestHash: hash,
      });
    } catch (err) {
      if (!err || err.code !== 11000) throw err;
      const existing = await IdempotencyKey.findOne({ scope, key });
      if (!existing) {
        throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'This request is already being processed.', {
          fix: 'Wait a moment and retry with the same Idempotency-Key.',
          meta: { retry_after: 1 },
        });
      }
      if (existing.requestHash !== hash) {
        throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was already used for a different request.', {
          fix: 'Use a new Idempotency-Key for a different request.',
        });
      }
      if (existing.status === 'completed') {
        res.setHeader('Idempotent-Replayed', 'true');
        return res.status(existing.statusCode || 200).json(existing.responseBody === null ? {} : existing.responseBody);
      }
      // Still processing: allow takeover only if the earlier attempt crashed and went stale.
      const staleBefore = new Date(Date.now() - STALE_PROCESSING_MS);
      const reclaimed = await IdempotencyKey.findOneAndUpdate(
        { _id: existing._id, status: 'processing', requestHash: hash, createdAt: { $lt: staleBefore } },
        { $set: { createdAt: new Date() } },
        { new: true }
      );
      if (!reclaimed) {
        throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'This request is already being processed.', {
          fix: 'Wait a moment and retry with the same Idempotency-Key.',
          meta: { retry_after: 1 },
        });
      }
      doc = reclaimed;
    }

    attachResponseCapture(res, doc);
    return next();
  });
}

module.exports = { idempotency };
