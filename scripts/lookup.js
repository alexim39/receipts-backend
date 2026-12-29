require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');
const User = require('../models/User');
const BusinessProfile = require('../models/BusinessProfile');
const Invoice = require('../models/Invoice');
const { normalizePhone } = require('../utils/phone');
const { safeUser } = require('../utils/user');

async function main() {
  const raw = process.argv[2];
  if (!raw) {
    console.log('Usage: npm run lookup -- <phone>');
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
  const [business, invoices] = await Promise.all([
    BusinessProfile.findOne({ userId: user._id }).lean(),
    Invoice.find({ userId: user._id, isDraft: false }).sort({ finalizedAt: -1 }).limit(10).lean(),
  ]);

  console.log('--- Account ---');
  console.log(JSON.stringify(safeUser(user), null, 2));
  console.log('--- Business ---');
  console.log(
    business
      ? JSON.stringify(
          {
            businessName: business.businessName,
            currencyCode: business.currencyCode,
            phones: business.phones,
            savedItems: (business.savedItems || []).length,
            savedCustomers: (business.savedCustomers || []).length,
            layoutStyle: business.templateConfig && business.templateConfig.layoutStyle,
          },
          null,
          2
        )
      : 'No business profile yet'
  );
  console.log('--- Latest invoices (max 10) ---');
  for (const inv of invoices) {
    console.log(
      `${inv.invoiceNumber || inv.receiptNumber} | ${inv.documentType} | ${inv.status} | ${inv.customer && inv.customer.name} | total=${inv.grandTotalMinor} paid=${inv.amountPaidMinor} balance=${inv.balanceDueMinor} | slug=${inv.publicSlug}${inv.shareRevoked ? ' (revoked)' : ''}${inv.isDeleted ? ' (deleted)' : ''}`
    );
  }
}

main()
  .catch((err) => {
    console.error('lookup failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
