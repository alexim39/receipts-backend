import { describe, it, expect } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import pdf from '../services/pdf.service.js';
import storage from '../utils/storage.js';
import money from '../utils/money.js';
import words from '../utils/words.js';
import phone from '../utils/phone.js';
import dates from '../utils/dates.js';
import og from '../utils/ogMeta.js';
import sms from '../utils/sms.js';
import entitlements from '../services/entitlements.js';
import planService from '../services/plan.service.js';
import paystack from '../services/paystack.service.js';
import templates from '../utils/templates.js';
import invoiceService from '../services/invoice.service.js';
import constants from '../utils/constants.js';
import notifications from '../services/notification.service.js';
import acquisition from '../utils/acquisition.js';
import staffEmail from '../utils/staffEmail.js';

const { computeTotals, summarizePayments, formatMoney } = money;
const { amountToWords } = words;
const { normalizePhone, toWaMeLink, smsHref, formatLocalPhone } = phone;
const { todayWAT, monthRangeWAT, isValidDateOnly, addDays, dueState } = dates;
const { buildOgTags, injectOgIntoHtml, escapeHtml, buildInvoiceOgMeta, invoiceOgVersion } = og;

describe('money (integer minor units)', () => {
  it('computes line totals, subtotal, fixed discount, exclusive VAT with half-up rounding', () => {
    const result = computeTotals({
      items: [
        { description: 'Cement', quantity: 2, unitPriceMinor: 250050 },
        { description: 'Nail', quantity: 1, unitPriceMinor: 100000 },
      ],
      discountMinor: 50000,
      vatRate: 7.5,
    });
    expect(result.subTotalMinor).toBe(600100);
    expect(result.vatAmountMinor).toBe(41258); // (550100 * 7.5%) = 41257.5 -> 41258
    expect(result.grandTotalMinor).toBe(591358);
  });

  it('rounds line totals for fractional quantities', () => {
    const result = computeTotals({
      items: [{ description: 'Cable (metres)', quantity: 2.5, unitPriceMinor: 333 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(result.items[0].totalMinor).toBe(833); // 832.5 -> 833
    expect(result.grandTotalMinor).toBe(833);
  });

  it('rejects empty items, invalid prices and discounts above subtotal', () => {
    expect(() => computeTotals({ items: [] })).toThrowError(/at least one item/i);
    expect(() => computeTotals({ items: [{ description: 'x', quantity: 0, unitPriceMinor: 100 }] })).toThrow();
    expect(() => computeTotals({ items: [{ description: 'x', quantity: 1, unitPriceMinor: 10.5 }] })).toThrow();
    expect(() =>
      computeTotals({ items: [{ description: 'x', quantity: 1, unitPriceMinor: 100 }], discountMinor: 101 })
    ).toThrow(/discount/i);
  });

  it('summarizes payments and reversals', () => {
    const payments = [
      { amountMinor: 20000, type: 'payment' },
      { amountMinor: 30000, type: 'payment' },
      { amountMinor: 20000, type: 'reversal' },
    ];
    const summary = summarizePayments(60000, payments);
    expect(summary).toEqual({ amountPaidMinor: 30000, balanceDueMinor: 30000, status: 'PARTIAL' });
    expect(summarizePayments(30000, payments)).toEqual({ amountPaidMinor: 30000, balanceDueMinor: 0, status: 'PAID' });
    expect(summarizePayments(60000, [])).toEqual({ amountPaidMinor: 0, balanceDueMinor: 60000, status: 'UNPAID' });
  });

  it('formats money from minor units', () => {
    const out = formatMoney(5000000, 'NGN');
    expect(out).toContain('50,000.00');
    expect(out).toMatch(/₦|NGN/);
  });
});

describe('amount in words', () => {
  it('handles Naira with and without kobo', () => {
    expect(amountToWords(5000000, 'NGN')).toBe('Fifty Thousand Naira Only');
    expect(amountToWords(5000050, 'NGN')).toBe('Fifty Thousand Naira, Fifty Kobo Only');
    expect(amountToWords(0, 'NGN')).toBe('Zero Naira Only');
    expect(amountToWords(100, 'NGN')).toBe('One Naira Only');
    expect(amountToWords(123456789, 'NGN')).toBe('One Million, Two Hundred and Thirty-Four Thousand, Five Hundred and Sixty-Seven Naira, Eighty-Nine Kobo Only');
  });

  it('supports other currencies and minor units', () => {
    expect(amountToWords(100000, 'USD')).toBe('One Thousand Dollars Only');
    expect(amountToWords(101, 'USD')).toBe('One Dollar, One Cent Only');
    expect(amountToWords(250, 'GBP')).toBe('Two Pounds, Fifty Pence Only');
    expect(amountToWords(100000, 'KES')).toBe('One Thousand Kenyan Shillings Only');
    expect(amountToWords(15000, 'GHS')).toBe('One Hundred and Fifty Ghana Cedis Only');
    expect(amountToWords(100000000000, 'EUR')).toBe('One Billion Euros Only');
  });

  it('never throws on invalid input', () => {
    expect(amountToWords(undefined, 'NGN')).toBe('');
    expect(amountToWords('abc', 'NGN')).toBe('');
  });
});

describe('phone normalization', () => {
  it('normalizes Nigerian formats to E.164', () => {
    for (const input of ['08031234567', '8031234567', '2348031234567', '02348031234567', '+2348031234567', '+234 803 123 4567', '0803-123-4567']) {
      expect(normalizePhone(input)).toBe('+2348031234567');
    }
  });

  it('keeps valid international numbers and rejects junk', () => {
    expect(normalizePhone('+447911123456')).toBe('+447911123456');
    expect(normalizePhone('+233201234567')).toBe('+233201234567');
    expect(normalizePhone('12345')).toBeNull();
    expect(normalizePhone('not a phone')).toBeNull();
    expect(normalizePhone('')).toBeNull();
    expect(normalizePhone(null)).toBeNull();
  });

  it('builds wa.me and platform-aware sms links', () => {
    expect(toWaMeLink('+2348031234567', 'Hello there')).toBe('https://wa.me/2348031234567?text=Hello%20there');
    expect(smsHref('+2348031234567', 'Hi')).toBe('sms:+2348031234567?body=Hi');
    expect(smsHref('+2348031234567', 'Hi', 'ios')).toBe('sms:+2348031234567&body=Hi');
    expect(formatLocalPhone('+2348031234567')).toBe('08031234567');
  });
});

describe('WAT dates', () => {
  it('computes the WAT month range (UTC+1)', () => {
    const range = monthRangeWAT('2026-12');
    // December 2026 in WAT starts at 2026-11-30T23:00:00Z and ends 2026-12-31T23:00:00Z
    expect(range.start.toISOString()).toBe('2026-11-30T23:00:00.000Z');
    expect(range.end.toISOString()).toBe('2026-12-31T23:00:00.000Z');
    expect(range.resetsOn).toBe('2027-01-01');
    expect(range.month).toBe('2026-12');
  });

  it('computes today in WAT across the UTC midnight boundary', () => {
    // 2026-12-31T23:30:00Z is already 2027-01-01 00:30 in Lagos
    expect(todayWAT(new Date('2026-12-31T23:30:00Z'))).toBe('2027-01-01');
    expect(todayWAT(new Date('2026-12-31T22:30:00Z'))).toBe('2026-12-31');
  });

  it('validates and shifts date-only strings', () => {
    expect(isValidDateOnly('2026-02-28')).toBe(true);
    expect(isValidDateOnly('2026-02-30')).toBe(false);
    expect(isValidDateOnly('28-02-2026')).toBe(false);
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(dueState('2026-12-01', '2026-12-10')).toBe('overdue');
    expect(dueState('2026-12-12', '2026-12-10')).toBe('due-soon');
    expect(dueState(null, '2026-12-10')).toBeNull();
  });
});

describe('OG meta injection', () => {
  it('escapes HTML and injects tags into <head>, removing duplicates', () => {
    expect(escapeHtml('<b>"x" & \'y\'</b>')).toBe('&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;');
    const template = '<!doctype html><html><head><title>Old</title><meta name="description" content="old"><meta name="robots" content="all"></head><body><app-root></app-root></body></html>';
    const out = injectOgIntoHtml(template, {
      title: 'Invoice INV-0001 — <Shop>',
      description: '₦50,000.00 · View & download',
      url: 'https://receipts.online/v/abc',
      image: 'https://receipts.online/og-default.png',
    });
    expect(out).not.toContain('<title>Old</title>');
    expect(out).not.toContain('content="old"');
    expect(out).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(out).toContain('property="og:title" content="Invoice INV-0001 — &lt;Shop&gt;"');
    expect(out).toContain('property="og:image" content="https://receipts.online/og-default.png"');
    // Social platforms (LinkedIn/Facebook) also expect og:image:secure_url + dimensions.
    expect(out).toContain('property="og:image:secure_url" content="https://receipts.online/og-default.png"');
    expect(out).toContain('<app-root></app-root>');
    expect(out.match(/<title>/g).length).toBe(1);
  });

  it('builds invoice OG meta from the frozen business snapshot with a versioned 1200x630 card', () => {
    const base = {
      documentType: 'INVOICE',
      invoiceNumber: 'INV-0007',
      status: 'UNPAID',
      grandTotalMinor: 5000000,
      balanceDueMinor: 5000000,
      amountPaidMinor: 0,
      publicSlug: 'abcdEFGH12',
      updatedAt: '2026-12-30T10:00:00.000Z',
      businessSnapshot: {
        businessName: 'Chinedu & Sons',
        currencyCode: 'NGN',
        logoUrl: '/uploads/logo.webp',
      },
    };
    const meta = buildInvoiceOgMeta(base);
    expect(meta.title).toBe('Invoice INV-0007 — Chinedu & Sons');
    expect(meta.description).toContain('50,000.00');
    expect(meta.description).toContain('Unpaid');
    // Shared links use a generated 1200x630 social card (logo + business name + amount + status)
    // with a ?v= cache-busting token so WhatsApp refreshes after payments/branding changes.
    const version = invoiceOgVersion(base);
    expect(version).toMatch(/^[a-f0-9]{8}$/);
    expect(meta.image).toBe(`http://localhost:4200/og/invoice/abcdEFGH12.png?v=${version}`);
    expect(meta.imageAlt).toContain('Chinedu & Sons');
    expect(meta.imageWidth).toBe(1200);
    expect(meta.imageHeight).toBe(630);
    expect(meta.imageType).toBe('image/png');
    expect(meta.url).toBe('http://localhost:4200/v/abcdEFGH12');
    expect(meta.noscript).toContain('Chinedu &amp; Sons');

    // Status-specific wording + version changes when the invoice changes (e.g., payment recorded).
    const paid = buildInvoiceOgMeta({ ...base, status: 'PAID', documentType: 'RECEIPT', receiptNumber: 'RCT-0003', balanceDueMinor: 0, amountPaidMinor: 5000000 });
    expect(paid.description).toContain('Paid ✓');
    expect(invoiceOgVersion({ ...base, status: 'PAID', balanceDueMinor: 0, amountPaidMinor: 5000000 })).not.toBe(version);
    const partial = buildInvoiceOgMeta({ ...base, status: 'PARTIAL', balanceDueMinor: 2000000, amountPaidMinor: 3000000 });
    expect(partial.description).toContain('Balance due');
  });
});

describe('media storage (Cloudinary + local fallback)', () => {
  it('builds deterministic Cloudinary public ids under CLOUDINARY_FOLDER', () => {
    const prev = process.env.CLOUDINARY_FOLDER;
    try {
      process.env.CLOUDINARY_FOLDER = 'receipts-v1';
      expect(storage.businessMediaPublicId('abc123', 'logo')).toBe('receipts-v1/business/abc123/logo');
      expect(storage.businessMediaPublicId('abc123', 'stamp')).toBe('receipts-v1/business/abc123/stamp');
      process.env.CLOUDINARY_FOLDER = 'custom-folder/';
      expect(storage.businessMediaPublicId('biz1', 'logo')).toBe('custom-folder/business/biz1/logo');
    } finally {
      if (prev === undefined) delete process.env.CLOUDINARY_FOLDER;
      else process.env.CLOUDINARY_FOLDER = prev;
    }
  });

  it('falls back to local /uploads storage when CLOUDINARY_URL is not configured', async () => {
    const prevUrl = process.env.CLOUDINARY_URL;
    const prevDir = process.env.UPLOAD_DIR;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-storage-'));
    try {
      process.env.CLOUDINARY_URL = '';
      process.env.UPLOAD_DIR = tmp;
      expect(storage.isCloudinaryEnabled()).toBe(false);
      const uploaded = await storage.uploadBusinessImage({ businessId: 'biz1', kind: 'logo', buffer: Buffer.from('fake-webp') });
      expect(uploaded.provider).toBe('local');
      expect(uploaded.url).toMatch(/^\/uploads\/[a-f0-9-]+\.webp$/);
      const file = path.join(tmp, path.basename(uploaded.url));
      expect(fs.existsSync(file)).toBe(true);
      await storage.deleteBusinessImage({ businessId: 'biz1', kind: 'logo', url: uploaded.url });
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      if (prevUrl === undefined) delete process.env.CLOUDINARY_URL;
      else process.env.CLOUDINARY_URL = prevUrl;
      if (prevDir === undefined) delete process.env.UPLOAD_DIR;
      else process.env.UPLOAD_DIR = prevDir;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('BulkSMSNigeria SMS adapter', () => {
  const KEYS = [
    'BULKSMS_API_TOKEN',
    'BULKSMS_SENDER_ID',
    'BULKSMS_OTP_GATEWAY',
    'BULKSMS_OTP_FALLBACK_GATEWAY',
    'BULKSMS_REMINDER_GATEWAY',
    'BULKSMS_SANDBOX',
    'BULKSMS_API_URL',
    'SMS_HTTP_URL',
    'NODE_ENV',
  ];

  function withSmsEnv(overrides = {}) {
    const prev = {};
    for (const k of KEYS) prev[k] = process.env[k];
    process.env.BULKSMS_API_TOKEN = overrides.token !== undefined ? overrides.token : 'test-token';
    process.env.BULKSMS_SENDER_ID = overrides.sender !== undefined ? overrides.sender : 'ASYNC';
    process.env.BULKSMS_OTP_GATEWAY = 'otp';
    process.env.BULKSMS_OTP_FALLBACK_GATEWAY = 'direct-refund';
    process.env.BULKSMS_REMINDER_GATEWAY = 'direct-refund';
    process.env.BULKSMS_SANDBOX = overrides.sandbox || 'false';
    process.env.NODE_ENV = overrides.nodeEnv || 'test';
    delete process.env.BULKSMS_API_URL;
    delete process.env.SMS_HTTP_URL;
    return () => {
      for (const k of KEYS) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    };
  }

  function fakeResponse(status, json) {
    return { ok: status >= 200 && status < 300, status, text: async () => (json === undefined ? '' : JSON.stringify(json)) };
  }

  it('posts the documented v2 payload with bearer auth and parses the success response', async () => {
    const restoreEnv = withSmsEnv();
    const prevFetch = globalThis.fetch;
    let captured = null;
    globalThis.fetch = async (url, options) => {
      captured = { url, options };
      return fakeResponse(200, {
        status: 'success',
        code: 'BSNG-0000',
        data: { message_id: 'msg-1', cost: 6.49, gateway_used: 'otp' },
      });
    };
    try {
      const res = await sms.sendSms('+2348031234567', '123456 is your Receipts.online code', { kind: 'otp' });
      expect(captured.url).toBe('https://www.bulksmsnigeria.com/api/v2/sms');
      expect(captured.options.method).toBe('POST');
      expect(captured.options.headers.Authorization).toBe('Bearer test-token');
      expect(captured.options.headers['Content-Type']).toBe('application/json');
      expect(captured.options.headers.Accept).toBe('application/json');
      const body = JSON.parse(captured.options.body);
      expect(body).toMatchObject({ from: 'ASYNC', to: '2348031234567', gateway: 'otp', unicode: false });
      expect(body.body).toContain('123456');
      expect(res).toMatchObject({ provider: 'bulksms', dev: false, messageId: 'msg-1', gatewayUsed: 'otp' });
    } finally {
      restoreEnv();
      globalThis.fetch = prevFetch;
    }
  });

  it('uses the direct-refund gateway for reminders and the otp gateway for codes', async () => {
    const restoreEnv = withSmsEnv();
    try {
      expect(sms.gatewayFor('otp')).toBe('otp');
      expect(sms.gatewayFor('reminder')).toBe('direct-refund');
      expect(sms.gatewayFor('notification')).toBe('direct-refund');
    } finally {
      restoreEnv();
    }
  });

  it('retries once on direct-refund when an OTP recipient is skipped on the otp route', async () => {
    const restoreEnv = withSmsEnv();
    const prevFetch = globalThis.fetch;
    const gateways = [];
    globalThis.fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      gateways.push(body.gateway);
      if (body.gateway === 'otp') {
        return fakeResponse(200, {
          status: 'success',
          code: 'BSNG-0000',
          data: { message_id: 'msg-skip', gateway_used: 'otp', skipped_recipients: ['2348031234567'] },
        });
      }
      return fakeResponse(200, { status: 'success', code: 'BSNG-0000', data: { message_id: 'msg-2', gateway_used: 'direct-refund' } });
    };
    try {
      const res = await sms.sendSms('08031234567', 'code 654321', { kind: 'otp' });
      expect(gateways).toEqual(['otp', 'direct-refund']);
      expect(res.messageId).toBe('msg-2');
      expect(res.gatewayUsed).toBe('direct-refund');
    } finally {
      restoreEnv();
      globalThis.fetch = prevFetch;
    }
  });

  it('surfaces provider errors without pointless retries (BSNG-2013 wrong route)', async () => {
    const restoreEnv = withSmsEnv();
    const prevFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return fakeResponse(422, { status: 'error', code: 'BSNG-2013', message: 'OTPs must use the transactional route' });
    };
    try {
      await expect(sms.sendSms('08031234567', 'code', { kind: 'otp' })).rejects.toMatchObject({
        name: 'SmsError',
        providerCode: 'BSNG-2013',
        httpStatus: 422,
      });
      expect(calls).toBe(1);
    } finally {
      restoreEnv();
      globalThis.fetch = prevFetch;
    }
  });

  it('reports network failures as SmsError', async () => {
    const restoreEnv = withSmsEnv();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('fetch failed');
    };
    try {
      await expect(sms.sendSms('08031234567', 'code', { kind: 'otp' })).rejects.toMatchObject({
        name: 'SmsError',
        code: 'SMS_NETWORK',
      });
    } finally {
      restoreEnv();
      globalThis.fetch = prevFetch;
    }
  });

  it('falls back to the dev console when unconfigured outside production, and fails hard in production', async () => {
    const restoreDev = withSmsEnv({ token: '' });
    try {
      const res = await sms.sendSms('08031234567', 'code 111111', { kind: 'otp' });
      expect(res).toMatchObject({ provider: 'console', dev: true });
      expect(sms.smsStatus()).toMatchObject({ provider: 'console', configured: false, senderId: 'ASYNC' });
    } finally {
      restoreDev();
    }

    const restoreProd = withSmsEnv({ token: '', nodeEnv: 'production' });
    try {
      await expect(sms.sendSms('08031234567', 'code 111111', { kind: 'otp' })).rejects.toMatchObject({
        code: 'SMS_NOT_CONFIGURED',
      });
    } finally {
      restoreProd();
    }
  });
});

describe('Plan entitlements, tiers & trial', () => {
  const DAY = 86400000;

  it('resolves active trials to Pro entitlements and falls back to Free when expired', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    const trialUser = { plan: 'free', trialUsedAt: true, trialStartedAt: new Date(now.getTime() - DAY), trialEndsAt: new Date(now.getTime() + 13 * DAY) };
    const ent = entitlements.resolveEntitlements(trialUser, now);
    expect(ent.isTrial).toBe(true);
    expect(ent.effectivePlan).toBe('pro');
    expect(ent.isPro).toBe(true);
    expect(ent.limits.monthlyInvoices).toBeNull();
    expect(ent.features).toMatchObject({
      customBranding: true,
      smsSharing: true,
      automatedReminders: true,
      hideFooter: true,
      premiumTemplates: true,
      businessTemplates: false,
      teamManagement: true,
    });
    expect(ent.trial.daysLeft).toBe(13);
    expect(ent.trial.endsToday).toBe(false);
    expect(ent.trial.expired).toBe(false);
    expect(ent.trial.available).toBe(false);

    // Calendar-day countdown (WAT): 13 days + 5 hours remaining is shown as 13 days left, not 14.
    // (The old Math.ceil calculation showed 14 for most of the day after sign-up.)
    const mid = entitlements.resolveEntitlements(
      { ...trialUser, trialEndsAt: new Date(now.getTime() + 13 * DAY + 5 * 3600000) },
      now
    );
    expect(mid.trial.daysLeft).toBe(13);
    expect(mid.trial.endsToday).toBe(false);
    expect(entitlements.trialCalendarDaysLeft(mid.trial.endsAt, now)).toBe(13);

    // Demo Trader scenario: signed up 2026-12-30T13:54:56Z (14:54 WAT), checked 2026-12-31T08:18:54Z
    // → the next calendar day shows 13 days left (not 14) with the same fixed end date.
    const demo = entitlements.resolveEntitlements(
      {
        plan: 'free',
        trialUsedAt: true,
        trialStartedAt: new Date('2026-12-30T13:54:56.496Z'),
        trialEndsAt: new Date('2027-01-13T13:54:56.496Z'),
      },
      new Date('2026-12-31T08:18:54.785Z')
    );
    expect(demo.isTrial).toBe(true);
    expect(demo.trial.daysLeft).toBe(13);
    expect(demo.trial.endsToday).toBe(false);
    expect(new Date(demo.trial.endsAt).toISOString()).toBe('2027-01-13T13:54:56.496Z');

    // Final calendar day (still active) → "ends today".
    const lastDay = entitlements.resolveEntitlements({ ...trialUser, trialEndsAt: new Date(now.getTime() + 6 * 3600000) }, now);
    expect(lastDay.isTrial).toBe(true);
    expect(lastDay.effectivePlan).toBe('pro');
    expect(lastDay.trial.daysLeft).toBe(0);
    expect(lastDay.trial.endsToday).toBe(true);
    expect(lastDay.trial.expired).toBe(false);

    // After expiry: back on Free, Pro features locked, trial marked expired and cannot be restarted.
    const expired = entitlements.resolveEntitlements({ ...trialUser, trialEndsAt: new Date(now.getTime() - 1000) }, now);
    expect(expired.isTrial).toBe(false);
    expect(expired.effectivePlan).toBe('free');
    expect(expired.limits.monthlyInvoices).toBe(10);
    expect(expired.features.customBranding).toBe(false);
    expect(expired.features.hideFooter).toBe(false);
    expect(expired.features.teamManagement).toBe(false);
    expect(expired.trial.available).toBe(false);
    expect(expired.trial.daysLeft).toBe(0);
    expect(expired.trial.endsToday).toBe(false);
    expect(expired.trial.expired).toBe(true);
  });

  it('distinguishes Starter, Pro and Business features and keeps legacy Pro accounts active', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    const future = new Date(now.getTime() + 10 * DAY);

    const legacyPro = entitlements.resolveEntitlements({ plan: 'pro', planRenewsAt: null }, now);
    expect(legacyPro.isPaid).toBe(true);
    expect(legacyPro.effectivePlan).toBe('pro');

    const starter = entitlements.resolveEntitlements({ plan: 'starter', planRenewsAt: future }, now);
    expect(starter.effectivePlan).toBe('starter');
    expect(starter.isPro).toBe(false);
    expect(starter.limits.monthlyInvoices).toBe(50);
    expect(starter.features).toMatchObject({
      smsSharing: true,
      automatedReminders: true,
      customBranding: true,
      hideFooter: false,
      csvExport: false,
      premiumTemplates: false,
      businessTemplates: false,
      teamManagement: false,
      onlineFeeBps: 100,
    });
    expect(starter.limits.reminderSmsPerMonth).toBe(30);
    expect(entitlements.resolveEntitlements({ plan: 'free' }, now).features.onlineFeeBps).toBe(125);
    expect(entitlements.publicTier('starter').features.some((f) => /custom logo, stamp or signature/i.test(f))).toBe(true);

    const pro = entitlements.resolveEntitlements({ plan: 'pro', planRenewsAt: future }, now);
    expect(pro.isPro).toBe(true);
    expect(pro.limits.monthlyInvoices).toBeNull();
    expect(pro.features).toMatchObject({
      customBranding: true,
      hideFooter: true,
      csvExport: false,
      onlineFeeBps: 75,
      premiumTemplates: true,
      businessTemplates: false,
      teamManagement: false,
    });
    expect(pro.limits.reminderSmsPerMonth).toBe(100);

    const business = entitlements.resolveEntitlements({ plan: 'business', planRenewsAt: future }, now);
    expect(business.features).toMatchObject({
      customBranding: true,
      hideFooter: true,
      csvExport: true,
      onlineFeeBps: 55,
      premiumTemplates: true,
      businessTemplates: true,
      teamManagement: true,
    });
    expect(business.limits.reminderSmsPerMonth).toBe(300);
    expect(entitlements.publicTier('free').templates).toEqual(['classic-booklet', 'modern-corporate', 'thermal-pos']);
    expect(entitlements.publicTier('starter').templates).toHaveLength(3);
    expect(entitlements.publicTier('pro').templates).toEqual([
      'classic-booklet',
      'modern-corporate',
      'thermal-pos',
      'metro-minimal',
      'emerald-bold',
      'executive-letterhead',
      'global-invoice',
      'studio-serif',
    ]);
    expect(entitlements.publicTier('pro').templates).toHaveLength(8);
    expect(entitlements.publicTier('business').templates).toContain('heritage-booklet');
    expect(entitlements.publicTier('business').templates).toContain('noir-prestige');
    expect(entitlements.publicTier('business').templates).toHaveLength(10);
    expect(entitlements.planDef('pro').features.some((f) => /8 receipt designs/i.test(f))).toBe(true);
    expect(entitlements.planDef('business').features.some((f) => /10 receipt designs/i.test(f))).toBe(true);

    // An expired paid plan resolves to Free even before the daily job persists the downgrade.
    const lapsed = entitlements.resolveEntitlements({ plan: 'pro', planRenewsAt: new Date(now.getTime() - 1000) }, now);
    expect(lapsed.isPaid).toBe(false);
    expect(lapsed.effectivePlan).toBe('free');
  });

  it('caps trial reminder SMS at the fair-use allowance', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    const trial = entitlements.resolveEntitlements({ plan: 'free', trialEndsAt: new Date(now.getTime() + 5 * DAY) }, now);
    expect(trial.limits.reminderSmsPerMonth).toBe(20);
  });

  it('exposes a 10-design template catalogue (3 base, 5 Pro, 2 Business) and gates designs by plan', () => {
    expect(templates.TEMPLATE_IDS).toEqual([
      'classic-booklet',
      'modern-corporate',
      'thermal-pos',
      'metro-minimal',
      'emerald-bold',
      'executive-letterhead',
      'global-invoice',
      'studio-serif',
      'heritage-booklet',
      'noir-prestige',
    ]);
    expect(templates.TEMPLATE_CATALOGUE.filter((t) => t.requiredPlan === 'free')).toHaveLength(3);
    expect(templates.TEMPLATE_CATALOGUE.filter((t) => t.requiredPlan === 'pro')).toHaveLength(5);
    expect(templates.TEMPLATE_CATALOGUE.filter((t) => t.requiredPlan === 'business')).toHaveLength(2);
    expect(templates.templateById('heritage-booklet')).toMatchObject({ requiredPlan: 'business', badge: 'BUSINESS', printFamily: 'a4' });
    expect(templates.templateById('noir-prestige')).toMatchObject({ requiredPlan: 'business', badge: 'BUSINESS', printFamily: 'a4' });
    expect(templates.templateById('global-invoice')).toMatchObject({ requiredPlan: 'pro', badge: 'PRO', printFamily: 'a4' });
    expect(templates.printFamilyOf('thermal-pos')).toBe('thermal');
    expect(templates.isThermalTemplate('thermal-pos')).toBe(true);
    expect(templates.isThermalTemplate('emerald-bold')).toBe(false);
    expect(templates.isThermalTemplate('not-a-layout')).toBe(false);

    // Base designs are available everywhere.
    for (const plan of ['free', 'starter', 'pro', 'business']) {
      expect(templates.canUseTemplate('classic-booklet', plan)).toBe(true);
      expect(templates.canUseTemplate('thermal-pos', plan)).toBe(true);
    }
    // Pro designs: Pro, Business and an active trial (effectivePlan 'pro').
    const proOnlyIds = ['metro-minimal', 'emerald-bold', 'executive-letterhead', 'global-invoice', 'studio-serif'];
    for (const plan of ['pro', 'business']) {
      for (const id of proOnlyIds) expect(templates.canUseTemplate(id, plan)).toBe(true);
    }
    for (const plan of ['free', 'starter']) {
      for (const id of proOnlyIds) expect(templates.canUseTemplate(id, plan)).toBe(false);
      expect(templates.canUseTemplate('heritage-booklet', plan)).toBe(false);
      expect(templates.canUseTemplate('noir-prestige', plan)).toBe(false);
    }
    // Heritage Booklet & Noir Prestige are Business-only (Pro and trials cannot use them).
    for (const id of ['heritage-booklet', 'noir-prestige']) {
      expect(templates.canUseTemplate(id, 'pro')).toBe(false);
      expect(templates.canUseTemplate(id, 'business')).toBe(true);
    }
    expect(templates.canUseTemplate('made-up-design', 'business')).toBe(false);

    const now = new Date('2026-12-30T12:00:00Z');
    const trialEnt = entitlements.resolveEntitlements(
      { plan: 'free', trialUsedAt: true, trialStartedAt: new Date(now.getTime() - DAY), trialEndsAt: new Date(now.getTime() + 10 * DAY) },
      now
    );
    expect(templates.canUseTemplate('metro-minimal', trialEnt.effectivePlan)).toBe(true);
    expect(templates.canUseTemplate('global-invoice', trialEnt.effectivePlan)).toBe(true);
    expect(templates.canUseTemplate('studio-serif', trialEnt.effectivePlan)).toBe(true);
    expect(templates.canUseTemplate('heritage-booklet', trialEnt.effectivePlan)).toBe(false);
    expect(templates.canUseTemplate('noir-prestige', trialEnt.effectivePlan)).toBe(false);

    // Effective layout for new invoices: saved choice if allowed, otherwise Classic booklet.
    expect(templates.normalizeTemplateId('heritage-booklet')).toBe('heritage-booklet');
    expect(templates.normalizeTemplateId('noir-prestige')).toBe('noir-prestige');
    expect(templates.normalizeTemplateId('bogus')).toBe('classic-booklet');
    expect(templates.effectiveTemplateId('metro-minimal', 'pro')).toBe('metro-minimal');
    expect(templates.effectiveTemplateId('metro-minimal', 'free')).toBe('classic-booklet');
    expect(templates.effectiveTemplateId('global-invoice', 'pro')).toBe('global-invoice');
    expect(templates.effectiveTemplateId('noir-prestige', 'pro')).toBe('classic-booklet');
    expect(templates.effectiveTemplateId('heritage-booklet', 'pro')).toBe('classic-booklet');
    expect(templates.effectiveTemplateId('heritage-booklet', 'business')).toBe('heritage-booklet');
    expect(templates.effectiveTemplateId('metro-minimal', null)).toBe('metro-minimal');

    // Snapshot fallback (server-side): downgraded accounts get Classic on new invoices only.
    const business = {
      businessName: 'Gadget Hub',
      templateConfig: { layoutStyle: 'heritage-booklet', primaryColor: '#1D4ED8', bankDetails: {} },
    };
    expect(invoiceService.businessSnapshotFrom(business, 'free').templateConfig.layoutStyle).toBe('classic-booklet');
    expect(invoiceService.businessSnapshotFrom(business, 'pro').templateConfig.layoutStyle).toBe('classic-booklet');
    expect(invoiceService.businessSnapshotFrom(business, 'business').templateConfig.layoutStyle).toBe('heritage-booklet');
    expect(invoiceService.businessSnapshotFrom(business).templateConfig.layoutStyle).toBe('heritage-booklet');

    // PDF layout resolution + cache key include the new designs.
    for (const id of ['metro-minimal', 'emerald-bold', 'executive-letterhead', 'global-invoice', 'studio-serif', 'heritage-booklet', 'noir-prestige']) {
      expect(pdf.layoutOf({ businessSnapshot: { templateConfig: { layoutStyle: id } } })).toBe(id);
    }
    expect(pdf.layoutOf({ businessSnapshot: { templateConfig: { layoutStyle: 'unknown-layout' } } })).toBe('classic-booklet');
    const baseInv = { _id: 'inv1', updatedAt: new Date('2026-12-30T00:00:00Z'), businessSnapshot: { templateConfig: { layoutStyle: 'classic-booklet' } } };
    const premiumInv = { ...baseInv, businessSnapshot: { templateConfig: { layoutStyle: 'noir-prestige' } } };
    expect(pdf.pdfCacheKey(premiumInv)).not.toBe(pdf.pdfCacheKey(baseInv));
  });

  it('quotes fair plan changes: prorated unused-time credit, extensions, blocked downshifts, trials', () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const starter = (daysLeft) => ({
      plan: 'starter',
      planPeriod: 'monthly',
      planRenewsAt: new Date(now.getTime() + daysLeft * DAY),
      trialUsedAt: true,
      trialEndsAt: null,
    });

    // Starter monthly with 20 days of 30 left → ₦666.67 credit; Pro monthly ₦2,500 − credit = ₦1,833.33 today.
    const proQuote = planService.quotePlanChange(starter(20), { tier: 'pro', period: 'monthly' }, now);
    expect(proQuote).toMatchObject({
      tier: 'pro',
      period: 'monthly',
      allowed: true,
      changeType: 'upgrade',
      listPriceMinor: 250000,
      creditMinor: 66667,
      amountDueMinor: 183333,
      creditDays: 0,
      fromTier: 'starter',
      fromPeriod: 'monthly',
      remainingDays: 20,
    });
    expect(proQuote.startsAt.getTime()).toBe(now.getTime());
    expect(proQuote.renewsAt.getTime()).toBe(now.getTime() + 30 * DAY);
    expect(proQuote.reason).toMatch(/credited toward Pro/i);

    // Business monthly from Starter monthly with 20 days left: 2500→7500, credit ₦666.67, pay ₦6,833.33.
    const bizQuote = planService.quotePlanChange(starter(20), { tier: 'business', period: 'monthly' }, now);
    expect(bizQuote).toMatchObject({ allowed: true, changeType: 'upgrade', listPriceMinor: 750000, creditMinor: 66667, amountDueMinor: 683333 });
    expect(bizQuote.renewsAt.getTime()).toBe(now.getTime() + 30 * DAY);

    // Same tier monthly → annual: applies unused monthly credit to the annual price, renews 365 days from now.
    const annualQuote = planService.quotePlanChange(starter(20), { tier: 'starter', period: 'annual' }, now);
    expect(annualQuote).toMatchObject({ allowed: true, changeType: 'period_upgrade', listPriceMinor: 1000000, creditMinor: 66667, amountDueMinor: 933333 });
    expect(annualQuote.renewsAt.getTime()).toBe(now.getTime() + 365 * DAY);

    // Same tier + same period = extension: full price, no credit, added from the current renewal date.
    const extendQuote = planService.quotePlanChange(starter(10), { tier: 'starter', period: 'monthly' }, now);
    expect(extendQuote).toMatchObject({ allowed: true, changeType: 'extend', amountDueMinor: 100000, creditMinor: 0 });
    expect(extendQuote.startsAt.getTime()).toBe(now.getTime() + 10 * DAY);
    expect(extendQuote.renewsAt.getTime()).toBe(now.getTime() + 40 * DAY);
    expect(extendQuote.actionLabel).toMatch(/Extend Starter \+30 days/);

    // Pro monthly 20 days left → Business monthly: credit = 250000 × 20/30 = 166667, pay 583333.
    const pro = { plan: 'pro', planPeriod: 'monthly', planRenewsAt: new Date(now.getTime() + 20 * DAY), trialUsedAt: true };
    const upgradeToBiz = planService.quotePlanChange(pro, { tier: 'business', period: 'monthly' }, now);
    expect(upgradeToBiz).toMatchObject({ allowed: true, changeType: 'upgrade', creditMinor: 166667, amountDueMinor: 583333 });

    // Credit larger than the new plan price: ₦0 today, full credit converts into whole days on the new plan.
    const starterAnnual = { plan: 'starter', planPeriod: 'annual', planRenewsAt: new Date(now.getTime() + 300 * DAY), trialUsedAt: true };
    const covered = planService.quotePlanChange(starterAnnual, { tier: 'pro', period: 'monthly' }, now);
    expect(covered).toMatchObject({ allowed: true, changeType: 'upgrade', listPriceMinor: 250000, creditMinor: 821918, amountDueMinor: 0, creditDays: 98 });
    expect(covered.renewsAt.getTime()).toBeGreaterThan(now.getTime() + 98 * DAY);
    expect(covered.renewsAt.getTime()).toBeLessThan(now.getTime() + 99 * DAY);

    // Downshifts are blocked mid-cycle so prepaid time is never forfeited.
    const downgrade = planService.quotePlanChange(pro, { tier: 'starter', period: 'monthly' }, now);
    expect(downgrade.allowed).toBe(false);
    expect(downgrade.changeType).toBe('blocked');
    expect(downgrade.startsAt).toBeNull();
    expect(downgrade.blockedReason).toMatch(/Downgrades are available when your current plan ends/i);

    const proAnnual = { plan: 'pro', planPeriod: 'annual', planRenewsAt: new Date(now.getTime() + 200 * DAY), trialUsedAt: true };
    const annualToMonthly = planService.quotePlanChange(proAnnual, { tier: 'pro', period: 'monthly' }, now);
    expect(annualToMonthly.allowed).toBe(false);
    expect(annualToMonthly.changeType).toBe('blocked');
    expect(annualToMonthly.blockedReason).toMatch(/annual plan ends/i);
    // ...but a higher tier is allowed from Pro annual, with credit.
    const annualToBiz = planService.quotePlanChange(proAnnual, { tier: 'business', period: 'monthly' }, now);
    expect(annualToBiz.allowed).toBe(true);
    expect(annualToBiz.creditMinor).toBe(Math.round(2500000 * (200 / 365))); // ₦13,698.63 credit
    expect(annualToBiz.amountDueMinor).toBe(Math.max(0, 750000 - annualToBiz.creditMinor)); // credit covers Business monthly
    expect(annualToBiz.amountDueMinor).toBe(0);
    expect(annualToBiz.creditDays).toBeGreaterThan(0);

    // Free trial: full price, paid plan starts after the trial ends (trial days stay free).
    const trialUser = { plan: 'free', planPeriod: 'monthly', planRenewsAt: null, trialUsedAt: true, trialEndsAt: new Date(now.getTime() + 10 * DAY) };
    const trialQuote = planService.quotePlanChange(trialUser, { tier: 'pro', period: 'monthly' }, now);
    expect(trialQuote).toMatchObject({ allowed: true, changeType: 'new', amountDueMinor: 250000, creditMinor: 0, preserveTrial: true });
    expect(trialQuote.startsAt.getTime()).toBe(now.getTime() + 10 * DAY);
    expect(trialQuote.renewsAt.getTime()).toBe(now.getTime() + 40 * DAY);
    expect(trialQuote.reason).toMatch(/trial days stay free/i);

    // Free (expired trial): full price, starts now.
    const freeUser = { plan: 'free', planPeriod: 'monthly', planRenewsAt: null, trialUsedAt: true, trialEndsAt: new Date(now.getTime() - DAY) };
    const freeQuote = planService.quotePlanChange(freeUser, { tier: 'starter', period: 'monthly' }, now);
    expect(freeQuote).toMatchObject({ allowed: true, changeType: 'new', amountDueMinor: 100000, creditMinor: 0, preserveTrial: false });
    expect(freeQuote.renewsAt.getTime()).toBe(now.getTime() + 30 * DAY);

    // Legacy paid plan with no expiry: treated as a fresh full-price purchase (no unused-time credit).
    const legacyPro = { plan: 'pro', planPeriod: 'monthly', planRenewsAt: null, trialUsedAt: true };
    const legacyQuote = planService.quotePlanChange(legacyPro, { tier: 'business', period: 'monthly' }, now);
    expect(legacyQuote).toMatchObject({ allowed: true, changeType: 'new', amountDueMinor: 750000, creditMinor: 0 });

    // quotesForPeriod returns all three paid tiers.
    const all = planService.quotesForPeriod(starter(20), 'monthly', now);
    expect(all.period).toBe('monthly');
    expect(Object.keys(all.quotes).sort()).toEqual(['business', 'pro', 'starter']);
    expect(all.quotes.pro.amountDueMinor).toBe(183333);
  });

  it('applies frozen plan-order snapshots fairly (upgrade, extend, credit-covered, trial, new)', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const makeUser = (overrides = {}) => ({
      plan: 'starter',
      planPeriod: 'monthly',
      planRenewsAt: new Date(now.getTime() + 10 * DAY),
      save: async function save() { this.saved = true; return this; },
      ...overrides,
    });

    // Upgrade with amount due > 0: new plan starts now for a full period.
    const u1 = makeUser();
    await planService.applyPlanOrder(
      u1,
      { changeType: 'upgrade', toTier: 'pro', toPeriod: 'monthly', listPriceMinor: 250000, creditMinor: 33333, amountDueMinor: 216667, periodDays: 30 },
      now
    );
    expect(u1.plan).toBe('pro');
    expect(u1.planPeriod).toBe('monthly');
    expect(u1.planRenewsAt.getTime()).toBe(now.getTime() + 30 * DAY);
    expect(u1.saved).toBe(true);

    // Extend: adds the period on top of the existing renewal (and current renewal if later).
    const u2 = makeUser({ plan: 'pro', planRenewsAt: new Date(now.getTime() + 20 * DAY) });
    await planService.applyPlanOrder(
      u2,
      { changeType: 'extend', toTier: 'pro', toPeriod: 'monthly', listPriceMinor: 250000, creditMinor: 0, amountDueMinor: 250000, periodDays: 30, fromRenewsAt: new Date(now.getTime() + 10 * DAY) },
      now
    );
    expect(u2.planRenewsAt.getTime()).toBe(now.getTime() + 50 * DAY);

    // Credit covers the new plan fully: ₦0 today, credit converts to days on the new plan.
    const u3 = makeUser({ plan: 'starter', planPeriod: 'annual', planRenewsAt: new Date(now.getTime() + 300 * DAY) });
    await planService.applyPlanOrder(
      u3,
      { changeType: 'upgrade', toTier: 'pro', toPeriod: 'monthly', listPriceMinor: 250000, creditMinor: 821918, amountDueMinor: 0, periodDays: 30 },
      now
    );
    expect(u3.plan).toBe('pro');
    expect(u3.planRenewsAt.getTime()).toBe(now.getTime() + Math.floor((30 * DAY * 821918) / 250000));

    // New purchase during trial: paid period starts after the trial ends.
    const u4 = makeUser({ plan: 'free', planRenewsAt: null, planPeriod: 'monthly' });
    await planService.applyPlanOrder(
      u4,
      { changeType: 'new', toTier: 'pro', toPeriod: 'monthly', listPriceMinor: 250000, creditMinor: 0, amountDueMinor: 250000, periodDays: 30, preserveTrial: true, trialEndsAt: new Date(now.getTime() + 10 * DAY) },
      now
    );
    expect(u4.plan).toBe('pro');
    expect(u4.planRenewsAt.getTime()).toBe(now.getTime() + 40 * DAY);

    // New purchase after trial expired: starts now.
    const u5 = makeUser({ plan: 'free', planRenewsAt: null, planPeriod: 'monthly' });
    await planService.applyPlanOrder(
      u5,
      { changeType: 'new', toTier: 'business', toPeriod: 'annual', listPriceMinor: 7500000, creditMinor: 0, amountDueMinor: 7500000, periodDays: 365, preserveTrial: true, trialEndsAt: new Date(now.getTime() - DAY) },
      now
    );
    expect(u5.planPeriod).toBe('annual');
    expect(u5.planRenewsAt.getTime()).toBe(now.getTime() + 365 * DAY);
  });

  it('prices monthly and annual plans in whole Naira and minor units', () => {
    expect(entitlements.tierPriceNgn('starter', 'monthly')).toBe(1000);
    expect(entitlements.tierPriceNgn('starter', 'annual')).toBe(10000);
    expect(entitlements.tierPriceMinor('starter', 'annual')).toBe(1000000);
    expect(entitlements.tierPriceNgn('pro', 'monthly')).toBe(2500);
    expect(entitlements.tierPriceNgn('pro', 'annual')).toBe(25000);
    expect(entitlements.tierPriceMinor('pro', 'monthly')).toBe(250000);
    expect(entitlements.tierPriceNgn('business', 'monthly')).toBe(7500);
    expect(entitlements.tierPriceNgn('business', 'annual')).toBe(75000);
    expect(entitlements.tierPeriodDays('pro', 'annual')).toBe(365);
    expect(entitlements.allPublicTiers().map((t) => t.id)).toEqual(['free', 'starter', 'pro', 'business']);
  });
});

describe('owner payment notification emails', () => {
  const paidInvoice = {
    invoiceNumber: 'INV-0007',
    receiptNumber: 'RCT-0003',
    documentType: 'RECEIPT',
    status: 'PAID',
    grandTotalMinor: 5000000,
    amountPaidMinor: 5000000,
    balanceDueMinor: 0,
    customer: { name: 'Adeola Stores' },
    publicSlug: 'slug123',
    businessSnapshot: { businessName: 'Chinedu & Sons', currencyCode: 'NGN', email: 'owner@example.com' },
  };

  it('builds the "payment received" email with amount, method, reference and receipt link', () => {
    const content = notifications.ownerPaymentEmailContent(paidInvoice, {
      amountMinor: 5000000,
      method: 'online',
      reference: 'roip_abc123',
    });
    expect(content.subject).toContain('Payment received');
    expect(content.subject).toContain('50,000.00');
    expect(content.subject).toContain('RCT-0003');
    expect(content.text).toContain('Adeola Stores');
    expect(content.text).toContain('Online (Paystack)');
    expect(content.text).toContain('roip_abc123');
    expect(content.text).toContain('/v/slug123');
    expect(content.text).toContain('fully paid');
    expect(content.html).toContain('Chinedu &amp; Sons');
    expect(content.html).toContain('/dashboard');
  });

  it('builds the customer-claim email with the outstanding balance and dashboard link', () => {
    const partial = {
      ...paidInvoice,
      documentType: 'INVOICE',
      receiptNumber: null,
      status: 'PARTIAL',
      balanceDueMinor: 2000000,
    };
    const content = notifications.ownerClaimEmailContent(partial);
    expect(content.subject).toContain('Adeola Stores');
    expect(content.subject).toContain("says they've sent payment");
    expect(content.subject).toContain('INV-0007');
    expect(content.text).toContain('20,000.00');
    expect(content.text).toContain('/v/slug123');
    expect(content.text).toContain('/dashboard');
    expect(content.html).toContain('Chinedu &amp; Sons');
  });
});

describe('public base URL', () => {
  it('prefers APP_BASE_URL over CLIENT_URL for links and OG tags', () => {
    const prevApp = process.env.APP_BASE_URL;
    const prevClient = process.env.CLIENT_URL;
    try {
      process.env.APP_BASE_URL = 'https://receipts.online/';
      process.env.CLIENT_URL = 'http://localhost:4200';
      expect(constants.clientUrl()).toBe('https://receipts.online');
      const meta = buildInvoiceOgMeta({
        documentType: 'INVOICE',
        invoiceNumber: 'INV-0009',
        status: 'UNPAID',
        grandTotalMinor: 1000,
        balanceDueMinor: 1000,
        publicSlug: 'slug123456',
        businessSnapshot: { businessName: 'Shop', currencyCode: 'NGN' },
      });
      expect(meta.url).toBe('https://receipts.online/v/slug123456');
    } finally {
      if (prevApp === undefined) delete process.env.APP_BASE_URL;
      else process.env.APP_BASE_URL = prevApp;
      if (prevClient === undefined) delete process.env.CLIENT_URL;
      else process.env.CLIENT_URL = prevClient;
    }
  });

  it('allows PAYSTACK_CALLBACK_BASE_URL to override only Paystack return URLs for local/tunnel testing', () => {
    const prevApp = process.env.APP_BASE_URL;
    const prevCallback = process.env.PAYSTACK_CALLBACK_BASE_URL;
    try {
      process.env.APP_BASE_URL = 'https://receipts.online';
      delete process.env.PAYSTACK_CALLBACK_BASE_URL;
      expect(constants.paystackCallbackBaseUrl()).toBe('https://receipts.online');
      expect(constants.clientUrl()).toBe('https://receipts.online');
      process.env.PAYSTACK_CALLBACK_BASE_URL = 'http://localhost:4200/';
      expect(constants.paystackCallbackBaseUrl()).toBe('http://localhost:4200');
      expect(constants.clientUrl()).toBe('https://receipts.online'); // canonical links unchanged
    } finally {
      if (prevApp === undefined) delete process.env.APP_BASE_URL;
      else process.env.APP_BASE_URL = prevApp;
      if (prevCallback === undefined) delete process.env.PAYSTACK_CALLBACK_BASE_URL;
      else process.env.PAYSTACK_CALLBACK_BASE_URL = prevCallback;
    }
  });
});

describe('Paystack webhook signatures (Paystack-Signature + legacy X-Paystack-Signature)', () => {
  it('verifies the signing-secret header, rejects tampering/stale timestamps, and supports rotation', () => {
    const raw = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'ro_test_1', amount: 19500000 } }));
    const secret = 'whsec_test_secret';
    const t = 1760270400;
    const sign = (ts, sec = secret) => crypto.createHmac('sha512', sec).update(`${ts}.`).update(raw).digest('hex');
    const header = `t=${t},v1=whk_primary:${sign(t)}`;
    expect(paystack.verifyPaystackSignatureHeader(raw, header, [secret], t)).toBe('whk_primary');
    expect(paystack.verifyPaystackSignatureHeader(raw, header, [secret], t + 300)).toBe('whk_primary');
    expect(paystack.verifyPaystackSignatureHeader(raw, header, [secret], t + 301)).toBeNull(); // stale replay
    expect(paystack.verifyPaystackSignatureHeader(raw, header, ['whsec_wrong'], t)).toBeNull();
    expect(paystack.verifyPaystackSignatureHeader(raw, header, [], t)).toBeNull();
    expect(paystack.verifyPaystackSignatureHeader(raw, 't=abc,v1=whk:zz', [secret], t)).toBeNull();
    // Secret rotation: two v1 entries, the second signed with the new secret.
    const rotated = `t=${t},v1=whk_old:${sign(t, 'whsec_old')},v1=whk_new:${sign(t, 'whsec_new')}`;
    expect(paystack.verifyPaystackSignatureHeader(raw, rotated, ['whsec_new'], t)).toBe('whk_new');
    expect(paystack.verifyPaystackSignatureHeader(raw, rotated, ['whsec_old', 'whsec_new'], t)).toBe('whk_old');
    // Tampered body fails.
    expect(paystack.verifyPaystackSignatureHeader(Buffer.from(raw.toString().replace('19500000', '100')), header, [secret], t)).toBeNull();
  });

  it('verifyWebhookRequest prefers Paystack-Signature, requires PAYSTACK_WEBHOOK_SECRET for it, and falls back to legacy only when absent', () => {
    const prevWebhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET;
    const prevSecret = process.env.PAYSTACK_SECRET_KEY;
    const prevLegacy = process.env.PAYSTACKTOKEN;
    try {
      const raw = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'ro_test_2' } }));
      const t = 1760270400;
      const whsec = 'whsec_test_secret';
      const newHeader = `t=${t},v1=whk_test:${crypto.createHmac('sha512', whsec).update(`${t}.`).update(raw).digest('hex')}`;
      process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_secret';
      process.env.PAYSTACKTOKEN = '';
      process.env.PAYSTACK_WEBHOOK_SECRET = whsec;
      expect(paystack.verifyWebhookRequest(raw, { 'paystack-signature': newHeader }, t)).toBe(true);
      expect(paystack.verifyWebhookRequest(raw, { 'PaYsTaCk-SiGnAtUrE': newHeader }, t)).toBe(true);
      expect(paystack.verifyWebhookRequest(raw, { 'paystack-signature': `t=${t},v1=whk_test:${'0'.repeat(128)}` }, t)).toBe(false);
      // If the new header is present but invalid, a valid legacy header must NOT rescue it.
      const legacy = crypto.createHmac('sha512', 'sk_test_unit_secret').update(raw).digest('hex');
      expect(paystack.verifyWebhookRequest(raw, { 'paystack-signature': `t=${t},v1=whk_test:${'0'.repeat(128)}`, 'x-paystack-signature': legacy }, t)).toBe(false);
      // If no signing secret is configured, a Paystack-Signature header cannot be verified.
      delete process.env.PAYSTACK_WEBHOOK_SECRET;
      expect(paystack.verifyWebhookRequest(raw, { 'paystack-signature': newHeader }, t)).toBe(false);
      // Legacy header still works when Paystack-Signature is absent.
      expect(paystack.verifyWebhookRequest(raw, { 'x-paystack-signature': legacy }, t)).toBe(true);
      expect(paystack.verifyWebhookRequest(raw, { 'x-paystack-signature': 'bad' }, t)).toBe(false);
      expect(paystack.verifyWebhookRequest(raw, {}, t)).toBe(false);
    } finally {
      if (prevWebhookSecret === undefined) delete process.env.PAYSTACK_WEBHOOK_SECRET;
      else process.env.PAYSTACK_WEBHOOK_SECRET = prevWebhookSecret;
      if (prevSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
      else process.env.PAYSTACK_SECRET_KEY = prevSecret;
      if (prevLegacy === undefined) delete process.env.PAYSTACKTOKEN;
      else process.env.PAYSTACKTOKEN = prevLegacy;
    }
  });
});

