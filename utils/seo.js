/**
 * SEO / AI-search utilities shared by the Express app:
 *  - robots.txt (search + explicit AI crawler groups)
 *  - sitemap.xml (public pages + prerendered guides + image entries)
 *  - llms.txt / llms-full.txt (LLM-friendly site summaries)
 *  - search-engine verification meta tags (Google / Bing) from env
 *
 * All URLs use the canonical production origin (clientUrl() → APP_BASE_URL = https://receipts.online).
 */
const fs = require('fs');
const path = require('path');
const { clientUrl } = require('./constants');
const templates = require('./templates');
const entitlements = require('../services/entitlements');
const platformConfig = require('../services/platformConfig.service');

const PUBLIC_PAGES = [
  { path: '/', priority: '1.0', changefreq: 'weekly', label: 'Home' },
  { path: '/pricing', priority: '0.9', changefreq: 'weekly', label: 'Pricing' },
  { path: '/guides', priority: '0.8', changefreq: 'weekly', label: 'Guides' },
  { path: '/about', priority: '0.6', changefreq: 'monthly', label: 'About' },
  { path: '/help', priority: '0.7', changefreq: 'monthly', label: 'Help & FAQ' },
  { path: '/privacy', priority: '0.3', changefreq: 'yearly', label: 'Privacy Policy' },
  { path: '/terms', priority: '0.3', changefreq: 'yearly', label: 'Terms of Service' },
];

/** App areas search engines should not crawl (public receipt links /v/ stay crawlable but noindex). */
const DISALLOW_PATHS = ['/api/', '/admin', '/dashboard', '/receipts', '/invoices', '/settings', '/upgrade', '/auth', '/print'];

/** AI search / answer-engine crawlers explicitly welcomed on public pages. */
const AI_CRAWLERS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-User',
  'Claude-SearchBot',
  'PerplexityBot',
  'Perplexity-User',
  'Google-Extended',
  'Applebot-Extended',
  'meta-externalagent',
  'Amazonbot',
  'CCBot',
  'MistralAI-User',
  'cohere-ai',
  'YouBot',
  'DuckAssistBot',
];

const HOME_IMAGES = [
  { loc: '/images/sample-receipt.webp', title: 'Branded digital receipt with logo and digital signature' },
  { loc: '/images/invoice-editor.webp', title: 'Invoice editor with automatic VAT and amount in words' },
  { loc: '/images/dashboard.webp', title: 'Dashboard showing paid, partly paid and unpaid invoices' },
  { loc: '/og/home.png', title: 'Receipts.online — digital invoices and receipts for Nigerian businesses' },
];

function siteBase() {
  return clientUrl().replace(/\/$/, '');
}

