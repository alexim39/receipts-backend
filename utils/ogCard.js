/**
 * Dynamic 1200×630 Open Graph card for public invoice/receipt links (/og/invoice/:slug.png?v=…).
 *
 * WhatsApp-first design:
 *  - 1200×630 PNG kept well under WhatsApp's ~300 KB guidance, with generous safe margins so
 *    nothing important is cropped by rounded / compact chat previews.
 *  - Shows the business logo (or monogram), business name, document type + number, amount,
 *    payment status and a Receipts.online brand lockup — never the customer's name.
 *  - Versioned disk + memory cache (keyed by invoiceOgVersion) so repeat/unfurl fetches are
 *    instant and old previews are replaced when payment status or branding changes.
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { formatMoney } = require('./money');
const { escapeHtml, absoluteUrl, invoiceOgVersion } = require('./ogMeta');

const cache = new Map();
const MAX_CACHE = 80;
let brandLogoCache = null;

function uploadsDir() {
  return path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'));
}

function cacheDir() {
  return path.join(uploadsDir(), 'og-cache');
}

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
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 4 * 1024 * 1024) return null;
    const meta = await sharp(buf).metadata();
    if (!meta || !meta.width || !meta.height) return null;
    return await sharp(buf)
      .resize({ width: 108, height: 108, fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
  } catch {
    return null;
  }
}

/** Receipts.online wordmark (green logo) composited bottom-right inside the card. */
async function brandLogo() {
  if (brandLogoCache) return brandLogoCache;
  try {
    const file = path.join(__dirname, '..', 'assets', 'logo.png');
    if (!fs.existsSync(file)) return null;
    brandLogoCache = await sharp(file).resize({ width: 184 }).png().toBuffer();
    return brandLogoCache;
  } catch {
    return null;
  }
}

async function buildCard(invoice, logoBuf, brandBuf) {
  const W = 1200;
  const H = 630;
  const snap = invoice.businessSnapshot || {};
  const businessName = snap.businessName || 'Receipts.online';
  const isReceipt = invoice.documentType === 'RECEIPT';
  const docLabel = isReceipt ? 'Official Receipt' : 'Invoice';
  const number = invoice.receiptNumber || invoice.invoiceNumber || '';
  const code = snap.currencyCode || 'NGN';
  const total = formatMoney(invoice.grandTotalMinor || 0, code);
  const status = statusStyle(invoice.status);
  const isPartial = invoice.status === 'PARTIAL';

  // Header (safe margins: 56px outer, 104px content start, 1096px content end)
  const nameLines = wrapText(businessName, 25, 2);
  const nameSize = nameLines.length > 1 || businessName.length > 23 ? 38 : 44;
  const nameSvg = nameLines
    .map(
      (l, i) =>
        `<text x="260" y="${150 + i * (nameSize + 6)}" font-family="Arial, Helvetica, sans-serif" font-size="${nameSize}" font-weight="800" fill="#0F172A">${escapeHtml(l)}</text>`
    )
    .join('');
  const docY = 150 + nameLines.length * (nameSize + 6) + 12;
  const docLine = `${docLabel}${number ? '  ·  ' + number : ''}`;

  const monogram = logoBuf
    ? ''
    : `<circle cx="168" cy="156" r="46" fill="#008751"/>
       <text x="168" y="171" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="38" font-weight="800" fill="#FFFFFF">${escapeHtml(initialsOf(businessName))}</text>`;

  const amountSize = total.length > 15 ? 60 : total.length > 12 ? 70 : 84;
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
    <rect x="56" y="48" width="1088" height="534" rx="28" fill="#FFFFFF" stroke="#D6DED8" stroke-width="2"/>
    <rect x="56" y="48" width="14" height="534" rx="7" fill="#008751"/>

    <rect x="104" y="92" width="128" height="128" rx="22" fill="#F6F9F6" stroke="#D6DED8" stroke-width="2"/>
    ${monogram}
    ${nameSvg}
    <text x="260" y="${docY}" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="600" fill="#5E6E78">${escapeHtml(docLine)}</text>

    <rect x="900" y="92" width="196" height="48" rx="24" fill="${status.bg}" stroke="${status.border}" stroke-width="2"/>
    <text x="998" y="124" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="22" font-weight="800" fill="${status.fg}" letter-spacing="1">${status.label}</text>

    <line x1="104" y1="268" x2="1096" y2="268" stroke="#E2E8F0" stroke-width="2"/>
    <text x="104" y="308" font-family="Arial, Helvetica, sans-serif" font-size="19" font-weight="700" fill="#5E6E78" letter-spacing="2">${amountLabel}</text>
    <text x="104" y="${308 + amountSize - 6}" font-family="Arial, Helvetica, sans-serif" font-size="${amountSize}" font-weight="800" fill="#0F172A">${escapeHtml(total)}</text>
    ${amountNote ? `<text x="104" y="${308 + amountSize + 26}" font-family="Arial, Helvetica, sans-serif" font-size="23" font-weight="600" fill="#5E6E78">${escapeHtml(amountNote)}</text>` : ''}

    <line x1="104" y1="462" x2="1096" y2="462" stroke="#E2E8F0" stroke-width="2"/>
    <text x="104" y="506" font-family="Arial, Helvetica, sans-serif" font-size="23" font-weight="700" fill="#006B42">View, download &amp; pay online</text>
    <text x="104" y="536" font-family="Arial, Helvetica, sans-serif" font-size="16" fill="#64748B">Powered by Async Solutions</text>
  </svg>`;

  const composites = [];
  if (logoBuf) {
    const meta = await sharp(logoBuf).metadata();
    composites.push({
      input: logoBuf,
      left: Math.round(104 + (128 - meta.width) / 2),
      top: Math.round(92 + (128 - meta.height) / 2),
    });
  }
  if (brandBuf) {
    const bm = await sharp(brandBuf).metadata();
    composites.push({ input: brandBuf, left: Math.round(1096 - bm.width), top: Math.round(492 + (30 - bm.height) / 2) });
  }
  let img = sharp(Buffer.from(svg)).png();
  if (composites.length) img = sharp(await img.toBuffer()).composite(composites).png();
  return img.toBuffer();
}

async function renderInvoiceOgCard(invoice) {
  const snap = invoice.businessSnapshot || {};
  const slug = String(invoice.publicSlug || 'invoice').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'invoice';
  const version = invoiceOgVersion(invoice);
  const key = `${slug}-${version}`;
  if (cache.has(key)) return cache.get(key);

  const dir = cacheDir();
  const file = path.join(dir, `${key}.png`);
  try {
    if (fs.existsSync(file)) {
      const disk = fs.readFileSync(file);
      if (disk.length > 5000) {
        remember(key, disk);
        return disk;
      }
    }
  } catch {
    /* regenerate below */
  }

  const logoBuf = await fetchLogo(absoluteUrl(snap.logoUrl));
  const brandBuf = await brandLogo();
  const png = await buildCard(invoice, logoBuf, brandBuf);

  try {
    fs.mkdirSync(dir, { recursive: true });
    // Remove older cached versions for this receipt (keeps disk small; old preview URLs are obsolete).
    for (const old of fs.readdirSync(dir)) {
      if (old.startsWith(`${slug}-`) && old.endsWith('.png') && old !== `${key}.png`) {
        try {
          fs.unlinkSync(path.join(dir, old));
        } catch {
          /* best effort */
        }
      }
    }
    fs.writeFileSync(file, png);
  } catch {
    /* disk cache is optional — memory cache still works */
  }

  remember(key, png);
  return png;
}

function remember(key, png) {
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, png);
}

module.exports = { renderInvoiceOgCard };
