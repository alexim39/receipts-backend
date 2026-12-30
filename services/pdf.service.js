/**
 * Server-side PDF generation.
 *
 * A persistent, pre-warmed headless Chromium (puppeteer-core + installed Chrome/Edge/Chromium)
 * runs the Angular print route (/print/invoice?worker=1) and receives each invoice payload via a
 * custom DOM event — so the browser's native PDF engine renders the exact same
 * InvoiceRendererComponent template as the app/public view, with selectable text, small files
 * and reliable pagination. Reusing one loaded page per worker slot avoids re-booting Angular per
 * PDF (renders typically complete in about a second once warm).
 *
 * The app's client-side PDF (html2canvas + jsPDF) remains the automatic fallback when no
 * browser is available or rendering fails.
 *
 * Security: payloads are injected from the server's own database read into the headless page;
 * the public /print/invoice?token=… URL is additionally gated by a short-lived HMAC token (5 min)
 * bound to one invoice (+ optional download-only customer signature). Tokens are never logged.
 * Caching: generated PDFs are cached on disk for 24h keyed by the invoice's frozen state
 * (status, amounts, receipt number, updatedAt, layout, optional signature).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { AppError } = require('../utils/AppError');
const { isProd, clientUrl } = require('../utils/constants');
const { publicInvoicePayload } = require('./invoice.service');
const { buildCustomerSignatureRef } = require('../utils/signature');

let puppeteer = null;
let puppeteerLoadError = null;
try {
  // Optional dependency at runtime: if it is missing the app simply uses client-side PDFs.
  puppeteer = require('puppeteer-core');
} catch (err) {
  puppeteerLoadError = err;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_FILES = 300;
const PRINT_TOKEN_TTL_SECONDS = 300;
const MAX_CONCURRENT_RENDERS = Math.max(1, Number(process.env.PDF_CONCURRENCY) || 2);

/* ------------------------------------------------------------------ */
/* Availability                                                        */
/* ------------------------------------------------------------------ */

function pdfGloballyEnabled() {
  return String(process.env.SERVER_PDF_ENABLED || 'true').toLowerCase() !== 'false';
}

function browserCandidates() {
  const explicit = [process.env.PDF_BROWSER_EXECUTABLE, process.env.CHROME_PATH, process.env.PUPPETEER_EXECUTABLE_PATH];
  if (process.platform === 'win32') {
    return [
      ...explicit,
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ].filter(Boolean);
  }
  if (process.platform === 'darwin') {
    return [
      ...explicit,
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ].filter(Boolean);
  }
  return [
    ...explicit,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/snap/bin/chromium',
  ].filter(Boolean);
}

function findBrowserExecutable() {
  for (const candidate of browserCandidates()) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return '';
}

/** True when server-side PDF rendering can run right now. */
function serverPdfReady() {
  return pdfGloballyEnabled() && !!puppeteer && !!findBrowserExecutable();
}

/** Secret-free label for /api/v1/health and startup logs. */
function pdfHealthLabel() {
  if (!pdfGloballyEnabled()) return 'disabled';
  if (!puppeteer || !findBrowserExecutable()) return 'unavailable';
  return 'chromium';
}

/* ------------------------------------------------------------------ */
/* Print payload + tokens                                              */
/* ------------------------------------------------------------------ */

/** Build the exact payload the Angular InvoiceRendererComponent expects (public projection, no footer). */
function buildPrintPayload(invoice, signature = null) {
  const payload = publicInvoicePayload(invoice, { showFooter: false, canPayOnline: false });
  if (!invoice.customerSignature && signature && signature.displayName) {
    const signedAt = new Date();
    payload.invoice.customerSignature = {
      displayName: signature.displayName,
      email: signature.email || '',
      phone: signature.phone || '',
      style: signature.style || 'classic',
      signedAt,
      ref: buildCustomerSignatureRef(invoice.invoiceNumber || invoice.receiptNumber || '', signature.displayName, signedAt),
    };
  }
  return payload;
}

function tokenSecret() {
  return (process.env.PRINT_TOKEN_SECRET || process.env.JWT_SECRET || 'receipts-print-dev-secret').trim();
}

function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function unb64url(value) {
  let str = String(value).replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return Buffer.from(str, 'base64');
}

/**
 * Create a short-lived signed token that only allows printing one invoice.
 * Used by the public/debug /print/invoice?token=… route (the PDF worker injects payloads directly).
 */
