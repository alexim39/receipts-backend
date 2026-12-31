const { AppError, defaultFix } = require('../utils/AppError');
const { isQueryTimeoutError } = require('../utils/dbErrors');
const logger = require('../utils/logger');

function errorEnvelope(req, code, message, fix, extra = {}) {
  const error = { code, message, fix: fix || defaultFix(extra.status || 500) };
  if (extra.fields) error.fields = extra.fields;
  if (extra.meta) error.meta = extra.meta;
  if (req && req.id) error.requestId = req.id;
  return { error };
}

function notFound(req, res) {
  res.status(404).json(errorEnvelope(req, 'NOT_FOUND', 'We could not find what you were looking for.', 'Check the link or navigate back and try again.', { status: 404 }));
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err instanceof AppError) {
    return res.status(err.status).json(
      errorEnvelope(req, err.code, err.message, err.fix, { status: err.status, fields: err.fields, meta: err.meta })
    );
  }

  // Query/aggregate exceeded the configured maxTimeMS → honest "slow" response instead of hanging.
  if (isQueryTimeoutError(err)) {
    return res.status(503).json({
      status: 'slow',
      error: {
        code: 'QUERY_TIMEOUT',
        message: 'This is taking longer than expected. Please try again.',
        fix: 'Retry in a moment.',
        ...(req && req.id ? { requestId: req.id } : {}),
      },
    });
  }

  if (err && err.name === 'ZodError') {
    return res.status(422).json(
      errorEnvelope(req, 'VALIDATION_ERROR', 'Please check the highlighted fields.', 'Check the highlighted fields and try again.', { status: 422 })
    );
  }

  if (err && err.type === 'entity.too.large') {
    return res.status(413).json(
      errorEnvelope(req, 'PAYLOAD_TOO_LARGE', 'That file is too large. Please choose an image under 500KB.', 'Choose a smaller image (under 500KB) and upload again.', { status: 413 })
    );
  }

  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json(
      errorEnvelope(req, 'BAD_REQUEST', 'Something went wrong with the request. Please try again.', 'Retry the request.', { status: 400 })
    );
  }

  if (err && err.code === 11000) {
    return res.status(409).json(
      errorEnvelope(req, 'CONFLICT', 'That record already exists.', 'Refresh the page and try again.', { status: 409 })
    );
  }

  if (err && err.name === 'CastError') {
    return res.status(404).json(
      errorEnvelope(req, 'NOT_FOUND', 'We could not find what you were looking for.', 'Check the link or refresh the page and try again.', { status: 404 })
    );
  }

  if (err && err.name === 'ValidationError') {
    const fields = {};
    for (const [key, val] of Object.entries(err.errors || {})) {
      fields[key] = (val && val.message) || 'Invalid value';
    }
    return res.status(422).json(
      errorEnvelope(req, 'VALIDATION_ERROR', 'Please check the highlighted fields.', 'Check the highlighted fields and try again.', { status: 422, fields })
    );
  }

  logger.error('unhandled error', {
    event: 'unhandled_error',
    method: req.method,
    path: req.originalUrl,
    requestId: req.id,
    error: { name: err && err.name, message: err && err.message, code: err && err.code },
    stack: err && err.stack,
  });
  return res.status(500).json(
    errorEnvelope(req, 'INTERNAL_ERROR', 'Something went wrong on our side. Please try again.', 'Please try again. If the problem continues, contact support.', { status: 500 })
  );
}

module.exports = { notFound, errorHandler, errorEnvelope };
