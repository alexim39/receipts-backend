#!/usr/bin/env node
/**
 * Sync existing Paystack subaccounts' `percentage_charge` to each owner's current plan fee.
 *
 * Why: every checkout already sends an explicit flat `transaction_charge` computed from the
 * owner's current plan (so new fees apply immediately), but the subaccount's stored
 * `percentage_charge` is only written when the owner connects/updates their payout account.
 * This one-off/idempotent backfill keeps Paystack's subaccount config consistent with the
 * current fee table (Free 1.25%, Starter 1%, Pro 0.75%, Business 0.55%).
 *
 * Usage:
 *   npm run paystack:sync-fees            # apply updates
 *   npm run paystack:sync-fees -- --dry-run
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');
const PaymentAccount = require('../models/PaymentAccount');
const User = require('../models/User');
const { resolveEntitlements } = require('../services/entitlements');
const paystack = require('../services/paystack.service');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  if (!paystack.paystackConfigured()) {
    console.error('PAYSTACK_SECRET_KEY (or PAYSTACKTOKEN) is not configured — nothing to sync.');
    process.exitCode = 1;
    return;
  }

  await connectDB();
  const accounts = await PaymentAccount.find({ subaccountCode: { $ne: '' }, status: 'active' }).sort({ createdAt: 1 });
  let updated = 0;
  let failed = 0;

  for (const account of accounts) {
    const user = await User.findById(account.userId)
      .select('plan planPeriod planRenewsAt trialEndsAt trialStartedAt trialUsedAt')
      .lean();
    if (!user) {
      console.log(`skip ${account.subaccountCode}: owner account not found`);
      continue;
    }
    const feeBps = resolveEntitlements(user).features.onlineFeeBps;
    const percentageCharge = Math.max(0, feeBps / 100);
    console.log(
      `${account.businessName || account.subaccountCode} (${account.subaccountCode}): percentage_charge → ${percentageCharge}% (${feeBps} bps)`
    );
    if (dryRun) {
      updated += 1;
      continue;
    }
    try {
      await paystack.updateSubaccount(account.subaccountCode, { percentage_charge: percentageCharge, active: true });
      updated += 1;
    } catch (err) {
      failed += 1;
      console.error(`  failed ${account.subaccountCode}: ${err.message}`);
    }
  }

  console.log(
    `Done. accounts=${accounts.length} ${dryRun ? 'would_update' : 'updated'}=${updated} failed=${failed}${dryRun ? ' (dry run — nothing sent to Paystack)' : ''}`
  );
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error('Fee sync failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

module.exports = { main };
