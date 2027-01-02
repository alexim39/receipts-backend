require('dotenv').config();
// Global read-query maxTimeMS (default 2s) — must load before any model is compiled.
require('./config/mongooseDefaults');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const mongoSanitize = require('express-mongo-sanitize');
const sharp = require('sharp');
const mongoose = require('mongoose');

const { AppError } = require('./utils/AppError');
const { asyncHandler } = require('./utils/asyncHandler');
const { notFound, errorHandler } = require('./middleware/error');
const { generalLimiter, authLimiter, publicLimiter } = require('./middleware/rateLimit');
const { requireAuth, requireOwner } = require('./middleware/auth');
const { clientUrl } = require('./utils/constants');
const { getPublicState } = require('./services/invoice.service');
const { buildInvoiceOgMeta, injectOgIntoHtml, escapeHtml } = require('./utils/ogMeta');
const { renderInvoiceOgCard } = require('./utils/ogCard');
const seo = require('./utils/seo');
const { processWebhookEvent, verifyWebhookRequest } = require('./services/payment.service');
const { processAutomatedReminders } = require('./services/reminder.service');
const { buildHealthPayload } = require('./utils/health');
const logger = require('./utils/logger');

const authRoutes = require('./routes/auth.routes');
const usersRoutes = require('./routes/users.routes');
const buyerRoutes = require('./routes/buyer.routes');
const businessRoutes = require('./routes/business.routes');
const invoiceRoutes = require('./routes/invoice.routes');
const publicRoutes = require('./routes/public.routes');
const paymentsRoutes = require('./routes/payments.routes');
const adminRoutes = require('./routes/admin.routes');
const adminOpsRoutes = require('./routes/admin.ops.routes');
const adminAnalyticsRoutes = require('./routes/admin.analytics.routes');
const platformConfig = require('./services/platformConfig.service');
const printRoutes = require('./routes/print.routes');
const teamRoutes = require('./routes/team.routes');

/**
 * Admin console (Angular 21 app in <repo>/admin) is built to admin/dist/admin/browser and served at /admin.
 * ADMIN_DIST can override the folder; the last candidate keeps the old static folder working if present.
 */
