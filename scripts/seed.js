require('dotenv').config();
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');
const User = require('../models/User');
const BusinessProfile = require('../models/BusinessProfile');
const Invoice = require('../models/Invoice');
const { finalizeInvoice } = require('../services/invoice.service');
const { startTrialIfEligible } = require('../services/plan.service');
const { todayWAT, addDays } = require('../utils/dates');

const DEMO_PHONE = '+2348031234567';
const DEMO_PASSWORD = 'Password123!';

async function seed() {
  await connectDB();

  let user = await User.findOne({ phone: DEMO_PHONE });
  if (!user) {
    user = await User.create({
      fullName: 'Chinedu Okafor',
      phone: DEMO_PHONE,
      phoneVerified: true,
      email: 'chinedu@example.com',
      passwordHash: await bcrypt.hash(DEMO_PASSWORD, 12),
      plan: 'free',
      onboardingCompleted: true,
      otpLastSentAt: undefined,
    });
  } else {
    user.onboardingCompleted = true;
    await user.save();
  }
  // Match the sign-up flow: a fresh demo account starts its one-time 14-day Pro trial too.
  await startTrialIfEligible(user);

  let business = await BusinessProfile.findOne({ userId: user._id });
  if (!business) {
    business = await BusinessProfile.create({
      userId: user._id,
      businessName: 'Chinedu & Sons Building Materials',
      tagline: 'Dealers in all kinds of Plumbing & Electrical Fittings',
      address: '14 Market Road, Ariaria, Aba, Abia State',
      phones: ['+2348031234567', '+2348099887766'],
      email: 'sales@chinedusons.ng',
      rcNumber: 'RC-1234567',
      currencyCode: 'NGN',
      savedItems: [
        { description: 'Cement (50kg bag)', defaultUnitPriceMinor: 950000 },
        { description: 'PVC Pipe 1 inch', defaultUnitPriceMinor: 320000 },
        { description: 'Electric Cable 2.5mm (roll)', defaultUnitPriceMinor: 1850000 },
        { description: 'Pop ceiling nail', defaultUnitPriceMinor: 150000 },
      ],
      savedCustomers: [
        { name: 'Adeola Furniture Stores', phone: '+2348023456789', email: '', address: '22 Mosque Street, Aba' },
        { name: 'Mr. Emeka Nwosu', phone: '+2347065432109', email: '', address: 'Umuola, Aba' },
      ],
      templateConfig: {
        layoutStyle: 'classic-booklet',
        primaryColor: '#008751',
        headerAlignment: 'center',
        showBorderGrid: true,
        showWatermark: true,
        bankDetails: {
          bankName: 'Zenith Bank',
          accountName: 'Chinedu & Sons Building Materials',
          accountNumber: '1012345678',
        },
      },
    });
  }

  const existing = await Invoice.countDocuments({ userId: user._id, isDraft: false });
  let created = null;
  if (existing === 0) {
    const result = await finalizeInvoice(user, {
      documentType: 'INVOICE',
      customer: { name: 'Adeola Furniture Stores', phone: '08023456789', email: '', address: '22 Mosque Street, Aba' },
      issueDate: todayWAT(),
      dueDate: addDays(todayWAT(), 7),
      items: [
        { description: 'Cement (50kg bag)', quantity: 10, unitPriceMinor: 950000 },
        { description: 'PVC Pipe 1 inch', quantity: 5, unitPriceMinor: 320000 },
        { description: 'Pop ceiling nail', quantity: 2, unitPriceMinor: 150000 },
      ],
      discountMinor: 50000,
      vatRate: 0,
      notes: 'Delivery to site on Friday morning.',
    });
    created = result.invoice;
  }

  console.log('Seed complete.');
  console.log(`Demo login: phone ${DEMO_PHONE} (or 08031234567) / password ${DEMO_PASSWORD}`);
  if (created) {
    console.log(`Sample invoice: ${created.invoiceNumber} · public link /v/${created.publicSlug}`);
  } else {
    console.log(`Sample invoice already existed (${existing} found).`);
  }
}

seed()
  .catch((err) => {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
