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
    if (!user) throw new AppError(401, 'UNAUTHORIZED', 'Please log in to continue.');
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { requireAuth };
