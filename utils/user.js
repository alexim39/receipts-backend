const { resolveEntitlements } = require('../services/entitlements');
const { isAdmin } = require('./admin');
const User = require('../models/User');
const BusinessProfile = require('../models/BusinessProfile');

/** Single safe serializer for users — never exposes password/OTP/reset hashes. */
function safeUser(user, extras = {}) {
  if (!user) return null;
  const obj = typeof user.toObject === 'function' ? user.toObject() : user;
  const staff = (obj.accountType || 'owner') === 'staff';
  const ownerUser = extras.ownerUser || null;
  const business = extras.business || null;
  // Staff inherit their business owner's plan/entitlements (trial-aware, resolved live).
  const effective = staff && ownerUser ? resolveEntitlements(ownerUser) : resolveEntitlements(obj);
  const placeholderPhone = staff && typeof obj.phone === 'string' && obj.phone.startsWith('staff:');
  const base = {
    id: String(obj._id),
    fullName: obj.fullName,
    phone: placeholderPhone ? '' : obj.phone,
    phoneVerified: !!obj.phoneVerified,
    email: obj.email || '',
    emailVerified: !!obj.emailVerified,
    role: obj.role || 'user',
    isAdmin: isAdmin(obj),
    accountType: staff ? 'staff' : 'owner',
    mustChangePassword: !!obj.mustChangePassword,
    plan: obj.plan,
    planRenewsAt: obj.planRenewsAt || null,
    onboardingCompleted: !!obj.onboardingCompleted,
    largeTextMode: !!obj.largeTextMode,
    /** Effective plan + entitlements (trial-aware). Always present for the app to gate features. */
    entitlements: effective,
    createdAt: obj.createdAt,
  };
  if (staff) {
    base.staff = {
      businessId: obj.staffBusinessId ? String(obj.staffBusinessId) : null,
      businessName: (business && business.businessName) || '',
      role: obj.staffRole || 'receptionist',
      locationIds: (obj.staffLocationIds || []).map((id) => String(id)),
      status: obj.staffStatus || 'active',
    };
  }
  return base;
}

/** Same as safeUser(), loading the owner/business context when the account is a staff login. */
async function safeUserFor(user) {
  if (user && user.accountType === 'staff') {
    const business = user.staffBusinessId ? await BusinessProfile.findById(user.staffBusinessId) : null;
    const ownerUser = business ? await User.findById(business.userId) : null;
    return safeUser(user, { ownerUser, business });
  }
  return safeUser(user);
}

module.exports = { safeUser, safeUserFor };
