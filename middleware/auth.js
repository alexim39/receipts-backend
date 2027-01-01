const User = require('../models/User');
const { verifyAccessToken } = require('../utils/tokens');
const { AppError } = require('../utils/AppError');
const { isStaff, loadActorContext, staffInactiveError } = require('../services/team.service');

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
    if (user.accountStatus === 'suspended') {
      throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended. Contact support for help.');
    }
    req.user = user;

    if (isStaff(user)) {
      const ctx = await loadActorContext(user);
      if (!ctx || !ctx.active) {
        throw staffInactiveError(ctx || { isStaff: true, actor: user, teamEnabled: false });
      }
      // Staff must choose their own password before using the workspace (only /auth/me and the
      // password-change endpoint stay reachable until then).
      if (user.mustChangePassword) {
        const path = String(req.originalUrl || '').split('?')[0];
        const allowed = path === '/api/v1/auth/me' || path === '/api/v1/users/me/password';
        if (!allowed) {
          throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Set a new password to continue.');
        }
      }
      req.teamContext = ctx;
    }
    next();
  } catch (err) {
    next(err);
  }
}

/** Reject staff accounts on owner-only actions (billing, business settings, destructive edits). */
function requireOwner(req, res, next) {
  if (req.user && isStaff(req.user)) {
    return next(new AppError(403, 'STAFF_FORBIDDEN', 'Only the business owner can do this.'));
  }
  return next();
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
      const user = await User.findById(payload.sub).select('_id deletedAt accountStatus').lean();
      if (user && !user.deletedAt && user.accountStatus !== 'suspended') req.user = user;
    }
  } catch {
    // Ignore invalid/expired tokens — analytics requests are always allowed anonymously.
  }
  next();
}

module.exports = { requireAuth, requireOwner, optionalAuth };
