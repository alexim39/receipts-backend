/**
 * Best-effort business owner notifications for money events.
 * Emails are sent to the owner's account email (falling back to the business email frozen
 * on the invoice). Failures are logged and never block the payment / claim flow.
 */
const User = require('../models/User');
const { enqueue } = require('./job.service');
const { formatMoney } = require('../utils/money');
const { clientUrl } = require('../utils/constants');
const { escapeHtml } = require('../utils/ogMeta');
const { publicLink } = require('./share.service');

function docNumber(invoice) {
  if (invoice.documentType === 'RECEIPT') return invoice.receiptNumber || invoice.invoiceNumber || '';
  return invoice.invoiceNumber || '';
}

function ownerEmailFor(user, invoice) {
  const snap = invoice.businessSnapshot || {};
  return String((user && user.email) || snap.email || '').trim();
}

function paymentMethodLabel(method) {
  const labels = { cash: 'Cash', transfer: 'Bank transfer', pos: 'POS', online: 'Online (Paystack)', other: 'Other' };
  return labels[method] || method || 'Payment';
}

function statusLine(invoice) {
  if (invoice.status === 'PAID') return 'The invoice is now fully paid ✓';
  return `Balance still due: ${formatMoney(invoice.balanceDueMinor || 0, (invoice.businessSnapshot && invoice.businessSnapshot.currencyCode) || 'NGN')}`;
}

/** Email content for "you received a payment" (online payment or any provider-verified payment). */
function ownerPaymentEmailContent(invoice, details = {}) {
  const snap = invoice.businessSnapshot || {};
  const code = snap.currencyCode || 'NGN';
  const business = snap.businessName || 'Your business';
  const customerName = (invoice.customer && invoice.customer.name) || 'A customer';
  const number = docNumber(invoice);
  const amount = formatMoney(details.amountMinor ?? 0, code);
  const method = paymentMethodLabel(details.method || 'online');
  const reference = String(details.reference || '');
  const link = invoice.publicSlug ? publicLink(invoice) : '';
  const dashboardUrl = `${clientUrl()}/dashboard`;
  const subject = `Payment received: ${amount} for ${number}`;
  const status = statusLine(invoice);

  const text = [
    `Hello,`,
    '',
    `${customerName} just paid ${amount} for ${number} (${method}).`,
    `Reference: ${reference}`,
    status,
    '',
    link ? `View the receipt: ${link}` : '',
    `Open your dashboard: ${dashboardUrl}`,
    '',
    'Receipts.online',
  ]
    .filter((line) => line !== '')
    .join('\n');

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#1F2933;background:#FFFFFF;padding:24px;border-radius:12px;border:1px solid #E2E8F0">
    <h2 style="margin:0 0 4px;color:#008751">${escapeHtml(business)}</h2>
    <p style="margin:0 0 16px;color:#475569">Payment received</p>
    <p style="margin:0 0 12px"><strong>${escapeHtml(customerName)}</strong> just paid <strong>${escapeHtml(amount)}</strong> for <strong>${escapeHtml(number)}</strong> via ${escapeHtml(method)}.</p>
    <p style="margin:0 0 12px">${escapeHtml(status)}</p>
    ${reference ? `<p style="margin:0 0 12px;font-size:13px;color:#475569">Payment reference: <span style="font-family:monospace">${escapeHtml(reference)}</span></p>` : ''}
    ${link ? `<p style="margin:20px 0 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#008751;color:#FFFFFF;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:bold">View the receipt</a></p>` : ''}
    <p style="margin:16px 0 0"><a href="${escapeHtml(dashboardUrl)}" style="color:#006B42;font-weight:600">Open your dashboard</a></p>
  </div>`;

  return { subject, text, html };
}

/** Email content for "a customer says they've sent payment" (public page claim button). */
function ownerClaimEmailContent(invoice) {
  const snap = invoice.businessSnapshot || {};
  const code = snap.currencyCode || 'NGN';
  const business = snap.businessName || 'Your business';
  const customerName = (invoice.customer && invoice.customer.name) || 'A customer';
  const number = docNumber(invoice);
  const balance = formatMoney(invoice.balanceDueMinor || 0, code);
  const link = invoice.publicSlug ? publicLink(invoice) : '';
  const dashboardUrl = `${clientUrl()}/dashboard`;
  const subject = `${customerName} says they've sent payment for ${number}`;

  const text = [
    'Hello,',
    '',
    `${customerName} tapped “I've sent payment” on ${number} (${balance} outstanding).`,
    'Check your bank account, then record the payment in your dashboard so the receipt updates.',
    '',
    link ? `View the invoice: ${link}` : '',
    `Open your dashboard: ${dashboardUrl}`,
    '',
    'Receipts.online',
  ]
    .filter((line) => line !== '')
    .join('\n');

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#1F2933;background:#FFFFFF;padding:24px;border-radius:12px;border:1px solid #E2E8F0">
    <h2 style="margin:0 0 4px;color:#008751">${escapeHtml(business)}</h2>
    <p style="margin:0 0 16px;color:#475569">Customer payment claim</p>
    <p style="margin:0 0 12px"><strong>${escapeHtml(customerName)}</strong> says they've sent payment for <strong>${escapeHtml(number)}</strong> — <strong>${escapeHtml(balance)}</strong> outstanding.</p>
    <p style="margin:0 0 12px">Check your bank account, then record the payment in your dashboard so the receipt updates.</p>
    ${link ? `<p style="margin:20px 0 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#008751;color:#FFFFFF;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:bold">View the invoice</a></p>` : ''}
    <p style="margin:16px 0 0"><a href="${escapeHtml(dashboardUrl)}" style="color:#006B42;font-weight:600">Open your dashboard</a></p>
  </div>`;

  return { subject, text, html };
}

/**
 * Queue the "payment received" email for the owner (durable job with retries).
 * Never throws and never delays the payment response.
 */
async function notifyPaymentReceived(invoice, details = {}) {
  try {
    const user = await User.findById(invoice.userId).select('email fullName').lean();
    const to = ownerEmailFor(user, invoice);
    if (!to) return false;
    const content = ownerPaymentEmailContent(invoice, details);
    await enqueue('email.send', {
      to,
      subject: content.subject,
      text: content.text,
      html: content.html,
      tag: 'owner-payment',
      invoiceId: String(invoice._id),
    });
    return true;
  } catch (err) {
    console.error('[notify] payment email queue failed:', err.message);
    return false;
  }
}

/** Queue the "customer says they've paid" email for the owner. Never throws. */
async function notifyPaymentClaimed(invoice) {
  try {
    const user = await User.findById(invoice.userId).select('email fullName').lean();
    const to = ownerEmailFor(user, invoice);
    if (!to) return false;
    const content = ownerClaimEmailContent(invoice);
    await enqueue('email.send', {
      to,
      subject: content.subject,
      text: content.text,
      html: content.html,
      tag: 'owner-claim',
      invoiceId: String(invoice._id),
    });
    return true;
  } catch (err) {
    console.error('[notify] claim email queue failed:', err.message);
    return false;
  }
}

module.exports = {
  ownerPaymentEmailContent,
  ownerClaimEmailContent,
  notifyPaymentReceived,
  notifyPaymentClaimed,
  paymentMethodLabel,
};
