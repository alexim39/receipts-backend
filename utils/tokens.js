const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const RefreshToken = require('../models/RefreshToken');
const User = require('../models/User');
const { AppError } = require('./AppError');

function accessSecret() {
  return process.env.JWT_SECRET || 'dev-access-secret-change-me';
}

function refreshSecret() {
  return process.env.JWT_REFRESH_SECRET || 'dev-refresh-secret-change-me';
}

function accessTtl() {
  return process.env.ACCESS_TOKEN_TTL || '15m';
}

function refreshDays() {
  // Configurable: REFRESH_TOKEN_TTL_DAYS=7 for the stricter 7-day refresh policy (default 30).
  const n = Number(process.env.REFRESH_TOKEN_TTL_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 30;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function signAccessToken(user) {
  return jwt.sign({ sub: String(user._id), type: 'access' }, accessSecret(), { expiresIn: accessTtl() });
}

function signRefreshToken(userId) {
  const jti = crypto.randomBytes(16).toString('hex');
  return jwt.sign({ sub: String(userId), jti, type: 'refresh' }, refreshSecret(), {
    expiresIn: `${refreshDays()}d`,
  });
}

/** Create a new session (access + refresh pair) and persist the refresh token hash. */
async function issueSession(user) {
  const refreshToken = signRefreshToken(user._id);
  await RefreshToken.create({
    userId: user._id,
    tokenHash: sha256(refreshToken),
    expiresAt: new Date(Date.now() + refreshDays() * 86400000),
  });
  return { accessToken: signAccessToken(user), refreshToken };
}

/**
 * Rotate a refresh token. Reuse of an already-revoked token revokes ALL sessions
 * for that user (token theft / replay protection).
 */
async function rotateRefresh(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') {
    throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please log in again.');
  }
  let payload;
  try {
    payload = jwt.verify(rawToken, refreshSecret());
  } catch (err) {
    throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please log in again.');
  }
  if (!payload || payload.type !== 'refresh') {
    throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please log in again.');
  }

  const tokenHash = sha256(rawToken);
  const row = await RefreshToken.findOne({ tokenHash });
  if (!row) {
    throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please log in again.');
  }
  if (row.revokedAt) {
    // Reuse of an already-revoked token — assume compromise and kill every session.
    await RefreshToken.updateMany({ userId: row.userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
    throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please log in again.');
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please log in again.');
  }

  // Atomic claim: only one concurrent refresh can rotate a given token. A parallel request that
  // loses the race gets SESSION_EXPIRED without nuking every session (no false theft alarm).
  const claimed = await RefreshToken.findOneAndUpdate(
    { _id: row._id, revokedAt: null },
    { $set: { revokedAt: new Date() } },
    { new: true }
  );
  if (!claimed) {
    throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please log in again.');
  }

  const user = await User.findById(claimed.userId);
  if (!user || user.deletedAt) {
    throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please log in again.');
  }
  if (user.accountStatus === 'suspended') {
    await RefreshToken.updateMany({ userId: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended. Contact support for help.');
  }

  const newRefreshToken = signRefreshToken(user._id);
  const newHash = sha256(newRefreshToken);

  claimed.replacedByHash = newHash;
  await claimed.save();

  await RefreshToken.create({
    userId: user._id,
    tokenHash: newHash,
    expiresAt: new Date(Date.now() + refreshDays() * 86400000),
  });

  return { accessToken: signAccessToken(user), refreshToken: newRefreshToken, user };
}

async function revokeRefresh(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return;
  await RefreshToken.updateOne({ tokenHash: sha256(rawToken), revokedAt: null }, { $set: { revokedAt: new Date() } });
}

async function revokeAllForUser(userId) {
  await RefreshToken.updateMany({ userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
}

function verifyAccessToken(token) {
  try {
    const payload = jwt.verify(token, accessSecret());
    if (!payload || payload.type !== 'access') throw new Error('bad-token-type');
    return payload;
  } catch (err) {
    if (err && err.name === 'TokenExpiredError') {
      throw new AppError(401, 'TOKEN_EXPIRED', 'Your session has expired. Please log in again.');
    }
    throw new AppError(401, 'UNAUTHORIZED', 'Please log in to continue.');
  }
}

module.exports = {
  sha256,
  signAccessToken,
  signRefreshToken,
  issueSession,
  rotateRefresh,
  revokeRefresh,
  revokeAllForUser,
  verifyAccessToken,
};