function adminDistDir() {
  const candidates = [
    process.env.ADMIN_DIST,
    path.join(__dirname, '..', 'admin', 'dist', 'admin', 'browser'),
    path.join(__dirname, '..', 'admin', 'dist', 'admin'),
    path.join(__dirname, '..', 'admin'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
  }
  return null;
}

function uploadsDir() {
  return path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'));
}

function corsOrigin() {
  const allowed = (process.env.CLIENT_URL || 'http://localhost:4200')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
  return (origin, callback) => {
    if (!origin) return callback(null, true);
    const clean = origin.replace(/\/$/, '');
    if (allowed.includes(clean)) return callback(null, true);
    if (process.env.NODE_ENV !== 'production' && /^http:\/\/localhost:\d+$/.test(clean)) return callback(null, true);
    return callback(null, false);
  };
}

function frontendDistDir() {
  const candidates = [
    process.env.FRONTEND_DIST,
    path.join(__dirname, '..', 'frontend', 'dist', 'frontend', 'browser'),
    path.join(__dirname, '..', 'frontend', 'dist', 'frontend'),
    path.join(__dirname, '..', 'frontend', 'dist', 'browser'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
  }
  return null;
}

async function ensureDefaultOgImage() {
  const file = path.join(__dirname, 'assets', 'og-default.png');
  if (fs.existsSync(file)) return file;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const logoFile = path.join(__dirname, 'assets', 'logo.png');
    const hasLogo = fs.existsSync(logoFile);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#F0FDF7"/>
          <stop offset="1" stop-color="#D1FAE5"/>
        </linearGradient>
      </defs>
      <rect width="1200" height="630" fill="url(#bg)"/>
      <rect x="0" y="0" width="1200" height="14" fill="#008751"/>
      <rect x="0" y="616" width="1200" height="14" fill="#008751"/>
      <rect x="70" y="300" width="1060" height="250" rx="28" fill="#ffffff" stroke="#A7F3D0" stroke-width="3"/>
      <text x="600" y="388" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="bold" fill="#0F172A">Digital invoices &amp; receipts that mirror your paper booklet</text>
      <text x="600" y="446" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="26" fill="#008751" font-weight="bold">Share on WhatsApp in one tap · receipts.online</text>
      <text x="600" y="500" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="20" fill="#64748B">Powered by Async Solutions</text>
      ${hasLogo ? '' : '<text x="600" y="215" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="80" font-weight="bold" fill="#008751">Receipts.online</text>'}
    </svg>`;
    const composites = [];
    if (hasLogo) {
      const logo = await sharp(logoFile).resize({ width: 640, withoutEnlargement: false }).png().toBuffer();
      const lm = await sharp(logo).metadata();
      composites.push({ input: logo, left: Math.round((1200 - lm.width) / 2), top: 124 });
    }
    const base = await sharp(Buffer.from(svg)).png().toBuffer();
    await sharp(base).composite(composites).png().toFile(file);
    return file;
  } catch (err) {
    console.error('[og] could not generate default OG image:', err.message);
    return null;
  }
}

/**
 * SHA-256 hashes of executable inline <script> blocks in every built/prerendered HTML file
 * (Angular emits a small inline event-dispatch contract + jsaction bootstrap whose allowed event
 * list can vary per route — e.g. /help also listens for load/error on the tutorial poster).
 * Scanning all built HTML keeps `script-src 'self'` strict while preventing CSP violations on
 * prerendered pages and dev rebuilds.
 */
const inlineScriptHashesCache = new Map();
function inlineScriptHashesFor(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return [];
  }
  const cached = inlineScriptHashesCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.hashes;
  let html = '';
  try {
    html = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const hashes = new Set();
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(html))) {
    const attrs = match[1] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = (attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1] || '';
    if (type && !/^(text\/javascript|application\/javascript|module)$/i.test(type)) continue;
    const body = match[2] || '';
    if (!body.trim()) continue;
    hashes.add(crypto.createHash('sha256').update(body, 'utf8').digest('base64'));
  }
  const result = [...hashes];
  inlineScriptHashesCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, hashes: result });
  return result;
}

function builtHtmlFiles(dir, depth = 0, acc = []) {
  if (depth > 5) return acc;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'assets') continue;
      builtHtmlFiles(full, depth + 1, acc);
    } else if (entry.isFile() && /\.html$/i.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

function inlineScriptCspSources() {
  const dir = frontendDistDir();
  if (!dir) return '';
  const all = new Set();
  for (const file of builtHtmlFiles(dir)) {
    for (const hash of inlineScriptHashesFor(file)) all.add(hash);
  }
  return [...all].map((hash) => `'sha256-${hash}'`).join(' ');
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Allow receipt images from Cloudinary (business logos, stamps/signatures) under the strict CSP.
  // `connect-src` must include Cloudinary too: the Angular service worker re-fetches <img> requests
  // through fetch(), which is governed by connect-src (otherwise it falls back to default-src 'self').
  // `img-src`/`frame-src` allow the Help page's click-to-play YouTube tutorial: the poster comes
  // from i.ytimg.com and the player is only embedded (after a click) via privacy-enhanced
  // youtube-nocookie.com. No other third-party frames or images are permitted.
  // Inline scripts emitted by the Angular build are allowed by their SHA-256 hashes (recomputed when
  // the built HTML files change, so dev rebuilds never leave stale hashes behind).
  const cspDefaults = helmet.contentSecurityPolicy.getDefaultDirectives();
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: {
        directives: {
          ...cspDefaults,
          'script-src': ["'self'", () => inlineScriptCspSources()],
          'img-src': ["'self'", 'data:', 'blob:', 'https://res.cloudinary.com', 'https://i.ytimg.com'],
          'frame-src': ["'self'", 'https://www.youtube-nocookie.com'],
          'connect-src': ["'self'", 'https://res.cloudinary.com', 'https://api.cloudinary.com'],
        },
      },
    })
  );
  app.use(
    cors({
      origin: corsOrigin(),
      exposedHeaders: ['Retry-After', 'RateLimit', 'RateLimit-Policy', 'Idempotent-Replayed', 'X-Request-Id', 'x-request-id'],
    })
  );
  app.use(compression());

  // Request id + structured access log (silent in tests)
  app.use((req, res, next) => {
    req.id = req.headers['x-request-id'] || crypto.randomUUID();
    res.setHeader('x-request-id', req.id);
    const started = Date.now();
    res.on('finish', () => {
      if (req.originalUrl.startsWith('/uploads/')) return;
      logger.info('request', {
        event: 'request',
        requestId: req.id,
        method: req.method,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        durationMs: Date.now() - started,
        userId: req.user && req.user._id ? String(req.user._id) : undefined,
      });
    });
    next();
  });

  // Paystack webhook needs the raw body for HMAC verification — register before JSON parser.
  app.post(
    '/api/v1/payments/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
    asyncHandler(async (req, res) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      if (!verifyWebhookRequest(raw, req.headers)) {
        throw new AppError(401, 'UNAUTHORIZED', 'Invalid webhook signature.');
      }
      let event;
      try {
        event = JSON.parse(raw.toString('utf8'));
      } catch (err) {
        throw new AppError(400, 'BAD_REQUEST', 'Invalid webhook payload.');
      }
      await processWebhookEvent(event);
      res.json({ received: true });
    })
  );

  // Media uploads carry a base64 data URL — allow a larger body only on that route.
  app.use('/api/v1/business/media', express.json({ limit: '3mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.use(mongoSanitize({ replaceWith: '_' }));

  // Static uploaded media
  const uploadDir = uploadsDir();
  fs.mkdirSync(uploadDir, { recursive: true });
  app.use('/uploads', express.static(uploadDir, { maxAge: '30d', immutable: true }));

  // Brand assets (logo used by OG fallback card and transactional emails)
  app.use('/assets', express.static(path.join(__dirname, 'assets'), { maxAge: '7d' }));

  // Default social preview image + robots
  app.get(
    '/og-default.png',
    asyncHandler(async (req, res) => {
      const file = await ensureDefaultOgImage();
      if (!file) throw new AppError(404, 'NOT_FOUND', 'Not found.');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.sendFile(file);
    })
  );
  // ---- SEO endpoints: robots.txt, sitemap.xml, llms.txt, verification, IndexNow ----
  app.get('/robots.txt', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('text/plain').send(seo.robotsTxt());
  });
  app.get('/sitemap.xml', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('application/xml').send(seo.sitemapXml(frontendDistDir()));
  });
  app.get('/llms.txt', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('text/plain').send(seo.llmsTxt(frontendDistDir(), false));
  });
  app.get('/llms-full.txt', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('text/plain').send(seo.llmsTxt(frontendDistDir(), true));
  });
  const indexNowKey = seo.indexNowKey();
  if (indexNowKey) {
    app.get(`/${indexNowKey}.txt`, (req, res) => {
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.type('text/plain').send(indexNowKey);
    });
  }

  // Dynamic 1200x630 social card for a public receipt/invoice link.
  app.get(
    '/og/invoice/:slug.png',
    asyncHandler(async (req, res) => {
      const slug = String(req.params.slug || '').slice(0, 60);
      const state = await getPublicState(slug);
      if (state.state !== 'ok') throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');
      const png = await renderInvoiceOgCard(state.invoice);
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Content-Length', String(png.length));
      res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
      res.setHeader('X-Robots-Tag', 'noindex');
      res.send(png);
    })
  );

  // Health: real DB ping + provider/circuit-breaker status. 200 when core (DB) is healthy, 503 otherwise.
  const healthHandler = asyncHandler(async (req, res) => {
    const payload = await buildHealthPayload();
    res.status(payload.ok ? 200 : 503).json(payload);
  });
  app.get('/health', healthHandler);

  // API v1
  const api = express.Router();
  api.get('/health', healthHandler);
  if (api) {
    // Load published platform config early (non-blocking; defaults are used until it resolves).
    platformConfig.initPlatformConfig().catch(() => {});
  }
  // Maintenance mode: blocks owner/customer app APIs while keeping admin, auth, public links,
  // health checks and Paystack webhooks reachable.
  api.use((req, res, next) => {
    const settings = platformConfig.getSettings();
    if (!settings || !settings.maintenance || !settings.maintenance.enabled) return next();
    const url = req.originalUrl || req.url || '';
    const allowed =
      url.startsWith('/api/v1/admin') ||
      url.startsWith('/api/v1/auth') ||
      url.startsWith('/api/v1/public') ||
      url.startsWith('/api/v1/health') ||
      url.startsWith('/api/v1/payments/webhook');
    if (allowed) return next();
    return next(
      new AppError(
        503,
        'MAINTENANCE',
        settings.maintenance.message || 'Receipts.online is undergoing scheduled maintenance. Please try again shortly.'
      )
    );
  });
  api.use('/auth', authLimiter, authRoutes);
  api.use('/users', requireAuth, usersRoutes);
  api.use('/buyer', requireAuth, requireOwner, (req, res, next) => {
    if (!platformConfig.getFeatureFlag('buyerWalletEnabled')) {
      return next(new AppError(503, 'FEATURE_DISABLED', 'My receipts is temporarily unavailable. Please try again shortly.'));
    }
    return next();
  }, buyerRoutes);
  api.use('/business', requireAuth, businessRoutes);
  api.use('/invoices', requireAuth, invoiceRoutes);
  api.use('/team', requireAuth, teamRoutes);
  api.use('/public', publicLimiter, publicRoutes);
  api.use('/print', publicLimiter, printRoutes);
  api.use('/payments', paymentsRoutes);
  api.use('/admin', requireAuth, adminRoutes, adminOpsRoutes, adminAnalyticsRoutes);
  api.use((req, res, next) => next(new AppError(404, 'NOT_FOUND', 'We could not find what you were looking for.')));
  app.use('/api/v1', generalLimiter, api);

  // Public invoice links with OG/Twitter meta injection (serves built SPA when present).
  app.get(
    '/v/:slug',
    asyncHandler(async (req, res) => {
      const slug = String(req.params.slug || '').slice(0, 60);
      const state = await getPublicState(slug);
      const distDir = frontendDistDir();
      const base = clientUrl();

      const renderHtml = (status, meta) => {
        // Use the client-rendered shell (index.csr.html) when SSG is enabled, else index.html.
        const csrFile = path.join(distDir, 'index.csr.html');
        const indexFile = fs.existsSync(csrFile) ? csrFile : path.join(distDir, 'index.html');
        const html = fs.readFileSync(indexFile, 'utf8');
        // Dynamic per-link OG HTML must never be cached (status/history changes).
        res.setHeader('Cache-Control', 'no-store');
        // Public receipts stay out of search results (privacy) — meta + header, not robots.txt block.
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        res.status(status).type('html').send(injectOgIntoHtml(html, meta));
      };

      if (state.state === 'ok') {
        if (distDir) return renderHtml(200, buildInvoiceOgMeta(state.invoice));
        return res.redirect(302, `${base}/v/${slug}`);
      }

      const gone = state.state === 'gone';
      if (distDir) {
        return renderHtml(gone ? 410 : 404, {
          title: `${gone ? 'This link is no longer available' : "We couldn't find this invoice"} — Receipts.online`,
          description: gone
            ? 'Please contact the business for a new link.'
            : 'Check the link and try again.',
          url: `${base}/v/${slug}`,
          image: `${base}/og-default.png`,
        });
      }
      return res.redirect(302, `${base}/v/${slug}`);
    })
  );

  // Admin console (built Angular app from <repo>/admin) — served at /admin with hash routing.
  const adminDir = adminDistDir();
  if (adminDir) {
    // redirect:false → GET /admin is answered by the fallback below with index.html (no 301 to /admin/).
    app.use(
      '/admin',
      express.static(adminDir, {
        index: 'index.html',
        redirect: false,
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          const hashed = /-([A-Za-z0-9_-]{8,})\.[a-z0-9]+$/i.test(base) || /^(chunk|main|styles|polyfills|worker)-/i.test(base);
          if (hashed) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          else res.setHeader('Cache-Control', 'no-cache');
        },
      })
    );
    app.get(/^\/admin(\/.*)?$/, (req, res, next) => {
      if (req.method !== 'GET') return next();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(adminDir, 'index.html'));
    });
  }

  // Production: serve the built Angular app + SPA fallback for non-API routes.
  const distDir = frontendDistDir();
  if (distDir) {
    // Hashed build assets are immutable (cache 1 year); index.html must always revalidate
    // so users pick up new deployments immediately.
    app.use(
      express.static(distDir, {
        index: false,
        // Never 301-redirect /pricing → /pricing/ for prerendered directories; the fallback below
        // serves dist/<route>/index.html directly at the canonical (slash-free) URL.
        redirect: false,
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          const hashed = /-([A-Za-z0-9_-]{8,})\.[a-z0-9]+$/i.test(base) || /^(chunk|main|styles|polyfills|worker)-/i.test(base);
          if (hashed) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          else res.setHeader('Cache-Control', 'no-cache');
        },
      })
    );
    // Public page delivery:
    //  - Prerendered (SSG) public pages are served as real HTML: /, /pricing, /about, /help,
    //    /privacy, /terms, /guides, /guides/:slug (dist/<route>/index.html).
    //  - Known app routes get the client-rendered shell (index.csr.html) with noindex headers.
    //  - Unknown paths return a real HTTP 404 (with the SPA shell so Angular can show "Page not found").
    const distRoot = path.resolve(distDir);
    const csrPath = path.join(distRoot, fs.existsSync(path.join(distRoot, 'index.csr.html')) ? 'index.csr.html' : 'index.html');
    const APP_ROUTE_RE =
      /^\/(?:auth|upgrade|dashboard|staff|change-password|receipts|receipts\/[^/]+|settings\/(?:mirror|account|team)|invoices\/new|invoices\/[^/]+\/edit|print\/invoice)$/;
    app.get(/^\/(?!api\/|uploads\/|v\/|admin|robots\.txt|sitemap\.xml|llms|og\/|og-default\.png|assets\/).*/, (req, res, next) => {
      if (req.method !== 'GET') return next();
      let clean;
      try {
        clean = decodeURIComponent(req.path || '/');
      } catch {
        clean = req.path || '/';
      }
      clean = clean.replace(/\/+$/, '') || '/';
      // Missing static files (hashed assets, images, etc.) should 404, not return HTML.
      if (/\.[a-zA-Z0-9]{1,8}$/.test(clean) && !/\.html$/i.test(clean)) return next();

      // 1) Prerendered public page?
      const rel = clean.replace(/^\/+/, '');
      const resolved = path.resolve(distRoot, rel ? rel : '.');
      const insideDist = resolved === distRoot || resolved.startsWith(distRoot + path.sep);
      if (insideDist) {
        const candidates = clean === '/' ? [path.join(distRoot, 'index.html')] : [path.join(resolved, 'index.html'), `${resolved}.html`];
        const file = candidates.find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
        if (file) {
          let html = fs.readFileSync(file, 'utf8');
          html = seo.injectVerificationMeta(html);
          res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
          return res.type('html').send(html);
        }
      }

      const sendCsr = (status) => {
        const html = seo.injectNoindexMeta(fs.readFileSync(csrPath, 'utf8'));
        res.status(status);
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        return res.type('html').send(html);
      };

      // 2) Known app route → client-rendered shell (never indexed).
      if (APP_ROUTE_RE.test(clean)) return sendCsr(200);

      // 3) Unknown URL → real 404 + client shell (Angular renders the "Page not found" route).
      return sendCsr(404);
    });
  }

  // Warm the default OG image (best effort, non-blocking)
  ensureDefaultOgImage().catch(() => {});

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp, ensureDefaultOgImage, frontendDistDir, adminDistDir, processAutomatedReminders, pdfService: require('./services/pdf.service') };
