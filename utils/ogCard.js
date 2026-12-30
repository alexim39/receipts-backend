/**
 * Dynamic 1200×630 Open Graph card for public invoice/receipt links (/og/invoice/:slug.png).
 * Shows the business logo (or monogram), business name, document type + number, amount and
 * payment status — never the customer's name — so WhatsApp/X/LinkedIn previews look professional.
 */
const sharp = require('sharp');
const { formatMoney } = require('./money');
const { escapeHtml, absoluteUrl } = require('./ogMeta');

const cache = new Map();
const MAX_CACHE = 80;

/* Wrap text into lines of at most maxChars characters. */
function wrapText(text, maxChars, maxLines = 2) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    if (!line) line = word;
    else if ((line + ' ' + word).length <= maxChars) line += ' ' + word;
    else {
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
    lines[maxLines - 1] = lines[maxLines - 1].replace(/.{1}$/, '…');
  }
  return lines;
}

function initialsOf(name) {
  const parts = String(name || 'R').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'R';
  const first = parts[0][0] || '';
  const second = parts.length > 1 ? parts[parts.length - 1][0] || '' : '';
  return (first + second).toUpperCase();
}

function statusStyle(status) {
  if (status === 'PAID') return { label: 'PAID', bg: '#D1FAE5', fg: '#065F46', border: '#A3D5BB' };
  if (status === 'PARTIAL') return { label: 'PARTLY PAID', bg: '#FDE8C8', fg: '#92400E', border: '#EDD9A6' };
  return { label: 'UNPAID', bg: '#FBE0E0', fg: '#991B1B', border: '#E9B9B9' };
}

async function fetchLogo(url) {
  if (!url) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 4 * 1024 * 1024) return null;
    const meta = await sharp(buf).metadata();
    if (!meta || !meta.width || !meta.height) return null;
    return await sharp(buf)
      .resize({ width: 112, height: 112, fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
  } catch {
    return null;
  }
}

async function buildCard(invoice, logoBuf) {
  const W = 1200;
  const H = 630;
  const snap = invoice.businessSnapshot || {};
  const businessName = snap.businessName || 'Receipts.online';
  const isReceipt = invoice.documentType === 'RECEIPT';
  const docLabel = isReceipt ? 'Official Receipt' : 'Invoice';
  const number = invoice.receiptNumber || invoice.invoiceNumber || '';
  const code = snap.currencyCode || 'NGN';
  const total = formatMoney(invoice.grandTotalMinor || 0, code);
  const balance = formatMoney(invoice.balanceDueMinor || 0, code);
  const status = statusStyle(invoice.status);
  const isPartial = invoice.status === 'PARTIAL';

  const nameLines = wrapText(businessName, 25, 2);
  const nameSize = nameLines.length > 1 || businessName.length > 22 ? 40 : 46;
  const nameSvg = nameLines
    .map(
      (l, i) =>
        `<text x="248" y="${136 + i * (nameSize + 8)}" font-family="Arial, Helvetica, sans-serif" font-size="${nameSize}" font-weight="800" fill="#0F172A">${escapeHtml(l)}</text>`
    )
    .join('');
  const docY = 136 + nameLines.length * (nameSize + 8) + 18;
  const docLine = `${docLabel}${number ? '  ·  ' + number : ''}`;

  const monogram = logoBuf
    ? ''
    : `<circle cx="152" cy="150" r="48" fill="#008751"/>
       <text x="152" y="166" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="40" font-weight="800" fill="#FFFFFF">${escapeHtml(initialsOf(businessName))}</text>`;

  const amountSize = total.length > 15 ? 64 : total.length > 12 ? 74 : 86;
  const amountLabel = isPartial ? 'BALANCE DUE' : 'GRAND TOTAL';
  const amountNote = isPartial ? `Total ${total}` : '';

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#EEF5F0"/>
        <stop offset="1" stop-color="#DCEBE1"/>
      </linearGradient>
    </defs>
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <circle cx="1120" cy="60" r="170" fill="#008751" opacity="0.07"/>
    <circle cx="90" cy="610" r="120" fill="#008751" opacity="0.06"/>
    <rect x="48" y="46" width="1104" height="528" rx="28" fill="#FFFFFF" stroke="#D6DED8" stroke-width="2"/>
    <rect x="48" y="46" width="14" height="528" rx="7" fill="#008751"/>

    <rect x="86" y="84" width="132" height="132" rx="22" fill="#F6F9F6" stroke="#D6DED8" stroke-width="2"/>
    ${monogram}
    ${nameSvg}
    <text x="248" y="${docY}" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="600" fill="#5E6E78">${escapeHtml(docLine)}</text>

    <rect x="922" y="84" width="190" height="48" rx="24" fill="${status.bg}" stroke="${status.border}" stroke-width="2"/>
    <text x="1017" y="116" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="22" font-weight="800" fill="${status.fg}" letter-spacing="1">${status.label}</text>

    <line x1="86" y1="254" x2="1114" y2="254" stroke="#E2E8F0" stroke-width="2"/>
    <text x="86" y="300" font-family="Arial, Helvetica, sans-serif" font-size="19" font-weight="700" fill="#5E6E78" letter-spacing="2">${amountLabel}</text>
    <text x="86" y="${300 + amountSize - 8}" font-family="Arial, Helvetica, sans-serif" font-size="${amountSize}" font-weight="800" fill="#0F172A">${escapeHtml(total)}</text>
    ${amountNote ? `<text x="86" y="${300 + amountSize + 28}" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="600" fill="#5E6E78">${escapeHtml(amountNote)}</text>` : ''}

    <line x1="86" y1="492" x2="1114" y2="492" stroke="#E2E8F0" stroke-width="2"/>
    <text x="86" y="536" font-family="Arial, Helvetica, sans-serif" font-size="23" font-weight="700" fill="#006B42">View, download &amp; pay online</text>
    <text x="1114" y="536" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="23" fill="#5E6E78">receipts.online</text>
    <text x="1152" y="608" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="18" fill="#64748B">Powered by Async Solutions</text>
  </svg>`;

  const base = await sharp(Buffer.from(svg)).png().toBuffer();
  if (!logoBuf) return base;
  const meta = await sharp(logoBuf).metadata();
  const left = Math.round(86 + (132 - meta.width) / 2);
  const top = Math.round(84 + (132 - meta.height) / 2);
  return sharp(base).composite([{ input: logoBuf, left, top }]).png().toBuffer();
}

async function renderInvoiceOgCard(invoice) {
  const snap = invoice.businessSnapshot || {};
  const key = [
    invoice.publicSlug || '',
    invoice.status || '',
    invoice.grandTotalMinor || 0,
    invoice.balanceDueMinor || 0,
    invoice.receiptNumber || '',
    invoice.documentType || '',
    snap.businessName || '',
    snap.logoUrl || '',
  ].join('|');
  if (cache.has(key)) return cache.get(key);
  const logoUrl = absoluteUrl(snap.logoUrl);
  const logoBuf = await fetchLogo(logoUrl);
  const png = await buildCard(invoice, logoBuf);
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, png);
  return png;
}

module.exports = { renderInvoiceOgCard };
