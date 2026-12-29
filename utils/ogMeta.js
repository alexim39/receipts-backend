const { clientUrl, currencySymbol } = require('./constants');
const { formatMoney } = require('./money');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return ch;
    }
  });
}

function buildOgTags({ title, description, url, image, imageAlt, siteName = 'Receipts.online' }) {
  const tags = [
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<meta name="robots" content="noindex, nofollow">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${escapeHtml(siteName)}">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(url)}">`,
    image ? `<meta property="og:image" content="${escapeHtml(image)}">` : '',
    image && imageAlt ? `<meta property="og:image:alt" content="${escapeHtml(imageAlt)}">` : '',
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
    `<meta name="twitter:title" content="${escapeHtml(title)}">`,
    `<meta name="twitter:description" content="${escapeHtml(description)}">`,
    image ? `<meta name="twitter:image" content="${escapeHtml(image)}">` : '',
  ];
  return tags.filter(Boolean).join('\n    ');
}

/**
 * Inject/replace title, description, robots and social meta tags in an HTML template.
 */
function injectOgIntoHtml(html, options) {
  const source = String(html ?? '');
  const tags = buildOgTags(options);
  let out = source;
  out = out.replace(/<title>[\s\S]*?<\/title>/i, '');
  out = out.replace(
    /<meta\s+(?:name|property)=["'](?:description|robots|twitter:[^"']+|og:[^"']+)["'][^>]*>\s*/gi,
    ''
  );
  if (/<\/head>/i.test(out)) {
    return out.replace(/<\/head>/i, `    ${tags}\n  </head>`);
  }
  return `${tags}\n${out}`;
}

function absoluteUrl(pathOrUrl, base = clientUrl()) {
  if (!pathOrUrl) return null;
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  if (pathOrUrl.startsWith('data:')) return null;
  const cleanBase = String(base).replace(/\/$/, '');
  return `${cleanBase}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
}

/**
 * Build OG metadata for a public invoice document (lean or mongoose doc).
 */
function buildInvoiceOgMeta(invoice) {
  const snap = invoice.businessSnapshot || {};
  const code = snap.currencyCode || 'NGN';
  const businessName = snap.businessName || 'Receipts.online';
  const isReceipt = invoice.documentType === 'RECEIPT';
  const docLabel = isReceipt ? 'Receipt' : 'Invoice';
  const number = invoice.receiptNumber || invoice.invoiceNumber || '';
  const url = `${clientUrl()}/v/${invoice.publicSlug}`;
  const amount = formatMoney(invoice.grandTotalMinor || 0, code);
  const statusLine = invoice.status === 'PAID'
    ? 'Paid ✓'
    : invoice.status === 'PARTIAL'
      ? `Balance due: ${formatMoney(invoice.balanceDueMinor || 0, code)}`
      : 'View & download';
  const title = `${docLabel} ${number} — ${businessName}`;
  const description = `${amount} · ${statusLine} · Tap to view, download or save your ${docLabel.toLowerCase()}.`;
  const logo = absoluteUrl(snap.logoUrl);
  const image = logo || `${clientUrl()}/og-default.png`;
  return {
    title,
    description,
    url,
    image,
    imageAlt: `${businessName} logo`,
  };
}

function statusLabel(status) {
  if (status === 'PAID') return 'Paid';
  if (status === 'PARTIAL') return 'Partly paid';
  return 'Not paid yet';
}

module.exports = {
  escapeHtml,
  buildOgTags,
  injectOgIntoHtml,
  absoluteUrl,
  buildInvoiceOgMeta,
  statusLabel,
};