function createPrintToken({ invoiceId, kind = 'public', signature = null } = {}) {
  const payload = {
    invoiceId: String(invoiceId || ''),
    kind: kind === 'owner' ? 'owner' : 'public',
    exp: Math.floor(Date.now() / 1000) + PRINT_TOKEN_TTL_SECONDS,
  };
  if (signature && signature.displayName) {
    payload.sig = {
      displayName: String(signature.displayName).slice(0, 120),
      email: String(signature.email || '').toLowerCase().slice(0, 120),
      phone: String(signature.phone || '').slice(0, 30),
      style: ['classic', 'casual', 'minimal'].includes(signature.style) ? signature.style : 'classic',
    };
  }
  const body = b64url(JSON.stringify(payload));
  const mac = b64url(crypto.createHmac('sha256', tokenSecret()).update(body).digest());
  return `${body}.${mac}`;
}

/** Verify a print token. Returns the payload or null (invalid/tampered/expired). */
function verifyPrintToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, mac] = parts;
  const expected = crypto.createHmac('sha256', tokenSecret()).update(body).digest();
  let given;
  try {
    given = unb64url(mac);
  } catch {
    return null;
  }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let payload;
  try {
    payload = JSON.parse(unb64url(body).toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || !payload.invoiceId || !payload.exp) return null;
  if (Number(payload.exp) < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

/* ------------------------------------------------------------------ */
/* File names & cache                                                  */
/* ------------------------------------------------------------------ */

function docNumberForPdf(invoice) {
  if (invoice.documentType === 'RECEIPT') return invoice.receiptNumber || invoice.invoiceNumber || 'receipt';
  return invoice.invoiceNumber || invoice.receiptNumber || 'invoice';
}

/** Same naming convention as the frontend PdfService: INV-0001-Adeola-Stores.pdf */
function pdfFileName(invoice) {
  const num = String(docNumberForPdf(invoice)).replace(/[^a-zA-Z0-9-]/g, '') || 'invoice';
  const customerName = (invoice.customer && invoice.customer.name) || 'Customer';
  const safe =
    String(customerName)
      .trim()
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'Customer';
  return `${num}-${safe}.pdf`;
}

function pdfBaseUrl() {
  const explicit = (process.env.PDF_BASE_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  if (!isProd()) return `http://localhost:${Number(process.env.PORT) || 5000}`;
  return clientUrl();
}

function cacheDir() {
  return path.resolve(process.env.PDF_CACHE_DIR || path.join(__dirname, '..', '.pdf-cache'));
}

function layoutOf(invoice) {
  const t = invoice && invoice.businessSnapshot && invoice.businessSnapshot.templateConfig;
  const layout = t && t.layoutStyle;
  return ['classic-booklet', 'modern-corporate', 'thermal-pos'].includes(layout) ? layout : 'classic-booklet';
}

/**
 * Cache key: changes whenever the printed content would change (invoice state, snapshot/layout,
 * download-only signature, base URL). Exported for unit tests.
 */
function pdfCacheKey(invoice, options = {}) {
  const stamp = [
    String(invoice._id || invoice.id || ''),
    invoice.updatedAt ? new Date(invoice.updatedAt).getTime() : '',
    invoice.finalizedAt ? new Date(invoice.finalizedAt).getTime() : '',
    invoice.status || '',
    invoice.documentType || '',
    invoice.receiptNumber || '',
    invoice.amountPaidMinor ?? '',
    invoice.balanceDueMinor ?? '',
    layoutOf(invoice),
    options.signature ? JSON.stringify(options.signature) : '',
    pdfBaseUrl(),
  ].join('|');
  return crypto.createHash('sha256').update(stamp).digest('hex');
}

function readCacheFile(key) {
  try {
    const file = path.join(cacheDir(), `${key}.pdf`);
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs > CACHE_TTL_MS) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
      return null;
    }
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function pruneCache(dir) {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.pdf'))
      .map((f) => {
        const full = path.join(dir, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => a.mtime - b.mtime);
    while (files.length > MAX_CACHE_FILES) {
      const oldest = files.shift();
      try {
        fs.unlinkSync(oldest.full);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

function writeCacheFile(key, buffer) {
  try {
    const dir = cacheDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${key}.pdf`), buffer);
    pruneCache(dir);
  } catch (err) {
    console.warn('[pdf] cache write failed:', err.message);
  }
}

/* ------------------------------------------------------------------ */
/* Browser, worker pages & rendering                                   */
/* ------------------------------------------------------------------ */

let browserInstance = null;
let browserPromise = null;
/** One persistent browser context shared by all renders so the Angular app's assets stay cached. */
let sharedContext = null;
let idleTimer = null;
/** Dedicated print-route page per worker slot (Angular already booted; reused across renders). */
const workerPages = new Map();

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--hide-scrollbars',
  '--font-render-hinting=none',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-extensions',
  '--mute-audio',
  '--disable-features=Translate,MediaRouter,OptimizationHints',
];

function logPdfTiming(label, startedAt) {
  if (String(process.env.PDF_DEBUG || '').toLowerCase() === 'true') {
    console.log(`[pdf:debug] ${label}: ${Date.now() - startedAt}ms`);
  }
}

async function getBrowser() {
  if (browserInstance && browserInstance.connected !== false) return browserInstance;
  if (!browserPromise) {
    const executablePath = findBrowserExecutable();
    if (!puppeteer || !pdfGloballyEnabled() || !executablePath) {
      throw new AppError(503, 'PDF_RENDERER_UNAVAILABLE', 'Server-side PDF is not available right now. Please use the Print option.');
    }
    browserPromise = puppeteer
      .launch({ executablePath, headless: true, args: LAUNCH_ARGS })
      .then((browser) => {
        browserInstance = browser;
        sharedContext = null;
        workerPages.clear();
        browser.on('disconnected', () => {
          browserInstance = null;
          browserPromise = null;
          sharedContext = null;
          workerPages.clear();
        });
        return browser;
      })
      .catch((err) => {
        browserPromise = null;
        console.error(`[pdf] could not launch browser (${executablePath}): ${err.message}`);
        throw new AppError(503, 'PDF_RENDERER_UNAVAILABLE', 'Server-side PDF is not available right now. Please use the Print option.');
      });
  }
  return browserPromise;
}

/** Shared persistent browser context (keeps HTTP/SW caches warm between renders). */
async function getSharedContext(browser) {
  if (!sharedContext) {
    sharedContext =
      typeof browser.createBrowserContext === 'function'
        ? await browser.createBrowserContext()
        : await browser.createIncognitoBrowserContext();
  }
  return sharedContext;
}

/** Graceful shutdown: close the shared headless browser (best effort). */
async function closeBrowser() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  sharedContext = null;
  workerPages.clear();
  const browser = browserInstance;
  browserInstance = null;
  browserPromise = null;
  if (browser) {
    try {
      await browser.close();
    } catch {
      /* ignore */
    }
  }
}

function scheduleIdleShutdown() {
  if (idleTimer) clearTimeout(idleTimer);
  const minutes = Number(process.env.PDF_IDLE_MINUTES) || 10;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!slotBusy.some(Boolean) && slotWaiters.length === 0) closeBrowser().catch(() => {});
  }, Math.max(1, minutes) * 60 * 1000);
  if (typeof idleTimer.unref === 'function') idleTimer.unref();
}

/* --- worker slots: one pre-booted print page per concurrent render --- */

const slotBusy = new Array(MAX_CONCURRENT_RENDERS).fill(false);
const slotWaiters = [];

function acquireSlot() {
  return new Promise((resolve) => {
    const idx = slotBusy.indexOf(false);
    if (idx !== -1) {
      slotBusy[idx] = true;
      resolve(idx);
    } else {
      slotWaiters.push(resolve);
    }
  });
}

function releaseSlot(slot) {
  const next = slotWaiters.shift();
  if (next) {
    // Hand the slot directly to the next waiting render.
    next(slot);
  } else {
    slotBusy[slot] = false;
  }
}

/** Get (or boot) the print-route page for a worker slot. The page stays loaded between renders. */
async function getWorkerPage(browser, slot) {
  const existing = workerPages.get(slot);
  if (existing && !existing.isClosed()) return existing;
  const context = await getSharedContext(browser);
  const page = await context.newPage();
  try {
    await page.setViewport({ width: 794, height: 1123, deviceScaleFactor: 1 });
    const startedAt = Date.now();
    await page.goto(`${pdfBaseUrl()}/print/invoice?worker=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction('window.__RO_PRINT_SHELL_READY__ === true', { timeout: 25000 });
    logPdfTiming(`worker page ${slot} booted`, startedAt);
    workerPages.set(slot, page);
    return page;
  } catch (err) {
    await page.close().catch(() => {});
    throw err;
  }
}

/** Inject a payload into the pre-booted print page and print it with Chromium's PDF engine. */
async function renderWithWorker(payload, layoutStyle) {
  const browser = await getBrowser();
  const slot = await acquireSlot();
  try {
    const page = await getWorkerPage(browser, slot);
    const thermal = layoutStyle === 'thermal-pos';
    const tRender = Date.now();
    await page.evaluate(() => {
      window.__INVOICE_PRINT_READY__ = false;
      window.__INVOICE_PRINT_ERROR__ = '';
    });
    await page.evaluate((data) => {
      window.dispatchEvent(new CustomEvent('ro:print-render', { detail: data }));
    }, payload);
    await page.waitForFunction('window.__INVOICE_PRINT_READY__ === true || !!window.__INVOICE_PRINT_ERROR__', { timeout: 20000 });
    logPdfTiming(`render (slot ${slot})`, tRender);
    const printError = await page.evaluate(() => window.__INVOICE_PRINT_ERROR__ || '');
    if (printError) throw new Error(String(printError));

    // Toggle the print stylesheet + thermal (80mm, zero @page margin) style on the persistent page.
    await page.evaluate((isThermal) => {
      let style = document.getElementById('ro-pdf-thermal-style');
      if (isThermal && !style) {
        style = document.createElement('style');
        style.id = 'ro-pdf-thermal-style';
        style.textContent = '@media print { @page { margin: 0 !important; } html, body { margin: 0 !important; padding: 0 !important; } }';
        document.head.appendChild(style);
      } else if (!isThermal && style) {
        style.remove();
      }
    }, thermal);
    await page.emulateMediaType('print');

    const tPrint = Date.now();
    if (thermal) {
      const pxHeight = await page.evaluate(() => {
        const el = document.querySelector('#print-area .invoice-paper') || document.getElementById('print-area');
        return el ? Math.ceil(el.getBoundingClientRect().height) : 0;
      });
      const heightMm = Math.max(60, Math.ceil(((pxHeight || 420) * 25.4) / 96) + 4);
      const data = await page.pdf({
        width: '80mm',
        height: `${heightMm}mm`,
        printBackground: true,
        preferCSSPageSize: false,
        margin: { top: '0', right: '0', bottom: '0', left: '0' },
      });
      logPdfTiming('page.pdf (thermal)', tPrint);
      return Buffer.from(data);
    }

    const data = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: false,
      margin: { top: '8mm', right: '8mm', bottom: '8mm', left: '8mm' },
    });
    logPdfTiming('page.pdf (A4)', tPrint);
    return Buffer.from(data);
  } catch (err) {
    // If the worker page crashed/closed, drop it so the next attempt boots a fresh one.
    const page = workerPages.get(slot);
    if (page && page.isClosed()) workerPages.delete(slot);
    throw err;
  } finally {
    releaseSlot(slot);
    scheduleIdleShutdown();
  }
}

/**
 * Pre-launch the browser and boot the first print worker page in the background so the
 * first real PDF request is fast.
 */
async function warmUpPdf() {
  if (!serverPdfReady()) return false;
  const started = Date.now();
  try {
    const browser = await getBrowser();
    await getWorkerPage(browser, 0);
    logPdfTiming('warm-up done', started);
    return true;
  } catch (err) {
    console.warn('[pdf] warm-up failed:', err.message);
    return false;
  }
}

/**
 * Generate (or reuse a cached) PDF for an invoice document.
 * @param {object} invoice invoice document or plain object (must include _id, customer, businessSnapshot, etc.)
 * @param {{ kind?: 'owner'|'public', signature?: { displayName, email?, phone?, style? } | null }} options
 * @returns {Promise<{ buffer: Buffer, fileName: string, cached: boolean, layoutStyle: string }>}
 */
async function generateInvoicePdf(invoice, options = {}) {
  if (!serverPdfReady()) {
    throw new AppError(503, 'PDF_RENDERER_UNAVAILABLE', 'Server-side PDF is not available right now. Please use the Print option.');
  }
  const layoutStyle = layoutOf(invoice);
  const cacheKey = pdfCacheKey(invoice, options);
  const cachedFile = readCacheFile(cacheKey);
  if (cachedFile) {
    return { buffer: cachedFile, fileName: pdfFileName(invoice), cached: true, layoutStyle };
  }

  const payload = buildPrintPayload(invoice, options.signature || null);
  const renderStartedAt = Date.now();
  try {
    const buffer = await renderWithWorker(payload, layoutStyle);
    if (!buffer || buffer.length < 500 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('Renderer did not return a valid PDF');
    }
    writeCacheFile(cacheKey, buffer);
    console.log(
      `[pdf] rendered ${invoice.invoiceNumber || invoice._id} (${layoutStyle}, ${Math.round(buffer.length / 1024)} KB) in ${Date.now() - renderStartedAt}ms`
    );
    return { buffer, fileName: pdfFileName(invoice), cached: false, layoutStyle };
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error(`[pdf] render failed for invoice ${invoice.invoiceNumber || invoice._id}: ${err.message}`);
    throw new AppError(502, 'PDF_FAILED', 'We could not create the PDF right now. Please try again or use Print.');
  }
}

module.exports = {
  serverPdfReady,
  pdfHealthLabel,
  findBrowserExecutable,
  buildPrintPayload,
  createPrintToken,
  verifyPrintToken,
  pdfFileName,
  pdfCacheKey,
  pdfBaseUrl,
  generateInvoicePdf,
  closeBrowser,
  warmUpPdf,
};
