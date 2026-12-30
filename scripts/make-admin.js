/**
 * Promote (or demote) an account to admin by phone or email.
 *   npm run make-admin -- 08031234567
 *   npm run make-admin -- someone@example.com --revoke
 * Note: accounts listed in ADMIN_EMAILS / ADMIN_PHONES are always treated as admins at login,
 * so this script is only needed for extra admins outside those lists.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');
const User = require('../models/User');
const { normalizePhone } = require('../utils/phone');

async function main() {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const identifier = args[0];
  const revoke = process.argv.includes('--revoke');
  if (!identifier) {
    console.error('Usage: npm run make-admin -- <phone-or-email> [--revoke]');
    process.exit(1);
  }
  await connectDB();
  let user;
  if (identifier.includes('@')) {
    user = await User.findOne({ email: identifier.toLowerCase() });
  } else {
    user = await User.findOne({ phone: normalizePhone(identifier) || identifier });
  }
  if (!user) {
    console.error('No account found for', identifier);
    process.exitCode = 1;
    return;
  }
  user.role = revoke ? 'user' : 'admin';
  await user.save();
  console.log(`${revoke ? 'Revoked admin from' : 'Promoted to admin:'} ${user.fullName} (${user.phone}${user.email ? `, ${user.email}` : ''})`);
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error('make-admin failed:', err.message);
  try {
    await mongoose.disconnect();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
