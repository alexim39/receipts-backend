const { ZodError } = require('zod');
const { AppError } = require('../utils/AppError');

/**
 * Validate request parts with Zod schemas.
 * Usage: validate({ body: schema, query: schema, params: schema })
 */
function validate(schemas = {}) {
  return (req, res, next) => {
    try {
      if (schemas.params) req.params = schemas.params.parse(req.params);
      if (schemas.query) req.query = schemas.query.parse(req.query);
      if (schemas.body) req.body = schemas.body.parse(req.body);
      next();
    } catch (err) {
      if (err instanceof ZodError) {
        const fields = {};
        for (const issue of err.issues) {
          const key = issue.path.join('.') || 'form';
          if (!fields[key]) fields[key] = issue.message;
        }
        return next(
          new AppError(422, 'VALIDATION_ERROR', 'Please check the highlighted fields.', { fields })
        );
      }
      next(err);
    }
  };
}

module.exports = { validate };