describe('signup attribution helpers (referral / campaign ?ref=)', () => {
  const { sanitizeRef, sanitizePath, sanitizeHost, normalizeAttribution, resolveAcquisition, visitTouchKey } = acquisition;

  it('sanitizes ref codes, UTM fields, landing paths and external referrer hosts', () => {
    expect(sanitizeRef('V1StGXR8_Z')).toBe('V1StGXR8_Z'); // nanoid slug (case preserved)
    expect(sanitizeRef('instagram-bio')).toBe('instagram-bio');
    expect(sanitizeRef('-leading-dash')).toBe('-leading-dash');
    expect(sanitizeRef('  <script>alert(1)</script> ')).toBe('');
    expect(sanitizeRef('two words')).toBe('');
    expect(sanitizeRef('a'.repeat(80))).toBe('a'.repeat(64));

    expect(sanitizePath('/auth?mode=register#x')).toBe('/auth');
    expect(sanitizePath('settings/mirror')).toBe('/settings/mirror');
    expect(sanitizePath('//evil.example')).toBe('');
    expect(sanitizePath('')).toBe('');

    expect(sanitizeHost('https://www.TikTok.com/@shop')).toBe('tiktok.com');
    expect(sanitizeHost('instagram.com')).toBe('instagram.com');
    expect(sanitizeHost('not a host')).toBe('');
    expect(sanitizeHost('javascript:alert(1)')).toBe('');
  });

  it('returns null when nothing meaningful was captured and normalizes what remains', () => {
    expect(normalizeAttribution(undefined)).toBeNull();
    expect(normalizeAttribution('junk')).toBeNull();
    expect(normalizeAttribution({ landingPath: '/' })).toBeNull(); // a path alone is not attribution
    expect(normalizeAttribution({ ref: '<bad>', landingPath: '/' })).toBeNull();
    expect(normalizeAttribution({ ref: 'Ada01', utmSource: '  Instagram ', utmMedium: 'Bio', utmCampaign: 'Launch', landingPath: '/?ref=Ada01' })).toEqual({
      ref: 'Ada01',
      utmSource: 'instagram',
      utmMedium: 'bio',
      utmCampaign: 'launch',
      landingPath: '/',
      externalReferrer: '',
    });
  });

  it('resolves receipt slugs to the referring business and keeps other refs as campaign codes', async () => {
    const ownerId = '64b000000000000000000001';
    const bizId = '64b000000000000000000002';
    const match = {};

    const fakeInvoice = {
      select() {
        return this;
      },
      lean() {
        return Promise.resolve({ userId: ownerId, businessId: bizId, businessSnapshot: { businessName: 'Snapshot Name' } });
      },
    };
    const fakeBiz = {
      select() {
        return this;
      },
      lean() {
        return Promise.resolve({ businessName: 'Chinedu & Sons Building Materials' });
      },
    };
    const hitModels = {
      Invoice: {
        findOne: (query) => {
          Object.assign(match, query);
          return fakeInvoice;
        },
      },
      BusinessProfile: { findById: (id) => (expect(id).toBe(bizId), fakeBiz) },
    };

    const receipt = await resolveAcquisition({ ref: 'V1StGXR8_Z', utmSource: 'WhatsApp', landingPath: '/?ref=V1StGXR8_Z' }, hitModels);
    expect(match).toEqual({ publicSlug: 'V1StGXR8_Z', isDraft: false });
    expect(receipt).toMatchObject({
      kind: 'receipt',
      ref: 'V1StGXR8_Z',
      referrerUserId: ownerId,
      referrerBusinessId: bizId,
      referrerBusinessName: 'Chinedu & Sons Building Materials',
      referrerSlug: 'V1StGXR8_Z',
      utmSource: 'whatsapp',
      landingPath: '/',
    });
    expect(receipt.capturedAt).toBeInstanceOf(Date);

    const missModels = {
      Invoice: {
        findOne: () => ({
          select() {
            return this;
          },
          lean: () => Promise.resolve(null),
        }),
      },
    };
    const campaign = await resolveAcquisition({ ref: 'Instagram-Bio', landingPath: '/' }, missModels);
    expect(campaign).toMatchObject({
      kind: 'campaign',
      ref: 'instagram-bio',
      referrerUserId: null,
      referrerBusinessId: null,
      referrerBusinessName: '',
      referrerSlug: '',
    });

    const utmOnly = await resolveAcquisition({ utmSource: 'TikTok', utmCampaign: 'Launch', externalReferrer: 'https://www.tiktok.com/@x' }, missModels);
    expect(utmOnly).toMatchObject({
      kind: 'none',
      ref: '',
      utmSource: 'tiktok',
      utmCampaign: 'launch',
      externalReferrer: 'tiktok.com',
    });
  });

  it('builds a stable visit dedupe bucket per referrer / campaign / UTM source / external host', () => {
    const ownerId = '64b000000000000000000001';
    expect(visitTouchKey({ kind: 'receipt', ref: 'V1StGXR8_Z', referrerUserId: ownerId, utmSource: 'whatsapp' })).toBe(`refbiz:${ownerId}`);
    expect(visitTouchKey({ kind: 'campaign', ref: 'instagram-bio', utmSource: 'instagram' })).toBe('campaign:instagram-bio');
    expect(visitTouchKey({ kind: 'none', ref: '', utmSource: 'tiktok', utmMedium: 'bio', utmCampaign: 'launch' })).toBe('utm:tiktok|bio|launch');
    expect(visitTouchKey({ kind: 'none', ref: '', externalReferrer: 'tiktok.com' })).toBe('web:tiktok.com');
    expect(visitTouchKey({ kind: 'none', ref: '' })).toBe('');
    expect(visitTouchKey(null)).toBe('');
    // All buckets stay within the ReferralVisit.touchKey maxlength (220).
    expect(visitTouchKey({ kind: 'campaign', ref: 'a'.repeat(64), utmSource: 'x'.repeat(80), utmMedium: 'y'.repeat(80), utmCampaign: 'z'.repeat(80) }).length).toBeLessThanOrEqual(220);
  });
});

