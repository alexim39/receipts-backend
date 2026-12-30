import { describe, it, expect } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import storage from '../utils/storage.js';
import money from '../utils/money.js';
import words from '../utils/words.js';
import phone from '../utils/phone.js';
import dates from '../utils/dates.js';
import og from '../utils/ogMeta.js';

const { computeTotals, summarizePayments, formatMoney } = money;
const { amountToWords } = words;
const { normalizePhone, toWaMeLink, smsHref, formatLocalPhone } = phone;
const { todayWAT, monthRangeWAT, isValidDateOnly, addDays, dueState } = dates;
const { buildOgTags, injectOgIntoHtml, escapeHtml, buildInvoiceOgMeta } = og;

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
    expect(out).toContain('<app-root></app-root>');
    expect(out.match(/<title>/g).length).toBe(1);
  });

  it('builds invoice OG meta from the frozen business snapshot', () => {
    const meta = buildInvoiceOgMeta({
      documentType: 'INVOICE',
      invoiceNumber: 'INV-0007',
      status: 'UNPAID',
      grandTotalMinor: 5000000,
      balanceDueMinor: 5000000,
      publicSlug: 'abcdEFGH12',
      businessSnapshot: {
        businessName: 'Chinedu & Sons',
        currencyCode: 'NGN',
        logoUrl: '/uploads/logo.webp',
      },
    });
    expect(meta.title).toBe('Invoice INV-0007 — Chinedu & Sons');
    expect(meta.description).toContain('50,000.00');
    expect(meta.image).toBe('http://localhost:4200/uploads/logo.webp');
    expect(meta.url).toBe('http://localhost:4200/v/abcdEFGH12');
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
