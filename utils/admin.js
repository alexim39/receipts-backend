const { normalizePhone } = require('./phone');

function list(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function adminEmails() {
  return list(process.env.ADMIN_EMAILS).map((e) => e.toLowerCase());
}

function adminPhones() {
  return list(process.env.ADMIN_PHONES)
    .map((p) => normalizePhone(p) || p)
    .filter(Boolean);
}

/**
 * An account is an admin when its role is 'admin' or its email/phone is listed in
 * ADMIN_EMAILS / ADMIN_PHONES. Env-listed accounts are auto-promoted on login.
 */
function isAdmin(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const email = String(user.email || '').toLowerCase();
  const phone = normalizePhone(user.phone) || String(user.phone || '');
  const emails = adminEmails();
  const phones = adminPhones();
  return (!!email && emails.includes(email)) || (!!phone && phones.includes(phone));
}

/** Persist role: 'admin' for env-configured admins (idempotent). */
async function promoteIfConfigured(user) {
  if (!user) return false;
  if (isAdmin(user) && user.role !== 'admin') {
    user.role = 'admin';
    await user.save();
  }
  return isAdmin(user);
}

module.exports = { adminEmails, adminPhones, isAdmin, promoteIfConfigured };
