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
    plan: obj.plan,
    planRenewsAt: obj.planRenewsAt || null,
    onboardingCompleted: !!obj.onboardingCompleted,
    largeTextMode: !!obj.largeTextMode,
    createdAt: obj.createdAt,
  };
}

module.exports = { safeUser };
