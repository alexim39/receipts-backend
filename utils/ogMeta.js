const crypto = require('crypto');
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

function cleanHandle(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return raw.startsWith('@') ? raw : `@${raw}`;
}

function buildOgTags({
  title,
  description,
  url,
  image,
  imageAlt,
  imageWidth,
  imageHeight,
  imageType,
  siteName = 'Receipts.online',
  robots = 'noindex, nofollow',
  type = 'website',
  locale = 'en_NG',
  twitterSite = cleanHandle(process.env.TWITTER_SITE || process.env.SOCIAL_TWITTER_HANDLE || ''),
  twitterCreator = cleanHandle(process.env.TWITTER_CREATOR || ''),
  fbAppId = String(process.env.FB_APP_ID || '').trim(),
}) {
  const tags = [
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<meta name="robots" content="${escapeHtml(robots)}">`,
    url ? `<link rel="canonical" href="${escapeHtml(url)}">` : '',
    `<meta property="og:type" content="${escapeHtml(type)}">`,
    `<meta property="og:site_name" content="${escapeHtml(siteName)}">`,
    `<meta property="og:locale" content="${escapeHtml(locale)}">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    url ? `<meta property="og:url" content="${escapeHtml(url)}">` : '',
    image ? `<meta property="og:image" content="${escapeHtml(image)}">` : '',
    image ? `<meta property="og:image:secure_url" content="${escapeHtml(image)}">` : '',
    image && imageType ? `<meta property="og:image:type" content="${escapeHtml(imageType)}">` : '',
    image && imageWidth ? `<meta property="og:image:width" content="${escapeHtml(imageWidth)}">` : '',
    image && imageHeight ? `<meta property="og:image:height" content="${escapeHtml(imageHeight)}">` : '',
    image && imageAlt ? `<meta property="og:image:alt" content="${escapeHtml(imageAlt)}">` : '',
    fbAppId ? `<meta property="fb:app_id" content="${escapeHtml(fbAppId)}">` : '',
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
    twitterSite ? `<meta name="twitter:site" content="${escapeHtml(twitterSite)}">` : '',
    twitterCreator ? `<meta name="twitter:creator" content="${escapeHtml(twitterCreator)}">` : '',
    `<meta name="twitter:title" content="${escapeHtml(title)}">`,
    `<meta name="twitter:description" content="${escapeHtml(description)}">`,
    image ? `<meta name="twitter:image" content="${escapeHtml(image)}">` : '',
    image && imageAlt ? `<meta name="twitter:image:alt" content="${escapeHtml(imageAlt)}">` : '',
  ];
  return tags.filter(Boolean).join('\n    ');
}

/**
 * Inject/replace title, description, robots, canonical and social (Open Graph / Twitter) meta
 * tags in an HTML template. Optionally replaces the page <noscript> block (readable receipt
 * summaries for non-JavaScript clients and AI assistants).
 */