describe('server-side PDF helpers', () => {
  const b64url = (value) => Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

  it('signs and verifies short-lived print tokens, rejecting tampering and expiry', () => {
    const prevSecret = process.env.PRINT_TOKEN_SECRET;
    process.env.PRINT_TOKEN_SECRET = 'unit-test-print-secret';
    try {
      const token = pdf.createPrintToken({
        invoiceId: '6512abc00000000000000001',
        kind: 'public',
        signature: { displayName: 'Adeola Stores', style: 'minimal', email: 'A@B.com' },
      });
      const payload = pdf.verifyPrintToken(token);
      expect(payload).toMatchObject({ invoiceId: '6512abc00000000000000001', kind: 'public' });
      expect(payload.sig).toMatchObject({ displayName: 'Adeola Stores', style: 'minimal', email: 'a@b.com' });
      expect(payload.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));

      // Tampered body / signature → rejected.
      const [body, mac] = token.split('.');
      const flipped = `${body.slice(0, -1)}${body.slice(-1) === 'A' ? 'B' : 'A'}.${mac}`;
      expect(pdf.verifyPrintToken(flipped)).toBeNull();
      expect(pdf.verifyPrintToken(token + 'x')).toBeNull();
      expect(pdf.verifyPrintToken('')).toBeNull();
      expect(pdf.verifyPrintToken('not-a-token')).toBeNull();

      // Expired token signed with the same secret → rejected.
      const oldPayload = b64url(JSON.stringify({ invoiceId: '6512abc00000000000000001', kind: 'public', exp: Math.floor(Date.now() / 1000) - 5 }));
      const oldMac = crypto.createHmac('sha256', 'unit-test-print-secret').update(oldPayload).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
      expect(pdf.verifyPrintToken(`${oldPayload}.${oldMac}`)).toBeNull();

      // A token signed with another secret → rejected.
      process.env.PRINT_TOKEN_SECRET = 'different-secret';
      expect(pdf.verifyPrintToken(token)).toBeNull();
    } finally {
      if (prevSecret === undefined) delete process.env.PRINT_TOKEN_SECRET;
      else process.env.PRINT_TOKEN_SECRET = prevSecret;
    }
  });

  it('builds safe PDF filenames and content-aware cache keys', () => {
    const invoice = {
      _id: 'abc',
      documentType: 'RECEIPT',
      invoiceNumber: 'INV-0001',
      receiptNumber: 'RCT-0002',
      customer: { name: 'Adeola Furniture Stores' },
      status: 'PAID',
      updatedAt: new Date('2026-12-30T10:00:00Z'),
    };
    expect(pdf.pdfFileName(invoice)).toBe('RCT-0002-Adeola-Furniture-Stores.pdf');
    expect(pdf.pdfFileName({ documentType: 'INVOICE', invoiceNumber: 'INV-0007', customer: { name: '  Chinedu & Sons / <Ltd>  ' } })).toBe('INV-0007-Chinedu-Sons-Ltd.pdf');
    expect(pdf.pdfFileName({ invoiceNumber: 'INV-0009', customer: {} })).toBe('INV-0009-Customer.pdf');

    const k1 = pdf.pdfCacheKey(invoice);
    const k2 = pdf.pdfCacheKey({ ...invoice, updatedAt: new Date('2026-12-30T10:00:00Z') });
    expect(k1).toBe(k2);
    expect(pdf.pdfCacheKey({ ...invoice, status: 'UNPAID' })).not.toBe(k1);
    expect(pdf.pdfCacheKey({ ...invoice, receiptNumber: 'RCT-0003' })).not.toBe(k1);
    expect(pdf.pdfCacheKey(invoice, { signature: { displayName: 'Adeola Stores' } })).not.toBe(k1);
  });
});

