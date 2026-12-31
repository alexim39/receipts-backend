const { resolveEntitlements } = require('../services/entitlements');
const { isAdmin } = require('./admin');

/** Single safe serializer for users — never exposes password/OTP/reset hashes. */
function safeUser(user) {
  if (!user) return null;
  const obj = typeof user.toObject === 'function' ? user.toObject() : user;
  return {
    id: String(obj._id),
    fullName: obj.fullName,
    phone: obj.phone,
    phoneVerified: !!obj.phoneVerified,
    email: obj.email || '',
    emailVerified: !!obj.emailVerified,
    role: obj.role || 'user',
    isAdmin: isAdmin(obj),
    plan: obj.plan,
    planRenewsAt: obj.planRenewsAt || null,
    onboardingCompleted: !!obj.onboardingCompleted,
    largeTextMode: !!obj.largeTextMode,
    /** Effective plan + entitlements (trial-aware). Always present for the app to gate features. */
    entitlements: resolveEntitlements(obj),
    createdAt: obj.createdAt,
  };
}

module.exports = { safeUser };
