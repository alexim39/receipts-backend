/**
 * Idempotent buyer-wallet backfill:
 *   - normalizes legacy invoice customer phone numbers to E.164 (+234…) and lowercases emails so
 *     receipts issued before this release match buyers' verified contacts;
 *   - ensures the buyer-wallet indexes exist (customer.phone / customer.email / savedByUserIds).
 *
 * Usage: npm run backfill:buyer            (apply)
 *        npm run backfill:buyer -- --dry-run
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');
const Invoice = require('../models/Invoice');
const { normalizePhone } = require('../utils/phone');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await connectDB();
  if (!dryRun) {
    try {
      await Invoice.createIndexes();
    } catch (err) {
      console.warn('Index creation warning:', err.message);
    }
  }

  const invoices = await Invoice.find({ 'customer.phone': { $exists: true, $nin: ['', null] } })
    .select('_id invoiceNumber receiptNumber customer.phone customer.email')
    .lean();

  let fixedPhones = 0;
  let fixedEmails = 0;

  for (const inv of invoices) {
    const c = inv.customer || {};
    const phone = String(c.phone || '').trim();
    const email = String(c.email || '').trim().toLowerCase();
    const normalizedPhone = phone ? normalizePhone(phone) || phone : '';
    const updates = {};
    if (normalizedPhone && normalizedPhone !== phone) updates['customer.phone'] = normalizedPhone;
    if (email && email !== (c.email || '')) updates['customer.email'] = email;
    if (!Object.keys(updates).length) continue;

    if (updates['customer.phone']) fixedPhones += 1;
    if (updates['customer.email']) fixedEmails += 1;
    console.log(`${dryRun ? '[dry-run] ' : ''}${inv.invoiceNumber || inv.receiptNumber || inv._id}: ${JSON.stringify(updates)}`);
    if (!dryRun) await Invoice.updateOne({ _id: inv._id }, { $set: updates });
  }

  console.log(
    `Buyer matching backfill ${dryRun ? 'dry-run ' : ''}complete: ${invoices.length} invoice(s) scanned, ` +
      `phones normalized ${fixedPhones}, emails normalized ${fixedEmails}.`
  );
}

main()
  .catch((err) => {
    console.error('Buyer matching backfill failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
