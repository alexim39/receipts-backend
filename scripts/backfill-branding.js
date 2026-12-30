/**
 * Idempotent branding sync for invoices created before branding/signature features existed
 * (or before branding propagation was added):
 *   - businessSnapshot.logoUrl / stampOrSignatureUrl ← the business's current images
 *   - businessSnapshot.signature ← the owner's current signature details (keeps each
 *     invoice's original signed timestamp/ref when it already has one)
 *
 * Usage: npm run backfill:branding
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
  let unchanged = 0;

  for (const inv of invoices) {
    if (!inv.businessSnapshot) {
      unchanged += 1;
      continue;
    }
    const user = await User.findById(inv.userId);
    const business = await BusinessProfile.findOne({ userId: inv.userId });
    if (!user || !business) {
      unchanged += 1;
      continue;
    }

    const snap = inv.businessSnapshot;
    const nextLogo = business.logoUrl || null;
    const nextStamp = business.stampOrSignatureUrl || null;
    const prevSig = snap.signature || null;
    const prevSignedAt = prevSig && prevSig.signedAt ? prevSig.signedAt : inv.finalizedAt || inv.createdAt || new Date();
    const nextSig = buildSignatureSnapshot(user, business, {
      invoiceNumber: inv.invoiceNumber || inv.receiptNumber || '',
      grandTotalMinor: inv.grandTotalMinor || 0,
      finalizedAt: prevSignedAt,
    });
    // Preserve the existing verification reference when only details changed.
    if (prevSig && prevSig.ref) nextSig.ref = prevSig.ref;

    const logoChanged = (snap.logoUrl || null) !== nextLogo;
    const stampChanged = (snap.stampOrSignatureUrl || null) !== nextStamp;
    const sigChanged = JSON.stringify(
      prevSig ? { ...prevSig, signedAt: null } : null
    ) !== JSON.stringify({ ...nextSig, signedAt: null });

    if (logoChanged || stampChanged || sigChanged) {
      snap.logoUrl = nextLogo;
      snap.stampOrSignatureUrl = nextStamp;
      snap.signature = nextSig;
      inv.markModified('businessSnapshot');
      await inv.save();
      updated += 1;
      console.log(`  synced ${inv.invoiceNumber || inv.receiptNumber} (${(inv.customer && inv.customer.name) || ''})`);
    } else {
      unchanged += 1;
    }
  }

  console.log(`Branding backfill complete: updated ${updated}, unchanged ${unchanged}.`);
}

main()
  .catch((err) => {
    console.error('Branding backfill failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