function injectOgIntoHtml(html, options) {
  const source = String(html ?? '');
  const tags = buildOgTags(options);
  let out = source;
  out = out.replace(/<title>[\s\S]*?<\/title>/i, '');
  out = out.replace(
    /<meta\s+(?:name|property)=["'](?:description|robots|twitter:[^"']+|og:[^"']+|fb:app_id)["'][^>]*>\s*/gi,
    ''
  );
  // Remove the template's default canonical and per-route JSON-LD so /v/ pages don't inherit home metadata.
  out = out.replace(/<link\s+rel=["']canonical["'][^>]*>\s*/gi, '');
  out = out.replace(/<script\s+type=["']application\/ld\+json["']\s+id=["']seo-jsonld["'][^>]*>[\s\S]*?<\/script>\s*/gi, '');
  if (options && options.noscript) {
    out = out.replace(/<noscript>[\s\S]*?<\/noscript>\s*/gi, '');
    if (/<\/body>/i.test(out)) {
      out = out.replace(/<\/body>/i, `  <noscript>${options.noscript}</noscript>\n</body>`);
    } else {
      out += `\n<noscript>${options.noscript}</noscript>`;
    }
  }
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
 * Cache-busting version token for a receipt's OG card. Changes whenever the previewed data
 * changes (status, amounts, document type/number, business name/logo or invoice update time),
 * so WhatsApp and other platforms fetch a fresh preview after payments or branding updates.
 */
function invoiceOgVersion(invoice) {
  const snap = invoice.businessSnapshot || {};
  const iso = (d) => (d ? new Date(d).toISOString() : '');
  const raw = [
    invoice.status || '',
    invoice.grandTotalMinor || 0,
    invoice.balanceDueMinor || 0,
    invoice.amountPaidMinor || 0,
    invoice.documentType || '',
    invoice.receiptNumber || '',
    invoice.invoiceNumber || '',
    snap.businessName || '',
    snap.logoUrl || '',
    iso(invoice.updatedAt),
    iso(invoice.finalizedAt),
  ].join('|');
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
}

/**
 * Build OG/Twitter metadata for a public invoice document (lean or mongoose doc).
 * The preview image is a generated 1200x630 card (see utils/ogCard.js) so shared links
 * look consistent and professional on WhatsApp, X, LinkedIn and Facebook.
 */
function buildInvoiceOgMeta(invoice) {
  const snap = invoice.businessSnapshot || {};
  const code = snap.currencyCode || 'NGN';
  const businessName = snap.businessName || 'Receipts.online';
  const isReceipt = invoice.documentType === 'RECEIPT';
  const docLabel = isReceipt ? 'Receipt' : 'Invoice';
  const number = invoice.receiptNumber || invoice.invoiceNumber || '';
  const slug = invoice.publicSlug || '';
  const url = `${clientUrl()}/v/${slug}`;
  const amount = formatMoney(invoice.grandTotalMinor || 0, code);
  const balance = formatMoney(invoice.balanceDueMinor || 0, code);
  const title = `${docLabel} ${number} — ${businessName}`;
  const description =
    invoice.status === 'PAID'
      ? `${amount} · Paid ✓ · Tap to view, download or save your ${docLabel.toLowerCase()}.`
      : invoice.status === 'PARTIAL'
        ? `${amount} · Balance due ${balance} · Tap to view and pay online.`
        : `${amount} · Unpaid · Tap to view and pay.`;
  const image = `${clientUrl()}/og/invoice/${slug}.png?v=${invoiceOgVersion(invoice)}`;
  return {
    title,
    description,
    url,
    image,
    imageAlt: `${businessName} — ${docLabel} ${number} (${amount})`,
    imageWidth: 1200,
    imageHeight: 630,
    imageType: 'image/png',
    noscript: buildInvoiceNoscript(invoice),
  };
}

/** Readable receipt summary for non-JavaScript clients (AI assistants, unfurlers, text browsers). */
function buildInvoiceNoscript(invoice) {
  const snap = invoice.businessSnapshot || {};
  const code = snap.currencyCode || 'NGN';
  const businessName = String(snap.businessName || 'Receipts.online');
  const isReceipt = invoice.documentType === 'RECEIPT';
  const docLabel = isReceipt ? 'Receipt' : 'Invoice';
  const number = invoice.receiptNumber || invoice.invoiceNumber || '';
  const url = `${clientUrl()}/v/${invoice.publicSlug || ''}`;
  const total = formatMoney(invoice.grandTotalMinor || 0, code);
  const balance = formatMoney(invoice.balanceDueMinor || 0, code);
  const statusText =
    invoice.status === 'PAID' ? 'Paid in full' : invoice.status === 'PARTIAL' ? `Partly paid — balance due ${balance}` : 'Unpaid';

  const lines = [];
  lines.push(`<h1>${escapeHtml(businessName)} — ${escapeHtml(docLabel)} ${escapeHtml(number)}</h1>`);
  lines.push(`<p>${escapeHtml(statusText)} · Total ${escapeHtml(total)}</p>`);
  const metaBits = [];
  if (invoice.issueDate) metaBits.push(`Issued ${escapeHtml(invoice.issueDate)}`);
  if (invoice.dueDate) metaBits.push(`Due ${escapeHtml(invoice.dueDate)}`);
  if (metaBits.length) lines.push(`<p>${metaBits.join(' · ')}</p>`);

  const items = Array.isArray(invoice.items) ? invoice.items.slice(0, 25) : [];
  if (items.length) {
    lines.push('<ul>');
    for (const item of items) {
      const qty = Number(item.quantity) || 0;
      const unit = Number(item.unitPriceMinor) || 0;
      const lineTotal = formatMoney(Math.round(qty * unit), code);
      lines.push(`<li>${escapeHtml(item.description || 'Item')} — ${escapeHtml(qty)} × ${escapeHtml(formatMoney(unit, code))} = ${escapeHtml(lineTotal)}</li>`);
    }
    lines.push('</ul>');
  }
  lines.push(`<p><a href="${escapeHtml(url)}">View this ${escapeHtml(docLabel.toLowerCase())} on Receipts.online</a></p>`);
  return lines.join('');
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
  invoiceOgVersion,
  buildInvoiceOgMeta,
  buildInvoiceNoscript,
  statusLabel,
};
