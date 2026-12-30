const { AppError } = require('../utils/AppError');
const { isAdmin } = require('../utils/admin');

/** Must run after requireAuth. Allows only admin accounts (role 'admin' or ADMIN_EMAILS/ADMIN_PHONES). */
function requireAdmin(req, res, next) {
  if (!req.user) return next(new AppError(401, 'UNAUTHORIZED', 'Please log in to continue.'));
  if (!isAdmin(req.user)) {
    return next(new AppError(403, 'FORBIDDEN', 'You do not have access to the admin area.'));
  }
  return next();
}

module.exports = { requireAdmin };
