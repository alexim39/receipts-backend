require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');
const User = require('../models/User');
const { normalizePhone } = require('../utils/phone');
const { activatePro } = require('../services/plan.service');

async function main() {
  const raw = process.argv[2];
  if (!raw) {
    console.log('Usage: npm run make-pro -- <phone>');
    process.exitCode = 1;
    return;
  }
  const phone = normalizePhone(raw);
  if (!phone) {
    console.log(`Invalid phone number: ${raw}`);
    process.exitCode = 1;
    return;
  }
  await connectDB();
  const user = await User.findOne({ phone });
  if (!user) {
    console.log(`No account found for ${phone}.`);
    process.exitCode = 1;
    return;
  }
  await activatePro(user);
  console.log(`${user.fullName} (${user.phone}) is now Pro until ${user.planRenewsAt.toISOString()}.`);
}

main()
  .catch((err) => {
    console.error('make-pro failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
