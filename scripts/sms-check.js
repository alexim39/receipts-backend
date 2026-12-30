/**
 * Ops check for the BulkSMSNigeria configuration.
 *   npm run sms:check
 * Calls read-only endpoints (account, balance, sender IDs) — sends no SMS, spends nothing.
 * Prints a masked summary and exits non-zero when the configured sender ID is not approved.
 */
require('dotenv').config();
const { getBulkSmsAccount, getBulkSmsBalance, getBulkSmsSenderIds, senderId, smsEndpoint, isSandbox } = require('../utils/sms');

async function main() {
  console.log(`Provider: BulkSMSNigeria v2\nEndpoint: ${smsEndpoint()}${isSandbox() ? ' (sandbox)' : ''}\nSender ID: ${senderId()}`);
  const [account, balance, senders] = await Promise.all([getBulkSmsAccount(), getBulkSmsBalance(), getBulkSmsSenderIds()]);
  const acc = account.data || {};
  const bal = balance.balance || {};
  const ids = (senders.data && senders.data.sender_ids) || [];

  console.log(`\nAccount: ${acc.name || 'n/a'} <${acc.email || 'n/a'}> · status=${acc.account_status || 'n/a'} · verification=${acc.verification_level || 'n/a'}`);
  console.log(`Wallet: ₦${Number(bal.total_balance || 0).toLocaleString('en-NG', { minimumFractionDigits: 2 })} (sms_wallet ₦${Number(bal.sms_wallet || 0).toLocaleString('en-NG', { minimumFractionDigits: 2 })})`);

  console.log('\nApproved / registered sender IDs:');
  for (const s of ids) console.log(` - ${s.sender_id} [${s.status}]${s.purpose ? ` · ${s.purpose}` : ''}`);

  const configured = ids.find((s) => String(s.sender_id).toLowerCase() === senderId().toLowerCase());
  if (!configured) {
    console.error(`\n✗ Sender ID "${senderId()}" is NOT registered on this account. Set BULKSMS_SENDER_ID to an approved ID (e.g. ASYNC) or register it in the BulkSMSNigeria dashboard.`);
    process.exitCode = 1;
    return;
  }
  if (configured.status !== 'approved') {
    console.error(`\n✗ Sender ID "${senderId()}" status is "${configured.status}" — approved sender IDs only can send.`);
    process.exitCode = 1;
    return;
  }
  if (Number(bal.total_balance || 0) <= 0) {
    console.error('\n✗ Wallet balance is empty — top up before sending OTPs.');
    process.exitCode = 1;
    return;
  }
  console.log(`\n✓ Configuration OK — sender "${configured.sender_id}" is approved and the wallet has funds.`);
  if (String(acc.verification_level || '').toLowerCase() === 'basic') {
    console.log('Note: account verification level is "basic". The transactional/OTP route may fall back to direct-refund automatically; upgrade verification in the dashboard for the best OTP delivery.');
  }
}

main().catch((err) => {
  console.error('sms:check failed:', err.message, err.providerCode ? `(${err.providerCode})` : '');
  process.exit(1);
});
