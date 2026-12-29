const { AppError } = require('../utils/AppError');

function notFound(req, res) {
  res.status(404).json({
    error: { code: 'NOT_FOUND', message: 'We could not find what you were looking for.' },
  });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err instanceof AppError) {
    const error = { code: err.code, message: err.message };
    if (err.fields) error.fields = err.fields;
    if (err.meta) error.meta = err.meta;
    return res.status(err.status).json({ error });
  }

  if (err && err.name === 'ZodError') {
    return res.status(422).json({
      error: { code: 'VALIDATION_ERROR', message: 'Please check the highlighted fields.' },
    });
  }

  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: 'That file is too large. Please choose an image under 500KB.',
      },
    });
  }

  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: { code: 'BAD_REQUEST', message: 'Something went wrong with the request. Please try again.' },
    });
  }

  if (err && err.code === 11000) {
    return res.status(409).json({
      error: { code: 'CONFLICT', message: 'That record already exists.' },
    });
  }

  if (err && err.name === 'CastError') {
    return res.status(404).json({
      error: { code: 'NOT_FOUND', message: 'We could not find what you were looking for.' },
    });
  }

  if (err && err.name === 'ValidationError') {
    const fields = {};
    for (const [key, val] of Object.entries(err.errors || {})) {
      fields[key] = (val && val.message) || 'Invalid value';
    }
    return res.status(422).json({
      error: { code: 'VALIDATION_ERROR', message: 'Please check the highlighted fields.', fields },
    });
  }

  console.error('[error]', req.method, req.originalUrl, err && (err.stack || err.message || err));
  return res.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side. Please try again.' },
  });
}

module.exports = { notFound, errorHandler };
