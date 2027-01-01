const { clientUrl } = require('../utils/constants');
const { formatMoney } = require('../utils/money');
const { escapeHtml } = require('../utils/ogMeta');
const platformConfig = require('./platformConfig.service');

function renderShareTemplate(template, vars) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key] ?? '') : ''
  );
}

function docTypeLabel(invoice) {
  return invoice.documentType === 'RECEIPT' ? 'Receipt' : 'Invoice';
}

function docNumber(invoice) {
  if (invoice.documentType === 'RECEIPT') return invoice.receiptNumber || invoice.invoiceNumber || '';
  return invoice.invoiceNumber || '';
}

function publicLink(invoice) {
  return `${clientUrl()}/v/${invoice.publicSlug}`;
}

function snapshotOf(invoice) {
  return invoice.businessSnapshot || {};
}

function whatsappMessage(invoice) {
  const snap = snapshotOf(invoice);
  const code = snap.currencyCode || 'NGN';
  const label = docTypeLabel(invoice);
  const name = (invoice.customer && invoice.customer.name) || 'there';
  const business = snap.businessName || 'our business';
  const total = formatMoney(invoice.grandTotalMinor || 0, code);
  return `Hello ${name}, here is your ${label} #${docNumber(invoice)} from ${business} for ${total}. View & download here: ${publicLink(invoice)}`;
}

function reminderMessage(invoice) {
  const snap = snapshotOf(invoice);
  const code = snap.currencyCode || 'NGN';
  const business = snap.businessName || 'our business';
  const balance = formatMoney(invoice.balanceDueMinor || 0, code);
  const duePart = invoice.dueDate ? ` is due on ${invoice.dueDate}` : ' is still unpaid';
  return `Friendly reminder: Invoice ${invoice.invoiceNumber || ''} from ${business} for ${balance}${duePart}. View & pay here: ${publicLink(invoice)}`;
}

function emailContent(invoice) {
  const snap = snapshotOf(invoice);
  const code = snap.currencyCode || 'NGN';
  const label = docTypeLabel(invoice);
  const link = publicLink(invoice);
  const business = snap.businessName || 'Receipts.online';
  const customerName = (invoice.customer && invoice.customer.name) || 'there';
  const number = docNumber(invoice);
  const total = formatMoney(invoice.grandTotalMinor || 0, code);
  const balance = formatMoney(invoice.balanceDueMinor || 0, code);

  const tpl = platformConfig.getNotificationTemplates();
  const vars = { business, customer: customerName, customerName, docLabel: label, label, number, total, balance, link };
  const subject = renderShareTemplate(tpl.shareEmailSubject, vars) || `${label} ${number} from ${business} — ${total}`;
  const intro = renderShareTemplate(tpl.shareEmailIntro, vars) || `Here is your ${label} #${number} from ${business}.`;

  const text = [
    `Hello ${customerName},`,
    '',
    intro,
    `Total: ${total}`,
    invoice.status === 'PAID' ? 'Status: Paid' : `Balance due: ${balance}`,
    '',
    `View, download and save it here: ${link}`,
    '',
    `Thank you,`,
    business,
  ].join('\n');

  const rows = (invoice.items || [])
    .map(
      (item) => `<tr>
        <td style="padding:8px 6px;border-bottom:1px solid #E2E8F0">${escapeHtml(item.description)}</td>
        <td style="padding:8px 6px;border-bottom:1px solid #E2E8F0;text-align:center">${escapeHtml(item.quantity)}</td>
        <td style="padding:8px 6px;border-bottom:1px solid #E2E8F0;text-align:right;white-space:nowrap">${escapeHtml(formatMoney(item.totalMinor, code))}</td>
      </tr>`
    )
    .join('');

  const bank = snap.templateConfig && snap.templateConfig.bankDetails;
  const bankLine =
    invoice.status !== 'PAID' && bank && bank.accountNumber
      ? `<p style="margin:16px 0 0;font-size:14px;color:#334155">Pay to: <strong>${escapeHtml(bank.bankName)}</strong> · ${escapeHtml(bank.accountName)} · <strong>${escapeHtml(bank.accountNumber)}</strong></p>`
      : '';

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#0F172A;background:#FFFFFF;padding:24px;border-radius:12px;border:1px solid #E2E8F0">
    <img src="${escapeHtml(clientUrl())}/assets/logo.png" alt="Receipts.online" height="30" style="height:30px;width:auto;display:block;margin-bottom:14px">
    <h2 style="margin:0 0 4px;color:#008751">${escapeHtml(business)}</h2>
    <p style="margin:0 0 16px;color:#475569">${escapeHtml(label)} #${escapeHtml(number)}</p>
    <p style="margin:0 0 16px">Hello ${escapeHtml(customerName)}, ${escapeHtml(intro)}</p>
    <table role="presentation" style="width:100%;border-collapse:collapse;font-size:14px">
      <thead><tr>
        <th style="text-align:left;padding:6px;border-bottom:2px solid #008751">Item</th>
        <th style="text-align:center;padding:6px;border-bottom:2px solid #008751">Qty</th>
        <th style="text-align:right;padding:6px;border-bottom:2px solid #008751">Amount</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p style="margin:16px 0 0;font-size:16px"><strong>Total: ${escapeHtml(total)}</strong></p>
    <p style="margin:4px 0 0;font-size:14px;color:#334155">${invoice.status === 'PAID' ? 'Status: <strong>Paid ✓</strong>' : `Balance due: <strong>${escapeHtml(balance)}</strong>`}</p>
    ${bankLine}
    <p style="margin:24px 0 0">
      <a href="${escapeHtml(link)}" style="display:inline-block;background:#008751;color:#FFFFFF;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold">View &amp; download ${escapeHtml(label)}</a>
    </p>
    <p style="margin:16px 0 0;font-size:12px;color:#64748B">Or open this link: ${escapeHtml(link)}</p>
  </div>`;

  return { subject, html, text };
}

module.exports = {
  docTypeLabel,
  docNumber,
  publicLink,
  whatsappMessage,
  reminderMessage,
  emailContent,
};