function robotsTxt() {
  const base = siteBase();
  const privateRules = DISALLOW_PATHS.map((p) => `Disallow: ${p}`).join('\n');
  const aiGroups = AI_CRAWLERS.map(
    (agent) => `# ${agent} — AI search & citations allowed on public pages only\nUser-agent: ${agent}\nAllow: /\n${privateRules}`
  ).join('\n\n');
  return [
    '# robots.txt for Receipts.online',
    '# Public marketing pages are open to search engines and AI search/citation crawlers.',
    '# Public receipt links (/v/...) use noindex, so they stay out of search results but still unfurl when shared.',
    `Sitemap: ${base}/sitemap.xml`,
    `Host: ${base}`,
    '',
    'User-agent: *',
    'Allow: /',
    privateRules,
    '',
    aiGroups,
    '',
  ].join('\n');
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&rsquo;/g, '’')
    .replace(/&lsquo;/g, '‘')
    .replace(/&ldquo;/g, '“')
    .replace(/&rdquo;/g, '”')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function stripHtml(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeXml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function htmlDate(file) {
  try {
    return fs.statSync(file).mtime.toISOString().slice(0, 10);
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/** Scan prerendered guide pages (dist/guides/<slug>/index.html) — single source of truth for sitemap/llms. */
function listGuides(distDir) {
  if (!distDir) return [];
  const guidesDir = path.join(distDir, 'guides');
  if (!fs.existsSync(guidesDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(guidesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(guidesDir, entry.name, 'index.html');
    if (!fs.existsSync(file)) continue;
    let html = '';
    try {
      html = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const title = stripHtml((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || entry.name);
    const h1 = stripHtml((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || title);
    const description = decodeEntities((html.match(/<meta\s+name="description"\s+content="([^"]*)"/i) || [])[1] || '');
    const modifiedRaw = (html.match(/<meta\s+property="article:modified_time"\s+content="([^"]*)"/i) || [])[1] || '';
    const modified = /^\d{4}-\d{2}-\d{2}/.test(modifiedRaw) ? modifiedRaw.slice(0, 10) : htmlDate(file);
    let bodyText = '';
    const articleMatch = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
    if (articleMatch) bodyText = stripHtml(articleMatch[1]);
    out.push({ slug: entry.name, file, title, h1, description, modified, bodyText });
  }
  out.sort((a, b) => a.slug.localeCompare(b.slug));
  return out;
}

function sitemapXml(distDir) {
  const base = siteBase();
  const guides = listGuides(distDir);
  const latestGuide = guides.reduce((latest, g) => (g.modified > latest ? g.modified : latest), '');
  const today = new Date().toISOString().slice(0, 10);

  const staticLastmod = (pagePath) => {
    if (!distDir) return today;
    if (pagePath === '/') return htmlDate(path.join(distDir, 'index.html'));
    return htmlDate(path.join(distDir, pagePath.replace(/^\//, ''), 'index.html'));
  };

  const urls = [];
  for (const page of PUBLIC_PAGES) {
    const loc = page.path === '/' ? `${base}/` : `${base}${page.path}`;
    let lastmod = staticLastmod(page.path);
    if (page.path === '/guides' && latestGuide && latestGuide > lastmod) lastmod = latestGuide;
    const images =
      page.path === '/'
        ? HOME_IMAGES.map(
            (img) =>
              `    <image:image><image:loc>${escapeXml(base + img.loc)}</image:loc><image:title>${escapeXml(img.title)}</image:title></image:image>`
          ).join('\n')
        : '';
    urls.push(
      [
        '  <url>',
        `    <loc>${escapeXml(loc)}</loc>`,
        `    <lastmod>${lastmod}</lastmod>`,
        `    <changefreq>${page.changefreq}</changefreq>`,
        `    <priority>${page.priority}</priority>`,
        images,
        '  </url>',
      ]
        .filter(Boolean)
        .join('\n')
    );
  }

  for (const guide of guides) {
    const loc = `${base}/guides/${guide.slug}`;
    const imageLoc = `${base}/og/guide-${guide.slug}.png`;
    urls.push(
      [
        '  <url>',
        `    <loc>${escapeXml(loc)}</loc>`,
        `    <lastmod>${guide.modified}</lastmod>`,
        '    <changefreq>monthly</changefreq>',
        '    <priority>0.7</priority>',
        `    <image:image><image:loc>${escapeXml(imageLoc)}</image:loc><image:title>${escapeXml(guide.title)}</image:title></image:image>`,
        '  </url>',
      ].join('\n')
    );
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
}

function pricingLines() {
  const base = siteBase();
  const tiers = entitlements.allPublicTiers();
  const settings = platformConfig.getSettings();
  const trialDays = settings.trialDays;
  const catalogue = templates.enabledCatalogue();
  const lines = [];
  const baseDesignCount = catalogue.filter((tpl) => tpl.requiredPlan === 'free').length;
  for (const t of tiers) {
    if (t.id === 'free') {
      lines.push(`- **Free** — ₦0: up to ${t.limit} invoices or receipts per month, all ${baseDesignCount} base receipt designs, share by WhatsApp, email or link.`);
    } else {
      lines.push(
        `- **${t.name}** — ₦${t.priceNgn.toLocaleString('en-NG')}/month or ₦${t.annualPriceNgn.toLocaleString('en-NG')}/year: ${t.features
          .slice(1)
          .join('; ')}.`
      );
    }
  }
  lines.push(
    `- **${trialDays}-day Pro trial** - every new account gets full Pro access free for ${trialDays} days from sign-up (no card needed), including Team & locations (up to 5 staff logins across 3 branches); after that it moves to Free automatically unless a paid plan is chosen.`
  );
  lines.push(`- Compare plans: ${base}/pricing`);
  return lines.join('\n');
}

function llmsTxt(distDir, options = {}) {
  // Accept a boolean (`llmsTxt(dist, true)`) or an options object (`{ full: true }`).
  const full = options === true || !!(options && options.full);
  const base = siteBase();
  const guides = listGuides(distDir);
  const plans = platformConfig.getPlans();
  const settings = platformConfig.getSettings();
  const catalogue = templates.enabledCatalogue();
  const proFeatures = plans.pro.features;
  const designNames = (plan) =>
    catalogue
      .filter((tpl) => tpl.requiredPlan === plan)
      .map((tpl) => tpl.name)
      .join(', ');
  const designLine =
    `- Receipt designs: ${catalogue.length} layouts — ` +
    `${designNames('free')} on every plan; ${designNames('pro')} on Pro, Business and during the ${settings.trialPlan === 'business' ? 'Business' : 'Pro'} trial; ` +
    `${designNames('business')} exclusive to Business`;
  const lines = [
    '# Receipts.online',
    '',
    '> Receipts.online is a Nigerian digital invoicing and receipt platform that turns paper receipt booklets into branded links businesses share on WhatsApp. Built and operated by Async Solutions.',
    '',
    '## Key facts',
    '',
    `- Canonical website: ${base}/`,
    '- Operator: Async Solutions (Nigeria)',
    '- Audience: Nigerian shops, electronics & gadget sellers, traders, freelancers, consultants and service providers',
    '- Languages: English (en-NG)',
    '- Currencies on invoices: Nigerian Naira (₦) plus USD, GBP, EUR, GHS and KES',
    designLine,
    '- Sharing: WhatsApp, email or link on every plan; SMS sharing on Starter, Pro and Business',
    `- Team & locations (Business plan and the ${settings.trialDays}-day ${settings.trialPlan === 'business' ? 'Business' : 'Pro'} trial): up to 5 receptionist logins across 3 office locations; staff sign in with their own email + password and issue receipts at their assigned branch`,
    '- Online payments: customers pay invoice balances by card, bank transfer, USSD or QR through Paystack, settling directly to the business bank account',
    '- Invoice features: itemised lines, fixed discount, 7.5% VAT, amount in words, partial payments, automatic conversion from invoice to receipt when fully paid',
    `- Free monthly allowance: ${plans.free.monthlyInvoiceLimit} invoices or receipts`,
    `- Pro features: ${proFeatures.join('; ')}`,
    `- Online payment platform fee: ${entitlements.allPublicTiers()
      .map((t) => `${(Number(t.onlineFeeBps) / 100).toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}% (${t.name})`)
      .join(', ')}; Paystack fees come out of the merchant share`,
    '',
    '## Pricing (Naira, NGN)',
    '',
    pricingLines(),
    '',
    '## Key pages',
    '',
    `- [Home](${base}/): Product overview — branded digital invoices and receipts for Nigerian businesses, features, pricing and FAQs.`,
    `- [Pricing](${base}/pricing): Full comparison of Free, Starter, Pro and Business plans with Naira prices and FAQs.`,
    `- [Guides](${base}/guides): Practical guides on invoicing, receipts, VAT and getting paid online in Nigeria.`,
    `- [About](${base}/about): Who builds Receipts.online (Async Solutions), who it is for and how to contact support.`,
    `- [Help & FAQ](${base}/help): Step-by-step quick guides and answers to common questions.`,
    `- [Privacy Policy](${base}/privacy): What data is collected and how public invoice links work.`,
    `- [Terms of Service](${base}/terms): Terms for using Receipts.online, Pro billing and renewal.`,
    '',
  ];

  if (guides.length) {
    lines.push('## Guides', '');
    for (const g of guides) {
      lines.push(`- [${g.h1}](${base}/guides/${g.slug}): ${g.description}`);
    }
    lines.push('');
  }

  if (full && guides.length) {
    lines.push('## Full guide texts', '');
    for (const g of guides) {
      lines.push(`### ${g.h1}`, '', `URL: ${base}/guides/${g.slug}`, `Last updated: ${g.modified}`, '', g.bodyText || g.description, '');
    }
  }

  return lines.join('\n');
}

/** All indexable public URLs (static pages + prerendered guides) for IndexNow submissions. */
function indexNowUrls(distDir) {
  const base = siteBase();
  const urls = PUBLIC_PAGES.map((p) => (p.path === '/' ? `${base}/` : `${base}${p.path}`));
  for (const g of listGuides(distDir)) urls.push(`${base}/guides/${g.slug}`);
  return urls;
}

/** Optional search-engine ownership verification meta tags (injected server-side when env vars are set). */
function verificationMetaTags(env = process.env) {
  const tags = [];
  const google = String(env.GOOGLE_SITE_VERIFICATION || '').trim();
  const bing = String(env.BING_SITE_VERIFICATION || env.MSVALIDATE || '').trim();
  if (google) tags.push(`<meta name="google-site-verification" content="${escapeXml(google)}">`);
  if (bing) tags.push(`<meta name="msvalidate.01" content="${escapeXml(bing)}">`);
  return tags.join('\n    ');
}

/** Inject verification meta tags into a prerendered HTML document (no-op when env vars are unset). */
function injectVerificationMeta(html, env = process.env) {
  const tags = verificationMetaTags(env);
  if (!tags) return html;
  const source = String(html || '');
  let out = source;
  for (const id of ['google-site-verification', 'msvalidate.01']) {
    out = out.replace(new RegExp(`<meta\\s+name=["']${id.replace('.', '\\.')}["'][^>]*>\\s*`, 'gi'), '');
  }
  if (/<\/head>/i.test(out)) return out.replace(/<\/head>/i, `    ${tags}\n  </head>`);
  return `${tags}\n${out}`;
}

/**
 * Force a CSR shell document (app routes / 404s) to be noindex: replaces the template's
 * default robots meta with `noindex, nofollow` and removes the home canonical link.
 * (The same responses also send `X-Robots-Tag: noindex, nofollow`.)
 */
function injectNoindexMeta(html) {
  let out = String(html || '');
  const meta = '<meta name="robots" content="noindex, nofollow">';
  if (/<meta\s+name=["']robots["'][^>]*>/i.test(out)) {
    out = out.replace(/<meta\s+name=["']robots["'][^>]*>/i, meta);
  } else if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, `  ${meta}\n</head>`);
  }
  out = out.replace(/<link\s+rel=["']canonical["'][^>]*>\s*/gi, '');
  return out;
}

/** IndexNow key (served at /<key>.txt) when INDEXNOW_KEY is configured. */
function indexNowKey(env = process.env) {
  const key = String(env.INDEXNOW_KEY || '').trim();
  return /^[A-Za-z0-9-]{8,64}$/.test(key) ? key : '';
}

module.exports = {
  PUBLIC_PAGES,
  DISALLOW_PATHS,
  AI_CRAWLERS,
  siteBase,
  robotsTxt,
  sitemapXml,
  llmsTxt,
  indexNowUrls,
  listGuides,
  stripHtml,
  escapeXml,
  verificationMetaTags,
  injectVerificationMeta,
  injectNoindexMeta,
  indexNowKey,
};
