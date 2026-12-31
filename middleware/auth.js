const User = require('../models/User');
const { verifyAccessToken } = require('../utils/tokens');
const { AppError } = require('../utils/AppError');

async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Please log in to continue.');
    }
    const payload = verifyAccessToken(token);
    const user = await User.findById(payload.sub);
    if (!user || user.deletedAt) throw new AppError(401, 'UNAUTHORIZED', 'Please log in to continue.');
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Attach `req.user` when a valid access token is present, but never reject the request.
 * Used by best-effort public analytics endpoints (e.g. app download/install events) so events
 * from signed-in users can be linked to their account without making the endpoint private.
 */
async function optionalAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (scheme === 'Bearer' && token) {
      const payload = verifyAccessToken(token);
      const user = await User.findById(payload.sub).select('_id deletedAt').lean();
      if (user && !user.deletedAt) req.user = user;
    }
  } catch {
    // Ignore invalid/expired tokens — analytics requests are always allowed anonymously.
  }
  next();
}

module.exports = { requireAuth, optionalAuth };