describe('Auto-generated staff login emails', () => {
  it('builds short login-only emails from first name, branch and business name', () => {
    expect(
      staffEmail.buildStaffEmailBase({ fullName: 'Ada Okafor', branchName: 'Lekki Branch', businessName: 'Visual Prints Ltd' })
    ).toBe('ada.lekki@visualprints.receipts.online');
    expect(
      staffEmail.buildStaffEmailBase({
        fullName: 'Chinedu Ọkafor',
        branchName: 'Aba Road Office',
        businessName: 'Chinedu & Sons Building Materials',
      })
    ).toBe('chinedu.abaroad@chinedusons.receipts.online');
    // Missing branch → first name only; missing business → fixed staff domain
    expect(
      staffEmail.buildStaffEmailBase({ fullName: 'Ada Okafor', branchName: '', businessName: 'Visual Prints Ltd' })
    ).toBe('ada@visualprints.receipts.online');
    expect(
      staffEmail.buildStaffEmailBase({ fullName: 'Ada Okafor', branchName: 'Lekki Branch', businessName: '' })
    ).toBe('ada.lekki@staff.receipts.online');
    // Length caps keep addresses short
    expect(
      staffEmail.buildStaffEmailBase({
        fullName: 'Alexanderthegreat Okafor',
        branchName: 'Verylongbranchname office',
        businessName: 'Verylongbusinessname Enterprises Limited',
      })
    ).toBe('alexanderthe.verylongbranch@verylongbusinessname.receipts.online');
    expect(staffEmail.buildStaffEmailBase({ fullName: '!!!', branchName: '!!!', businessName: '' })).toBe(
      'staff@staff.receipts.online'
    );
    // Collision suffix goes on the local part only
    expect(staffEmail.withNumberSuffix('ada.lekki@visualprints.receipts.online', 1)).toBe(
      'ada.lekki@visualprints.receipts.online'
    );
    expect(staffEmail.withNumberSuffix('ada.lekki@visualprints.receipts.online', 2)).toBe(
      'ada.lekki2@visualprints.receipts.online'
    );
  });
});
