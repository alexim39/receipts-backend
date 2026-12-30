/**
 * One-off / idempotent backfill: freeze the automatic digital signature into
 * businessSnapshot.signature for invoices created before the signature feature existed.
 * Safe to run repeatedly (only touches invoices that don't have snapshot.signature yet).
 *
 * Usage: npm run backfill:signatures
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');
const Invoice = require('../models/Invoice');
const User = require('../models/User');
const BusinessProfile = require('../models/BusinessProfile');
const { buildSignatureSnapshot } = require('../utils/signature');

async function main() {
  await connectDB();
  const invoices = await Invoice.find({ isDraft: false });
  let updated = 0;
  let skipped = 0;

  for (const inv of invoices) {
    if (!inv.businessSnapshot || inv.businessSnapshot.signature) {
      skipped += 1;
      continue;
    }
    const user = await User.findById(inv.userId);
    const business = await BusinessProfile.findOne({ userId: inv.userId });
    if (!user) {
      skipped += 1;
      continue;
    }
    const finalizedAt = inv.finalizedAt || inv.createdAt || new Date();
    inv.businessSnapshot.signature = buildSignatureSnapshot(user, business, {
      invoiceNumber: inv.invoiceNumber || inv.receiptNumber || '',
      grandTotalMinor: inv.grandTotalMinor || 0,
      finalizedAt,
    });
    inv.markModified('businessSnapshot');
    await inv.save();
    updated += 1;
    console.log(`  signed ${inv.invoiceNumber || inv.receiptNumber} (${inv.customer && inv.customer.name}) → ${inv.businessSnapshot.signature.displayName} · ${inv.businessSnapshot.signature.ref}`);
  }

  console.log(`Signature backfill complete: updated ${updated}, skipped ${skipped}.`);
}

main()
  .catch((err) => {
    console.error('Signature backfill failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
