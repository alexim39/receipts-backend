/**
 * One-off, idempotent backfill for the sign-up trial rule:
 *   Every new account gets full Pro access for 14 days starting from sign-up
 *   (account creation), then resolves to Free automatically unless a paid tier is chosen.
 *
 * Accounts created before that rule existed have no trial history (trialUsedAt=false,
 * trialEndsAt=null). This script gives each verified, still-free account its trial
 * anchored at createdAt:
 *   - created less than 14 days ago -> trial ends at createdAt + 14 days (still active now)
 *   - created 14+ days ago          -> trial already ended -> resolves to Free
 * In both cases trialUsedAt becomes true so the old "manual start trial later" option is gone.
 * Unverified accounts are skipped: their trial starts when they verify (verify-otp).
 * Paid accounts (plan !== 'free') are never touched.
 *
 * Usage: npm run backfill:trial            (apply)
 *        npm run backfill:trial -- --dry-run
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');
const User = require('../models/User');
const { TRIAL_DAYS } = require('../utils/constants');
const { resolveEntitlements } = require('../services/entitlements');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await connectDB();

  const now = new Date();
  const filter = {
    plan: 'free',
    phoneVerified: true,
    trialUsedAt: { $ne: true },
    trialEndsAt: null,
  };
  const users = await User.find(filter).select('fullName phone role createdAt trialStartedAt trialEndsAt trialUsedAt');

  let active = 0;
  let expired = 0;
  let updated = 0;

  for (const user of users) {
    const startedAt = user.createdAt ? new Date(user.createdAt) : now;
    const endsAt = new Date(startedAt.getTime() + TRIAL_DAYS * 86400000);
    const isActive = endsAt.getTime() > now.getTime();
    const entBefore = resolveEntitlements(user, now);
    const entAfter = resolveEntitlements(
      { ...user.toObject(), plan: 'free', trialStartedAt: startedAt, trialEndsAt: endsAt, trialUsedAt: true },
      now
    );

    console.log(
      `  ${dryRun ? '[dry-run] ' : ''}${user.fullName} (${user.phone}) created ${startedAt.toISOString()} -> ` +
        `trial ${isActive ? 'ACTIVE' : 'expired'} until ${endsAt.toISOString()} ` +
        `(effective plan ${entBefore.effectivePlan} -> ${entAfter.effectivePlan})`
    );

    if (isActive) active += 1;
    else expired += 1;

    if (!dryRun) {
      await User.updateOne(
        { _id: user._id, trialUsedAt: { $ne: true }, trialEndsAt: null },
        { $set: { trialStartedAt: startedAt, trialEndsAt: endsAt, trialUsedAt: true } }
      );
      updated += 1;
    }
  }

  console.log(
    `Trial backfill ${dryRun ? 'dry-run ' : ''}complete: ${users.length} eligible account(s) — ` +
      `${active} trial active, ${expired} already past 14 days${dryRun ? '' : `, ${updated} updated`}.`
  );
}

main()
  .catch((err) => {
    console.error('Trial backfill failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
