import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import crypto from 'crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import sharp from 'sharp';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.CLIENT_URL = 'http://localhost:4200';
// Keep the canonical base URL deterministic even though .env sets APP_BASE_URL for production.
process.env.APP_BASE_URL = '';
// Never send real SMS from tests: force the console fallback.
process.env.BULKSMS_API_TOKEN = '';
process.env.SMS_PROVIDER = 'console';
// Admin console tests: this email is auto-promoted to admin on login.
process.env.ADMIN_EMAILS = 'admin@example.com';
process.env.ADMIN_PHONES = '';
process.env.SUPPORT_WHATSAPP = '2348000000000';
process.env.PRO_PRICE_NGN = '2500';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_receipt_online';
// Keep tests self-contained: use the local /uploads fallback instead of the real Cloudinary account.
process.env.CLOUDINARY_URL = '';
// Disable real SMTP (EMAIL_* loaded from .env) so email-sharing tests exercise the console fallback.
process.env.SMTP_HOST = '';
process.env.EMAIL_HOST = '';

let app;
let mongo;
// Model constructors / helpers come from the same module graph as the app (avoids double-evaluating
// Mongoose model files in the test runner).
let User;
let BusinessProfile;
let Invoice;
let ReminderLog;
let processAutomatedReminders;
let frontendDistDir;
let pdfModule;

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

beforeAll(async () => {
  const mongoOpts = { instance: { launchTimeout: 60000 } };
  try {
    mongo = await MongoMemoryServer.create(mongoOpts);
  } catch (err) {
    // Slow/loaded machines can miss the first launch window — retry once.
    mongo = await MongoMemoryServer.create(mongoOpts);
  }
  await mongoose.connect(mongo.getUri());
  const mod = await import('../app.js');
  const createApp = mod.createApp || (mod.default && mod.default.createApp);
  app = createApp();
  User = mongoose.model('User');
  BusinessProfile = mongoose.model('BusinessProfile');
  Invoice = mongoose.model('Invoice');
  ReminderLog = mongoose.model('ReminderLog');
  processAutomatedReminders = mod.processAutomatedReminders;
  frontendDistDir = mod.frontendDistDir;
  pdfModule = mod.pdfService;
}, 240000);

afterAll(async () => {
  if (pdfModule) await pdfModule.closeBrowser().catch(() => {});
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

const api = () => request(app);
const auth = (token) => ({ Authorization: `Bearer ${token}` });

let phoneCounter = 0;
function nextPhone() {
  phoneCounter += 1;
  const suffix = String(1000000 + phoneCounter * 7919).slice(-7);
  return `0803${suffix}`;
}

async function registerAndVerify(overrides = {}) {
  const phone = overrides.phone || nextPhone();
  const fullName = overrides.fullName || 'Chinedu Okafor';
  const password = overrides.password || 'Password123!';
  const reg = await api()
    .post('/api/v1/auth/register')
    .send({ fullName, phone, password, ...(overrides.email ? { email: overrides.email } : {}) });
  expect(reg.status).toBe(201);
  expect(reg.body.requiresOtp).toBe(true);
  const code = reg.body.devOtp;
  expect(code).toMatch(/^\d{6}$/);
  const ver = await api().post('/api/v1/auth/verify-otp').send({ phone, code });
  expect(ver.status).toBe(200);
  expect(ver.body.user.phoneVerified).toBe(true);
  expect(ver.body.user.passwordHash).toBeUndefined();
  return {
    phone,
    normalizedPhone: ver.body.user.phone,
    password,
    code,
    token: ver.body.accessToken,
    refreshToken: ver.body.refreshToken,
    user: ver.body.user,
  };
}

/** Simulate the end of the sign-up 14-day Pro trial → the account resolves to Free. */
async function endTrial(u) {
  await User.updateOne(
    { phone: u.normalizedPhone || u.phone },
    {
      $set: {
        plan: 'free',
        planRenewsAt: null,
        planPeriod: 'monthly',
        trialUsedAt: true,
        trialStartedAt: new Date(Date.now() - 15 * 86400000),
        trialEndsAt: new Date(Date.now() - 60000),
      },
    }
  );
}

function businessPayload(overrides = {}) {
  return {
    businessName: 'Chinedu & Sons Building Materials',
    tagline: 'Plumbing & Electrical Fittings',
    address: '14 Market Road, Aba',
    phones: ['08031234567', '08099887766'],
    email: 'sales@example.com',
    rcNumber: 'RC-1234567',
    currencyCode: 'NGN',
    templateConfig: {
      layoutStyle: 'classic-booklet',
      primaryColor: '#008751',
      headerAlignment: 'center',
      showBorderGrid: true,
      showWatermark: true,
      bankDetails: { bankName: 'Zenith Bank', accountName: 'Chinedu & Sons', accountNumber: '1012345678' },
      footerNote: 'Thank you for your patronage!',
    },
    onboardingCompleted: true,
    ...overrides,
  };
}

function invoicePayload(overrides = {}) {
  return {
    documentType: 'INVOICE',
    customer: {
      name: 'Adeola Furniture Stores',
      phone: '08023456789',
      email: 'adeola@example.com',
      address: '22 Mosque Street, Aba',
    },
    issueDate: '2026-12-29',
    dueDate: '2027-01-05',
    items: [
      { description: 'Cement (50kg bag)', quantity: 10, unitPriceMinor: 950000 },
      { description: 'PVC Pipe 1 inch', quantity: 5, unitPriceMinor: 320000 },
    ],
    discountMinor: 50000,
    vatRate: 0,
    notes: 'Deliver Friday morning',
    ...overrides,
  };
}

async function setupBusiness(token, overrides = {}) {
  const res = await api().put('/api/v1/business').set(auth(token)).send(businessPayload(overrides));
  expect(res.status).toBe(200);
  return res.body.business;
}

async function createInvoice(token, overrides = {}) {
  return api().post('/api/v1/invoices').set(auth(token)).send(invoicePayload(overrides));
}

/* ------------------------------------------------------------------ */

describe('Auth & sessions', () => {
  it('registers with OTP verification, logs in by phone or email, and exposes safe user only', async () => {
    const u = await registerAndVerify({ fullName: 'Ngozi Traders', email: 'ngozi@example.com' });
    expect(u.normalizedPhone).toMatch(/^\+234/);

    const me = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(me.status).toBe(200);
    expect(me.body.user.phone).toBe(u.normalizedPhone);
    expect(JSON.stringify(me.body)).not.toContain('passwordHash');

    const loginLocal = await api().post('/api/v1/auth/login').send({ identifier: u.phone, password: u.password });
    expect(loginLocal.status).toBe(200);
    expect(loginLocal.body.accessToken).toBeTruthy();

    const loginEmail = await api().post('/api/v1/auth/login').send({ identifier: 'ngozi@example.com', password: u.password });
    expect(loginEmail.status).toBe(200);

    const bad = await api().post('/api/v1/auth/login').send({ identifier: u.phone, password: 'wrong-password' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('rejects wrong OTP, enforces resend cooldown, and blocks login until phone is verified', async () => {
    const phone = nextPhone();
    const reg = await api().post('/api/v1/auth/register').send({ fullName: 'Unverified User', phone, password: 'Password123!' });
    expect(reg.status).toBe(201);

    const wrong = await api().post('/api/v1/auth/verify-otp').send({ phone, code: '000000' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('OTP_INVALID');

    const resend = await api().post('/api/v1/auth/resend-otp').send({ phone, purpose: 'verify' });
    expect(resend.status).toBe(429);
    expect(resend.body.error.code).toBe('OTP_COOLDOWN');

    const login = await api().post('/api/v1/auth/login').send({ identifier: phone, password: 'Password123!' });
    expect(login.status).toBe(403);
    expect(login.body.error.code).toBe('PHONE_NOT_VERIFIED');

    const ok = await api().post('/api/v1/auth/verify-otp').send({ phone, code: reg.body.devOtp });
    expect(ok.status).toBe(200);
    expect(ok.body.user.phoneVerified).toBe(true);
  });

  it('supports OTP login and detects refresh token reuse/revocation', async () => {
    const u = await registerAndVerify();

    const otpReq = await api().post('/api/v1/auth/otp/request').send({ phone: u.phone });
    expect(otpReq.status).toBe(200);
    expect(otpReq.body.phoneHint).toContain('•');
    const otpLogin = await api().post('/api/v1/auth/otp/login').send({ phone: u.phone, code: otpReq.body.devOtp });
    expect(otpLogin.status).toBe(200);
    expect(otpLogin.body.accessToken).toBeTruthy();

    // Rotation: new pair works, old refresh token is rejected and revokes all sessions.
    const rotated = await api().post('/api/v1/auth/refresh').send({ refreshToken: otpLogin.body.refreshToken });
    expect(rotated.status).toBe(200);
    expect(rotated.body.refreshToken).not.toBe(otpLogin.body.refreshToken);

    const reuse = await api().post('/api/v1/auth/refresh').send({ refreshToken: otpLogin.body.refreshToken });
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe('SESSION_EXPIRED');

    // Because reuse revoked all sessions, even the rotated token is now dead.
    const rotatedAgain = await api().post('/api/v1/auth/refresh').send({ refreshToken: rotated.body.refreshToken });
    expect(rotatedAgain.status).toBe(401);

    // Logout revokes the presented token.
    const fresh = await registerAndVerify();
    const logout = await api().post('/api/v1/auth/logout').send({ refreshToken: fresh.refreshToken });
    expect(logout.status).toBe(200);
    const afterLogout = await api().post('/api/v1/auth/refresh').send({ refreshToken: fresh.refreshToken });
    expect(afterLogout.status).toBe(401);
  });

  it('supports forgot/reset password end-to-end and revokes sessions', async () => {
    const u = await registerAndVerify();

    const forgot = await api().post('/api/v1/auth/forgot-password').send({ identifier: u.phone });
    expect(forgot.status).toBe(200);
    const verify = await api().post('/api/v1/auth/verify-reset-otp').send({ identifier: u.phone, code: forgot.body.devOtp });
    expect(verify.status).toBe(200);
    expect(verify.body.resetToken).toBeTruthy();

    const reset = await api().post('/api/v1/auth/reset-password').send({ resetToken: verify.body.resetToken, password: 'NewPassword456!' });
    expect(reset.status).toBe(200);

    const oldLogin = await api().post('/api/v1/auth/login').send({ identifier: u.phone, password: u.password });
    expect(oldLogin.status).toBe(401);
    const newLogin = await api().post('/api/v1/auth/login').send({ identifier: u.phone, password: 'NewPassword456!' });
    expect(newLogin.status).toBe(200);

    // Old refresh token was revoked by the reset
    const refresh = await api().post('/api/v1/auth/refresh').send({ refreshToken: u.refreshToken });
    expect(refresh.status).toBe(401);

    // Reset token is single-use / invalid after use
    const reuse = await api().post('/api/v1/auth/reset-password').send({ resetToken: verify.body.resetToken, password: 'AnotherPass789!' });
    expect(reuse.status).toBe(400);
  });

  it('returns TOKEN_EXPIRED vs UNAUTHORIZED for missing/bad tokens', async () => {
    const missing = await api().get('/api/v1/auth/me');
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('UNAUTHORIZED');
    const bad = await api().get('/api/v1/auth/me').set(auth('not-a-jwt'));
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('UNAUTHORIZED');
  });
});

describe('Business profile, media & Pro gating', () => {
  it('upserts the business, normalizes phones, and exposes derived currencySymbol', async () => {
    const u = await registerAndVerify();
    const before = await api().get('/api/v1/business').set(auth(u.token));
    expect(before.status).toBe(200);
    expect(before.body.business).toBeNull();

    const business = await setupBusiness(u.token);
    expect(business.businessName).toBe('Chinedu & Sons Building Materials');
    expect(business.phones).toEqual(['+2348031234567', '+2348099887766']);
    expect(business.currencyCode).toBe('NGN');
    expect(business.currencySymbol).toBe('₦');

    const bad = await api().put('/api/v1/business').set(auth(u.token)).send(businessPayload({ phones: ['12345'] }));
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    expect(Object.keys(bad.body.error.fields).some((key) => key.startsWith('phones'))).toBe(true);
  });

  it('unlocks custom logo & stamp immediately during the sign-up Pro trial, then blocks changes on Free', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);

    // New account: the 14-day Pro trial starts at sign-up, so custom branding works right away
    // (no need to finalize an invoice or upgrade first).
    const meTrial = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(meTrial.body.user.plan).toBe('free');
    expect(meTrial.body.user.entitlements.isTrial).toBe(true);
    expect(meTrial.body.user.entitlements.effectivePlan).toBe('pro');
    expect(meTrial.body.user.entitlements.features.customBranding).toBe(true);

    const logoTrial = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'logo', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(logoTrial.status).toBe(201);
    expect(logoTrial.body.url).toMatch(/^\/uploads\/[a-f0-9-]+\.webp$/);
    const img = await api().get(logoTrial.body.url);
    expect(img.status).toBe(200);

    const stampTrial = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'stamp', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(stampTrial.status).toBe(201);
    expect(stampTrial.body.url).toMatch(/^\/uploads\/[a-f0-9-]+\.webp$/);

    // Bad image types are rejected even on Pro/trial
    const svg = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'logo', dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' });
    expect(svg.status).toBe(422);

    // Profile saves both URLs for a Pro/trial user (and can choose to let the uploaded image replace the typed script)
    const saved = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(
        businessPayload({
          logoUrl: logoTrial.body.url,
          stampOrSignatureUrl: stampTrial.body.url,
          signatureConfig: { imagePlacement: 'instead' },
        })
      );
    expect(saved.status).toBe(200);
    expect(saved.body.business.logoUrl).toBe(logoTrial.body.url);
    expect(saved.body.business.stampOrSignatureUrl).toBe(stampTrial.body.url);
    expect(saved.body.business.signatureConfig.imagePlacement).toBe('instead');
    expect(saved.body.business.signatureConfig.enabled).toBe(true);

    // Finalized trial invoice freezes BOTH the custom logo and stamp in its snapshot
    const inv = await createInvoice(u.token, { items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    expect(inv.status).toBe(201);
    expect(inv.body.invoice.businessSnapshot.logoUrl).toBe(logoTrial.body.url);
    expect(inv.body.invoice.businessSnapshot.stampOrSignatureUrl).toBe(stampTrial.body.url);
    expect(inv.body.invoice.businessSnapshot.signature.enabled).toBe(true);
    expect(inv.body.invoice.businessSnapshot.signature.imagePlacement).toBe('instead');

    // Public view exposes both so the branded receipt shows the logo + stamp to the customer
    const pub = await api().get(`/api/v1/public/invoices/${inv.body.invoice.publicSlug}`);
    expect(pub.status).toBe(200);
    expect(pub.body.business.logoUrl).toBe(logoTrial.body.url);
    expect(pub.body.business.stampOrSignatureUrl).toBe(stampTrial.body.url);

    // Trial ends → default Free plan: existing uploads are preserved, but no new logo/stamp changes.
    await endTrial(u);
    const after = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(after.body.user.entitlements.isTrial).toBe(false);
    expect(after.body.user.entitlements.effectivePlan).toBe('free');
    expect(after.body.user.entitlements.features.customBranding).toBe(false);

    const logoFree = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'logo', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(logoFree.status).toBe(403);
    expect(logoFree.body.error.code).toBe('PRO_FEATURE');
    expect(logoFree.body.error.meta.feature).toBe('logo');

    const stampFree = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'stamp', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(stampFree.status).toBe(403);
    expect(stampFree.body.error.code).toBe('PRO_FEATURE');
    expect(stampFree.body.error.meta.feature).toBe('stamp');

    // …nor set directly through the profile update
    const putLogoFree = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ logoUrl: '/uploads/not-allowed.webp' }));
    expect(putLogoFree.status).toBe(403);
    expect(putLogoFree.body.error.code).toBe('PRO_FEATURE');
    expect(putLogoFree.body.error.fields).toBeUndefined();
  });
});

describe('Invoice lifecycle', () => {
  it('computes totals server-side, freezes a business snapshot, and isolates owners', async () => {
    const u = await registerAndVerify();
    const other = await registerAndVerify();
    await setupBusiness(u.token);

    const res = await createInvoice(u.token, { discountMinor: 50000, vatRate: 7.5 });
    expect(res.status).toBe(201);
    const inv = res.body.invoice;
    expect(inv.invoiceNumber).toBe('INV-0001');
    expect(inv.subTotalMinor).toBe(11100000);
    // (11,100,000 - 50,000) = 11,050,000; 7.5% = 828,750
    expect(inv.vatAmountMinor).toBe(828750);
    expect(inv.grandTotalMinor).toBe(11050000 + 828750);
    expect(inv.status).toBe('UNPAID');
    expect(inv.publicSlug).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(inv.businessSnapshot.businessName).toBe('Chinedu & Sons Building Materials');
    expect(inv.customer.phone).toBe('+2348023456789');

    // Editing the profile afterwards does not change the issued invoice snapshot
    await setupBusiness(u.token, { businessName: 'New Name Ltd', currencyCode: 'USD' });
    const fetched = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(fetched.status).toBe(200);
    expect(fetched.body.invoice.businessSnapshot.businessName).toBe('Chinedu & Sons Building Materials');
    expect(fetched.body.invoice.currencySymbol).toBe('₦');

    // Another user cannot read, edit, pay or delete it
    const otherGet = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(other.token));
    expect(otherGet.status).toBe(404);
    const otherPay = await api().post(`/api/v1/invoices/${inv.id}/payments`).set(auth(other.token)).send({ full: true });
    expect(otherPay.status).toBe(404);
    const otherDel = await api().delete(`/api/v1/invoices/${inv.id}`).set(auth(other.token));
    expect(otherDel.status).toBe(404);
  });

  it('rejects invalid payloads with plain validation fields', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);

    const noItems = await createInvoice(u.token, { items: [] });
    expect(noItems.status).toBe(422);
    expect(noItems.body.error.code).toBe('VALIDATION_ERROR');
    expect(noItems.body.error.fields.items).toBeTruthy();

    const badPrice = await createInvoice(u.token, { items: [{ description: 'X', quantity: 1, unitPriceMinor: 10.5 }] });
    expect(badPrice.status).toBe(422);

    const noCustomer = await createInvoice(u.token, { customer: { name: '' } });
    expect(noCustomer.status).toBe(422);
    expect(noCustomer.body.error.fields['customer.name']).toBeTruthy();

    const badDate = await createInvoice(u.token, { dueDate: '2026-02-30' });
    expect(badDate.status).toBe(422);
  });

  it('creates receipts directly, assigns numbers atomically, and supports drafts + idempotent finalize', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);

    // Direct receipt
    const receipt = await createInvoice(u.token, { documentType: 'RECEIPT', discountMinor: 0, items: [{ description: 'Service fee', quantity: 1, unitPriceMinor: 500000 }] });
    expect(receipt.status).toBe(201);
    expect(receipt.body.invoice.invoiceNumber).toBe('RCT-0001');
    expect(receipt.body.invoice.receiptNumber).toBe('RCT-0001');
    expect(receipt.body.invoice.documentType).toBe('RECEIPT');
    expect(receipt.body.invoice.status).toBe('PAID');
    expect(receipt.body.invoice.balanceDueMinor).toBe(0);

    // Draft autosave does not consume a number or count toward lists
    const draftKey = crypto.randomUUID();
    const draft = await api().post('/api/v1/invoices/drafts').set(auth(u.token)).send({ draftKey, data: { customer: { name: 'Draft Customer' } } });
    expect(draft.status).toBe(200);
    const gotDraft = await api().get(`/api/v1/invoices/drafts/${draftKey}`).set(auth(u.token));
    expect(gotDraft.status).toBe(200);
    expect(gotDraft.body.data.customer.name).toBe('Draft Customer');

    const listBefore = await api().get('/api/v1/invoices').set(auth(u.token));
    expect(listBefore.body.total).toBe(1);
    expect(listBefore.body.items[0].invoiceNumber).toBe('RCT-0001');

    // Finalize the draft with a clientRequestId
    const clientRequestId = crypto.randomUUID();
    const finalizeBody = { ...invoicePayload(), draftKey, clientRequestId, saveCustomer: true, saveItems: true };
    const finalized = await api().post('/api/v1/invoices').set(auth(u.token)).send(finalizeBody);
    expect(finalized.status).toBe(201);
    expect(finalized.body.invoice.invoiceNumber).toBe('INV-0001');
    expect(finalized.body.invoice.isDraft).toBe(false);

    // Replaying the same finalize request returns the same invoice (200) and does not consume another number
    const replay = await api().post('/api/v1/invoices').set(auth(u.token)).send(finalizeBody);
    expect(replay.status).toBe(200);
    expect(replay.body.invoice.id).toBe(finalized.body.invoice.id);
    expect(replay.body.invoice.invoiceNumber).toBe('INV-0001');

    const replayByDraftKey = await api().post('/api/v1/invoices').set(auth(u.token)).send({ ...invoicePayload(), draftKey });
    expect(replayByDraftKey.status).toBe(200);
    expect(replayByDraftKey.body.invoice.id).toBe(finalized.body.invoice.id);

    const listAfter = await api().get('/api/v1/invoices').set(auth(u.token));
    expect(listAfter.body.total).toBe(2);
    // List rows carry frozen preview metadata for dashboard grid thumbnails (no items/snapshot payload).
    const previewRow = listAfter.body.items.find((x) => x.id === finalized.body.invoice.id);
    expect(previewRow.preview).toMatchObject({
      businessName: 'Chinedu & Sons Building Materials',
      layoutStyle: 'classic-booklet',
      primaryColor: '#008751',
      headerAlignment: 'center',
      showWatermark: true,
      showBorderGrid: true,
      logoUrl: null,
    });
    expect(previewRow.items).toBeUndefined();
    expect(previewRow.businessSnapshot).toBeUndefined();

    // Saved customer & saved items were remembered on the business profile
    const business = await api().get('/api/v1/business').set(auth(u.token));
    expect(business.body.business.savedCustomers.some((c) => c.name === 'Adeola Furniture Stores')).toBe(true);
    expect(business.body.business.savedItems.some((s) => s.description === 'Cement (50kg bag)' && s.defaultUnitPriceMinor === 950000)).toBe(true);

    // Draft was removed from the draft pool (now finalized)
    const draftGone = await api().get(`/api/v1/invoices/drafts/${draftKey}`).set(auth(u.token));
    expect(draftGone.status).toBe(404);
  });
});

describe('Payments, reversals & receipts', () => {
  it('records partial/full payments, converts to receipt, blocks overpayment, and reverses', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const created = await createInvoice(u.token, { discountMinor: 0, vatRate: 0, items: [{ description: 'Cement', quantity: 2, unitPriceMinor: 500000 }] });
    const inv = created.body.invoice; // total 1,000,000
    expect(inv.grandTotalMinor).toBe(1000000);

    const over = await api().post(`/api/v1/invoices/${inv.id}/payments`).set(auth(u.token)).send({ amountMinor: 1000001, method: 'cash' });
    expect(over.status).toBe(422);
    expect(over.body.error.fields.amountMinor).toBeTruthy();

    const zero = await api().post(`/api/v1/invoices/${inv.id}/payments`).set(auth(u.token)).send({ amountMinor: 0, method: 'cash' });
    expect(zero.status).toBe(422);

    const partial = await api()
      .post(`/api/v1/invoices/${inv.id}/payments`)
      .set(auth(u.token))
      .send({ amountMinor: 400000, method: 'transfer', reference: 'TRX-1', clientRequestId: 'pay-1' });
    expect(partial.status).toBe(201);
    expect(partial.body.invoice.status).toBe('PARTIAL');
    expect(partial.body.invoice.balanceDueMinor).toBe(600000);
    expect(partial.body.invoice.documentType).toBe('INVOICE');

    // idempotent replay by clientRequestId
    const partialReplay = await api()
      .post(`/api/v1/invoices/${inv.id}/payments`)
      .set(auth(u.token))
      .send({ amountMinor: 400000, method: 'transfer', clientRequestId: 'pay-1' });
    expect(partialReplay.status).toBe(200);
    expect(partialReplay.body.invoice.balanceDueMinor).toBe(600000);

    const full = await api().post(`/api/v1/invoices/${inv.id}/payments`).set(auth(u.token)).send({ full: true, method: 'cash' });
    expect(full.status).toBe(201);
    expect(full.body.invoice.status).toBe('PAID');
    expect(full.body.invoice.balanceDueMinor).toBe(0);
    expect(full.body.invoice.documentType).toBe('RECEIPT');
    expect(full.body.invoice.receiptNumber).toBe('RCT-0001');
    expect(full.body.invoice.invoiceNumber).toBe('INV-0001'); // kept so shared links stay consistent

    const alreadyPaid = await api().post(`/api/v1/invoices/${inv.id}/payments`).set(auth(u.token)).send({ full: true });
    expect(alreadyPaid.status).toBe(409);
    expect(alreadyPaid.body.error.code).toBe('INVOICE_ALREADY_PAID');

    // Reverse the last payment -> receipt reverts to an unpaid invoice
    const payments = full.body.invoice.payments;
    const lastPayment = payments[payments.length - 1];
    const reversed = await api().post(`/api/v1/invoices/${inv.id}/payments/${lastPayment._id}/reverse`).set(auth(u.token));
    expect(reversed.status).toBe(200);
    expect(reversed.body.invoice.status).toBe('PARTIAL');
    expect(reversed.body.invoice.documentType).toBe('INVOICE');
    expect(reversed.body.invoice.receiptNumber).toBeNull();
    expect(reversed.body.invoice.balanceDueMinor).toBe(600000);

    const reverseAgain = await api().post(`/api/v1/invoices/${inv.id}/payments/${lastPayment._id}/reverse`).set(auth(u.token));
    expect(reverseAgain.status).toBe(409);
    expect(reverseAgain.body.error.code).toBe('ALREADY_REVERSED');

    // Editing total below the amount already paid is rejected
    const lowEdit = await api()
      .put(`/api/v1/invoices/${inv.id}`)
      .set(auth(u.token))
      .send(invoicePayload({ customer: { name: 'Adeola Furniture Stores' }, discountMinor: 0, vatRate: 0, items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }] }));
    expect(lowEdit.status).toBe(422);
    expect(lowEdit.body.error.fields.items).toBeTruthy();
  });
});

describe('Public view, claim-payment & link lifecycle', () => {
  it('returns a strict allowlisted public projection (no private fields)', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token, {
      savedCustomers: [{ name: 'Private Saved Customer', phone: '+2348099999999', email: 'private@example.com', address: 'Secret Street' }],
    });
    const created = await createInvoice(u.token, { saveCustomer: true, saveItems: true });
    const inv = created.body.invoice;

    const pub = await api().get(`/api/v1/public/invoices/${inv.publicSlug}`);
    expect(pub.status).toBe(200);
    const raw = JSON.stringify(pub.body);
    expect(raw).not.toContain('adeola@example.com'); // customer email hidden
    expect(raw).not.toContain('+2348023456789'); // customer phone hidden
    expect(raw).not.toContain('Private Saved Customer'); // saved customers never leak
    expect(raw).not.toContain('savedCustomers');
    expect(raw).not.toContain('savedItems');
    expect(raw).not.toContain('payments');
    expect(raw).not.toContain('userId');
    expect(raw).not.toContain('businessId');
    expect(raw).not.toContain('lastReminderSentAt');

    expect(pub.body.invoice.invoiceNumber).toBe('INV-0001');
    expect(pub.body.invoice.customer).toEqual({ name: 'Adeola Furniture Stores', address: '22 Mosque Street, Aba' });
    expect(pub.body.invoice.items.length).toBe(2);
    expect(pub.body.invoice.currencySymbol).toBe('₦');
    expect(pub.body.business.businessName).toBe('Chinedu & Sons Building Materials');
    expect(pub.body.business.templateConfig.bankDetails.accountNumber).toBe('1012345678');
    expect(pub.body.invoice.paymentClaimed).toBe(false);
  });

  it('handles claim-payment, revoke/regenerate, soft delete/restore and 404/410 responses', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const created = await createInvoice(u.token);
    const inv = created.body.invoice;

    const unknown = await api().get('/api/v1/public/invoices/doesnotexist');
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('NOT_FOUND');

    const claim = await api().post(`/api/v1/public/invoices/${inv.publicSlug}/claim-payment`);
    expect(claim.status).toBe(200);
    expect(claim.body.claimed).toBe(true);
    const pubClaimed = await api().get(`/api/v1/public/invoices/${inv.publicSlug}`);
    expect(pubClaimed.body.invoice.paymentClaimed).toBe(true);

    const list = await api().get('/api/v1/invoices').set(auth(u.token));
    expect(list.body.items[0].paymentClaimed).toBe(true);

    // Pay fully -> public shows PAID; claiming again is rejected
    await api().post(`/api/v1/invoices/${inv.id}/payments`).set(auth(u.token)).send({ full: true, method: 'cash' });
    const claimPaid = await api().post(`/api/v1/public/invoices/${inv.publicSlug}/claim-payment`);
    expect(claimPaid.status).toBe(409);
    expect(claimPaid.body.error.code).toBe('INVOICE_ALREADY_PAID');
    const pubPaid = await api().get(`/api/v1/public/invoices/${inv.publicSlug}`);
    expect(pubPaid.body.invoice.status).toBe('PAID');
    expect(pubPaid.body.invoice.documentType).toBe('RECEIPT');

    // Revoke link -> 410
    const revoke = await api().post(`/api/v1/invoices/${inv.id}/revoke-link`).set(auth(u.token));
    expect(revoke.status).toBe(200);
    expect(revoke.body.invoice.shareRevoked).toBe(true);
    const gone = await api().get(`/api/v1/public/invoices/${inv.publicSlug}`);
    expect(gone.status).toBe(410);
    expect(gone.body.error.code).toBe('LINK_UNAVAILABLE');

    // Regenerate -> new slug works, old slug 404
    const regen = await api().post(`/api/v1/invoices/${inv.id}/regenerate-link`).set(auth(u.token));
    expect(regen.status).toBe(200);
    const newSlug = regen.body.invoice.publicSlug;
    expect(newSlug).not.toBe(inv.publicSlug);
    expect((await api().get(`/api/v1/public/invoices/${newSlug}`)).status).toBe(200);
    expect((await api().get(`/api/v1/public/invoices/${inv.publicSlug}`)).status).toBe(404);

    // Soft delete -> gone; restore -> back
    const del = await api().delete(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(del.status).toBe(200);
    expect((await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token))).status).toBe(404);
    expect((await api().get(`/api/v1/public/invoices/${newSlug}`)).status).toBe(410);
    const restore = await api().post(`/api/v1/invoices/${inv.id}/restore`).set(auth(u.token));
    expect(restore.status).toBe(200);
    expect((await api().get(`/api/v1/public/invoices/${newSlug}`)).status).toBe(200);

    // Mark reminded
    const remind = await api().post(`/api/v1/invoices/${inv.id}/mark-reminded`).set(auth(u.token));
    expect(remind.status).toBe(200);
    expect(remind.body.invoice.lastReminderSentAt).toBeTruthy();
  });
});

describe('Plans, quota & upgrade', () => {
  it('enforces 10 finalized invoices per WAT month, allows Pro upgrade, and does not charge drafts', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    // This account's one-time sign-up Pro trial has ended — the Free quota applies.
    await endTrial(u);

    const pricing = await api().get('/api/v1/public/pricing');
    expect(pricing.status).toBe(200);
    expect(pricing.body.free.limit).toBe(10);
    expect(pricing.body.pro.priceNgn).toBe(2500);
    // Locked pricing copy: Free shares by WhatsApp, email or link (no SMS); Pro starts with "All free tier features" and includes SMS.
    expect(pricing.body.free.features.some((f) => /share by whatsapp, email or link/i.test(f))).toBe(true);
    expect(pricing.body.free.features.some((f) => /sms/i.test(f))).toBe(false);
    expect(pricing.body.pro.features[0]).toBe('All free tier features');
    expect(pricing.body.pro.features.some((f) => /sms/i.test(f))).toBe(true);

    let firstClientRequestId = null;
    for (let i = 1; i <= 10; i++) {
      const payload = { ...invoicePayload(), clientRequestId: `quota-${i}` };
      if (i === 1) firstClientRequestId = `quota-${i}`;
      const res = await api().post('/api/v1/invoices').set(auth(u.token)).send(payload);
      expect(res.status).toBe(201);
    }

    const eleventh = await createInvoice(u.token);
    expect(eleventh.status).toBe(402);
    expect(eleventh.body.error.code).toBe('PLAN_LIMIT_REACHED');
    expect(eleventh.body.error.meta.limit).toBe(10);
    expect(eleventh.body.error.meta.used).toBe(10);
    expect(eleventh.body.error.meta.resetsAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Replaying an earlier request still succeeds (idempotent) without consuming quota
    const replay = await api().post('/api/v1/invoices').set(auth(u.token)).send({ ...invoicePayload(), clientRequestId: firstClientRequestId });
    expect(replay.status).toBe(200);

    // Draft autosave is still allowed at the limit
    const draft = await api().post('/api/v1/invoices/drafts').set(auth(u.token)).send({ draftKey: crypto.randomUUID(), data: { note: 'draft at limit' } });
    expect(draft.status).toBe(200);

    // Stats reflect the month & quota
    const stats = await api().get('/api/v1/invoices/stats').set(auth(u.token));
    expect(stats.status).toBe(200);
    expect(stats.body.quota.used).toBe(10);
    expect(stats.body.quota.limit).toBe(10);
    expect(stats.body.totalIssued).toBe(10);

    // Existing invoices stay accessible while over the limit
    const list = await api().get('/api/v1/invoices').set(auth(u.token));
    expect(list.body.total).toBe(10);

    // Dev upgrade -> Pro -> unlimited
    const upgrade = await api().post('/api/v1/payments/dev-upgrade').set(auth(u.token));
    expect(upgrade.status).toBe(200);
    expect(upgrade.body.user.plan).toBe('pro');
    expect(upgrade.body.user.planRenewsAt).toBeTruthy();

    const twelfth = await createInvoice(u.token);
    expect(twelfth.status).toBe(201);
    expect(twelfth.body.invoice.invoiceNumber).toBe('INV-0011');
  });

  it('verifies and processes Paystack webhooks with dedupe', async () => {
    const u = await registerAndVerify();
    const raw = JSON.stringify({
      event: 'charge.success',
      data: { id: 987654, amount: 250000, metadata: { userId: u.user.id, purpose: 'receipts-online-pro' } },
    });

    const badSig = await api().post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('x-paystack-signature', 'bad').send(raw);
    expect(badSig.status).toBe(401);

    const sig = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
    const first = await api().post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('x-paystack-signature', sig).send(raw);
    expect(first.status).toBe(200);

    const me = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(me.body.user.plan).toBe('pro');
    const renewsAt = new Date(me.body.user.planRenewsAt).getTime();

    // Duplicate webhook event must not extend the plan twice
    const second = await api().post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('x-paystack-signature', sig).send(raw);
    expect(second.status).toBe(200);
    const me2 = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(new Date(me2.body.user.planRenewsAt).getTime()).toBe(renewsAt);
  });

  it('verifies the current Paystack-Signature header (whsec signing secret) and rejects tampered/expired signatures', async () => {
    const prev = process.env.PAYSTACK_WEBHOOK_SECRET;
    process.env.PAYSTACK_WEBHOOK_SECRET = 'whsec_test_endpoint';
    try {
      const raw = JSON.stringify({ event: 'ping', data: { id: 555001, ok: true } });
      const t = Math.floor(Date.now() / 1000);
      const hex = crypto.createHmac('sha512', 'whsec_test_endpoint').update(`${t}.${raw}`).digest('hex');
      const signed = await api()
        .post('/api/v1/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('paystack-signature', `t=${t},v1=whk_test_endpoint:${hex}`)
        .send(raw);
      expect(signed.status).toBe(200);
      expect(signed.body.received).toBe(true);

      // Valid legacy header must not rescue a request whose Paystack-Signature header is invalid.
      const legacy = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
      const tampered = await api()
        .post('/api/v1/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('paystack-signature', `t=${t},v1=whk_test_endpoint:${'0'.repeat(128)}`)
        .set('x-paystack-signature', legacy)
        .send(raw);
      expect(tampered.status).toBe(401);

      // Stale timestamp (older than 300s) is rejected as a replay.
      const oldT = t - 600;
      const oldHex = crypto.createHmac('sha512', 'whsec_test_endpoint').update(`${oldT}.${raw}`).digest('hex');
      const stale = await api()
        .post('/api/v1/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('paystack-signature', `t=${oldT},v1=whk_test_endpoint:${oldHex}`)
        .send(raw);
      expect(stale.status).toBe(401);
    } finally {
      if (prev === undefined) delete process.env.PAYSTACK_WEBHOOK_SECRET;
      else process.env.PAYSTACK_WEBHOOK_SECRET = prev;
    }
  });
});

describe('Buyer wallet (My receipts) — receipts from every seller in one place', () => {
  it('auto-links receipts from multiple sellers by verified phone & email, supports explicit saves, and keeps access private', async () => {
    const stamp = Date.now();
    const buyerPhone = nextPhone();
    const buyerEmail = `alex.buyer.${stamp}@example.com`;
    const alex = await registerAndVerify({ fullName: 'Alex Buyer', phone: buyerPhone, email: buyerEmail });
    expect(alex.user.emailVerified).toBe(false);
    expect(alex.user.phoneVerified).toBe(true);

    // Two unrelated sellers on Receipts.online
    const chine = await registerAndVerify({ fullName: 'Chine Seller' });
    await setupBusiness(chine.token, { businessName: 'Chine Fashion' });
    const frank = await registerAndVerify({ fullName: 'Frank Seller' });
    await setupBusiness(frank.token, { businessName: 'Frank Electronics' });

    // Chine sells to Alex (local phone format normalized to E.164 on the invoice) and marks it PAID → receipt.
    const chineInv = await createInvoice(chine.token, {
      customer: { name: 'Alex Buyer', phone: buyerPhone, email: '', address: '' },
      items: [{ description: 'Ankara fabric', quantity: 1, unitPriceMinor: 500000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(chineInv.status).toBe(201);
    const chineId = chineInv.body.invoice.id;
    const chineSlug = chineInv.body.invoice.publicSlug;
    expect(chineInv.body.invoice.customer.phone).toBe(alex.normalizedPhone); // normalized E.164
    const paid = await api().post(`/api/v1/invoices/${chineId}/payments`).set(auth(chine.token)).send({ full: true, method: 'cash' });
    expect(paid.status).toBe(201);
    expect(paid.body.invoice.status).toBe('PAID');

    // Frank sells to Alex's email only (no phone recorded).
    const frankEmailInv = await createInvoice(frank.token, {
      customer: { name: 'Alex Buyer', phone: '', email: buyerEmail, address: '' },
      items: [{ description: 'Bluetooth speaker', quantity: 1, unitPriceMinor: 300000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(frankEmailInv.status).toBe(201);
    const frankEmailId = frankEmailInv.body.invoice.id;

    // Another Frank invoice with different contact details — only appears when Alex explicitly saves it from the link.
    const savedInv = await createInvoice(frank.token, {
      customer: { name: 'A. Buyer', phone: '08035550123', email: 'someone.else@example.com', address: '' },
      items: [{ description: 'Phone charger', quantity: 1, unitPriceMinor: 150000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(savedInv.status).toBe(201);
    const savedSlug = savedInv.body.invoice.publicSlug;

    // A receipt for a different customer by Chine must never appear in Alex's wallet.
    await createInvoice(chine.token, {
      customer: { name: 'Other Person', phone: '08090001111', email: 'other.person@example.com', address: '' },
      items: [{ description: 'Shoes', quantity: 1, unitPriceMinor: 400000 }],
      discountMinor: 0,
      vatRate: 0,
    });

    // Before verifying email: phone-matched receipt only; the email-only one is pending verification.
    const before = await api().get('/api/v1/buyer/summary').set(auth(alex.token));
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ totalReceipts: 1, paidReceipts: 1, sellersCount: 1, pendingEmailReceipts: 1 });
    expect(before.body.identity).toMatchObject({ phone: alex.normalizedPhone, phoneVerified: true, email: buyerEmail, emailVerified: false });
    expect(before.body.totalsByCurrency).toEqual([{ currencyCode: 'NGN', currencySymbol: '₦', totalPaidMinor: 500000, count: 1 }]);

    const saveRes = await api().post('/api/v1/buyer/save').set(auth(alex.token)).send({ slug: savedSlug });
    expect(saveRes.status).toBe(200);
    expect(saveRes.body).toMatchObject({ saved: true, own: false, autoIncluded: false, invoiceId: savedInv.body.invoice.id });

    const lookupSaved = await api().get('/api/v1/buyer/lookup').query({ slug: savedSlug }).set(auth(alex.token));
    expect(lookupSaved.body).toMatchObject({ exists: true, ownInvoice: false, inWallet: true, savedManually: true, autoMatched: false });
    const lookupAuto = await api().get('/api/v1/buyer/lookup').query({ slug: chineSlug }).set(auth(alex.token));
    expect(lookupAuto.body).toMatchObject({ exists: true, ownInvoice: false, inWallet: true, autoMatched: true, savedManually: false });

    const listBefore = await api().get('/api/v1/buyer/receipts').set(auth(alex.token));
    expect(listBefore.status).toBe(200);
    expect(listBefore.body.total).toBe(2);
    const chineCard = listBefore.body.items.find((i) => i.id === chineId);
    expect(chineCard).toMatchObject({ documentType: 'RECEIPT', status: 'PAID', businessName: 'Chine Fashion', source: 'phone', autoMatched: true, savedManually: false, linkActive: true });
    // Frozen seller branding/layout metadata powers the My receipts grid thumbnails.
    expect(chineCard.preview).toMatchObject({ businessName: 'Chine Fashion', layoutStyle: 'classic-booklet', headerAlignment: 'center', showWatermark: true, showBorderGrid: true });
    expect(chineCard.dueState).toBeNull();
    const savedCard = listBefore.body.items.find((i) => i.id === savedInv.body.invoice.id);
    expect(savedCard).toMatchObject({ businessName: 'Frank Electronics', source: 'saved', savedManually: true, autoMatched: false });
    // Email-only receipt is not visible before verification.
    expect(listBefore.body.items.some((i) => i.id === frankEmailId)).toBe(false);

    // Email verification OTP flow
    const req = await api().post('/api/v1/users/me/email/verify/request').set(auth(alex.token));
    expect(req.status).toBe(200);
    expect(req.body.sent).toBe(true);
    expect(req.body.devOtp).toMatch(/^\d{6}$/);
    const wrongCode = req.body.devOtp === '000000' ? '111111' : '000000';
    const badVerify = await api().post('/api/v1/users/me/email/verify').set(auth(alex.token)).send({ code: wrongCode });
    expect(badVerify.status).toBe(400);
    const verified = await api().post('/api/v1/users/me/email/verify').set(auth(alex.token)).send({ code: req.body.devOtp });
    expect(verified.status).toBe(200);
    expect(verified.body.user.emailVerified).toBe(true);
    const me = await api().get('/api/v1/auth/me').set(auth(alex.token));
    expect(me.body.user.emailVerified).toBe(true);

    // After verification the email-only receipt appears automatically.
    const after = await api().get('/api/v1/buyer/summary').set(auth(alex.token));
    expect(after.body).toMatchObject({ totalReceipts: 3, paidReceipts: 1, sellersCount: 2, pendingEmailReceipts: 0 });
    const listAfter = await api().get('/api/v1/buyer/receipts').set(auth(alex.token));
    expect(listAfter.body.total).toBe(3);
    const frankCard = listAfter.body.items.find((i) => i.id === frankEmailId);
    expect(frankCard).toMatchObject({ businessName: 'Frank Electronics', source: 'email', autoMatched: true, status: 'UNPAID' });

    // Filters, search and pagination
    const paidOnly = await api().get('/api/v1/buyer/receipts').query({ status: 'PAID' }).set(auth(alex.token));
    expect(paidOnly.body.items.map((i) => i.id)).toEqual([chineId]);
    const searchFrank = await api().get('/api/v1/buyer/receipts').query({ q: 'Frank' }).set(auth(alex.token));
    expect(searchFrank.body.total).toBe(2);
    const page2 = await api().get('/api/v1/buyer/receipts').query({ limit: 2, page: 2 }).set(auth(alex.token));
    expect(page2.body.items.length).toBe(1);
    expect(page2.body.total).toBe(3);

    // Full buyer-safe detail (no contact details or seller-private fields leaked)
    const detail = await api().get(`/api/v1/buyer/receipts/${frankEmailId}`).set(auth(alex.token));
    expect(detail.status).toBe(200);
    expect(detail.body.business.businessName).toBe('Frank Electronics');
    expect(detail.body.invoice.items[0].description).toBe('Bluetooth speaker');
    expect(detail.body.receipt).toMatchObject({ id: frankEmailId, autoMatched: true, savedManually: false, source: 'email', linkActive: true });
    expect(JSON.stringify(detail.body)).not.toContain(buyerEmail);
    expect(JSON.stringify(detail.body)).not.toContain(alex.normalizedPhone);

    // Access control: a different account sees none of Alex's receipts and cannot open/save/remove them.
    const stranger = await registerAndVerify({ fullName: 'Stranger Buyer' });
    const strangerSummary = await api().get('/api/v1/buyer/summary').set(auth(stranger.token));
    expect(strangerSummary.body.totalReceipts).toBe(0);
    expect((await api().get(`/api/v1/buyer/receipts/${chineId}`).set(auth(stranger.token))).status).toBe(404);
    expect((await api().delete(`/api/v1/buyer/saved/${savedInv.body.invoice.id}`).set(auth(stranger.token))).status).toBe(404);
    expect((await api().get('/api/v1/buyer/receipts')).status).toBe(401); // requires login

    // Explicit saves can be removed; auto-matched receipts stay in the wallet.
    const unsave = await api().delete(`/api/v1/buyer/saved/${savedInv.body.invoice.id}`).set(auth(alex.token));
    expect(unsave.status).toBe(200);
    expect(unsave.body).toMatchObject({ removed: true, autoMatched: false });
    expect((await api().get(`/api/v1/buyer/receipts/${savedInv.body.invoice.id}`).set(auth(alex.token))).status).toBe(404);
    const unsaveAuto = await api().delete(`/api/v1/buyer/saved/${chineId}`).set(auth(alex.token));
    expect(unsaveAuto.body).toMatchObject({ removed: true, autoMatched: true });
    expect((await api().get('/api/v1/buyer/receipts').set(auth(alex.token))).body.total).toBe(2);

    // The same buyer account can also run a business and issue its own receipts (no separate account type):
    // own invoices stay in the seller dashboard, not "My receipts".
    const biz = await api().put('/api/v1/business').set(auth(alex.token)).send(businessPayload({ businessName: 'Alex Ventures' }));
    expect(biz.status).toBe(200);
    const ownInvoice = await createInvoice(alex.token, {
      customer: { name: 'Walk-in Customer', phone: '08090002222', email: '', address: '' },
      items: [{ description: 'Consulting', quantity: 1, unitPriceMinor: 200000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(ownInvoice.status).toBe(201);
    const ownSlug = ownInvoice.body.invoice.publicSlug;
    const ownSave = await api().post('/api/v1/buyer/save').set(auth(alex.token)).send({ slug: ownSlug });
    expect(ownSave.body).toMatchObject({ saved: false, own: true });
    const ownLookup = await api().get('/api/v1/buyer/lookup').query({ slug: ownSlug }).set(auth(alex.token));
    expect(ownLookup.body).toMatchObject({ exists: true, ownInvoice: true, inWallet: false });
    const afterOwn = await api().get('/api/v1/buyer/summary').set(auth(alex.token));
    expect(afterOwn.body.totalReceipts).toBe(2); // still only receipts from other sellers

    // Seller self-invoice (Chine writes an invoice to her own phone) never lands in Chine's My receipts.
    const selfInv = await createInvoice(chine.token, {
      customer: { name: 'Chine Seller', phone: chine.normalizedPhone, email: '', address: '' },
      items: [{ description: 'Self test', quantity: 1, unitPriceMinor: 100000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(selfInv.status).toBe(201);
    const chineWallet = await api().get('/api/v1/buyer/summary').set(auth(chine.token));
    expect(chineWallet.body.totalReceipts).toBe(0);
  });

  it('handles revoked links, email changes, phone normalization and account deletion cleanup', async () => {
    const stamp = Date.now();
    const buyerPhone = nextPhone();
    const oldEmail = `old.buyer.${stamp}@example.com`;
    const newEmail = `new.buyer.${stamp}@example.com`;
    const seller = await registerAndVerify({ fullName: 'Grace Seller' });
    await setupBusiness(seller.token, { businessName: 'Grace Stores' });
    const buyer = await registerAndVerify({ fullName: 'Bola Buyer', phone: buyerPhone, email: oldEmail });

    // Email-only invoice from Grace to Bola
    const emailInv = await createInvoice(seller.token, {
      customer: { name: 'Bola Buyer', phone: '', email: oldEmail, address: '' },
      items: [{ description: 'Groceries', quantity: 1, unitPriceMinor: 250000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(emailInv.status).toBe(201);

    // Verify old email → receipt appears; changing email resets verification and hides it again.
    const req = await api().post('/api/v1/users/me/email/verify/request').set(auth(buyer.token));
    expect(req.status).toBe(200);
    const verified = await api().post('/api/v1/users/me/email/verify').set(auth(buyer.token)).send({ code: req.body.devOtp });
    expect(verified.body.user.emailVerified).toBe(true);
    expect((await api().get('/api/v1/buyer/summary').set(auth(buyer.token))).body.totalReceipts).toBe(1);

    const changed = await api().patch('/api/v1/users/me').set(auth(buyer.token)).send({ email: newEmail });
    expect(changed.status).toBe(200);
    expect(changed.body.user.email).toBe(newEmail);
    expect(changed.body.user.emailVerified).toBe(false);
    expect((await api().get('/api/v1/buyer/summary').set(auth(buyer.token))).body.totalReceipts).toBe(0);

    // Another receipt sent to the new email stays pending until the new email is verified.
    const newEmailInv = await createInvoice(seller.token, {
      customer: { name: 'Bola Buyer', phone: '', email: newEmail, address: '' },
      items: [{ description: 'Drinks', quantity: 1, unitPriceMinor: 120000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(newEmailInv.status).toBe(201);
    const pending = await api().get('/api/v1/buyer/summary').set(auth(buyer.token));
    expect(pending.body).toMatchObject({ totalReceipts: 0, pendingEmailReceipts: 1 });

    // Phone matching works with local/international formats (normalized on write) — even without email verification.
    const localFormat = buyer.phone; // local 11-digit format e.g. 0803… → normalized to +234… on the invoice
    const phoneInv = await createInvoice(seller.token, {
      customer: { name: 'Bola Buyer', phone: localFormat, email: '', address: '' },
      items: [{ description: 'Rice (5kg)', quantity: 1, unitPriceMinor: 700000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(phoneInv.status).toBe(201);
    expect(phoneInv.body.invoice.customer.phone).toBe(buyer.normalizedPhone);
    const afterPhone = await api().get('/api/v1/buyer/summary').set(auth(buyer.token));
    expect(afterPhone.body.totalReceipts).toBe(1);

    // Revoked links cannot be newly saved; missing slugs 404.
    const revokable = await createInvoice(seller.token, {
      customer: { name: 'Bola Buyer', phone: '', email: 'different@example.com', address: '' },
      items: [{ description: 'Notebook', quantity: 1, unitPriceMinor: 50000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    const revoke = await api().post(`/api/v1/invoices/${revokable.body.invoice.id}/revoke-link`).set(auth(seller.token));
    expect(revoke.status).toBe(200);
    const saveRevoked = await api().post('/api/v1/buyer/save').set(auth(buyer.token)).send({ slug: revokable.body.invoice.publicSlug });
    expect(saveRevoked.status).toBe(410);
    expect(saveRevoked.body.error.code).toBe('LINK_UNAVAILABLE');
    const saveMissing = await api().post('/api/v1/buyer/save').set(auth(buyer.token)).send({ slug: 'does-not-exist-slug' });
    expect(saveMissing.status).toBe(404);

    // Explicitly saved receipt is cleaned up when the buyer deletes their account.
    const savedInv = await createInvoice(seller.token, {
      customer: { name: 'Bola B.', phone: '08035559999', email: 'other.buyer@example.com', address: '' },
      items: [{ description: 'Bags', quantity: 1, unitPriceMinor: 90000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    const savedId = savedInv.body.invoice.id;
    const saved = await api().post('/api/v1/buyer/save').set(auth(buyer.token)).send({ slug: savedInv.body.invoice.publicSlug });
    expect(saved.status).toBe(200);
    expect(saved.body.saved).toBe(true);
    let savedDoc = await Invoice.findById(savedId).lean();
    expect(savedDoc.savedByUserIds.map(String)).toContain(buyer.user.id);

    const del = await api().delete('/api/v1/users/me').set(auth(buyer.token)).send({ password: buyer.password });
    expect(del.status).toBe(200);
    savedDoc = await Invoice.findById(savedId).lean();
    expect(savedDoc.savedByUserIds.map(String)).not.toContain(buyer.user.id);
  });
});

describe('Account settings, email sharing, export & deletion', () => {
  it('updates profile, changes password, changes phone via OTP, and toggles large text', async () => {
    const u = await registerAndVerify();

    const patch = await api().patch('/api/v1/users/me').set(auth(u.token)).send({ fullName: 'Updated Name', largeTextMode: true, email: '' });
    expect(patch.status).toBe(200);
    expect(patch.body.user.fullName).toBe('Updated Name');
    expect(patch.body.user.largeTextMode).toBe(true);
    expect(patch.body.user.email).toBe('');

    const changed = await api().post('/api/v1/users/me/password').set(auth(u.token)).send({ currentPassword: u.password, newPassword: 'BrandNewPass1!' });
    expect(changed.status).toBe(200);
    expect(changed.body.accessToken).toBeTruthy();

    // Old session tokens were revoked; new tokens work
    expect((await api().post('/api/v1/auth/refresh').send({ refreshToken: u.refreshToken })).status).toBe(401);
    expect((await api().get('/api/v1/auth/me').set(auth(changed.body.accessToken))).status).toBe(200);

    // Change phone: request OTP to new number, verify
    const newPhone = nextPhone();
    const req = await api().post('/api/v1/users/me/change-phone/request').set(auth(changed.body.accessToken)).send({ newPhone });
    expect(req.status).toBe(200);
    const verify = await api().post('/api/v1/users/me/change-phone/verify').set(auth(changed.body.accessToken)).send({ code: req.body.devOtp });
    expect(verify.status).toBe(200);
    expect(verify.body.user.phone).toMatch(/^\+234/);
    expect(verify.body.user.phone).not.toBe(u.normalizedPhone);
  });

  it('handles email share endpoint (console fallback in dev/test) and missing customer email', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const withEmail = await createInvoice(u.token);
    const inv = withEmail.body.invoice;

    const sent = await api().post(`/api/v1/invoices/${inv.id}/email`).set(auth(u.token)).send({});
    expect(sent.status).toBe(200);
    expect(sent.body.delivery).toBe('console');

    const noEmailInv = await createInvoice(u.token, { customer: { name: 'No Email Customer' } });
    const noEmail = await api().post(`/api/v1/invoices/${noEmailInv.body.invoice.id}/email`).set(auth(u.token)).send({});
    expect(noEmail.status).toBe(422);
    expect(noEmail.body.error.fields.to).toBeTruthy();

    const withOverride = await api().post(`/api/v1/invoices/${inv.id}/email`).set(auth(u.token)).send({ to: 'other@example.com' });
    expect(withOverride.status).toBe(200);
  });

  it('exports data and cascades account deletion', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const created = await createInvoice(u.token);
    await api().post(`/api/v1/invoices/${created.body.invoice.id}/payments`).set(auth(u.token)).send({ full: true, method: 'cash' });

    const exp = await api().get('/api/v1/users/me/export').set(auth(u.token));
    expect(exp.status).toBe(200);
    expect(exp.headers['content-disposition']).toContain('attachment');
    const body = JSON.parse(exp.text);
    expect(body.user.phone).toBe(u.normalizedPhone);
    expect(body.business.businessName).toBe('Chinedu & Sons Building Materials');
    expect(body.invoices.length).toBe(1);
    expect(body.invoices[0].paymentClaimedAt).toBeDefined();
    expect(JSON.stringify(body)).not.toContain('passwordHash');

    const wrong = await api().delete('/api/v1/users/me').set(auth(u.token)).send({ password: 'not-my-password' });
    expect(wrong.status).toBe(401);

    const del = await api().delete('/api/v1/users/me').set(auth(u.token)).send({ password: u.password });
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);

    const afterLogin = await api().post('/api/v1/auth/login').send({ identifier: u.phone, password: u.password });
    expect(afterLogin.status).toBe(401);
    const afterMe = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(afterMe.status).toBe(401);
    expect((await api().get(`/api/v1/public/invoices/${created.body.invoice.publicSlug}`)).status).toBe(404);
  });

  it('serves health, robots.txt and the default OG image', async () => {
    const health = await api().get('/api/v1/health');
    expect(health.status).toBe(200);
    expect(health.body.ok).toBe(true);
    // CSP must allow Cloudinary images AND connect-src (Angular service worker fetch()es <img> requests).
    const csp = String(health.headers['content-security-policy'] || '');
    expect(csp).toContain('img-src');
    expect(csp).toMatch(/img-src[^;]*https:\/\/res\.cloudinary\.com/);
    expect(csp).toMatch(/connect-src[^;]*https:\/\/res\.cloudinary\.com/);
    expect(csp).toMatch(/img-src[^;]*blob:/);
    const robots = await api().get('/robots.txt');
    expect(robots.status).toBe(200);
    expect(robots.headers['content-type']).toContain('text/plain');
    expect(robots.text).toContain('User-agent: *');
    expect(robots.text).toContain('Allow: /');
    expect(robots.text).toContain('Disallow: /api/');
    expect(robots.text).toContain('Disallow: /dashboard');
    expect(robots.text).toContain('Disallow: /settings');
    expect(robots.text).toContain('Sitemap: http://localhost:4200/sitemap.xml');
    // Public receipts use noindex (meta + X-Robots-Tag) instead of a robots.txt block so crawlers can read the directive.
    expect(robots.text).not.toMatch(/^Disallow:\s*\/v\//m);
    // AI search / answer engines are explicitly welcomed on public pages.
    expect(robots.text).toContain('User-agent: GPTBot');
    expect(robots.text).toContain('User-agent: OAI-SearchBot');
    expect(robots.text).toContain('User-agent: ClaudeBot');
    expect(robots.text).toContain('User-agent: PerplexityBot');
    const ogImage = await api().get('/og-default.png');
    expect(ogImage.status).toBe(200);
    expect(ogImage.headers['content-type']).toContain('image/png');
  });

  it('serves sitemap.xml, llms.txt, prerendered HTML, proper 404s and per-receipt OG cards', async () => {
    const pricing = await api().get('/sitemap.xml');
    expect(pricing.status).toBe(200);
    expect(pricing.headers['content-type']).toContain('application/xml');
    expect(pricing.text).toContain('<urlset');
    expect(pricing.text).toContain('<loc>http://localhost:4200/</loc>');
    expect(pricing.text).toContain('<loc>http://localhost:4200/pricing</loc>');
    expect(pricing.text).toContain('<loc>http://localhost:4200/guides</loc>');
    expect(pricing.text).toContain('<loc>http://localhost:4200/help</loc>');
    expect(pricing.text).not.toContain('/v/');
    // No private app routes in <loc> entries (the screenshot image URL /images/dashboard.webp is fine).
    expect(pricing.text).not.toMatch(/<loc>[^<]*\/dashboard<\/loc>/);
    expect(pricing.text).not.toMatch(/<loc>[^<]*\/settings/);

    const llms = await api().get('/llms.txt');
    expect(llms.status).toBe(200);
    expect(llms.headers['content-type']).toContain('text/plain');
    expect(llms.text).toContain('# Receipts.online');
    expect(llms.text).toContain('## Key facts');
    expect(llms.text).toContain('## Key pages');
    expect(llms.text).toContain('14-day Pro trial');
    expect(llms.text).toContain('Canonical website: http://localhost:4200/');
    const full = await api().get('/llms-full.txt');
    expect(full.status).toBe(200);
    expect(full.text).toContain('## Full guide texts');

    // A receipt page returns noindex headers + readable noscript summary + per-receipt OG card URL.
    const u = await registerAndVerify();
    await setupBusiness(u.token, { businessName: 'SEO Test Stores' });
    const created = await createInvoice(u.token, { items: [{ description: 'Cement', quantity: 2, unitPriceMinor: 50000 }], discountMinor: 0 });
    expect(created.status).toBe(201);
    const slug = created.body.invoice.publicSlug;

    const ogCard = await api().get(`/og/invoice/${slug}.png`);
    expect(ogCard.status).toBe(200);
    expect(ogCard.headers['content-type']).toContain('image/png');
    expect(ogCard.body.length).toBeGreaterThan(5000);
    // PNG magic bytes
    expect(ogCard.body[0]).toBe(0x89);
    expect(ogCard.body[1]).toBe(0x50);
    // WhatsApp/social requirements: 1200x630 PNG, under 300 KB.
    const cardMeta = await sharp(ogCard.body).metadata();
    expect(cardMeta.width).toBe(1200);
    expect(cardMeta.height).toBe(630);
    expect(ogCard.body.length).toBeLessThan(300 * 1024);
    expect((await api().get('/og/invoice/doesnotexist.png')).status).toBe(404);

    const dist = frontendDistDir && frontendDistDir();
    if (dist) {
      const receiptPage = await api().get(`/v/${slug}`);
      expect(receiptPage.status).toBe(200);
      expect(receiptPage.headers['x-robots-tag']).toContain('noindex');
      expect(receiptPage.text).toMatch(new RegExp(`http://localhost:4200/og/invoice/${slug}\\.png\\?v=[a-f0-9]{8}`));
      expect(receiptPage.text).toContain('property="og:image:secure_url"');
      expect(receiptPage.text).toContain('og:image:width');
      expect(receiptPage.text).toContain('property="og:image:type" content="image/png"');
      expect(receiptPage.text).toContain('Unpaid');
      expect(receiptPage.text).toContain('name="twitter:card" content="summary_large_image"');
      expect(receiptPage.text).toContain('<meta name="robots" content="noindex, nofollow">');
      expect(receiptPage.text).toContain('<noscript>');
      expect(receiptPage.text).toContain('SEO Test Stores');

      // Every static OG card shipped to production must be a 1200x630 PNG under 300 KB (WhatsApp guidance).
      const ogDir = path.join(dist, 'og');
      if (fs.existsSync(ogDir)) {
        const cards = fs.readdirSync(ogDir).filter((f) => f.endsWith('.png'));
        expect(cards.length).toBeGreaterThanOrEqual(10);
        for (const file of cards) {
          const full = path.join(ogDir, file);
          const buf = fs.readFileSync(full);
          const meta = await sharp(buf).metadata();
          expect(meta.width, file).toBe(1200);
          expect(meta.height, file).toBe(630);
          expect(buf.length, `${file} is ${Math.round(buf.length / 1024)} KB`).toBeLessThan(300 * 1024);
        }
      }

      // Prerendered public home page contains real HTML + JSON-LD (when the frontend has been built with SSG).
      const home = await api().get('/');
      expect(home.status).toBe(200);
      if (home.text.includes('application/ld+json')) {
        expect(home.text).toContain('"@type":"Organization"');
        expect(home.text).toContain('FAQPage');
        // Prerendered pages always declare the canonical production origin (SITE_URL in the frontend).
        expect(home.text).toContain('rel="canonical" href="https://receipts.online/"');
        // Social sharing tags on static pages: OG + secure URL + dimensions + Twitter large card.
        expect(home.text).toContain('property="og:image" content="https://receipts.online/og/home.png"');
        expect(home.text).toContain('property="og:image:secure_url" content="https://receipts.online/og/home.png"');
        expect(home.text).toContain('property="og:image:width" content="1200"');
        expect(home.text).toContain('property="og:image:height" content="630"');
        expect(home.text).toContain('property="og:image:alt"');
        expect(home.text).toContain('name="twitter:card" content="summary_large_image"');
        expect(home.text).toContain('name="twitter:image" content="https://receipts.online/og/home.png"');
        expect(home.text).toContain('name="twitter:image:alt"');
      }
      // CSP: the Help tutorial's YouTube poster (i.ytimg.com) and click-to-play iframe
      // (youtube-nocookie.com) are allowed, and inline bootstrap scripts emitted into prerendered
      // routes (e.g. /help's load/error listeners) are hash-allowed for every built HTML file.
      const help = await api().get('/help');
      expect(help.status).toBe(200);
      const csp = String(help.headers['content-security-policy'] || '');
      expect(csp).toContain('https://i.ytimg.com');
      expect(csp).toContain("frame-src 'self' https://www.youtube-nocookie.com");
      const inlineBootstrap = help.text.match(/<script[^>]*>(window\.__jsaction_bootstrap[\s\S]*?)<\/script>/);
      if (inlineBootstrap) {
        const hash = crypto.createHash('sha256').update(inlineBootstrap[1], 'utf8').digest('base64');
        expect(csp).toContain(`'sha256-${hash}'`);
      }
      // Known app routes are served with noindex headers; unknown paths return a real 404.
      const dash = await api().get('/dashboard');
      expect(dash.status).toBe(200);
      expect(dash.headers['x-robots-tag']).toContain('noindex');
      const missing = await api().get('/this-page-does-not-exist');
      expect(missing.status).toBe(404);
      expect(missing.headers['x-robots-tag']).toContain('noindex');
    }
  });
});

describe('Digital signatures', () => {
  it('auto-generates the owner signature from filled-in details and freezes it on the invoice', async () => {
    const u = await registerAndVerify({ email: 'signer.auto@example.com' });
    await setupBusiness(u.token);

    // Owner API exposes resolved defaults without any setup
    const biz = await api().get('/api/v1/business').set(auth(u.token));
    expect(biz.status).toBe(200);
    const cfg = biz.body.business.signatureConfig;
    expect(cfg).toMatchObject({
      enabled: true,
      displayName: 'Chinedu Okafor',
      title: 'Authorised Signatory',
      email: 'signer.auto@example.com',
      phone: '+2348031234567',
      showEmail: true,
      showPhone: true,
      style: 'classic',
      imagePlacement: 'above',
    });

    const res = await createInvoice(u.token);
    expect(res.status).toBe(201);
    const inv = res.body.invoice;
    const sig = inv.businessSnapshot.signature;
    expect(sig).toBeTruthy();
    expect(sig.enabled).toBe(true);
    expect(sig.displayName).toBe('Chinedu Okafor');
    expect(sig.title).toBe('Authorised Signatory');
    expect(sig.email).toBe('signer.auto@example.com');
    expect(sig.phone).toBe('+2348031234567');
    expect(sig.style).toBe('classic');
    expect(sig.imagePlacement).toBe('above');
    expect(sig.signedAt).toBeTruthy();
    expect(sig.ref).toMatch(/^DS-[0-9A-F]{8}$/);

    // Public view exposes the signature details (email/phone are business contact details already shown on receipts)
    const pub = await api().get(`/api/v1/public/invoices/${inv.publicSlug}`);
    expect(pub.status).toBe(200);
    expect(pub.body.business.signature.ref).toBe(sig.ref);
    expect(pub.body.business.signature.displayName).toBe('Chinedu Okafor');
    expect(pub.body.invoice.customerSignature).toBeNull();

    // Replaying the same finalize request returns the same frozen signature
    const replay = await api()
      .post('/api/v1/invoices')
      .set(auth(u.token))
      .send({ ...invoicePayload(), clientRequestId: inv.clientRequestId || 'unused' });
    expect([200, 201]).toContain(replay.status);
  });

  it('lets the owner edit signature details, hide email/phone, change style and disable it', async () => {
    const u = await registerAndVerify({ email: 'signer.edit@example.com' });
    await setupBusiness(u.token);

    const updated = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(
        businessPayload({
          signatureConfig: {
            displayName: 'C. Okafor',
            title: 'Managing Director',
            email: 'hello@signer.ng',
            phone: '08099887766',
            showEmail: false,
            showPhone: true,
            style: 'casual',
            imagePlacement: 'instead',
          },
        })
      );
    expect(updated.status).toBe(200);
    expect(updated.body.business.signatureConfig).toMatchObject({
      displayName: 'C. Okafor',
      title: 'Managing Director',
      email: 'hello@signer.ng',
      phone: '+2348099887766',
      showEmail: false,
      showPhone: true,
      style: 'casual',
      imagePlacement: 'instead',
    });

    const inv1 = await createInvoice(u.token, { items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    expect(inv1.status).toBe(201);
    const sig1 = inv1.body.invoice.businessSnapshot.signature;
    expect(sig1.displayName).toBe('C. Okafor');
    expect(sig1.title).toBe('Managing Director');
    expect(sig1.email).toBe(''); // hidden
    expect(sig1.phone).toBe('+2348099887766');
    expect(sig1.style).toBe('casual');
    expect(sig1.imagePlacement).toBe('instead');

    // Hide phone, show email
    await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ signatureConfig: { showEmail: true, showPhone: false } }));
    const inv2 = await createInvoice(u.token, { items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    expect(inv2.body.invoice.businessSnapshot.signature.email).toBe('hello@signer.ng');
    expect(inv2.body.invoice.businessSnapshot.signature.phone).toBe('');

    // Disable the automatic signature
    await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ signatureConfig: { enabled: false } }));
    const inv3 = await createInvoice(u.token, { items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    expect(inv3.body.invoice.businessSnapshot.signature.enabled).toBe(false);

    // Branding sync: already-issued invoices reflect the latest signature settings
    // (so the owner's signature never looks stale on older receipts/PDFs).
    const fetched = await api().get(`/api/v1/invoices/${inv1.body.invoice.id}`).set(auth(u.token));
    expect(fetched.body.invoice.businessSnapshot.signature.displayName).toBe('C. Okafor');
    expect(fetched.body.invoice.businessSnapshot.signature.email).toBe('hello@signer.ng');
    expect(fetched.body.invoice.businessSnapshot.signature.enabled).toBe(false);
  });

  it('accepts an optional customer signature only when the customer saves it to the receipt', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const created = await createInvoice(u.token, { items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    const inv = created.body.invoice;

    const before = await api().get(`/api/v1/public/invoices/${inv.publicSlug}`);
    expect(before.body.invoice.customerSignature).toBeNull();

    const missingName = await api().post(`/api/v1/public/invoices/${inv.publicSlug}/signature`).send({ email: 'x@example.com' });
    expect(missingName.status).toBe(422);

    const signed = await api()
      .post(`/api/v1/public/invoices/${inv.publicSlug}/signature`)
      .send({ displayName: 'Adeola Customer', email: 'adeola.cust@example.com', phone: '08023456789', style: 'casual' });
    expect(signed.status).toBe(200);
    const cs = signed.body.customerSignature;
    expect(cs.displayName).toBe('Adeola Customer');
    expect(cs.email).toBe('adeola.cust@example.com');
    expect(cs.phone).toBe('+2348023456789');
    expect(cs.style).toBe('casual');
    expect(cs.signedAt).toBeTruthy();
    expect(cs.ref).toMatch(/^CS-[0-9A-F]{8}$/);

    const after = await api().get(`/api/v1/public/invoices/${inv.publicSlug}`);
    expect(after.body.invoice.customerSignature.ref).toBe(cs.ref);
    const ownerView = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(ownerView.body.invoice.customerSignature.displayName).toBe('Adeola Customer');

    // Unknown / revoked links cannot be signed
    expect((await api().post('/api/v1/public/invoices/nope/signature').send({ displayName: 'X' })).status).toBe(404);
    await api().post(`/api/v1/invoices/${inv.id}/revoke-link`).set(auth(u.token));
    const revoked = await api().post(`/api/v1/public/invoices/${inv.publicSlug}/signature`).send({ displayName: 'X' });
    expect(revoked.status).toBe(410);
    expect(revoked.body.error.code).toBe('LINK_UNAVAILABLE');
  });
});

describe('Search suggestions (typo-tolerant)', () => {
  it('suggests customer names and invoice numbers for near-miss queries', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    await createInvoice(u.token, { customer: { name: 'Adeola Furniture Stores', phone: '08023456789' }, items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    await createInvoice(u.token, { customer: { name: 'Tunde Motors', phone: '08023456789' }, items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });

    const typo = await api().get('/api/v1/invoices/suggestions').query({ q: 'adeola furnitur' }).set(auth(u.token));
    expect(typo.status).toBe(200);
    expect(typo.body.suggestions).toContain('Adeola Furniture Stores');

    const token = await api().get('/api/v1/invoices/suggestions').query({ q: 'tund' }).set(auth(u.token));
    expect(token.body.suggestions).toContain('Tunde Motors');

    const number = await api().get('/api/v1/invoices/suggestions').query({ q: 'inv-0002' }).set(auth(u.token));
    expect(number.body.suggestions).toContain('INV-0002');

    const nonsense = await api().get('/api/v1/invoices/suggestions').query({ q: 'zzzzqqqqxxxx' }).set(auth(u.token));
    expect(nonsense.body.suggestions).toEqual([]);

    const empty = await api().get('/api/v1/invoices/suggestions').query({ q: '' }).set(auth(u.token));
    expect(empty.status).toBe(200);
    expect(empty.body.suggestions).toEqual([]);

    // Another user's customers never leak into suggestions
    const other = await registerAndVerify();
    const otherRes = await api().get('/api/v1/invoices/suggestions').query({ q: 'adeola furnitur' }).set(auth(other.token));
    expect(otherRes.body.suggestions).toEqual([]);
  });
});

describe('Branding propagation & media cleanup', () => {
  it('shows uploaded logo/stamp/signature details on already-issued invoices and deletes stored files when removed', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const created = await createInvoice(u.token, { items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    const invId = created.body.invoice.id;
    const slug = created.body.invoice.publicSlug;
    expect(created.body.invoice.businessSnapshot.logoUrl).toBeNull();
    expect(created.body.invoice.businessSnapshot.stampOrSignatureUrl).toBeNull();

    await api().post('/api/v1/payments/dev-upgrade').set(auth(u.token));
    const logo = await api().post('/api/v1/business/media').set(auth(u.token)).send({ kind: 'logo', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(logo.status).toBe(201);
    const logoUrl = logo.body.url;
    const stamp = await api().post('/api/v1/business/media').set(auth(u.token)).send({ kind: 'stamp', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(stamp.status).toBe(201);
    const stampUrl = stamp.body.url;

    // Existing invoice + public link immediately carry the new branding
    const after = await api().get(`/api/v1/invoices/${invId}`).set(auth(u.token));
    expect(after.body.invoice.businessSnapshot.logoUrl).toBe(logoUrl);
    expect(after.body.invoice.businessSnapshot.stampOrSignatureUrl).toBe(stampUrl);
    const pub = await api().get(`/api/v1/public/invoices/${slug}`);
    expect(pub.body.business.logoUrl).toBe(logoUrl);
    expect(pub.body.business.stampOrSignatureUrl).toBe(stampUrl);

    // Removing the logo destroys its stored file and clears it from existing invoices
    const del = await api().delete('/api/v1/business/media/logo').set(auth(u.token));
    expect(del.status).toBe(200);
    expect(del.body.business.logoUrl).toBeNull();
    const afterDel = await api().get(`/api/v1/invoices/${invId}`).set(auth(u.token));
    expect(afterDel.body.invoice.businessSnapshot.logoUrl).toBeNull();
    expect((await api().get(logoUrl)).status).toBe(404);
    expect((await api().get(stampUrl)).status).toBe(200);

    // Setting a logo/stamp URL directly through PUT also propagates + clears when replaced by null
    const putSet = await api().put('/api/v1/business').set(auth(u.token)).send(businessPayload({ logoUrl: stampUrl, stampOrSignatureUrl: stampUrl }));
    expect(putSet.status).toBe(200);
    const afterPut = await api().get(`/api/v1/invoices/${invId}`).set(auth(u.token));
    expect(afterPut.body.invoice.businessSnapshot.logoUrl).toBe(stampUrl);
    // Replacing the stamp with another upload cleans up the old file at the old URL
    const putNull = await api().put('/api/v1/business').set(auth(u.token)).send(businessPayload({ logoUrl: null, stampOrSignatureUrl: null }));
    expect(putNull.status).toBe(200);
    expect((await api().get(stampUrl)).status).toBe(404);

    // Editing signature details updates the frozen signature on existing invoices
    const sigPut = await api().put('/api/v1/business').set(auth(u.token)).send(businessPayload({ signatureConfig: { displayName: 'New Signer', title: 'Managing Director', showPhone: false } }));
    expect(sigPut.status).toBe(200);
    const afterSig = await api().get(`/api/v1/invoices/${invId}`).set(auth(u.token));
    expect(afterSig.body.invoice.businessSnapshot.signature.displayName).toBe('New Signer');
    expect(afterSig.body.invoice.businessSnapshot.signature.title).toBe('Managing Director');
    expect(afterSig.body.invoice.businessSnapshot.signature.phone).toBe('');
    expect((await api().get(`/api/v1/public/invoices/${slug}`)).body.business.signature.displayName).toBe('New Signer');
  });
});

describe('Pricing tiers & 14-day Pro trial', () => {
  it('exposes all four tiers and the 14-day Pro trial on /public/pricing', async () => {
    const pricing = await api().get('/api/v1/public/pricing');
    expect(pricing.status).toBe(200);
    expect(pricing.body.tiers.map((t) => t.id)).toEqual(['free', 'starter', 'pro', 'business']);
    const starter = pricing.body.tiers.find((t) => t.id === 'starter');
    expect(starter.priceNgn).toBe(1000);
    expect(starter.annualPriceNgn).toBe(10000);
    expect(starter.limit).toBe(50);
    const pro = pricing.body.tiers.find((t) => t.id === 'pro');
    expect(pro.priceNgn).toBe(2500);
    expect(pro.annualPriceNgn).toBe(25000);
    expect(pro.limit).toBeNull();
    const business = pricing.body.tiers.find((t) => t.id === 'business');
    expect(business.priceNgn).toBe(7500);
    expect(business.annualPriceNgn).toBe(75000);
    expect(business.features.some((f) => /csv/i.test(f))).toBe(true);
    expect(pricing.body.trial.days).toBe(14);
    expect(pricing.body.trial.plan).toBe('pro');
    // Backwards-compatible keys for older clients.
    expect(pricing.body.free.limit).toBe(10);
    expect(pricing.body.pro.features[0]).toBe('All free tier features');

    // Template catalogue: 3 base designs, 5 Pro designs (8 on Pro) and 2 Business-exclusive designs (10 on Business).
    const allTemplateIds = [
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
    ];
    expect(pricing.body.templates.map((t) => t.id)).toEqual(allTemplateIds);
    expect(pricing.body.templates).toHaveLength(10);
    expect(pricing.body.templates.find((t) => t.id === 'emerald-bold')).toMatchObject({
      requiredPlan: 'pro',
      badge: 'PRO',
      printFamily: 'a4',
    });
    expect(pricing.body.templates.find((t) => t.id === 'global-invoice')).toMatchObject({
      requiredPlan: 'pro',
      badge: 'PRO',
      printFamily: 'a4',
    });
    expect(pricing.body.templates.find((t) => t.id === 'studio-serif')).toMatchObject({
      requiredPlan: 'pro',
      badge: 'PRO',
      printFamily: 'a4',
    });
    expect(pricing.body.templates.find((t) => t.id === 'heritage-booklet')).toMatchObject({
      requiredPlan: 'business',
      badge: 'BUSINESS',
      printFamily: 'a4',
    });
    expect(pricing.body.templates.find((t) => t.id === 'noir-prestige')).toMatchObject({
      requiredPlan: 'business',
      badge: 'BUSINESS',
      printFamily: 'a4',
    });
    expect(starter.templates).toEqual(['classic-booklet', 'modern-corporate', 'thermal-pos']);
    expect(pro.templates).toEqual([
      'classic-booklet',
      'modern-corporate',
      'thermal-pos',
      'metro-minimal',
      'emerald-bold',
      'executive-letterhead',
      'global-invoice',
      'studio-serif',
    ]);
    expect(pro.templates).toHaveLength(8);
    expect(business.templates).toEqual(allTemplateIds);
    expect(business.templates).toHaveLength(10);
    expect(pro.features.some((f) => /8 receipt designs/i.test(f))).toBe(true);
    expect(business.features.some((f) => /10 receipt designs/i.test(f))).toBe(true);
  });

  it('gates Pro & Business receipt designs server-side, falls back to Classic after expiry, and restores saved designs on upgrade', async () => {
    const u = await registerAndVerify();
    const baseTemplate = businessPayload().templateConfig;

    // 1) Fresh account = active Pro trial → Pro designs can be saved; Business-only Heritage is rejected.
    const trialSet = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'metro-minimal' } }));
    expect(trialSet.status).toBe(200);
    expect(trialSet.body.business.templateConfig.layoutStyle).toBe('metro-minimal');

    // All 5 Pro-only designs work during the trial (Global Invoice & Studio Serif included).
    for (const proLayout of ['global-invoice', 'studio-serif']) {
      const res = await api()
        .put('/api/v1/business')
        .set(auth(u.token))
        .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: proLayout } }));
      expect(res.status).toBe(200);
      expect(res.body.business.templateConfig.layoutStyle).toBe(proLayout);
    }
    // Business-exclusive Noir Prestige is locked during a Pro trial, just like Heritage Booklet.
    const trialNoir = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'noir-prestige' } }));
    expect(trialNoir.status).toBe(403);
    expect(trialNoir.body.error.meta).toMatchObject({ template: 'noir-prestige', requiredPlan: 'business' });
    // Restore Metro Minimal for the downgrade/upgrade scenario below.
    const backToMetro = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'metro-minimal' } }));
    expect(backToMetro.status).toBe(200);

    const trialHeritage = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'heritage-booklet' } }));
    expect(trialHeritage.status).toBe(403);
    expect(trialHeritage.body.error.code).toBe('PRO_FEATURE');
    expect(trialHeritage.body.error.message).toMatch(/Heritage Booklet is a Business design/i);
    expect(trialHeritage.body.error.meta).toMatchObject({
      feature: 'template',
      template: 'heritage-booklet',
      requiredPlan: 'business',
    });
    // Rejected selection did not overwrite the saved design.
    const stillLagos = await api().get('/api/v1/business').set(auth(u.token));
    expect(stillLagos.body.business.templateConfig.layoutStyle).toBe('metro-minimal');

    // Invalid template ids are rejected by schema validation.
    const invalidLayout = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'made-up-layout' } }));
    expect(invalidLayout.status).toBe(422);

    // 2) Invoice issued during the trial freezes the Pro design.
    const inv1 = await createInvoice(u.token, {
      items: [{ description: 'Android smartphone (128GB)', quantity: 1, unitPriceMinor: 18500000 }],
      discountMinor: 0,
    });
    expect(inv1.status).toBe(201);
    expect(inv1.body.invoice.businessSnapshot.templateConfig.layoutStyle).toBe('metro-minimal');

    // 3) Trial expires → account resolves to Free. Saved profile keeps Metro Minimal, but new invoices fall back to Classic.
    await endTrial(u);
    const meFree = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(meFree.body.user.entitlements.effectivePlan).toBe('free');
    expect(meFree.body.user.entitlements.features).toMatchObject({ premiumTemplates: false, businessTemplates: false });
    const inv2 = await createInvoice(u.token, {
      items: [{ description: 'Phone charger (fast charge)', quantity: 1, unitPriceMinor: 450000 }],
      discountMinor: 0,
    });
    expect(inv2.status).toBe(201);
    expect(inv2.body.invoice.businessSnapshot.templateConfig.layoutStyle).toBe('classic-booklet');
    // The earlier invoice keeps the design it was issued with.
    const inv1After = await api().get(`/api/v1/invoices/${inv1.body.invoice.id}`).set(auth(u.token));
    expect(inv1After.body.invoice.businessSnapshot.templateConfig.layoutStyle).toBe('metro-minimal');
    expect((await api().get('/api/v1/business').set(auth(u.token))).body.business.templateConfig.layoutStyle).toBe('metro-minimal');

    // 4) Downgraded account may keep its already-saved premium design while editing other details...
    const keepSaved = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(
        businessPayload({
          tagline: 'Phones, chargers & repairs',
          templateConfig: {
            ...baseTemplate,
            layoutStyle: 'metro-minimal',
            bankDetails: { bankName: 'GTBank', accountName: 'Gadget Hub', accountNumber: '0123456789' },
          },
        })
      );
    expect(keepSaved.status).toBe(200);
    expect(keepSaved.body.business.tagline).toBe('Phones, chargers & repairs');
    expect(keepSaved.body.business.templateConfig.layoutStyle).toBe('metro-minimal');
    expect(keepSaved.body.business.templateConfig.bankDetails.accountNumber).toBe('0123456789');

    // ...but cannot newly switch to another locked Pro design.
    const freeSwitch = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'emerald-bold' } }));
    expect(freeSwitch.status).toBe(403);
    expect(freeSwitch.body.error.code).toBe('PRO_FEATURE');
    expect(freeSwitch.body.error.message).toMatch(/Emerald Bold is a Pro design/i);
    expect(freeSwitch.body.error.meta).toMatchObject({ feature: 'template', template: 'emerald-bold', requiredPlan: 'pro' });

    // 5) Upgrade to Pro → the saved Metro Minimal design applies to new invoices again; Heritage stays locked.
    const toPro = await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'pro' });
    expect(toPro.status).toBe(200);
    const inv3 = await createInvoice(u.token, {
      items: [{ description: 'Earphones', quantity: 1, unitPriceMinor: 300000 }],
      discountMinor: 0,
    });
    expect(inv3.status).toBe(201);
    expect(inv3.body.invoice.businessSnapshot.templateConfig.layoutStyle).toBe('metro-minimal');
    const proHeritage = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'heritage-booklet' } }));
    expect(proHeritage.status).toBe(403);
    expect(proHeritage.body.error.meta.requiredPlan).toBe('business');

    // 6) Upgrade to Business → Heritage Booklet can be saved and is frozen on new invoices.
    const toBusiness = await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'business' });
    expect(toBusiness.status).toBe(200);
    const businessSet = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'heritage-booklet' } }));
    expect(businessSet.status).toBe(200);
    expect(businessSet.body.business.templateConfig.layoutStyle).toBe('heritage-booklet');
    const inv4 = await createInvoice(u.token, {
      items: [{ description: 'Smart TV 43 inch', quantity: 1, unitPriceMinor: 32000000 }],
      discountMinor: 0,
    });
    expect(inv4.status).toBe(201);
    expect(inv4.body.invoice.businessSnapshot.templateConfig.layoutStyle).toBe('heritage-booklet');

    // Noir Prestige is also available on Business and frozen on new invoices.
    const noirSet = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'noir-prestige' } }));
    expect(noirSet.status).toBe(200);
    expect(noirSet.body.business.templateConfig.layoutStyle).toBe('noir-prestige');
    const inv5 = await createInvoice(u.token, {
      items: [{ description: 'Noise-cancelling headphones', quantity: 1, unitPriceMinor: 25000000 }],
      discountMinor: 0,
    });
    expect(inv5.status).toBe(201);
    expect(inv5.body.invoice.businessSnapshot.templateConfig.layoutStyle).toBe('noir-prestige');

    // 7) Starter gets the 3 base designs only; Pro designs are rejected with requiredPlan 'pro'.
    const starterUser = await registerAndVerify();
    await endTrial(starterUser);
    await api().post('/api/v1/payments/dev-set-plan').set(auth(starterUser.token)).send({ plan: 'starter' });
    const starterDenied = await api()
      .put('/api/v1/business')
      .set(auth(starterUser.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'executive-letterhead' } }));
    expect(starterDenied.status).toBe(403);
    expect(starterDenied.body.error.message).toMatch(/Executive Letterhead is a Pro design/i);
    expect(starterDenied.body.error.meta).toMatchObject({ template: 'executive-letterhead', requiredPlan: 'pro' });
    const starterAllowed = await api()
      .put('/api/v1/business')
      .set(auth(starterUser.token))
      .send(businessPayload({ templateConfig: { ...baseTemplate, layoutStyle: 'thermal-pos' } }));
    expect(starterAllowed.status).toBe(200);
    const starterInv = await createInvoice(starterUser.token, {
      items: [{ description: 'Earphones', quantity: 1, unitPriceMinor: 300000 }],
      discountMinor: 0,
    });
    expect(starterInv.status).toBe(201);
    expect(starterInv.body.invoice.businessSnapshot.templateConfig.layoutStyle).toBe('thermal-pos');
  });

  it('starts the one-time 14-day Pro trial automatically at sign-up, unlocks every Pro feature, then falls back to Free', async () => {
    const u = await registerAndVerify();

    // Trial is active straight after sign-up (verify-otp), before any invoice exists.
    expect(u.user.plan).toBe('free');
    expect(u.user.entitlements.isTrial).toBe(true);
    expect(u.user.entitlements.effectivePlan).toBe('pro');
    expect(u.user.entitlements.isPro).toBe(true);
    expect(u.user.entitlements.trial.daysLeft).toBeGreaterThanOrEqual(13);
    expect(u.user.entitlements.trial.available).toBe(false);
    expect(u.user.entitlements.limits.monthlyInvoices).toBeNull();
    expect(u.user.entitlements.features).toMatchObject({
      customBranding: true,
      smsSharing: true,
      automatedReminders: true,
      hideFooter: true,
    });

    await setupBusiness(u.token);

    // The reported bug: a brand-new account can upload its logo & stamp/signature immediately.
    const trialLogo = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'logo', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(trialLogo.status).toBe(201);
    const trialStamp = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'stamp', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(trialStamp.status).toBe(201);

    const first = await createInvoice(u.token, { items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    expect(first.status).toBe(201);
    const slug = first.body.invoice.publicSlug;
    expect(first.body.invoice.businessSnapshot.logoUrl).toBe(trialLogo.body.url);
    expect(first.body.invoice.businessSnapshot.stampOrSignatureUrl).toBe(trialStamp.body.url);

    const during = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(during.body.user.entitlements.isTrial).toBe(true);
    expect(during.body.user.entitlements.effectivePlan).toBe('pro');
    expect(during.body.user.entitlements.limits.monthlyInvoices).toBeNull();

    // Pro footer hiding applies during the trial (computed live, not frozen in the snapshot).
    const pubTrial = await api().get(`/api/v1/public/invoices/${slug}`);
    expect(pubTrial.body.business.showFooter).toBe(false);

    // Trial = unlimited invoices: 10 more succeed (11 total > Free limit of 10).
    for (let i = 0; i < 10; i++) {
      const res = await createInvoice(u.token, { items: [{ description: `Item ${i}`, quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
      expect(res.status).toBe(201);
    }

    // Simulate trial expiry (dev-only helper) → back on Free with over-limit usage.
    const expired = await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({
      plan: 'free',
      trialUsed: true,
      trialEndsAt: new Date(Date.now() - 60000).toISOString(),
    });
    expect(expired.status).toBe(200);
    expect(expired.body.user.entitlements.isTrial).toBe(false);
    expect(expired.body.user.entitlements.effectivePlan).toBe('free');

    const blocked = await createInvoice(u.token, { items: [{ description: 'One too many', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    expect(blocked.status).toBe(402);
    expect(blocked.body.error.code).toBe('PLAN_LIMIT_REACHED');
    expect(blocked.body.error.meta.plan).toBe('free');
    expect(blocked.body.error.meta.limit).toBe(10);
    expect(blocked.body.error.meta.used).toBe(11);

    // Footer returns for free-plan accounts (computed live on already-issued invoices too).
    const pubFree = await api().get(`/api/v1/public/invoices/${slug}`);
    expect(pubFree.body.business.showFooter).toBe(true);

    // A used trial cannot be started again.
    const retryTrial = await api().post('/api/v1/payments/trial').set(auth(u.token));
    expect(retryTrial.status).toBe(200);
    expect(retryTrial.body.started).toBe(false);
    expect(retryTrial.body.user.entitlements.isTrial).toBe(false);

    // Starter: 50 invoices, SMS + reminders, and custom logo/stamp branding — the footer stays.
    const starter = await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'starter' });
    expect(starter.status).toBe(200);
    expect(starter.body.user.entitlements.effectivePlan).toBe('starter');
    expect(starter.body.user.entitlements.limits.monthlyInvoices).toBe(50);
    expect(starter.body.user.entitlements.features.smsSharing).toBe(true);
    expect(starter.body.user.entitlements.features.automatedReminders).toBe(true);
    expect(starter.body.user.entitlements.features.customBranding).toBe(true);
    const starterLogo = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'logo', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(starterLogo.status).toBe(201);
    expect(starterLogo.body.url).toMatch(/^\/uploads\/[a-f0-9-]+\.webp$/);
    const starterStamp = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'stamp', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(starterStamp.status).toBe(201);
    const starterSaved = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(businessPayload({ logoUrl: starterLogo.body.url, stampOrSignatureUrl: starterStamp.body.url }));
    expect(starterSaved.status).toBe(200);
    expect(starterSaved.body.business.logoUrl).toBe(starterLogo.body.url);
    expect(starterSaved.body.business.stampOrSignatureUrl).toBe(starterStamp.body.url);
    const pubStarter = await api().get(`/api/v1/public/invoices/${slug}`);
    expect(pubStarter.body.business.showFooter).toBe(true);
    expect(pubStarter.body.business.logoUrl).toBe(starterLogo.body.url);
    expect(pubStarter.body.business.stampOrSignatureUrl).toBe(starterStamp.body.url);

    // Pro: custom branding works and the footer hides.
    const pro = await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'pro' });
    expect(pro.status).toBe(200);
    const proLogo = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'logo', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(proLogo.status).toBe(201);
    const pubPro = await api().get(`/api/v1/public/invoices/${slug}`);
    expect(pubPro.body.business.showFooter).toBe(false);
  });

  it('enrols every new account in the trial at sign-up (one trial per account; manual start is a no-op)', async () => {
    const u = await registerAndVerify();
    expect(u.user.entitlements.isTrial).toBe(true);
    // Sign-up day shows the full 14 calendar days left (WAT); it decrements on the next calendar day.
    expect(u.user.entitlements.trial.daysLeft).toBe(14);
    expect(u.user.entitlements.trial.endsToday).toBe(false);
    expect(u.user.entitlements.trial.expired).toBe(false);

    const stored = await User.findOne({ phone: u.normalizedPhone }).lean();
    expect(stored.plan).toBe('free');
    expect(stored.trialUsedAt).toBe(true);
    expect(stored.trialStartedAt).toBeTruthy();
    const ends = new Date(stored.trialEndsAt).getTime();
    expect(ends).toBeGreaterThan(Date.now() + 13 * 86400000);
    expect(ends).toBeLessThanOrEqual(Date.now() + 14 * 86400000 + 5000);
    // The end date is fixed at sign-up + 14 days — never recomputed from "now".
    expect(ends - new Date(stored.trialStartedAt).getTime()).toBe(14 * 86400000);

    // Logging in again never resets or extends the sign-up trial.
    const relogin = await api().post('/api/v1/auth/login').send({ identifier: u.phone, password: u.password });
    expect(relogin.status).toBe(200);
    expect(new Date(relogin.body.user.entitlements.trial.endsAt).getTime()).toBe(ends);
    const meAgain = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(new Date(meAgain.body.user.entitlements.trial.endsAt).getTime()).toBe(ends);
    expect(meAgain.body.user.entitlements.trial.daysLeft).toBe(14);

    // Legacy/manual start endpoint: already active → no-op, never a second trial.
    const start = await api().post('/api/v1/payments/trial').set(auth(u.token));
    expect(start.status).toBe(200);
    expect(start.body.started).toBe(false);
    expect(start.body.user.entitlements.isTrial).toBe(true);
    expect(start.body.user.entitlements.trial.available).toBe(false);

    // After the trial ends it defaults to Free and still cannot be restarted.
    await endTrial(u);
    const again = await api().post('/api/v1/payments/trial').set(auth(u.token));
    expect(again.status).toBe(200);
    expect(again.body.started).toBe(false);
    expect(again.body.user.entitlements.isTrial).toBe(false);
    expect(again.body.user.entitlements.effectivePlan).toBe('free');
  });

  it('adds a paid period on top of the remaining trial days', async () => {
    const u = await registerAndVerify();
    const before = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(before.body.user.entitlements.isTrial).toBe(true);
    const trialEndsAt = new Date(before.body.user.entitlements.trial.endsAt).getTime();
    expect(trialEndsAt).toBeGreaterThan(Date.now() + 13 * 86400000);

    const upgraded = await api().post('/api/v1/payments/dev-upgrade').set(auth(u.token));
    expect(upgraded.status).toBe(200);
    expect(upgraded.body.user.plan).toBe('pro');
    const renewal = new Date(upgraded.body.user.planRenewsAt).getTime();
    expect(renewal).toBeGreaterThanOrEqual(trialEndsAt + 30 * 86400000 - 5000);
    expect(upgraded.body.user.entitlements.isTrial).toBe(false);
    expect(upgraded.body.user.entitlements.isPaid).toBe(true);
  });

  it('exports invoices as CSV for Business accounts only', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    await createInvoice(u.token, { items: [{ description: 'Cement "Grade 42"', quantity: 2, unitPriceMinor: 50000 }], discountMinor: 0 });
    // Trial (Pro features) does not include CSV export — it is a Business feature.
    const denied = await api().get('/api/v1/invoices/export.csv').set(auth(u.token));
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('PRO_FEATURE');
    expect(denied.body.error.meta.requiredPlan).toBe('business');

    await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'business' });
    const csv = await api().get('/api/v1/invoices/export.csv').set(auth(u.token));
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toContain('attachment');
    expect(csv.text).toContain('Invoice Number');
    expect(csv.text).toContain('INV-0001');
    expect(csv.text).toContain('Cement ""Grade 42""');
    expect(csv.text).toContain('"1000.00"');
  });

  it('sends automated reminders once per invoice when opted in, and never for opted-out businesses', async () => {
    const { todayWAT } = await import('../utils/dates.js');
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const put = await api().put('/api/v1/business').set(auth(u.token)).send(businessPayload({ automatedReminders: true }));
    expect(put.status).toBe(200);
    expect(put.body.business.automatedReminders).toBe(true);

    const due = await createInvoice(u.token, { dueDate: todayWAT(), items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    expect(due.status).toBe(201);

    const firstRun = await processAutomatedReminders(new Date());
    expect(firstRun.sentEmail).toBeGreaterThanOrEqual(1);
    const logs = await ReminderLog.find({ invoiceId: due.body.invoice.id });
    expect(logs.length).toBe(1);
    expect(logs[0].channel).toBe('email');
    expect(logs[0].status).toBe('sent');
    const invoiceAfter = await Invoice.findById(due.body.invoice.id).lean();
    expect(invoiceAfter.lastReminderSentAt).toBeTruthy();

    // Running again sends nothing (idempotent).
    const secondRun = await processAutomatedReminders(new Date());
    expect(secondRun.sentEmail).toBe(0);

    // Opting out stops automated reminders for a new due invoice.
    await BusinessProfile.updateOne({ userId: u.user.id }, { $set: { automatedReminders: false } });
    const due2 = await createInvoice(u.token, { dueDate: todayWAT(), items: [{ description: 'Pipe', quantity: 1, unitPriceMinor: 50000 }], discountMinor: 0 });
    expect(due2.status).toBe(201);
    const thirdRun = await processAutomatedReminders(new Date());
    expect(thirdRun.sentEmail).toBe(0);
    expect(await ReminderLog.countDocuments({ invoiceId: due2.body.invoice.id })).toBe(0);
  });
});

describe('OTP delivery channels & production safety', () => {
  it('supports requesting the OTP by email and resetting the password via an email identifier', async () => {
    const email = 'otp.mail.user@example.com';
    const u = await registerAndVerify({ email });
    // register + verify clears otpLastSentAt, so a fresh code can be requested immediately.
    const otpReq = await api().post('/api/v1/auth/otp/request').send({ phone: u.phone, channel: 'email' });
    expect(otpReq.status).toBe(200);
    expect(otpReq.body.channel).toBe('email');
    expect(otpReq.body.emailHint).toMatch(/@example\.com$/);
    expect(otpReq.body.devOtp).toMatch(/^\d{6}$/);
    const login = await api().post('/api/v1/auth/otp/login').send({ phone: u.phone, code: otpReq.body.devOtp });
    expect(login.status).toBe(200);

    const forgot = await api().post('/api/v1/auth/forgot-password').send({ identifier: email });
    expect(forgot.status).toBe(200);
    expect(forgot.body.channel).toBe('email');
    const verified = await api().post('/api/v1/auth/verify-reset-otp').send({ identifier: email, code: forgot.body.devOtp });
    expect(verified.status).toBe(200);
    expect(verified.body.resetToken).toBeTruthy();
  });

  it('rejects email channel requests for accounts without an email address', async () => {
    const u = await registerAndVerify();
    const res = await api().post('/api/v1/auth/otp/request').send({ phone: u.phone, channel: 'email' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.fields.channel).toBeTruthy();
  });

  it('never exposes devOtp in production and fails clearly when no delivery channel is configured', async () => {
    const u = await registerAndVerify({ email: 'prod.otp@example.com' });
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res = await api().post('/api/v1/auth/forgot-password').send({ identifier: u.normalizedPhone });
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('SMS_DELIVERY_FAILED');
      expect(res.body.devOtp).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toMatch(/devOtp/);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});

describe('Admin API & admin app', () => {
  it('restricts admin endpoints to admins, promotes ADMIN_EMAILS accounts and audits plan changes', async () => {
    const plain = await registerAndVerify();
    await setupBusiness(plain.token);
    const denied = await api().get('/api/v1/admin/overview').set(auth(plain.token));
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('FORBIDDEN');

    const admin = await registerAndVerify({ email: 'admin@example.com', fullName: 'Admin Owner' });
    const me = await api().get('/api/v1/admin/me').set(auth(admin.token));
    expect(me.status).toBe(200);
    expect(me.body.user.isAdmin).toBe(true);
    expect(me.body.user.role).toBe('admin');

    const overview = await api().get('/api/v1/admin/overview').set(auth(admin.token));
    expect(overview.status).toBe(200);
    expect(overview.body.users.total).toBeGreaterThanOrEqual(2);
    expect(overview.body.plans).toHaveProperty('free');
    expect(typeof overview.body.revenue.mrrMinor).toBe('number');
    expect(overview.body.services.sms.provider).toBe('console'); // token blanked in tests
    expect(Array.isArray(overview.body.recentUsers)).toBe(true);

    const search = await api().get('/api/v1/admin/users').query({ q: 'Admin Owner' }).set(auth(admin.token));
    expect(search.status).toBe(200);
    expect(search.body.items.some((x) => x.id === admin.user.id)).toBe(true);

    const targetId = plain.user.id;
    // The account is on its sign-up Pro trial right after registering.
    const mePlain = await api().get('/api/v1/auth/me').set(auth(plain.token));
    expect(mePlain.body.user.entitlements.isTrial).toBe(true);

    // Admin forcing Free ends the remaining sign-up trial immediately.
    const trialOff = await api()
      .post(`/api/v1/admin/users/${targetId}/plan`)
      .set(auth(admin.token))
      .send({ plan: 'free', note: 'Trial off' });
    expect(trialOff.status).toBe(200);
    expect(trialOff.body.user.plan).toBe('free');
    expect(trialOff.body.user.effectivePlan).toBe('free');
    expect(trialOff.body.user.isTrial).toBe(false);

    const changed = await api()
      .post(`/api/v1/admin/users/${targetId}/plan`)
      .set(auth(admin.token))
      .send({ plan: 'starter', days: 45, note: 'Test upgrade' });
    expect(changed.status).toBe(200);
    expect(changed.body.user.plan).toBe('starter');
    expect(changed.body.user.effectivePlan).toBe('starter');
    const savedTarget = await User.findById(targetId).lean();
    const daysLeft = (new Date(savedTarget.planRenewsAt).getTime() - Date.now()) / 86400000;
    expect(daysLeft).toBeGreaterThan(44);
    expect(daysLeft).toBeLessThan(46);

    const detail = await api().get(`/api/v1/admin/users/${targetId}`).set(auth(admin.token));
    expect(detail.status).toBe(200);
    expect(detail.body.user.businessName).toBe('Chinedu & Sons Building Materials');
    expect(Array.isArray(detail.body.recentInvoices)).toBe(true);

    const invoices = await api().get('/api/v1/admin/invoices').query({ q: 'INV-' }).set(auth(admin.token));
    expect(invoices.status).toBe(200);
    expect(invoices.body).toHaveProperty('items');

    const audit = await api().get('/api/v1/admin/audit').set(auth(admin.token));
    expect(audit.status).toBe(200);
    expect(audit.body.items[0].action).toBe('user.plan.update');
    expect(audit.body.items[0].meta.note).toBe('Test upgrade');

    // Downgrade to Free immediately.
    const free = await api()
      .post(`/api/v1/admin/users/${targetId}/plan`)
      .set(auth(admin.token))
      .send({ plan: 'free', note: 'Refund' });
    expect(free.status).toBe(200);
    expect(free.body.user.plan).toBe('free');
    expect(free.body.user.planRenewsAt).toBeNull();
    expect(free.body.user.effectivePlan).toBe('free');
    expect(free.body.user.isTrial).toBe(false);
  });

  it('surfaces staff and location activity across overview, users, user detail, invoices and the team audit trail', async () => {
    const prevAdmins = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = `${prevAdmins || ''},team-admin@example.com`;
    let admin;
    try {
      admin = await registerAndVerify({ email: 'team-admin@example.com', fullName: 'Team Admin' });
    } finally {
      process.env.ADMIN_EMAILS = prevAdmins;
    }
    expect(admin.user.isAdmin).toBe(true);

    // Owner on the sign-up Pro trial: Team & locations unlocked.
    const owner = await registerAndVerify({ fullName: 'Team Owner' });
    await setupBusiness(owner.token, { businessName: 'Team Prints Ltd' });
    const locRes = await api()
      .post('/api/v1/team/locations')
      .set(auth(owner.token))
      .send({ name: 'Lekki Branch', address: '12 Admiralty Way, Lekki', phone: '08030001111' });
    expect(locRes.status).toBe(201);
    const location = locRes.body.location;

    // One staff login with an auto-generated email, one manual login that is later disabled.
    const autoRes = await api()
      .post('/api/v1/team/staff')
      .set(auth(owner.token))
      .send({ fullName: 'Ada Okafor', locationIds: [location.id], password: 'TempPass123!', generateEmail: true });
    expect(autoRes.status).toBe(201);
    const autoStaff = autoRes.body.staff;
    expect(autoStaff.emailAutoGenerated).toBe(true);
    const manualEmail = `teammanual.${Date.now()}@example.com`;
    const manualRes = await api()
      .post('/api/v1/team/staff')
      .set(auth(owner.token))
      .send({ fullName: 'Bola Manual', email: manualEmail, locationIds: [location.id], password: 'TempPass123!' });
    expect(manualRes.status).toBe(201);
    const disableRes = await api()
      .patch(`/api/v1/team/staff/${manualRes.body.staff.id}`)
      .set(auth(owner.token))
      .send({ status: 'disabled' });
    expect(disableRes.status).toBe(200);

    // Ada signs in with the generated email, changes her temporary password and issues a receipt at Lekki.
    const staffLogin = await api()
      .post('/api/v1/auth/login')
      .send({ identifier: autoStaff.email, password: 'TempPass123!' });
    expect(staffLogin.status).toBe(200);
    const changed = await api()
      .post('/api/v1/users/me/password')
      .set(auth(staffLogin.body.accessToken))
      .send({ currentPassword: 'TempPass123!', newPassword: 'StaffPass123!' });
    expect(changed.status).toBe(200);
    const receiptRes = await api()
      .post('/api/v1/invoices')
      .set(auth(changed.body.accessToken))
      .send(
        invoicePayload({
          documentType: 'RECEIPT',
          locationId: location.id,
          customer: { name: 'Walk-in Customer', phone: '08029990000', email: '', address: '' },
          items: [{ description: 'Ankara fabric', quantity: 2, unitPriceMinor: 500000 }],
          discountMinor: 0,
          vatRate: 0,
        })
      );
    expect(receiptRes.status).toBe(201);
    const receipt = receiptRes.body.invoice;
    expect(receipt.locationName).toBe('Lekki Branch');
    expect(receipt.issuedBy).toMatchObject({ fullName: 'Ada Okafor', role: 'receptionist' });

    // Overview receives rolled-up team metrics (staff accounts stay out of owner counts).
    const overview = await api().get('/api/v1/admin/overview').set(auth(admin.token));
    expect(overview.status).toBe(200);
    expect(overview.body.team.limits).toEqual({ staff: 5, locations: 3 });
    expect(overview.body.team.eligibleOwners).toBeGreaterThanOrEqual(1);
    expect(overview.body.team.businessesUsingTeam).toBeGreaterThanOrEqual(1);
    expect(overview.body.team.staffTotal).toBeGreaterThanOrEqual(2);
    expect(overview.body.team.activeStaff).toBeGreaterThanOrEqual(1);
    expect(overview.body.team.disabledStaff).toBeGreaterThanOrEqual(1);
    expect(overview.body.team.locationsTotal).toBeGreaterThanOrEqual(1);
    expect(overview.body.team.autoGeneratedEmails).toBeGreaterThanOrEqual(1);
    expect(overview.body.team.pendingFirstLogin).toBeGreaterThanOrEqual(1); // Bola still has her temp password

    // Users list exposes per-owner team usage, supports team filters, and never lists staff accounts.
    const using = await api().get('/api/v1/admin/users').query({ q: 'Team Owner', team: 'using' }).set(auth(admin.token));
    expect(using.status).toBe(200);
    const row = using.body.items.find((u) => u.id === owner.user.id);
    expect(row).toMatchObject({
      staffCount: 2,
      activeStaffCount: 1,
      locationCount: 1,
      teamAccess: true,
    });
    const none = await api().get('/api/v1/admin/users').query({ q: 'Team Owner', team: 'none' }).set(auth(admin.token));
    expect(none.body.items).toHaveLength(0);
    const staffList = await api().get('/api/v1/admin/users').query({ q: 'Ada Okafor' }).set(auth(admin.token));
    expect(staffList.body.items).toHaveLength(0);

    // User detail includes the full team overview, staff flags and branch/issuer attribution on recent invoices.
    const detail = await api().get(`/api/v1/admin/users/${owner.user.id}`).set(auth(admin.token));
    expect(detail.status).toBe(200);
    expect(detail.body.team).toMatchObject({
      enabled: true,
      isTrial: true,
      effectivePlan: 'pro',
      limits: { staff: 5, locations: 3 },
      usage: { staff: 2, locations: 1 },
    });
    expect(detail.body.team.locations[0]).toMatchObject({
      id: location.id,
      name: 'Lekki Branch',
      address: '12 Admiralty Way, Lekki',
    });
    expect(detail.body.team.locations[0].phone).toMatch(/8030001111$/);
    expect(detail.body.team.staff.find((s) => s.email === autoStaff.email)).toMatchObject({
      fullName: 'Ada Okafor',
      emailAutoGenerated: true,
      status: 'active',
      mustChangePassword: false,
      locationNames: ['Lekki Branch'],
    });
    expect(detail.body.team.staff.find((s) => s.email === manualEmail)).toMatchObject({
      emailAutoGenerated: false,
      status: 'disabled',
      mustChangePassword: true,
    });
    const recent = detail.body.recentInvoices.find((i) => i.id === receipt.id);
    expect(recent).toMatchObject({
      locationName: 'Lekki Branch',
      issuedBy: { fullName: 'Ada Okafor', role: 'receptionist' },
    });

    // Admin invoices expose branch + issuer, and search matches both.
    const byBranch = await api().get('/api/v1/admin/invoices').query({ q: 'Lekki Branch' }).set(auth(admin.token));
    expect(byBranch.status).toBe(200);
    expect(byBranch.body.items.find((i) => i.id === receipt.id)).toMatchObject({
      locationName: 'Lekki Branch',
      issuedBy: { fullName: 'Ada Okafor', role: 'receptionist' },
    });
    const byIssuer = await api().get('/api/v1/admin/invoices').query({ q: 'Ada Okafor' }).set(auth(admin.token));
    expect(byIssuer.body.items.some((i) => i.id === receipt.id)).toBe(true);

    // Team activity is audited on its own endpoint; the money trail excludes team.* entries.
    const teamAudit = await api().get('/api/v1/admin/audit/team').set(auth(admin.token));
    expect(teamAudit.status).toBe(200);
    const teamActions = teamAudit.body.items.filter((a) => a.ownerUserId === owner.user.id).map((a) => a.action);
    expect(teamActions).toEqual(
      expect.arrayContaining(['team.location.create', 'team.staff.create', 'team.staff.update'])
    );
    const onlyCreate = await api()
      .get('/api/v1/admin/audit/team')
      .query({ action: 'team.staff.create', limit: 10 })
      .set(auth(admin.token));
    expect(onlyCreate.body.items.length).toBeGreaterThanOrEqual(2);
    expect(onlyCreate.body.items.every((a) => a.action === 'team.staff.create')).toBe(true);
    const moneyAudit = await api().get('/api/v1/admin/audit/money').query({ limit: 100 }).set(auth(admin.token));
    expect(moneyAudit.status).toBe(200);
    expect(moneyAudit.body.items.some((a) => String(a.action).startsWith('team.'))).toBe(false);
  });

  it('publishes and rolls back platform pricing, templates, trial and feature settings', async () => {
    const prevAdmins = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = `${prevAdmins || ''},platform-admin@example.com`;
    let admin;
    try {
      admin = await registerAndVerify({ email: 'platform-admin@example.com', fullName: 'Platform Admin' });
    } finally {
      process.env.ADMIN_EMAILS = prevAdmins;
    }
    const current = await api().get('/api/v1/admin/platform/config').set(auth(admin.token));
    expect(current.status).toBe(200);
    const cfg = current.body.config;
    expect(cfg.plans.starter.monthlyPriceNgn).toBe(1000);
    expect(cfg.templates).toHaveLength(10);
    expect(Array.isArray(current.body.revisions)).toBe(true);

    // Baseline publish first so we can always roll back to the default behaviour.
    const baseline = await api()
      .put('/api/v1/admin/platform/config')
      .set(auth(admin.token))
      .send({ plans: cfg.plans, templates: cfg.templates, settings: cfg.settings, note: 'baseline defaults' });
    expect(baseline.status).toBe(200);
    const baseVersion = baseline.body.config.version;
    expect(baseVersion).toBeGreaterThanOrEqual(1);

    try {
      const modifiedPlans = {
        ...cfg.plans,
        starter: {
          ...cfg.plans.starter,
          monthlyPriceNgn: 1200,
          annualPriceNgn: 12000,
          features: ['Updated starter feature list'],
          entitlements: { ...cfg.plans.starter.entitlements, reminderSmsPerMonth: 35 },
        },
      };
      const modifiedTemplates = cfg.templates.map((t) => (t.id === 'thermal-pos' ? { ...t, enabled: false } : t));
      const modifiedSettings = {
        ...cfg.settings,
        trialDays: 10,
        supportWhatsapp: '2348000001111',
        announcement: { ...cfg.settings.announcement, enabled: true, message: 'Platform announcement live', type: 'info' },
        featureFlags: { ...cfg.settings.featureFlags, teamManagementEnabled: false },
        notificationTemplates: { ...cfg.settings.notificationTemplates, reminderSms: 'Reminder {{number}} {{link}}' },
      };
      const pub = await api()
        .put('/api/v1/admin/platform/config')
        .set(auth(admin.token))
        .send({ plans: modifiedPlans, templates: modifiedTemplates, settings: modifiedSettings, note: 'Price + trial review' });
      expect(pub.status).toBe(200);
      expect(pub.body.config.version).toBe(baseVersion + 1);
      expect(pub.body.revisions.some((r) => r.version === baseVersion + 1 && r.note === 'Price + trial review')).toBe(true);

      const pricing = await api().get('/api/v1/public/pricing');
      expect(pricing.status).toBe(200);
      const starter = pricing.body.tiers.find((t) => t.id === 'starter');
      expect(starter.priceNgn).toBe(1200);
      expect(starter.annualPriceNgn).toBe(12000);
      expect(starter.entitlements).toBeUndefined();
      expect(starter.features).toEqual(['Updated starter feature list']);
      expect(starter.reminderSmsPerMonth).toBe(35);
      expect(pricing.body.trial.days).toBe(10);
      expect(pricing.body.supportWhatsapp).toBe('2348000001111');
      expect(pricing.body.templates.some((t) => t.id === 'thermal-pos')).toBe(false);
      expect(pricing.body.templates).toHaveLength(9);
      expect(pricing.body.platform.announcement.message).toBe('Platform announcement live');

      const platform = await api().get('/api/v1/public/platform');
      expect(platform.status).toBe(200);
      expect(platform.body.announcement.enabled).toBe(true);
      expect(platform.body.featureFlags.teamManagementEnabled).toBe(false);

      // Trial entitlements reflect the published settings (10 days) and the team kill-switch.
      const owner = await registerAndVerify({ fullName: 'Trial Setting Owner' });
      const me = await api().get('/api/v1/auth/me').set(auth(owner.token));
      expect(me.body.user.entitlements.trial.days).toBe(10);
      expect(me.body.user.entitlements.isTrial).toBe(true);
      expect(me.body.user.entitlements.features.teamManagement).toBe(false);

      // Revision detail + audit trail
      const rev = await api().get(`/api/v1/admin/platform/revisions/${baseVersion + 1}`).set(auth(admin.token));
      expect(rev.status).toBe(200);
      expect(rev.body.revision.settings.trialDays).toBe(10);
      const adminAudit = await api().get('/api/v1/admin/audit').set(auth(admin.token));
      expect(adminAudit.body.items.some((a) => a.action === 'platform.config.publish')).toBe(true);
    } finally {
      const rollback = await api()
        .post('/api/v1/admin/platform/config/rollback')
        .set(auth(admin.token))
        .send({ version: baseVersion, note: 'restore defaults after test' });
      expect(rollback.status).toBe(200);
    }

    const restoredPricing = await api().get('/api/v1/public/pricing');
    expect(restoredPricing.body.tiers.find((t) => t.id === 'starter').priceNgn).toBe(1000);
    expect(restoredPricing.body.templates).toHaveLength(10);
    expect(restoredPricing.body.trial.days).toBe(14);
    const restoredPlatform = await api().get('/api/v1/public/platform');
    expect(restoredPlatform.body.featureFlags.teamManagementEnabled).toBe(true);
  });

  it('manages account security, per-user overrides, business moderation, buyer summary and the audit explorer', async () => {
    const prevAdmins = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = `${prevAdmins || ''},ops-admin@example.com`;
    let admin;
    try {
      admin = await registerAndVerify({ email: 'ops-admin@example.com', fullName: 'Ops Admin' });
    } finally {
      process.env.ADMIN_EMAILS = prevAdmins;
    }
    const owner = await registerAndVerify({ fullName: 'Security Owner', email: `sec.owner.${Date.now()}@example.com` });
    await setupBusiness(owner.token, { businessName: 'Security Prints' });
    const ownerId = owner.user.id;

    // Detail now includes full business details, buyer summary, entitlements and overrides.
    const detail0 = await api().get(`/api/v1/admin/users/${ownerId}`).set(auth(admin.token));
    expect(detail0.status).toBe(200);
    expect(detail0.body.business).toMatchObject({
      businessName: 'Security Prints',
      automatedReminders: false,
      onlinePaymentsEnabled: true,
      verified: false,
    });
    expect(detail0.body.business.templateConfig.layoutStyle).toBe('classic-booklet');
    expect(detail0.body.business.templateConfig.bankDetails.accountNumberLast4).toBe('5678');
    expect(JSON.stringify(detail0.body.business)).not.toContain('1012345678');
    expect(detail0.body.buyer).toMatchObject({ emailVerified: false, walletEnabled: true });
    expect(detail0.body.entitlements.plan).toBe('free');

    // Verify email/phone manually
    const verify = await api().post(`/api/v1/admin/users/${ownerId}/verify-contact`).set(auth(admin.token)).send({ email: true });
    expect(verify.status).toBe(200);
    expect(verify.body.emailVerified).toBe(true);
    const detail1 = await api().get(`/api/v1/admin/users/${ownerId}`).set(auth(admin.token));
    expect(detail1.body.user.emailVerified).toBe(true);
    expect(detail1.body.buyer.emailVerified).toBe(true);

    // Per-user overrides apply live to /auth/me and can be cleared.
    const future = new Date(Date.now() + 7 * 86400000).toISOString();
    const setOv = await api()
      .post(`/api/v1/admin/users/${ownerId}/overrides`)
      .set(auth(admin.token))
      .send({
        features: { teamManagement: true, onlineFeeBps: 42 },
        monthlyInvoiceLimit: 77,
        reminderSmsPerMonth: 250,
        expiresAt: future,
        note: 'Goodwill credit',
      });
    expect(setOv.status).toBe(200);
    const meOverridden = await api().get('/api/v1/auth/me').set(auth(owner.token));
    expect(meOverridden.body.user.entitlements.limits).toMatchObject({ monthlyInvoices: 77, reminderSmsPerMonth: 250 });
    expect(meOverridden.body.user.entitlements.features).toMatchObject({ teamManagement: true, onlineFeeBps: 42 });
    expect(meOverridden.body.user.entitlements.overrides.applied).toBe(true);
    expect(meOverridden.body.user.entitlements.overrides.note).toBe('Goodwill credit');
    const clearOv = await api().delete(`/api/v1/admin/users/${ownerId}/overrides`).set(auth(admin.token));
    expect(clearOv.status).toBe(200);
    const meCleared = await api().get('/api/v1/auth/me').set(auth(owner.token));
    expect(meCleared.body.user.entitlements.limits.reminderSmsPerMonth).toBe(20); // trial fair use
    expect(meCleared.body.user.entitlements.overrides).toBeUndefined();

    // Suspend blocks existing sessions, refresh and sign-in; reactivate restores access.
    const suspended = await api().post(`/api/v1/admin/users/${ownerId}/suspend`).set(auth(admin.token)).send({ reason: 'Risk review' });
    expect(suspended.status).toBe(200);
    const blockedMe = await api().get('/api/v1/auth/me').set(auth(owner.token));
    expect(blockedMe.status).toBe(403);
    expect(blockedMe.body.error.code).toBe('ACCOUNT_SUSPENDED');
    const blockedLogin = await api().post('/api/v1/auth/login').send({ identifier: owner.normalizedPhone, password: owner.password });
    expect(blockedLogin.status).toBe(403);
    expect(blockedLogin.body.error.code).toBe('ACCOUNT_SUSPENDED');
    const blockedRefresh = await api().post('/api/v1/auth/refresh').send({ refreshToken: owner.refreshToken });
    expect(blockedRefresh.status).toBe(401);
    const listSuspended = await api().get('/api/v1/admin/users').query({ q: 'Security Owner', status: 'suspended' }).set(auth(admin.token));
    expect(listSuspended.body.items.some((u) => u.id === ownerId && u.accountStatus === 'suspended')).toBe(true);
    const reactivated = await api().post(`/api/v1/admin/users/${ownerId}/reactivate`).set(auth(admin.token));
    expect(reactivated.status).toBe(200);

    // Re-login, revoke sessions and force password reset.
    const login1 = await api().post('/api/v1/auth/login').send({ identifier: owner.normalizedPhone, password: owner.password });
    expect(login1.status).toBe(200);
    const revoke = await api().post(`/api/v1/admin/users/${ownerId}/revoke-sessions`).set(auth(admin.token)).send({});
    expect(revoke.status).toBe(200);
    expect(revoke.body.revoked).toBeGreaterThanOrEqual(1);
    const refreshAfterRevoke = await api().post('/api/v1/auth/refresh').send({ refreshToken: login1.body.refreshToken });
    expect(refreshAfterRevoke.status).toBe(401);
    const login2 = await api().post('/api/v1/auth/login').send({ identifier: owner.normalizedPhone, password: owner.password });
    expect(login2.status).toBe(200);
    const force = await api().post(`/api/v1/admin/users/${ownerId}/force-password-reset`).set(auth(admin.token));
    expect(force.status).toBe(200);
    const login3 = await api().post('/api/v1/auth/login').send({ identifier: owner.normalizedPhone, password: owner.password });
    expect(login3.status).toBe(200);
    expect(login3.body.user.mustChangePassword).toBe(true);

    // Business moderation flags
    const flags = await api()
      .patch(`/api/v1/admin/users/${ownerId}/business`)
      .set(auth(admin.token))
      .send({ verified: true, verificationNote: 'RC checked', onlinePaymentsEnabled: false, automatedReminders: true });
    expect(flags.status).toBe(200);
    expect(flags.body.business).toMatchObject({ verified: true, onlinePaymentsEnabled: false, automatedReminders: true, verificationNote: 'RC checked' });
    const detail2 = await api().get(`/api/v1/admin/users/${ownerId}`).set(auth(admin.token));
    expect(detail2.body.business.verified).toBe(true);

    // Admin data export (attachment JSON)
    const exp = await api().get(`/api/v1/admin/users/${ownerId}/export`).set(auth(admin.token));
    expect(exp.status).toBe(200);
    expect(exp.headers['content-disposition']).toContain('attachment');
    expect(exp.text).toContain('Security Owner');
    expect(exp.text).toContain('Security Prints');

    // Unified audit explorer includes admin actions and auth activity, with CSV export.
    const explorer = await api().get('/api/v1/admin/audit/explorer').query({ userId: ownerId, limit: 100 }).set(auth(admin.token));
    expect(explorer.status).toBe(200);
    expect(explorer.body.items.some((r) => r.action === 'admin.user.suspend' && r.source === 'admin')).toBe(true);
    expect(explorer.body.items.some((r) => r.action === 'auth.login')).toBe(true);
    const explorerCsv = await api().get('/api/v1/admin/audit/explorer').query({ userId: ownerId, format: 'csv' }).set(auth(admin.token));
    expect(explorerCsv.status).toBe(200);
    expect(explorerCsv.headers['content-type']).toContain('text/csv');
    expect(explorerCsv.text.split('\n')[0]).toContain('when,source,category,actor,actorType,action');

    // Admin soft delete + anonymization
    const del = await api().delete(`/api/v1/admin/users/${ownerId}`).set(auth(admin.token)).send({});
    expect(del.status).toBe(200);
    const loginDeleted = await api().post('/api/v1/auth/login').send({ identifier: owner.normalizedPhone, password: owner.password });
    expect(loginDeleted.status).toBe(401);
    const detailDeleted = await api().get(`/api/v1/admin/users/${ownerId}`).set(auth(admin.token));
    expect(detailDeleted.status).toBe(200);
    expect(detailDeleted.body.user.deletedAt).toBeTruthy();
    expect(detailDeleted.body.user.fullName).toBe('Deleted account');
  });

  it('supports invoice support actions, claims, CSV export, billing/payout lists, reminders and queue retries', async () => {
    const prevAdmins = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = `${prevAdmins || ''},works-admin@example.com`;
    let admin;
    try {
      admin = await registerAndVerify({ email: 'works-admin@example.com', fullName: 'Works Admin' });
    } finally {
      process.env.ADMIN_EMAILS = prevAdmins;
    }
    const owner = await registerAndVerify({ fullName: 'Ops Receipts Owner' });
    await setupBusiness(owner.token, { businessName: 'Ops Prints' });
    const created = await createInvoice(owner.token, {
      customer: { name: 'Ops Customer', phone: '08032000001', email: 'ops.customer@example.com', address: '' },
      items: [{ description: 'Banner', quantity: 1, unitPriceMinor: 500000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(created.status).toBe(201);
    const invoiceId = created.body.invoice.id;
    const invoiceNumber = created.body.invoice.invoiceNumber;
    const paid = await api()
      .post(`/api/v1/invoices/${invoiceId}/payments`)
      .set(auth(owner.token))
      .send({ amountMinor: 200000, method: 'cash' });
    expect(paid.status).toBe(201);
    const paymentId = paid.body.invoice.payments.find((p) => p.type === 'payment')._id;
    expect(paymentId).toBeTruthy();

    // Admin detail + PDF? (detail only; PDF relies on chromium not needed)
    const detail = await api().get(`/api/v1/admin/invoices/${invoiceId}`).set(auth(admin.token));
    expect(detail.status).toBe(200);
    expect(detail.body.invoice.invoiceNumber).toBe(invoiceNumber);
    expect(detail.body.owner.id).toBe(owner.user.id);
    expect(detail.body.publicUrl).toContain('/v/');
    expect(Array.isArray(detail.body.audit)).toBe(true);

    // Link lifecycle
    const revoked = await api().post(`/api/v1/admin/invoices/${invoiceId}/revoke-link`).set(auth(admin.token));
    expect(revoked.status).toBe(200);
    expect(revoked.body.invoice.shareRevoked).toBe(true);
    const regen = await api().post(`/api/v1/admin/invoices/${invoiceId}/regenerate-link`).set(auth(admin.token));
    expect(regen.status).toBe(200);
    expect(regen.body.invoice.shareRevoked).toBe(false);

    // Reverse the partial payment
    const reversed = await api()
      .post(`/api/v1/admin/invoices/${invoiceId}/payments/${paymentId}/reverse`)
      .set(auth(admin.token))
      .send({ note: 'Recorded by mistake' });
    expect(reversed.status).toBe(200);
    const afterReverse = await api().get(`/api/v1/admin/invoices/${invoiceId}`).set(auth(admin.token));
    expect(afterReverse.body.invoice.amountPaidMinor).toBe(0);
    expect(afterReverse.body.invoice.status).toBe('UNPAID');

    // Payment claim flag + resolve
    await Invoice.updateOne({ _id: invoiceId }, { $set: { paymentClaimedAt: new Date() } });
    const claims = await api().get('/api/v1/admin/invoices').query({ claimed: '1', q: invoiceNumber }).set(auth(admin.token));
    expect(claims.status).toBe(200);
    expect(claims.body.items.some((i) => i.id === invoiceId && i.paymentClaimed === true)).toBe(true);
    const resolvedClaim = await api().post(`/api/v1/admin/invoices/${invoiceId}/claim/resolve`).set(auth(admin.token)).send({ note: 'Checked' });
    expect(resolvedClaim.status).toBe(200);
    expect(resolvedClaim.body.invoice.paymentClaimedAt).toBeNull();

    // Soft delete + restore + CSV export
    const softDel = await api().delete(`/api/v1/admin/invoices/${invoiceId}`).set(auth(admin.token)).send({});
    expect(softDel.status).toBe(200);
    expect(softDel.body.invoice.isDeleted).toBe(true);
    const restored = await api().post(`/api/v1/admin/invoices/${invoiceId}/restore`).set(auth(admin.token)).send({});
    expect(restored.status).toBe(200);
    expect(restored.body.invoice.isDeleted).toBe(false);
    const csv = await api().get('/api/v1/admin/invoices/export.csv').query({ q: invoiceNumber }).set(auth(admin.token));
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain(invoiceNumber);
    expect(csv.text.split('\n')[0]).toContain('Branch');

    // Billing: plan order list + verify an amount-due-zero order
    await endTrial(owner);
    const PlanOrder = mongoose.model('PlanOrder');
    const order = await PlanOrder.create({
      reference: `RO-TEST-${Date.now()}`,
      userId: owner.user.id,
      changeType: 'upgrade',
      fromTier: 'free',
      fromPeriod: 'monthly',
      toTier: 'starter',
      toPeriod: 'monthly',
      listPriceMinor: 100000,
      creditMinor: 100000,
      amountDueMinor: 0,
      periodDays: 30,
      currency: 'NGN',
      status: 'pending',
    });
    const orders = await api().get('/api/v1/admin/billing/plan-orders').query({ q: 'Ops Receipts Owner' }).set(auth(admin.token));
    expect(orders.status).toBe(200);
    expect(orders.body.items.some((o) => o.id === String(order._id) && o.amountDueMinor === 0)).toBe(true);
    const verifiedOrder = await api().post(`/api/v1/admin/billing/plan-orders/${order._id}/verify`).set(auth(admin.token));
    expect(verifiedOrder.status).toBe(200);
    expect(verifiedOrder.body.order.status).toBe('applied');
    const ownerAfter = await User.findById(owner.user.id).lean();
    expect(ownerAfter.plan).toBe('starter');

    // Payout accounts list + local status toggle (no Paystack subaccount in test)
    const PaymentAccount = mongoose.model('PaymentAccount');
    const business = await BusinessProfile.findOne({ userId: owner.user.id }).lean();
    const acct = await PaymentAccount.create({
      userId: owner.user.id,
      businessId: business._id,
      provider: 'paystack',
      status: 'active',
      subaccountCode: '',
      businessName: 'Ops Prints',
      bankName: 'Zenith Bank',
      bankCode: '057',
      accountNumber: '0123456789',
      accountName: 'Ops Prints',
      feeBpsAtSync: 100,
    });
    const accounts = await api().get('/api/v1/admin/billing/payment-accounts').query({ q: 'Ops Prints' }).set(auth(admin.token));
    expect(accounts.status).toBe(200);
    expect(accounts.body.items.find((a) => a.id === String(acct._id))).toMatchObject({
      accountNumberLast4: '6789',
      status: 'active',
      currentFeeBps: 100,
      feeMismatch: false,
    });
    expect(JSON.stringify(accounts.body)).not.toContain('0123456789');
    const disabled = await api()
      .post(`/api/v1/admin/billing/payment-accounts/${acct._id}/status`)
      .set(auth(admin.token))
      .send({ status: 'disabled' });
    expect(disabled.status).toBe(200);
    expect(disabled.body.account.status).toBe('disabled');

    // Reminders: failed email reminder can be retried (console email fallback in test)
    await Invoice.updateOne({ _id: invoiceId, status: { $ne: 'PAID' } }, { $set: { status: 'PARTIAL', amountPaidMinor: 100000, balanceDueMinor: 400000 } });
    const reminder = await ReminderLog.create({
      userId: owner.user.id,
      businessId: business._id,
      invoiceId,
      kind: 'overdue',
      channel: 'email',
      status: 'failed',
      error: 'simulated failure',
      dedupeKey: `test-retry-${Date.now()}`,
    });
    const reminders = await api().get('/api/v1/admin/reminders').query({ status: 'failed', q: 'Ops Receipts Owner' }).set(auth(admin.token));
    expect(reminders.status).toBe(200);
    expect(reminders.body.items.some((r) => r.id === String(reminder._id))).toBe(true);
    expect(reminders.body.counts).toHaveProperty('failed');
    const retried = await api().post(`/api/v1/admin/reminders/${reminder._id}/retry`).set(auth(admin.token));
    expect(retried.status).toBe(200);
    expect(retried.body.reminder.status).toBe('sent');
    const remindersAfter = await api().get('/api/v1/admin/reminders').query({ q: 'Ops Receipts Owner', limit: 5 }).set(auth(admin.token));
    expect(remindersAfter.body.smsUsage).toHaveProperty('month');
    const sweep = await api().post('/api/v1/admin/reminders/run').set(auth(admin.token));
    expect(sweep.status).toBe(200);
    expect(sweep.body.summary).toHaveProperty('candidates');

    // Background job + webhook retry actions
    const Job = mongoose.model('Job');
    const job = await Job.create({ type: 'email.send', payload: { tag: 'test' }, status: 'failed', attempts: 5, lastError: 'boom' });
    const jobRetry = await api().post(`/api/v1/admin/jobs/${job._id}/retry`).set(auth(admin.token));
    expect(jobRetry.status).toBe(200);
    expect(jobRetry.body.job.status).toBe('pending');
    expect(jobRetry.body.job.attempts).toBe(0);
    const WebhookEvent = mongoose.model('WebhookEvent');
    const hook = await WebhookEvent.create({
      eventId: `evt_test_retry_${Date.now()}`,
      type: 'charge.success',
      status: 'failed',
      attempts: 3,
      lastError: 'network',
      payload: { event: 'charge.success', data: { reference: `ref_noop_${Date.now()}`, metadata: { purpose: 'noop-test' } } },
    });
    const hookRetry = await api().post(`/api/v1/admin/webhooks/${hook._id}/retry`).set(auth(admin.token));
    expect(hookRetry.status).toBe(200);
    expect(hookRetry.body.processed).toBe(true);
    expect(hookRetry.body.event.status).toBe('processed');

    // Decision-support analytics endpoint returns live data + advice grounded in the test data
    const analytics = await api().get('/api/v1/admin/analytics').query({ days: 30 }).set(auth(admin.token));
    expect(analytics.status).toBe(200);
    expect(analytics.body.rangeDays).toBe(30);
    expect(Array.isArray(analytics.body.trends.daily)).toBe(true);
    expect(analytics.body.trends.daily).toHaveLength(30);
    expect(analytics.body.finance.collections.some((c) => c.currency === 'NGN')).toBe(true);
    expect(Array.isArray(analytics.body.product.featureAdoption)).toBe(true);
    expect(Array.isArray(analytics.body.advice)).toBe(true);
    expect(analytics.body.advice.length).toBeGreaterThan(0);
    expect(analytics.body.advice[0]).toHaveProperty('recommendation');
    expect(analytics.body.advice[0]).toHaveProperty('severity');
    expect(analytics.body.product.searchMisses).toBeDefined();
  });

  it('serves the Angular admin app at /admin and keeps it out of search engines', async () => {
    const page = await api().get('/admin');
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.text).toContain('<base href="/admin/"/>');
    expect(page.text).toContain('<app-root>');
    expect(page.text).toContain('noindex, nofollow');
    const scriptMatch = /src="(main-[^"]+\.js)"/.exec(page.text);
    expect(scriptMatch).toBeTruthy();
    const js = await api().get(`/admin/${scriptMatch[1]}`);
    expect(js.status).toBe(200);
    expect(js.headers['content-type']).toMatch(/javascript/);
    const cssMatch = /href="(styles-[^"]+\.css)"/.exec(page.text);
    expect(cssMatch).toBeTruthy();
    const css = await api().get(`/admin/${cssMatch[1]}`);
    expect(css.status).toBe(200);
    expect(css.headers['content-type']).toMatch(/css/);
    // Deep links under /admin are handled by the SPA fallback too (hash routing on the client).
    const deep = await api().get('/admin/payments');
    expect(deep.status).toBe(200);
    expect(deep.text).toContain('<app-root>');
    const robots = await api().get('/robots.txt');
    expect(robots.text).toContain('Disallow: /admin');
  });

  it('tracks PWA download/install events and reports app install metrics to admins', async () => {
    const plain = await registerAndVerify({ fullName: 'Install Analytics User' });
    const denied = await api().get('/api/v1/admin/app-installs').set(auth(plain.token));
    expect(denied.status).toBe(403);

    const prevAdmins = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = `${prevAdmins || ''},app-stats-admin@example.com`;
    let admin;
    try {
      admin = await registerAndVerify({ email: 'app-stats-admin@example.com', fullName: 'App Stats Admin' });
    } finally {
      process.env.ADMIN_EMAILS = prevAdmins;
    }
    expect(admin.user.isAdmin).toBe(true);

    const postEvent = (body, token = null) => {
      const req = api().post('/api/v1/public/app-events');
      if (token) req.set(auth(token));
      return req.send(body);
    };

    // Device A (Android): clicks Download, opens guide, accepts prompt, installs and launches.
    const devA = 'device-android-aaaa-1111';
    const clickA = await postEvent({ event: 'download_click', deviceId: devA, platform: 'android', source: 'banner', path: '/dashboard?x=1' });
    expect(clickA.status).toBe(200);
    expect(clickA.body.recorded).toBe(true);
    const dupClickA = await postEvent({ event: 'download_click', deviceId: devA, platform: 'android', source: 'banner' });
    expect(dupClickA.status).toBe(200);
    expect(dupClickA.body.recorded).toBe(false); // deduped per device × event × WAT day
    expect((await postEvent({ event: 'guide_open', deviceId: devA, platform: 'android', source: 'banner' })).body.recorded).toBe(true);
    expect((await postEvent({ event: 'prompt_accepted', deviceId: devA, platform: 'android', source: 'banner' })).body.recorded).toBe(true);
    expect((await postEvent({ event: 'installed', deviceId: devA, platform: 'android', source: 'banner' })).body.recorded).toBe(true);
    expect((await postEvent({ event: 'installed', deviceId: devA, platform: 'android', source: 'banner' })).body.recorded).toBe(false);
    expect((await postEvent({ event: 'standalone_launch', deviceId: devA, platform: 'android', source: 'app_launch', path: '/dashboard' })).body.recorded).toBe(true);

    // Device B (iPhone/Safari): no install event API — first standalone launch confirms the install.
    const devB = 'device-iphone-bbbb-2222';
    expect((await postEvent({ event: 'download_click', deviceId: devB, platform: 'ios', source: 'hero' })).body.recorded).toBe(true);
    expect((await postEvent({ event: 'guide_open', deviceId: devB, platform: 'ios', source: 'hero' })).body.recorded).toBe(true);
    expect((await postEvent({ event: 'standalone_launch', deviceId: devB, platform: 'ios', source: 'app_launch' })).body.recorded).toBe(true);

    // Device C (desktop Chrome): clicked Download, dismissed the native prompt, did not install.
    const devC = 'device-desktop-cccc-3333';
    expect((await postEvent({ event: 'download_click', deviceId: devC, platform: 'desktop-chromium', source: 'topbar' })).body.recorded).toBe(true);
    expect((await postEvent({ event: 'prompt_dismissed', deviceId: devC, platform: 'desktop-chromium', source: 'topbar' })).body.recorded).toBe(true);

    // Device D (signed in): events are linked to the user account.
    const devD = 'device-member-dddd-4444';
    expect((await postEvent({ event: 'download_click', deviceId: devD, platform: 'desktop-chromium', source: 'account' }, plain.token)).body.recorded).toBe(true);
    expect((await postEvent({ event: 'installed', deviceId: devD, platform: 'desktop-chromium', source: 'account' }, plain.token)).body.recorded).toBe(true);

    // Device E: an older install launched without clicking our Download button (e.g. browser-menu install).
    const devE = 'device-tablet-eeee-5555';
    expect((await postEvent({ event: 'standalone_launch', deviceId: devE, platform: 'android', source: 'app_launch' })).body.recorded).toBe(true);

    // Best-effort: invalid payloads never fail a page.
    expect((await postEvent({ event: 'not_an_event', deviceId: devA })).body.recorded).toBe(false);
    expect((await postEvent({ event: 'download_click', deviceId: 'bad id' })).body.recorded).toBe(false);

    const stats = await api().get('/api/v1/admin/app-installs').query({ days: 30 }).set(auth(admin.token));
    expect(stats.status).toBe(200);
    const s = stats.body.summary;
    expect(s.downloads).toMatchObject({ total: 4, uniqueDevices: 4 });
    expect(s.installs).toMatchObject({ total: 4, today: 4, last7d: 4, last30d: 4, uniqueDevices: 4 });
    expect(s.standaloneLaunches).toMatchObject({ total: 3, uniqueDevices: 3 });
    expect(s.prompts).toMatchObject({ accepted: 1, dismissed: 1, acceptRate: 50 });
    expect(s.guideOpens).toMatchObject({ total: 2, uniqueDevices: 2 });
    expect(s.convertedDevices).toBe(3);
    // 3 download devices installed (A, B, D) / 4 unique download devices — device E installed without a click, so ≤ 100%.
    expect(s.installRate).toBe(75);
    expect(stats.body.daily).toHaveLength(30);
    const dailySum = stats.body.daily.reduce(
      (acc, d) => ({
        clicks: acc.clicks + d.downloadClicks,
        installs: acc.installs + d.installs,
        launches: acc.launches + d.standaloneLaunches,
      }),
      { clicks: 0, installs: 0, launches: 0 }
    );
    expect(dailySum).toEqual({ clicks: 4, installs: 4, launches: 3 });

    const android = stats.body.byPlatform.find((p) => p.platform === 'android');
    expect(android).toMatchObject({ downloadClicks: 1, guideOpens: 1, promptAccepted: 1, installed: 1, standaloneLaunches: 2, uniqueDevices: 2 });
    const ios = stats.body.byPlatform.find((p) => p.platform === 'ios');
    expect(ios).toMatchObject({ downloadClicks: 1, guideOpens: 1, standaloneLaunches: 1, uniqueDevices: 1 });
    const desktop = stats.body.byPlatform.find((p) => p.platform === 'desktop-chromium');
    expect(desktop).toMatchObject({ downloadClicks: 2, promptDismissed: 1, installed: 1, uniqueDevices: 2 });

    // Recent events are newest-first, keep account linkage and never store IP/UA or raw query strings.
    const signedInEvent = stats.body.recentEvents.find((e) => e.event === 'installed' && e.userId === plain.user.id);
    expect(signedInEvent).toBeTruthy();
    expect(signedInEvent.userName).toBe('Install Analytics User');
    expect(signedInEvent.platform).toBe('desktop-chromium');
    const guestEvent = stats.body.recentEvents.find((e) => e.event === 'installed' && !e.userId);
    expect(guestEvent).toBeTruthy();
    const clickEvent = stats.body.recentEvents.find((e) => e.event === 'download_click' && e.path === '/dashboard');
    expect(clickEvent).toBeTruthy(); // query string stripped by the backend
    expect(JSON.stringify(stats.body)).not.toContain('x=1');

    // The overview card receives the same rollup.
    const overview = await api().get('/api/v1/admin/overview').set(auth(admin.token));
    expect(overview.status).toBe(200);
    expect(overview.body.appInstalls.installs.total).toBe(4);
    expect(overview.body.appInstalls.downloads.total).toBe(4);
    expect(overview.body.appInstalls.installRate).toBe(75);
  });
});

describe('Signup attribution & referral links', () => {
  it('credits ?ref=<receipt slug> signups to the issuing business, stores campaign/UTM codes, and reports them to admins', async () => {
    // Referrer business with one issued invoice whose public link people share.
    const owner = await registerAndVerify({ fullName: 'Chinedu Owner' });
    await setupBusiness(owner.token, { businessName: 'Chinedu & Sons Building Materials' });
    const created = await createInvoice(owner.token, {
      items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(created.status).toBe(201);
    const slug = created.body.invoice.publicSlug;

    // 1) Receipt-link referral (the "Powered by Receipts.online" footer on /v/:slug → /?ref=<slug>).
    const phoneA = nextPhone();
    // First attempt carries no attribution; a later attempt (after the 30s OTP cooldown) does.
    const regA0 = await api()
      .post('/api/v1/auth/register')
      .send({ fullName: 'Referred Buyer', phone: phoneA, password: 'Password123!' });
    expect(regA0.status).toBe(201);
    const expireOtpCooldown = async (phone) => {
      await User.updateOne({ phone }, { $set: { otpLastSentAt: new Date(Date.now() - 60000) } });
    };
    await expireOtpCooldown(regA0.body.phone);
    const regA = await api()
      .post('/api/v1/auth/register')
      .send({
        fullName: 'Referred Buyer',
        phone: phoneA,
        password: 'Password123!',
        attribution: {
          ref: slug,
          utmSource: 'WhatsApp',
          utmMedium: 'Receipt',
          utmCampaign: 'Market-Day',
          landingPath: `/?ref=${slug}&utm_source=WhatsApp`,
          externalReferrer: 'https://www.tiktok.com/@market',
        },
      });
    expect(regA.status).toBe(201);
    // A further (still unverified) registration attempt must not overwrite the first touch.
    await expireOtpCooldown(regA.body.phone);
    const again = await api()
      .post('/api/v1/auth/register')
      .send({ fullName: 'Referred Buyer', phone: phoneA, password: 'Password123!', attribution: { ref: 'other-campaign' } });
    expect(again.status).toBe(201);
    const verA = await api().post('/api/v1/auth/verify-otp').send({ phone: phoneA, code: again.body.devOtp });
    expect(verA.status).toBe(200);
    // Attribution is internal analytics: never exposed on the user's own session payload.
    expect(JSON.stringify(verA.body.user)).not.toContain('acquisition');
    expect(JSON.stringify(verA.body.user)).not.toContain('referrer');

    const ownerDoc = await User.findOne({ phone: owner.normalizedPhone }).lean();
    const bizDoc = await BusinessProfile.findOne({ userId: ownerDoc._id }).lean();
    const docA = await User.findOne({ phone: verA.body.user.phone }).lean();
    expect(docA.acquisition).toMatchObject({
      kind: 'receipt',
      ref: slug,
      referrerSlug: slug,
      referrerBusinessName: 'Chinedu & Sons Building Materials',
      utmSource: 'whatsapp',
      utmMedium: 'receipt',
      utmCampaign: 'market-day',
      landingPath: '/',
      externalReferrer: 'tiktok.com',
    });
    expect(String(docA.acquisition.referrerUserId)).toBe(String(ownerDoc._id));
    expect(String(docA.acquisition.referrerBusinessId)).toBe(String(bizDoc._id));
    expect(docA.acquisition.capturedAt).toBeInstanceOf(Date);

    // 2) Any other ?ref= value is a campaign / partner code, lowercased for grouping.
    const phoneB = nextPhone();
    const regB = await api()
      .post('/api/v1/auth/register')
      .send({
        fullName: 'Campaign Signup',
        phone: phoneB,
        password: 'Password123!',
        attribution: { ref: 'Instagram-Bio', landingPath: '/', utmSource: 'Instagram' },
      });
    expect(regB.status).toBe(201);
    const docB = await User.findOne({ phone: regB.body.phone }).lean();
    expect(docB.acquisition.kind).toBe('campaign');
    expect(docB.acquisition.ref).toBe('instagram-bio');
    expect(docB.acquisition.referrerUserId).toBeNull();
    expect(docB.acquisition.referrerSlug).toBe('');
    expect(docB.acquisition.landingPath).toBe('/');

    // 3) UTM-only signup: kind 'none' with the UTM + external referrer captured.
    const phoneC = nextPhone();
    const regC = await api()
      .post('/api/v1/auth/register')
      .send({
        fullName: 'UTM Signup',
        phone: phoneC,
        password: 'Password123!',
        attribution: { utmSource: 'TikTok', utmCampaign: 'Launch', externalReferrer: 'https://www.tiktok.com/@shop' },
      });
    expect(regC.status).toBe(201);
    const docC = await User.findOne({ phone: regC.body.phone }).lean();
    expect(docC.acquisition).toMatchObject({ kind: 'none', ref: '', utmSource: 'tiktok', utmCampaign: 'launch', externalReferrer: 'tiktok.com' });

    // 4) Junk attribution is sanitised or ignored — it never blocks a signup.
    const phoneD = nextPhone();
    const regD = await api()
      .post('/api/v1/auth/register')
      .send({
        fullName: 'Sanitised Signup',
        phone: phoneD,
        password: 'Password123!',
        attribution: { ref: '<script>alert(1)</script>', utmSource: '  TikTok  ' },
      });
    expect(regD.status).toBe(201);
    const docD = await User.findOne({ phone: regD.body.phone }).lean();
    expect(docD.acquisition.kind).toBe('none');
    expect(docD.acquisition.ref).toBe('');
    expect(docD.acquisition.utmSource).toBe('tiktok');

    const phoneE = nextPhone();
    const regE = await api()
      .post('/api/v1/auth/register')
      .send({ fullName: 'No Attribution', phone: phoneE, password: 'Password123!', attribution: 'not-an-object' });
    expect(regE.status).toBe(201);
    const docE = await User.findOne({ phone: regE.body.phone }).lean();
    expect(docE.acquisition).toBeUndefined();

    // 5) Anonymous attributed visits (clicks on ?ref= / UTM links) → visit → signup conversion.
    const visit = (visitorId, attribution) => api().post('/api/v1/public/visits').send({ visitorId, attribution });
    // Receipt-link footer click: counted once per visitor per referring business per WAT day.
    const v1 = await visit('visitor-aaaa-1111', { ref: slug, landingPath: `/?ref=${slug}` });
    expect(v1.status).toBe(200);
    expect(v1.body.recorded).toBe(true);
    const v1Again = await visit('visitor-aaaa-1111', { ref: slug, landingPath: `/?ref=${slug}` });
    expect(v1Again.status).toBe(200);
    expect(v1Again.body.recorded).toBe(false); // reload / repeat click on the same day
    const v2 = await visit('visitor-bbbb-2222', { ref: slug, landingPath: '/' });
    expect(v2.body.recorded).toBe(true);
    // Campaign code visit (lowercased to match the campaign signup grouping).
    const v3 = await visit('visitor-cccc-3333', { ref: 'Instagram-Bio', landingPath: '/', utmSource: 'Instagram' });
    expect(v3.body.recorded).toBe(true);
    // UTM-only visit.
    const v4 = await visit('visitor-dddd-4444', { utmSource: 'TikTok', utmMedium: 'bio', landingPath: '/' });
    expect(v4.body.recorded).toBe(true);
    // Ignored inputs: no attribution, missing/invalid visitor id, junk-only ref.
    expect((await visit('visitor-eeee-5555', { landingPath: '/' })).body.recorded).toBe(false);
    expect((await visit('x', { ref: 'instagram' })).body.recorded).toBe(false);
    expect((await visit('visitor-ffff-6666', { ref: '<bad>' })).body.recorded).toBe(false);

    const ReferralVisit = mongoose.model('ReferralVisit');
    expect(await ReferralVisit.countDocuments({})).toBe(4);
    const receiptVisit = await ReferralVisit.findOne({ visitorId: 'visitor-aaaa-1111' }).lean();
    expect(receiptVisit).toMatchObject({
      kind: 'receipt',
      ref: slug,
      touchKey: `refbiz:${ownerDoc._id}`,
      referrerBusinessName: 'Chinedu & Sons Building Materials',
    });
    expect(receiptVisit.visitorId).toBe('visitor-aaaa-1111');
    expect(receiptVisit.ip).toBeUndefined(); // no IP / user agent stored on visits

    // A business whose receipt footer got clicks but no signups yet appears with 0 signups.
    const visitOnlyId = new mongoose.Types.ObjectId();
    await ReferralVisit.create({
      visitorId: 'visitor-gggg-7777',
      touchKey: `refbiz:${visitOnlyId}`,
      day: '2026-12-30',
      kind: 'receipt',
      ref: 'VisitOnlySlug',
      referrerUserId: visitOnlyId,
      referrerBusinessName: 'Visit Only Shop',
    });

    // 6) Admin reporting: overview rollup + per-user attribution on list and detail.
    const prevAdmins = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = `${prevAdmins || ''},acquisition-admin@example.com`;
    let admin;
    try {
      admin = await registerAndVerify({ email: 'acquisition-admin@example.com', fullName: 'Acquisition Admin' });
    } finally {
      process.env.ADMIN_EMAILS = prevAdmins;
    }
    expect(admin.user.isAdmin).toBe(true);

    const overview = await api().get('/api/v1/admin/overview').set(auth(admin.token));
    expect(overview.status).toBe(200);
    const acq = overview.body.acquisition;
    expect(acq.receiptReferrals).toBeGreaterThanOrEqual(1);
    expect(acq.campaignReferrals).toBeGreaterThanOrEqual(1);
    expect(acq.attributed).toBeGreaterThanOrEqual(4); // receipt + campaign + UTM-only + sanitised UTM
    expect(acq.paying).toBe(0);
    expect(acq.visits).toBe(5); // 2 receipt + 1 campaign + 1 UTM-only + 1 visit-only referrer
    expect(acq.visits30d).toBe(5);
    const topReferrer = acq.topReferrers.find((r) => r.userId === String(ownerDoc._id));
    expect(topReferrer).toBeTruthy();
    expect(topReferrer.businessName).toBe('Chinedu & Sons Building Materials');
    expect(topReferrer).toMatchObject({ visits: 2, signups: 1, verified: 1, paying: 0 });
    const visitOnly = acq.topReferrers.find((r) => r.userId === String(visitOnlyId));
    expect(visitOnly).toMatchObject({ businessName: 'Visit Only Shop', visits: 1, signups: 0, verified: 0, paying: 0 });
    expect(acq.topCampaigns.find((c) => c.ref === 'instagram-bio')).toMatchObject({ visits: 1, signups: 1, verified: 0, paying: 0 });
    // docC + docD sign up under utm_source=tiktok (2), with 1 tiktok visit; the campaign visit also carried utm_source=instagram.
    expect(acq.topUtmSources.find((s) => s.source === 'tiktok')).toMatchObject({ visits: 1, signups: 2, verified: 0 });
    expect(acq.topUtmSources.find((s) => s.source === 'instagram')).toMatchObject({ visits: 1, signups: 1 });
    expect(acq.topUtmSources.find((s) => s.source === 'whatsapp')).toMatchObject({ visits: 0, signups: 1 });

    const users = await api().get('/api/v1/admin/users').query({ q: 'Referred Buyer' }).set(auth(admin.token));
    expect(users.status).toBe(200);
    const row = users.body.items.find((u) => u.id === verA.body.user.id);
    expect(row.acquisition.kind).toBe('receipt');
    expect(row.acquisition.ref).toBe(slug);
    expect(row.acquisition.referrerBusinessName).toBe('Chinedu & Sons Building Materials');
    expect(row.acquisition.referrerUserId).toBe(String(ownerDoc._id));

    const detail = await api().get(`/api/v1/admin/users/${verA.body.user.id}`).set(auth(admin.token));
    expect(detail.status).toBe(200);
    expect(detail.body.user.acquisition).toMatchObject({ kind: 'receipt', ref: slug, referrerSlug: slug, landingPath: '/', externalReferrer: 'tiktok.com' });

    // Unattributed signups stay null on admin rows (shown as "Direct" in the admin app).
    const fresh = await registerAndVerify();
    const freshDetail = await api().get(`/api/v1/admin/users/${fresh.user.id}`).set(auth(admin.token));
    expect(freshDetail.body.user.acquisition).toBeNull();

    // The Angular admin app is served by the backend and its bundle talks to the backend API.
    const adminPage = await api().get('/admin');
    expect(adminPage.status).toBe(200);
    expect(adminPage.text).toContain('<app-root>');
    const mainMatch = /src="(main-[^"]+\.js)"/.exec(adminPage.text);
    expect(mainMatch).toBeTruthy();
    const adminJs = await api().get(`/admin/${mainMatch[1]}`);
    expect(adminJs.status).toBe(200);
    expect(adminJs.headers['content-type']).toMatch(/javascript/);
  }, 90000);
});

describe('Online invoice payments (Paystack split)', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** Replace global fetch with a Paystack mock; records every call (method, path, search, body, auth). */
  function mockPaystack(handler) {
    const calls = [];
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(String(url));
      const method = String(options.method || 'GET').toUpperCase();
      let body = null;
      try {
        body = options.body ? JSON.parse(options.body) : null;
      } catch {
        body = null;
      }
      const headers = options.headers || {};
      const auth = headers.Authorization || headers.authorization || '';
      const entry = { method, path: u.pathname, search: u.search, body, auth };
      calls.push(entry);
      const result = (await handler(entry)) || {};
      const status = result.httpStatus || 200;
      const json = result.json !== undefined ? result.json : result;
      return { ok: status >= 200 && status < 300, status, json: async () => json };
    };
    return calls;
  }

  async function sendWebhook(event) {
    const raw = JSON.stringify(event);
    const sig = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
    return api().post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('x-paystack-signature', sig).send(raw);
  }

  it('connects a payout account, starts checkout with the plan fee, and credits the invoice from verify (idempotent)', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    // Starter plan → 1% online payment fee.
    const planRes = await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'starter', trialUsed: true });
    expect(planRes.status).toBe(200);

    const invRes = await createInvoice(u.token, {
      customer: { name: 'Adeola Stores', email: 'adeola@example.com', phone: '08023456789' },
      items: [{ description: 'Ankara fabric', quantity: 1, unitPriceMinor: 5000000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(invRes.status).toBe(201);
    const inv = invRes.body.invoice;
    const slug = inv.publicSlug;

    // Before a payout account is connected: no Pay online button, /pay refuses clearly.
    const before = await api().get(`/api/v1/public/invoices/${slug}`);
    expect(before.status).toBe(200);
    expect(before.body.invoice.canPayOnline).toBe(false);
    const payBefore = await api().post(`/api/v1/public/invoices/${slug}/pay`);
    expect(payBefore.status).toBe(409);
    expect(payBefore.body.error.code).toBe('ONLINE_PAYMENT_UNAVAILABLE');

    let lastInit = null;
    const calls = mockPaystack(async ({ method, path, search, body }) => {
      if (method === 'GET' && path === '/bank') {
        return { status: true, data: [{ name: 'Zenith Bank', code: '057', active: true }, { name: 'Guaranty Trust Bank', code: '058', active: true }] };
      }
      if (method === 'GET' && path === '/bank/resolve') {
        expect(search).toContain('account_number=0123456789');
        expect(search).toContain('bank_code=057');
        return { status: true, data: { account_name: 'ADEOLA FASHION LIMITED', account_number: '0123456789' } };
      }
      if (method === 'POST' && path === '/subaccount') {
        return { status: true, data: { subaccount_code: 'ACCT_test123', account_name: 'ADEOLA FASHION LIMITED', percentage_charge: body.percentage_charge } };
      }
      if (method === 'POST' && path === '/transaction/initialize') {
        lastInit = body;
        return { status: true, data: { authorization_url: 'https://checkout.paystack.com/test123', reference: body.reference } };
      }
      if (method === 'GET' && path.startsWith('/transaction/verify/')) {
        const ref = decodeURIComponent(path.split('/').pop());
        return {
          status: true,
          data: { id: 9001, status: 'success', reference: ref, amount: lastInit.amount, currency: 'NGN', metadata: lastInit.metadata, customer: { email: 'adeola@example.com' } },
        };
      }
      throw new Error(`Unexpected Paystack call: ${method} ${path}`);
    });

    // 1) Connect the payout bank account (verified + subaccount created with the current plan fee).
    const connect = await api()
      .put('/api/v1/business/payment-account')
      .set(auth(u.token))
      .send({ bankCode: '057', accountNumber: '0123456789', bankName: 'Zenith Bank' });
    expect(connect.status).toBe(200);
    expect(connect.body.paymentAccount).toMatchObject({
      status: 'active',
      provider: 'paystack',
      subaccountCode: 'ACCT_test123',
      bankName: 'Zenith Bank',
      bankCode: '057',
      accountNumber: '0123456789',
      accountName: 'ADEOLA FASHION LIMITED',
    });
    expect(connect.body.configured).toBe(true);
    expect(connect.body.feeBps).toBe(100);
    const subCall = calls.find((c) => c.method === 'POST' && c.path === '/subaccount');
    expect(subCall.auth).toBe(`Bearer ${process.env.PAYSTACK_SECRET_KEY}`);
    expect(subCall.body).toMatchObject({
      business_name: 'Chinedu & Sons Building Materials',
      bank_code: '057',
      account_number: '0123456789',
      percentage_charge: 1,
    });

    // Owner summary + business toggle are exposed.
    const summary = await api().get('/api/v1/business/payment-account').set(auth(u.token));
    expect(summary.status).toBe(200);
    expect(summary.body.paymentAccount.status).toBe('active');
    expect(summary.body.acceptOnlinePayments).toBe(true);
    expect(JSON.stringify(summary.body)).not.toContain(process.env.PAYSTACK_SECRET_KEY);

    const banks = await api().get('/api/v1/business/payment-account/banks').set(auth(u.token));
    expect(banks.status).toBe(200);
    expect(banks.body.configured).toBe(true);
    expect(banks.body.banks.map((b) => b.code).sort()).toEqual(['057', '058']);

    // 2) Public invoice now offers Pay online.
    const pub = await api().get(`/api/v1/public/invoices/${slug}`);
    expect(pub.status).toBe(200);
    expect(pub.body.invoice.canPayOnline).toBe(true);

    // 3) Start checkout: amount = balance, fee = 1% flat to platform, merchant bears Paystack fee.
    const pay = await api().post(`/api/v1/public/invoices/${slug}/pay`);
    expect(pay.status).toBe(200);
    expect(pay.body.authorizationUrl).toBe('https://checkout.paystack.com/test123');
    expect(pay.body.amountMinor).toBe(5000000);
    expect(pay.body.feeBps).toBe(100);
    expect(pay.body.reference).toMatch(/^roip_/);
    expect(lastInit).toMatchObject({
      email: 'adeola@example.com',
      amount: 5000000,
      currency: 'NGN',
      subaccount: 'ACCT_test123',
      bearer: 'subaccount',
      transaction_charge: 50000, // 1% of ₦50,000
      callback_url: `http://localhost:4200/v/${slug}`,
    });
    expect(lastInit.metadata).toMatchObject({ purpose: 'invoice-payment', invoiceId: inv.id, userId: u.user.id, businessId: inv.businessId });

    const reference = pay.body.reference;

    // 4) Verify after checkout → invoice credited, converted to a receipt.
    const verify = await api().get(`/api/v1/public/invoices/${slug}/payments/verify/${reference}`);
    expect(verify.status).toBe(200);
    expect(verify.body.payment.status).toBe('PAID');
    expect(verify.body.payment.alreadyProcessed).toBe(false);
    expect(verify.body.invoice.status).toBe('PAID');
    expect(verify.body.invoice.documentType).toBe('RECEIPT');
    expect(verify.body.invoice.receiptNumber).toMatch(/^RCT-\d{4,}$/);
    expect(verify.body.invoice.canPayOnline).toBe(false);

    const ownerInv = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(ownerInv.body.invoice.status).toBe('PAID');
    expect(ownerInv.body.invoice.payments.length).toBe(1);
    expect(ownerInv.body.invoice.payments[0]).toMatchObject({
      type: 'payment',
      method: 'online',
      provider: 'paystack',
      providerReference: reference,
      amountMinor: 5000000,
    });
    const receiptNumber = ownerInv.body.invoice.receiptNumber;

    // 5) Verify again (same reference) → idempotent, no double credit.
    const verifyAgain = await api().get(`/api/v1/public/invoices/${slug}/payments/verify/${reference}`);
    expect(verifyAgain.status).toBe(200);
    expect(verifyAgain.body.payment.alreadyProcessed).toBe(true);
    expect(verifyAgain.body.invoice.status).toBe('PAID');
    const ownerAgain = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(ownerAgain.body.invoice.payments.length).toBe(1);
    expect(ownerAgain.body.invoice.amountPaidMinor).toBe(5000000);
    expect(ownerAgain.body.invoice.receiptNumber).toBe(receiptNumber);

    // Paid invoice can no longer be paid online.
    const payAgain = await api().post(`/api/v1/public/invoices/${slug}/pay`);
    expect(payAgain.status).toBe(409);
    expect(payAgain.body.error.code).toBe('INVOICE_ALREADY_PAID');

    // Verify actually called Paystack's verify endpoint with the secret key.
    const verifyCall = calls.find((c) => c.method === 'GET' && c.path === `/transaction/verify/${reference}`);
    expect(verifyCall).toBeTruthy();
    expect(verifyCall.auth).toBe(`Bearer ${process.env.PAYSTACK_SECRET_KEY}`);
  });

  it('settles partial/full payments from signed webhooks, ignores duplicates/mismatches, and reverses refunds', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'pro', trialUsed: true });
    const invRes = await createInvoice(u.token, {
      items: [{ description: 'Shoes', quantity: 4, unitPriceMinor: 1000000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(invRes.status).toBe(201);
    const inv = invRes.body.invoice;
    expect(inv.grandTotalMinor).toBe(4000000);

    const meta = { purpose: 'invoice-payment', invoiceId: inv.id, userId: u.user.id, businessId: inv.businessId };

    // Partial payment (₦15,000) → PARTIAL.
    const partial = await sendWebhook({ event: 'charge.success', data: { id: 7001, status: 'success', reference: 'roip_wh_partial_1', amount: 1500000, currency: 'NGN', metadata: meta } });
    expect(partial.status).toBe(200);
    let owner = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(owner.body.invoice.status).toBe('PARTIAL');
    expect(owner.body.invoice.amountPaidMinor).toBe(1500000);
    expect(owner.body.invoice.balanceDueMinor).toBe(2500000);
    expect(owner.body.invoice.payments.length).toBe(1);
    expect(owner.body.invoice.payments[0]).toMatchObject({ method: 'online', provider: 'paystack', providerReference: 'roip_wh_partial_1' });

    // Exact duplicate webhook event → ignored (event dedupe).
    const dup = await sendWebhook({ event: 'charge.success', data: { id: 7001, status: 'success', reference: 'roip_wh_partial_1', amount: 1500000, currency: 'NGN', metadata: meta } });
    expect(dup.status).toBe(200);
    // Different event id, same payment reference → ignored (provider reference dedupe).
    const dupRef = await sendWebhook({ event: 'charge.success', data: { id: 7002, status: 'success', reference: 'roip_wh_partial_1', amount: 1500000, currency: 'NGN', metadata: meta } });
    expect(dupRef.status).toBe(200);
    owner = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(owner.body.invoice.payments.length).toBe(1);
    expect(owner.body.invoice.amountPaidMinor).toBe(1500000);

    // Mismatched user id → not credited.
    const wrongUser = await sendWebhook({
      event: 'charge.success',
      data: { id: 7003, status: 'success', reference: 'roip_wh_wrong_user', amount: 100000, currency: 'NGN', metadata: { ...meta, userId: String(new mongoose.Types.ObjectId()) } },
    });
    expect(wrongUser.status).toBe(200);
    // Wrong currency → not credited.
    const wrongCurrency = await sendWebhook({
      event: 'charge.success',
      data: { id: 7004, status: 'success', reference: 'roip_wh_usd', amount: 100000, currency: 'USD', metadata: meta },
    });
    expect(wrongCurrency.status).toBe(200);
    owner = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(owner.body.invoice.payments.length).toBe(1);
    expect(owner.body.invoice.balanceDueMinor).toBe(2500000);

    // Remaining balance paid → PAID + receipt conversion.
    const full = await sendWebhook({ event: 'charge.success', data: { id: 7005, status: 'success', reference: 'roip_wh_partial_2', amount: 2500000, currency: 'NGN', metadata: meta } });
    expect(full.status).toBe(200);
    owner = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(owner.body.invoice.status).toBe('PAID');
    expect(owner.body.invoice.documentType).toBe('RECEIPT');
    expect(owner.body.invoice.receiptNumber).toMatch(/^RCT-/);
    expect(owner.body.invoice.amountPaidMinor).toBe(4000000);
    const receiptNumber = owner.body.invoice.receiptNumber;

    // Extra payment after the invoice is already paid → never over-credits.
    const extra = await sendWebhook({ event: 'charge.success', data: { id: 7006, status: 'success', reference: 'roip_wh_extra', amount: 500000, currency: 'NGN', metadata: meta } });
    expect(extra.status).toBe(200);
    owner = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(owner.body.invoice.status).toBe('PAID');
    expect(owner.body.invoice.payments.length).toBe(2);
    expect(owner.body.invoice.amountPaidMinor).toBe(4000000);

    // Refund of the first payment → reversal entry, back to PARTIAL/INVOICE.
    const refund = await sendWebhook({ event: 'refund.processed', data: { id: 7100, transaction_reference: 'roip_wh_partial_1', status: 'processed', amount: 1500000, currency: 'NGN' } });
    expect(refund.status).toBe(200);
    owner = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(owner.body.invoice.status).toBe('PARTIAL');
    expect(owner.body.invoice.documentType).toBe('INVOICE');
    expect(owner.body.invoice.receiptNumber).toBeNull();
    expect(owner.body.invoice.amountPaidMinor).toBe(2500000);
    expect(owner.body.invoice.balanceDueMinor).toBe(1500000);
    const reversal = owner.body.invoice.payments.find((p) => p.type === 'reversal');
    expect(reversal).toBeTruthy();
    expect(reversal.method).toBe('online');
    expect(reversal.amountMinor).toBe(1500000);

    // A second refund event for the same payment must not reverse twice.
    const refundAgain = await sendWebhook({ event: 'refund.processed', data: { id: 7101, transaction_reference: 'roip_wh_partial_1', status: 'processed', amount: 1500000, currency: 'NGN' } });
    expect(refundAgain.status).toBe(200);
    owner = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
    expect(owner.body.invoice.payments.filter((p) => p.type === 'reversal').length).toBe(1);
    expect(owner.body.invoice.amountPaidMinor).toBe(2500000);
    expect(receiptNumber).toBeTruthy();
  });

  it('lets a buyer pay online and report payment from My receipts, even after the public link is revoked', async () => {
    const seller = await registerAndVerify({ fullName: 'Gadget Seller' });
    await setupBusiness(seller.token);
    await api().post('/api/v1/payments/dev-set-plan').set(auth(seller.token)).send({ plan: 'starter', trialUsed: true });
    const buyer = await registerAndVerify({ fullName: 'Wallet Buyer', email: 'wallet-buyer@example.com' });

    let lastInit = null;
    mockPaystack(async ({ method, path, body }) => {
      if (method === 'GET' && path === '/bank/resolve') {
        return { status: true, data: { account_name: 'GADGET SELLER LIMITED', account_number: '0123456789' } };
      }
      if (method === 'POST' && path === '/subaccount') {
        return { status: true, data: { subaccount_code: 'ACCT_buyer123', account_name: 'GADGET SELLER LIMITED', percentage_charge: body.percentage_charge } };
      }
      if (method === 'POST' && path === '/transaction/initialize') {
        lastInit = body;
        return { status: true, data: { authorization_url: 'https://checkout.paystack.com/buyer123', reference: body.reference } };
      }
      if (method === 'GET' && path.startsWith('/transaction/verify/')) {
        const ref = decodeURIComponent(path.split('/').pop());
        return {
          status: true,
          data: { id: 9101, status: 'success', reference: ref, amount: lastInit.amount, currency: 'NGN', metadata: lastInit.metadata, customer: { email: lastInit.email } },
        };
      }
      throw new Error(`Unexpected Paystack call: ${method} ${path}`);
    });

    const connect = await api()
      .put('/api/v1/business/payment-account')
      .set(auth(seller.token))
      .send({ bankCode: '057', accountNumber: '0123456789', bankName: 'Zenith Bank' });
    expect(connect.status).toBe(200);

    const issued = await createInvoice(seller.token, {
      customer: { name: 'Wallet Buyer', phone: buyer.normalizedPhone, email: 'wallet-buyer@example.com' },
      items: [{ description: 'Bluetooth speaker', quantity: 1, unitPriceMinor: 5000000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(issued.status).toBe(201);
    const inv = issued.body.invoice;

    // Buyer's wallet detail exposes the same live Pay online flag as the public link.
    const detail = await api().get(`/api/v1/buyer/receipts/${inv.id}`).set(auth(buyer.token));
    expect(detail.status).toBe(200);
    expect(detail.body.invoice.status).toBe('UNPAID');
    expect(detail.body.invoice.canPayOnline).toBe(true);
    expect(detail.body.invoice.paymentClaimed).toBe(false);
    expect((await api().get(`/api/v1/buyer/receipts/${inv.id}`).set(auth(seller.token))).status).toBe(404); // seller's own invoice is not in their wallet
    expect((await api().post(`/api/v1/buyer/receipts/${inv.id}/pay`).set(auth(seller.token))).status).toBe(404);
    expect((await api().post(`/api/v1/buyer/receipts/${inv.id}/pay`)).status).toBe(401);

    // Seller stops the public link → /v/:slug is gone, but My receipts still lets the buyer pay and report payment.
    const revoked = await api().post(`/api/v1/invoices/${inv.id}/revoke-link`).set(auth(seller.token));
    expect(revoked.status).toBe(200);
    expect((await api().get(`/api/v1/public/invoices/${inv.publicSlug}`)).status).toBe(410);
    const stillInWallet = await api().get(`/api/v1/buyer/receipts/${inv.id}`).set(auth(buyer.token));
    expect(stillInWallet.status).toBe(200);
    expect(stillInWallet.body.receipt.linkActive).toBe(false);
    expect(stillInWallet.body.invoice.canPayOnline).toBe(true);

    // "I've sent payment" from My receipts.
    expect((await api().post(`/api/v1/buyer/receipts/${inv.id}/claim-payment`).set(auth(seller.token))).status).toBe(404);
    const claim = await api().post(`/api/v1/buyer/receipts/${inv.id}/claim-payment`).set(auth(buyer.token));
    expect(claim.status).toBe(200);
    expect(claim.body.claimed).toBe(true);
    const claimedDetail = await api().get(`/api/v1/buyer/receipts/${inv.id}`).set(auth(buyer.token));
    expect(claimedDetail.body.invoice.paymentClaimed).toBe(true);
    expect(claimedDetail.body.invoice.status).toBe('UNPAID'); // still awaiting seller confirmation
    const sellerView = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(seller.token));
    expect(sellerView.body.invoice.paymentClaimed).toBe(true);

    // Start Paystack checkout from My receipts → returns to /receipts/:id (not /v/:slug) with wallet email.
    const pay = await api().post(`/api/v1/buyer/receipts/${inv.id}/pay`).set(auth(buyer.token));
    expect(pay.status).toBe(200);
    expect(pay.body.authorizationUrl).toBe('https://checkout.paystack.com/buyer123');
    expect(pay.body.amountMinor).toBe(5000000);
    expect(pay.body.feeBps).toBe(100);
    expect(pay.body.reference).toMatch(/^roip_/);
    expect(lastInit).toMatchObject({
      email: 'wallet-buyer@example.com',
      amount: 5000000,
      currency: 'NGN',
      subaccount: 'ACCT_buyer123',
      bearer: 'subaccount',
      transaction_charge: 50000,
      callback_url: `http://localhost:4200/receipts/${inv.id}`,
    });
    expect(lastInit.metadata).toMatchObject({ purpose: 'invoice-payment', invoiceId: inv.id, userId: seller.user.id, businessId: inv.businessId });

    // Verify when Paystack returns to the wallet detail page → receipt becomes PAID and converts to a RECEIPT.
    const reference = pay.body.reference;
    expect((await api().get(`/api/v1/buyer/receipts/${inv.id}/payments/verify/${reference}`).set(auth(seller.token))).status).toBe(404);
    const verify = await api().get(`/api/v1/buyer/receipts/${inv.id}/payments/verify/${reference}`).set(auth(buyer.token));
    expect(verify.status).toBe(200);
    expect(verify.body.payment).toMatchObject({ reference, amountMinor: 5000000, creditedMinor: 5000000, status: 'PAID', alreadyProcessed: false, alreadyPaid: false });
    expect(verify.body.invoice.status).toBe('PAID');
    expect(verify.body.invoice.documentType).toBe('RECEIPT');
    expect(verify.body.invoice.receiptNumber).toMatch(/^RCT-\d{4,}$/);
    expect(verify.body.invoice.canPayOnline).toBe(false);

    // Idempotent verify; no more online payment or payment-claim once paid.
    const verifyAgain = await api().get(`/api/v1/buyer/receipts/${inv.id}/payments/verify/${reference}`).set(auth(buyer.token));
    expect(verifyAgain.status).toBe(200);
    expect(verifyAgain.body.payment.alreadyProcessed).toBe(true);
    expect(verifyAgain.body.invoice.status).toBe('PAID');
    const payAgain = await api().post(`/api/v1/buyer/receipts/${inv.id}/pay`).set(auth(buyer.token));
    expect(payAgain.status).toBe(409);
    expect(payAgain.body.error.code).toBe('INVOICE_ALREADY_PAID');
    const claimAgain = await api().post(`/api/v1/buyer/receipts/${inv.id}/claim-payment`).set(auth(buyer.token));
    expect(claimAgain.status).toBe(409);
    expect(claimAgain.body.error.code).toBe('INVOICE_ALREADY_PAID');

    const ownerAfter = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(seller.token));
    expect(ownerAfter.body.invoice.status).toBe('PAID');
    expect(ownerAfter.body.invoice.payments.length).toBe(1);
    expect(ownerAfter.body.invoice.payments[0]).toMatchObject({ type: 'payment', method: 'online', providerReference: reference, amountMinor: 5000000 });
  });

  it('validates payout accounts, refuses unsupported currencies/small balances and blocks manual online payments', async () => {
    // No business profile yet → clear validation error.
    const fresh = await registerAndVerify();
    const summary = await api().get('/api/v1/business/payment-account').set(auth(fresh.token));
    expect(summary.status).toBe(200);
    expect(summary.body.paymentAccount).toBeNull();
    const noBiz = await api().put('/api/v1/business/payment-account').set(auth(fresh.token)).send({ bankCode: '057', accountNumber: '0123456789' });
    expect(noBiz.status).toBe(422);
    expect(noBiz.body.error.fields.business).toBeTruthy();

    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const badNumber = await api().put('/api/v1/business/payment-account').set(auth(u.token)).send({ bankCode: '057', accountNumber: '12345' });
    expect(badNumber.status).toBe(422);
    expect(badNumber.body.error.fields.accountNumber).toBeTruthy();

    // Paystack cannot resolve the account → friendly 422, nothing saved.
    mockPaystack(async ({ method, path }) => {
      if (method === 'GET' && path === '/bank/resolve') {
        return { httpStatus: 422, json: { status: false, message: 'Could not resolve account name. Check parameters or try again.' } };
      }
      throw new Error(`Unexpected Paystack call: ${method} ${path}`);
    });
    const badAccount = await api().put('/api/v1/business/payment-account').set(auth(u.token)).send({ bankCode: '057', accountNumber: '0123456780' });
    expect(badAccount.status).toBe(422);
    expect(badAccount.body.error.code).toBe('VALIDATION_ERROR');
    expect(badAccount.body.error.fields.accountNumber).toBeTruthy();
    const afterFail = await api().get('/api/v1/business/payment-account').set(auth(u.token));
    expect(afterFail.body.paymentAccount).toBeNull();

    // Tiny balance (< ₦100) is not payable online.
    const small = await createInvoice(u.token, { items: [{ description: 'Pen', quantity: 1, unitPriceMinor: 5000 }], discountMinor: 0, vatRate: 0 });
    expect(small.status).toBe(201);
    const paySmall = await api().post(`/api/v1/public/invoices/${small.body.invoice.publicSlug}/pay`);
    expect(paySmall.status).toBe(409);
    expect(paySmall.body.error.code).toBe('ONLINE_PAYMENT_UNAVAILABLE');
    expect(paySmall.body.error.message).toContain('₦100');

    // Owner-recorded payments cannot use the reserved 'online' method.
    const manualOnline = await api().post(`/api/v1/invoices/${small.body.invoice.id}/payments`).set(auth(u.token)).send({ full: true, method: 'online' });
    expect(manualOnline.status).toBe(422);
    expect(manualOnline.body.error.code).toBe('VALIDATION_ERROR');

    // Non-NGN invoices are bank-transfer only.
    const u2 = await registerAndVerify();
    await setupBusiness(u2.token, { currencyCode: 'GHS' });
    const ghs = await createInvoice(u2.token, { items: [{ description: 'Cloth', quantity: 1, unitPriceMinor: 500000 }], discountMinor: 0, vatRate: 0 });
    expect(ghs.status).toBe(201);
    const pubGhs = await api().get(`/api/v1/public/invoices/${ghs.body.invoice.publicSlug}`);
    expect(pubGhs.body.invoice.canPayOnline).toBe(false);
    const payGhs = await api().post(`/api/v1/public/invoices/${ghs.body.invoice.publicSlug}/pay`);
    expect(payGhs.status).toBe(409);
    expect(payGhs.body.error.code).toBe('ONLINE_PAYMENT_UNAVAILABLE');
    expect(payGhs.body.error.message).toMatch(/Naira/i);
  });

  it('reconciles online payments in the admin API: fees, overpayment/mismatch flags and resolutions', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'pro', trialUsed: true });
    const invRes = await createInvoice(u.token, {
      customer: { name: 'Recon Customer', phone: '08023456789' },
      items: [{ description: 'Generator', quantity: 1, unitPriceMinor: 2000000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(invRes.status).toBe(201);
    const inv = invRes.body.invoice;
    const meta = { purpose: 'invoice-payment', invoiceId: inv.id, userId: u.user.id, businessId: inv.businessId };

    // Partial ₦8,000 (0.75% Pro fee = ₦60) then the ₦12,000 balance (0.75% fee = ₦90) → PAID.
    expect((await sendWebhook({ event: 'charge.success', data: { id: 8101, status: 'success', reference: 'roip_recon_1', amount: 800000, currency: 'NGN', metadata: meta } })).status).toBe(200);
    expect((await sendWebhook({ event: 'charge.success', data: { id: 8102, status: 'success', reference: 'roip_recon_2', amount: 1200000, currency: 'NGN', metadata: meta } })).status).toBe(200);
    // Extra ₦5,000 after the invoice was already paid → credited nowhere, flagged as overpayment.
    expect((await sendWebhook({ event: 'charge.success', data: { id: 8103, status: 'success', reference: 'roip_recon_extra', amount: 500000, currency: 'NGN', metadata: meta } })).status).toBe(200);
    // Payment whose metadata doesn't belong to this invoice → flagged as invoice_mismatch.
    expect((await sendWebhook({ event: 'charge.success', data: { id: 8104, status: 'success', reference: 'roip_recon_mismatch', amount: 100000, currency: 'NGN', metadata: { ...meta, userId: String(new mongoose.Types.ObjectId()) } } })).status).toBe(200);
    // Unsupported currency → flagged as invalid_payment.
    expect((await sendWebhook({ event: 'charge.success', data: { id: 8105, status: 'success', reference: 'roip_recon_usd', amount: 100000, currency: 'USD', metadata: meta } })).status).toBe(200);

    // Listing marks the invoice paid online.
    const listed = await api().get('/api/v1/invoices').query({ q: 'Recon Customer' }).set(auth(u.token));
    const row = listed.body.items.find((i) => i.id === inv.id);
    expect(row.paidOnline).toBe(true);
    expect(row.lastPaymentMethod).toBe('online');

    // Use a dedicated admin account for this test (the shared admin@example.com is registered in another test).
    const prevAdmins = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = `${prevAdmins || ''},recon-admin@example.com`;
    let admin;
    try {
      admin = await registerAndVerify({ email: 'recon-admin@example.com', fullName: 'Admin Owner' });
    } finally {
      process.env.ADMIN_EMAILS = prevAdmins;
    }
    expect(admin.user.isAdmin).toBe(true);
    const payments = await api().get('/api/v1/admin/payments').query({ method: 'online', q: 'roip_recon_' }).set(auth(admin.token));
    expect(payments.status).toBe(200);
    const refs = payments.body.items.map((p) => p.providerReference);
    expect(refs).toEqual(expect.arrayContaining(['roip_recon_1', 'roip_recon_2']));
    expect(refs).not.toContain('roip_recon_extra'); // never credited, only flagged
    const p1 = payments.body.items.find((p) => p.providerReference === 'roip_recon_1');
    expect(p1).toMatchObject({
      method: 'online',
      type: 'payment',
      amountMinor: 800000,
      platformFeeMinor: 6000,
      invoiceNumber: 'INV-0001',
      customerName: 'Recon Customer',
      ownerName: 'Chinedu Okafor',
    });
    const p2 = payments.body.items.find((p) => p.providerReference === 'roip_recon_2');
    expect(p2.platformFeeMinor).toBe(9000);
    // Reconciliation summary covers all online payments (including earlier tests).
    expect(payments.body.summary.paymentsCount).toBeGreaterThanOrEqual(2);
    expect(payments.body.summary.grossMinor).toBeGreaterThanOrEqual(2000000);
    expect(payments.body.summary.estimatedFeesMinor).toBeGreaterThanOrEqual(15000);
    expect(payments.body.summary.openFlags).toBeGreaterThanOrEqual(3);

    // Flags needing review.
    const flags = await api().get('/api/v1/admin/payment-flags').query({ status: 'open' }).set(auth(admin.token));
    expect(flags.status).toBe(200);
    const byRef = new Map(flags.body.items.map((f) => [f.reference, f]));
    expect(byRef.get('roip_recon_extra')).toMatchObject({ kind: 'overpayment', amountMinor: 500000, invoiceNumber: 'INV-0001', status: 'open' });
    expect(byRef.get('roip_recon_mismatch')).toMatchObject({ kind: 'invoice_mismatch', status: 'open' });
    expect(byRef.get('roip_recon_usd')).toMatchObject({ kind: 'invalid_payment', status: 'open' });
    expect(flags.body.counts.open).toBeGreaterThanOrEqual(3);

    // Resolve the overpayment as refunded → leaves the open list and is audited.
    const extraFlag = byRef.get('roip_recon_extra');
    const resolved = await api()
      .post(`/api/v1/admin/payment-flags/${extraFlag.id}/resolve`)
      .set(auth(admin.token))
      .send({ resolution: 'refunded', note: 'Refunded in Paystack dashboard' });
    expect(resolved.status).toBe(200);
    expect(resolved.body.flag).toMatchObject({ status: 'resolved', resolution: 'refunded', resolvedByName: 'Admin Owner' });
    const again = await api()
      .post(`/api/v1/admin/payment-flags/${extraFlag.id}/resolve`)
      .set(auth(admin.token))
      .send({ resolution: 'ignored' });
    expect(again.status).toBe(409);
    const openAfter = await api().get('/api/v1/admin/payment-flags').query({ status: 'open' }).set(auth(admin.token));
    expect(openAfter.body.items.some((f) => f.reference === 'roip_recon_extra')).toBe(false);
    const resolvedList = await api().get('/api/v1/admin/payment-flags').query({ status: 'resolved' }).set(auth(admin.token));
    expect(resolvedList.body.items.some((f) => f.reference === 'roip_recon_extra')).toBe(true);
    const audit = await api().get('/api/v1/admin/audit').set(auth(admin.token));
    expect(audit.body.items[0]).toMatchObject({ action: 'payment_flag.resolve', targetId: extraFlag.id });
    expect(audit.body.items[0].meta).toMatchObject({ reference: 'roip_recon_extra', resolution: 'refunded' });
  }, 60000);

  it('resolves an account name with Paystack for printed invoice bank details without connecting a payout account', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const calls = mockPaystack(({ method, path, search }) => {
      if (method === 'GET' && path === '/bank/resolve') {
        expect(search).toContain('account_number=0123456789');
        expect(search).toContain('bank_code=057');
        return { status: true, data: { account_name: 'CHINEDU AND SONS LIMITED', account_number: '0123456789' } };
      }
      throw new Error(`Unexpected Paystack call: ${method} ${path}`);
    });

    const resolved = await api()
      .post('/api/v1/business/bank/resolve')
      .set(auth(u.token))
      .send({ bankCode: '057', accountNumber: '0123456789' });
    expect(resolved.status).toBe(200);
    expect(resolved.body).toEqual({ bankCode: '057', accountNumber: '0123456789', accountName: 'CHINEDU AND SONS LIMITED' });
    expect(calls.length).toBe(1);
    // Name lookup only — no subaccount was created and no payout account is saved.
    const acct = await api().get('/api/v1/business/payment-account').set(auth(u.token));
    expect(acct.status).toBe(200);
    expect(acct.body.paymentAccount).toBeNull();

    // Invalid account number fails validation before calling Paystack.
    const bad = await api()
      .post('/api/v1/business/bank/resolve')
      .set(auth(u.token))
      .send({ bankCode: '057', accountNumber: '12345' });
    expect(bad.status).toBe(422);
    expect(calls.length).toBe(1);

    // Sign-in required.
    const unauth = await api().post('/api/v1/business/bank/resolve').send({ bankCode: '057', accountNumber: '0123456789' });
    expect(unauth.status).toBe(401);

    // A provider rejection (unknown account/bank mismatch) becomes a friendly 422 on the account number field.
    mockPaystack(({ method, path }) => {
      if (method === 'GET' && path === '/bank/resolve') {
        return { httpStatus: 422, json: { status: false, message: 'Could not resolve account name. Check parameters' } };
      }
      throw new Error(`Unexpected Paystack call: ${method} ${path}`);
    });
    const rejected = await api()
      .post('/api/v1/business/bank/resolve')
      .set(auth(u.token))
      .send({ bankCode: '057', accountNumber: '0000000000' });
    expect(rejected.status).toBe(422);
    expect(rejected.body.error.fields.accountNumber).toMatch(/Check the bank and account number/);
  }, 60000);
});

describe('Plan upgrades — fair unused-time credit & idempotent Paystack activation', () => {
  const realFetch = globalThis.fetch;
  const DAY = 86400000;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function mockPaystack() {
    const state = { calls: [], initCalls: [], byRef: new Map(), seq: 0 };
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(String(url));
      const method = String(options.method || 'GET').toUpperCase();
      let body = null;
      try {
        body = options.body ? JSON.parse(options.body) : null;
      } catch {
        body = null;
      }
      const path = u.pathname;
      state.calls.push({ method, path, body });
      let json;
      let status = 200;
      if (method === 'POST' && path === '/transaction/initialize') {
        state.initCalls.push(body);
        state.seq += 1;
        const tx = { id: 880000 + state.seq, amount: body.amount, currency: body.currency, metadata: body.metadata, reference: body.reference };
        state.byRef.set(body.reference, tx);
        json = { status: true, data: { authorization_url: `https://checkout.paystack.com/${body.reference}`, reference: body.reference } };
      } else if (method === 'GET' && path.startsWith('/transaction/verify/')) {
        const ref = decodeURIComponent(path.split('/').pop());
        const tx = state.byRef.get(ref);
        if (!tx) {
          status = 404;
          json = { status: false, message: 'Transaction not found' };
        } else {
          json = { status: true, data: { ...tx, status: 'success' } };
        }
      } else {
        throw new Error(`Unexpected Paystack call: ${method} ${path}`);
      }
      return { ok: status >= 200 && status < 300, status, json: async () => json };
    };
    return state;
  }

  async function sendWebhook(event) {
    const raw = JSON.stringify(event);
    const sig = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
    return api().post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('x-paystack-signature', sig).send(raw);
  }

  it('quotes unused-time credit, charges the discounted amount, and applies once across verify + webhook (then extend + block downgrade)', async () => {
    const u = await registerAndVerify({ email: 'plan-upgrade@example.com' });
    await endTrial(u);
    // Starter monthly with 10 days left of its 30-day period.
    await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'starter', period: 'monthly', days: 10 });
    const me0 = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(me0.body.user.plan).toBe('starter');
    expect(me0.body.user.entitlements.effectivePlan).toBe('starter');
    const starterRenewal = new Date(me0.body.user.planRenewsAt).getTime();

    const ps = mockPaystack();

    // 1) Transparent quotes: Pro monthly receives unused-time credit from Starter; Starter offers extension.
    const quotes = await api().get('/api/v1/payments/quotes').query({ period: 'monthly' }).set(auth(u.token));
    expect(quotes.status).toBe(200);
    const qPro = quotes.body.quotes.pro;
    expect(qPro).toMatchObject({ allowed: true, changeType: 'upgrade', listPriceMinor: 250000, fromTier: 'starter', fromPeriod: 'monthly' });
    expect(qPro.creditMinor).toBeGreaterThan(32500);
    expect(qPro.creditMinor).toBeLessThan(34200);
    expect(qPro.amountDueMinor).toBe(250000 - qPro.creditMinor);
    expect(qPro.remainingDays).toBe(10);
    expect(new Date(qPro.renewsAt).getTime()).toBeGreaterThan(Date.now() + 29 * DAY);
    expect(quotes.body.quotes.starter).toMatchObject({ allowed: true, changeType: 'extend', amountDueMinor: 100000, creditMinor: 0 });
    expect(new Date(quotes.body.quotes.starter.renewsAt).getTime()).toBe(starterRenewal + 30 * DAY);
    expect(quotes.body.quotes.business).toMatchObject({ allowed: true, changeType: 'upgrade', listPriceMinor: 750000 });
    expect(quotes.body.quotes.business.amountDueMinor).toBe(750000 - quotes.body.quotes.business.creditMinor);
    // Annual view: Starter monthly → annual is a period_upgrade with credit; annual prices used.
    const annualQuotes = await api().get('/api/v1/payments/quotes').query({ period: 'annual' }).set(auth(u.token));
    expect(annualQuotes.body.quotes.starter).toMatchObject({ allowed: true, changeType: 'period_upgrade', listPriceMinor: 1000000 });
    expect(annualQuotes.body.quotes.starter.amountDueMinor).toBe(1000000 - annualQuotes.body.quotes.starter.creditMinor);

    // 2) Checkout: Paystack is initialized for the discounted amount with the frozen quote in metadata.
    const start = await api().post('/api/v1/payments/upgrade').set(auth(u.token)).send({ tier: 'pro', period: 'monthly' });
    expect(start.status).toBe(200);
    expect(start.body.applied).toBe(false);
    expect(start.body.authorizationUrl).toMatch(/^https:\/\/checkout\.paystack\.com\//);
    expect(start.body.amountDueMinor).toBeLessThan(250000);
    expect(start.body.amountDueMinor).toBe(250000 - start.body.creditMinor);
    expect(ps.initCalls.length).toBe(1);
    const initBody = ps.initCalls[0];
    expect(initBody.amount).toBe(start.body.amountDueMinor);
    expect(initBody.currency).toBe('NGN');
    expect(initBody.callback_url).toBe(`http://localhost:4200/upgrade?reference=${start.body.reference}`);
    expect(initBody.metadata).toMatchObject({
      userId: u.user.id,
      purpose: 'receipts-online-pro',
      tier: 'pro',
      period: 'monthly',
      orderReference: start.body.reference,
      amountDueMinor: start.body.amountDueMinor,
      creditMinor: start.body.creditMinor,
    });
    const reference = start.body.reference;

    // 3) Verify: new plan starts immediately for a full 30-day period (not stacked on the old Starter renewal).
    const beforeVerify = Date.now();
    const verify = await api().get(`/api/v1/payments/verify/${reference}`).set(auth(u.token));
    expect(verify.status).toBe(200);
    expect(verify.body.user.plan).toBe('pro');
    expect(verify.body.user.entitlements.effectivePlan).toBe('pro');
    expect(verify.body.user.entitlements.isPaid).toBe(true);
    const proRenewal = new Date(verify.body.user.planRenewsAt).getTime();
    expect(proRenewal).toBeGreaterThanOrEqual(beforeVerify + 30 * DAY - 5000);
    expect(proRenewal).toBeLessThanOrEqual(Date.now() + 30 * DAY + 5000);
    expect(verify.body.order).toMatchObject({
      reference,
      changeType: 'upgrade',
      fromTier: 'starter',
      fromPeriod: 'monthly',
      toTier: 'pro',
      toPeriod: 'monthly',
      listPriceMinor: 250000,
      creditMinor: start.body.creditMinor,
      amountDueMinor: start.body.amountDueMinor,
      status: 'applied',
    });
    expect(new Date(verify.body.order.newRenewsAt).getTime()).toBe(proRenewal);

    // Re-verifying the same reference is idempotent (no extra days).
    const verifyAgain = await api().get(`/api/v1/payments/verify/${reference}`).set(auth(u.token));
    expect(verifyAgain.status).toBe(200);
    expect(verifyAgain.body.order.status).toBe('applied');
    expect(new Date(verifyAgain.body.user.planRenewsAt).getTime()).toBe(proRenewal);

    // A webhook for the same payment (verify + webhook race) must not extend twice.
    const hook = await sendWebhook({
      event: 'charge.success',
      data: { id: 881001, status: 'success', reference, amount: initBody.amount, currency: 'NGN', metadata: initBody.metadata },
    });
    expect(hook.status).toBe(200);
    const afterHook = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(new Date(afterHook.body.user.planRenewsAt).getTime()).toBe(proRenewal);

    // Another account cannot claim this verification reference.
    const other = await registerAndVerify();
    const steal = await api().get(`/api/v1/payments/verify/${reference}`).set(auth(other.token));
    expect(steal.status).toBe(400);

    // 4) Now on Pro monthly: Starter monthly is blocked mid-cycle (no forfeiting prepaid time), Pro offers extension.
    const qAfter = await api().get('/api/v1/payments/quotes').query({ period: 'monthly' }).set(auth(u.token));
    expect(qAfter.body.quotes.starter.allowed).toBe(false);
    expect(qAfter.body.quotes.starter.changeType).toBe('blocked');
    expect(qAfter.body.quotes.starter.blockedReason).toMatch(/Downgrades are available when your current plan ends/i);
    expect(qAfter.body.quotes.pro).toMatchObject({ allowed: true, changeType: 'extend', listPriceMinor: 250000, creditMinor: 0, amountDueMinor: 250000 });
    expect(new Date(qAfter.body.quotes.pro.renewsAt).getTime()).toBe(proRenewal + 30 * DAY);
    expect(qAfter.body.quotes.business.allowed).toBe(true);
    expect(qAfter.body.quotes.business.changeType).toBe('upgrade');
    expect(qAfter.body.quotes.business.creditMinor).toBeGreaterThan(0);
    const callsBeforeDown = ps.initCalls.length;
    const down = await api().post('/api/v1/payments/upgrade').set(auth(u.token)).send({ tier: 'starter', period: 'monthly' });
    expect(down.status).toBe(409);
    expect(down.body.error.code).toBe('PLAN_CHANGE_NOT_ALLOWED');
    expect(down.body.error.meta.quote.blockedReason).toBeTruthy();
    expect(ps.initCalls.length).toBe(callsBeforeDown); // rejected before touching Paystack

    // 5) Extend Pro monthly: full price, 30 days added on top of the current Pro renewal.
    const extend = await api().post('/api/v1/payments/upgrade').set(auth(u.token)).send({ tier: 'pro', period: 'monthly' });
    expect(extend.status).toBe(200);
    expect(extend.body.applied).toBe(false);
    expect(ps.initCalls.length).toBe(callsBeforeDown + 1);
    const extInit = ps.initCalls[ps.initCalls.length - 1];
    expect(extInit.amount).toBe(250000);
    expect(extInit.metadata).toMatchObject({ orderReference: extend.body.reference, tier: 'pro', period: 'monthly' });
    const extVerify = await api().get(`/api/v1/payments/verify/${extend.body.reference}`).set(auth(u.token));
    expect(extVerify.status).toBe(200);
    expect(extVerify.body.user.plan).toBe('pro');
    expect(new Date(extVerify.body.user.planRenewsAt).getTime()).toBe(proRenewal + 30 * DAY);
    expect(extVerify.body.order).toMatchObject({ changeType: 'extend', amountDueMinor: 250000, creditMinor: 0 });
    // Webhook for the extension again → idempotent.
    const extHook = await sendWebhook({
      event: 'charge.success',
      data: { id: 881002, status: 'success', reference: extend.body.reference, amount: 250000, currency: 'NGN', metadata: extInit.metadata },
    });
    expect(extHook.status).toBe(200);
    const afterExtHook = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(new Date(afterExtHook.body.user.planRenewsAt).getTime()).toBe(proRenewal + 30 * DAY);
  });

  it('applies credit-covered upgrades for ₦0 immediately, keeps trial days, blocks annual→monthly, and settles pending orders from webhook', async () => {
    const ps = mockPaystack();

    // A) Starter annual with 350 days left → Pro monthly: credit (~₦9,589) covers ₦2,500 fully → ₦0 today + extra days.
    const a = await registerAndVerify();
    await endTrial(a);
    await api().post('/api/v1/payments/dev-set-plan').set(auth(a.token)).send({ plan: 'starter', period: 'annual', days: 350 });
    const qa = await api().get('/api/v1/payments/quotes').query({ period: 'monthly' }).set(auth(a.token));
    const qaPro = qa.body.quotes.pro;
    expect(qaPro.allowed).toBe(true);
    expect(qaPro.changeType).toBe('upgrade');
    expect(qaPro.amountDueMinor).toBe(0);
    expect(qaPro.creditMinor).toBeGreaterThan(900000);
    expect(qaPro.creditDays).toBeGreaterThan(100);
    const zeroBefore = Date.now();
    const zero = await api().post('/api/v1/payments/upgrade').set(auth(a.token)).send({ tier: 'pro', period: 'monthly' });
    expect(zero.status).toBe(200);
    expect(zero.body.applied).toBe(true);
    expect(zero.body.authorizationUrl).toBeNull();
    expect(zero.body.amountDueMinor).toBe(0);
    expect(ps.initCalls.length).toBe(0); // no Paystack checkout needed
    expect(zero.body.user.plan).toBe('pro');
    expect(zero.body.user.entitlements.effectivePlan).toBe('pro');
    const zeroRenewal = new Date(zero.body.user.planRenewsAt).getTime();
    const expectedMs = Math.floor((30 * DAY * zero.body.order.creditMinor) / zero.body.order.listPriceMinor);
    expect(Math.abs(zeroRenewal - (zeroBefore + expectedMs))).toBeLessThan(5000);
    expect(zeroRenewal).toBeGreaterThan(zeroBefore + 100 * DAY);
    expect(zero.body.order).toMatchObject({ changeType: 'upgrade', fromTier: 'starter', toTier: 'pro', amountDueMinor: 0, status: 'applied' });

    // B) Free trial user buying Pro: full price, paid period starts after the trial ends (trial days stay free).
    const b = await registerAndVerify();
    const bMe = await api().get('/api/v1/auth/me').set(auth(b.token));
    const trialEnd = new Date(bMe.body.user.entitlements.trial.endsAt).getTime();
    const qb = await api().get('/api/v1/payments/quotes').query({ period: 'monthly' }).set(auth(b.token));
    expect(qb.body.quotes.pro).toMatchObject({ allowed: true, changeType: 'new', amountDueMinor: 250000, creditMinor: 0, preserveTrial: true });
    expect(new Date(qb.body.quotes.pro.startsAt).getTime()).toBe(trialEnd);
    expect(new Date(qb.body.quotes.pro.renewsAt).getTime()).toBe(trialEnd + 30 * DAY);
    const startB = await api().post('/api/v1/payments/upgrade').set(auth(b.token)).send({ tier: 'pro', period: 'monthly' });
    expect(startB.status).toBe(200);
    expect(startB.body.amountDueMinor).toBe(250000);
    expect(ps.initCalls.length).toBe(1);
    const verifyB = await api().get(`/api/v1/payments/verify/${startB.body.reference}`).set(auth(b.token));
    expect(verifyB.status).toBe(200);
    expect(verifyB.body.user.plan).toBe('pro');
    expect(verifyB.body.user.entitlements.isTrial).toBe(false);
    const newEndB = new Date(verifyB.body.user.planRenewsAt).getTime();
    expect(Math.abs(newEndB - (trialEnd + 30 * DAY))).toBeLessThan(5000);

    // C) Pro annual → Pro monthly is blocked mid-cycle (keeps annual time), while upgrading to Business monthly is allowed.
    const c = await registerAndVerify();
    await endTrial(c);
    await api().post('/api/v1/payments/dev-set-plan').set(auth(c.token)).send({ plan: 'pro', period: 'annual', days: 300 });
    const qcMonthly = await api().get('/api/v1/payments/quotes').query({ period: 'monthly' }).set(auth(c.token));
    expect(qcMonthly.body.quotes.pro.allowed).toBe(false);
    expect(qcMonthly.body.quotes.pro.changeType).toBe('blocked');
    expect(qcMonthly.body.quotes.pro.blockedReason).toMatch(/annual plan ends/i);
    expect(qcMonthly.body.quotes.business.allowed).toBe(true);
    // Pro annual 300 days left = ₦20,547.95 credit → Business monthly ₦7,500 covered in full → ₦0 + 82 days.
    expect(qcMonthly.body.quotes.business.amountDueMinor).toBe(0);
    expect(qcMonthly.body.quotes.business.creditDays).toBeGreaterThan(75);
    const blockC = await api().post('/api/v1/payments/upgrade').set(auth(c.token)).send({ tier: 'pro', period: 'monthly' });
    expect(blockC.status).toBe(409);
    expect(blockC.body.error.code).toBe('PLAN_CHANGE_NOT_ALLOWED');
    expect(ps.initCalls.length).toBe(1); // unchanged — blocked before Paystack

    // D) Webhook-first settlement of a discounted upgrade order; verify afterwards is idempotent.
    const d = await registerAndVerify();
    await endTrial(d);
    await api().post('/api/v1/payments/dev-set-plan').set(auth(d.token)).send({ plan: 'starter', period: 'monthly', days: 10 });
    const startD = await api().post('/api/v1/payments/upgrade').set(auth(d.token)).send({ tier: 'business', period: 'monthly' });
    expect(startD.status).toBe(200);
    expect(startD.body.applied).toBe(false);
    expect(startD.body.creditMinor).toBeGreaterThan(32500);
    expect(startD.body.creditMinor).toBeLessThan(34200);
    expect(startD.body.amountDueMinor).toBe(750000 - startD.body.creditMinor);
    expect(ps.initCalls.length).toBe(2);
    const initD = ps.initCalls[ps.initCalls.length - 1];
    expect(initD.amount).toBe(startD.body.amountDueMinor);
    // A mismatched webhook (too small) must not activate the plan.
    const badHook = await sendWebhook({
      event: 'charge.success',
      data: { id: 882000, status: 'success', reference: startD.body.reference, amount: 100000, currency: 'NGN', metadata: initD.metadata },
    });
    expect(badHook.status).toBe(200);
    const stillStarter = await api().get('/api/v1/auth/me').set(auth(d.token));
    expect(stillStarter.body.user.plan).toBe('starter');
    // Correct webhook settles the discounted order.
    const hookD = await sendWebhook({
      event: 'charge.success',
      data: { id: 882001, status: 'success', reference: startD.body.reference, amount: initD.amount, currency: 'NGN', metadata: initD.metadata },
    });
    expect(hookD.status).toBe(200);
    const meD = await api().get('/api/v1/auth/me').set(auth(d.token));
    expect(meD.body.user.plan).toBe('business');
    expect(meD.body.user.entitlements.effectivePlan).toBe('business');
    const renewalD = new Date(meD.body.user.planRenewsAt).getTime();
    expect(renewalD).toBeGreaterThan(Date.now() + 29 * DAY);
    expect(renewalD).toBeLessThan(Date.now() + 31 * DAY);
    const verifyD = await api().get(`/api/v1/payments/verify/${startD.body.reference}`).set(auth(d.token));
    expect(verifyD.status).toBe(200);
    expect(verifyD.body.order).toMatchObject({ changeType: 'upgrade', fromTier: 'starter', toTier: 'business', creditMinor: startD.body.creditMinor, amountDueMinor: startD.body.amountDueMinor, status: 'applied' });
    expect(new Date(verifyD.body.user.planRenewsAt).getTime()).toBe(renewalD);
  }, 60000);
});

describe('Server-side PDF generation', () => {
  function binaryParser(res, callback) {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  }

  function postPdf(url, token, body = {}) {
    let req = api().post(url).buffer(true).parse(binaryParser);
    if (token) req = req.set(auth(token));
    return req.send(body);
  }

  function mediaBox(buffer) {
    const text = buffer.toString('latin1');
    const m = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(text);
    return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
  }

  it('renders A4 & 80mm thermal receipt PDFs via headless Chromium, with caching and access control', async () => {
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    const prevBase = process.env.PDF_BASE_URL;
    const prevCache = process.env.PDF_CACHE_DIR;
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-pdf-cache-'));
    process.env.PDF_BASE_URL = `http://127.0.0.1:${port}`;
    process.env.PDF_CACHE_DIR = cacheDir;
    try {
      const u = await registerAndVerify();
      await setupBusiness(u.token);
      const created = await createInvoice(u.token, {
        items: [{ description: 'Cement (50kg bag)', quantity: 10, unitPriceMinor: 950000 }],
        discountMinor: 0,
        vatRate: 0,
      });
      expect(created.status).toBe(201);
      const inv = created.body.invoice;
      const slug = inv.publicSlug;

      // 1) Owner PDF (A4, classic layout)
      const ownerPdf = await postPdf(`/api/v1/invoices/${inv.id}/pdf`, u.token);
      if (ownerPdf.status === 503 && ownerPdf.body.toString('latin1').includes('PDF_RENDERER_UNAVAILABLE')) {
        // No Chrome/Edge/Chromium on this machine — the UI silently falls back to on-device PDFs.
        return;
      }
      expect(ownerPdf.status).toBe(200);
      expect(ownerPdf.headers['content-type']).toContain('application/pdf');
      expect(ownerPdf.headers['content-disposition']).toBe('attachment; filename="INV-0001-Adeola-Furniture-Stores.pdf"');
      expect(ownerPdf.headers['x-pdf-cached']).toBe('false');
      expect(Buffer.isBuffer(ownerPdf.body)).toBe(true);
      expect(ownerPdf.body.length).toBeGreaterThan(2000);
      expect(ownerPdf.body.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      const a4 = mediaBox(ownerPdf.body);
      expect(a4).toBeTruthy();
      expect(a4.width).toBeGreaterThan(590);
      expect(a4.width).toBeLessThan(600);
      expect(a4.height).toBeGreaterThan(835);
      expect(a4.height).toBeLessThan(850);

      // Second call → identical bytes served from the PDF cache.
      const cachedPdf = await postPdf(`/api/v1/invoices/${inv.id}/pdf`, u.token);
      expect(cachedPdf.status).toBe(200);
      expect(cachedPdf.headers['x-pdf-cached']).toBe('true');
      expect(Buffer.compare(ownerPdf.body, cachedPdf.body)).toBe(0);

      // 2) Public PDF with an ephemeral download-only signature (never persisted on the invoice).
      const publicPdf = await postPdf(`/api/v1/public/invoices/${slug}/pdf`, null, {
        customerSignature: { displayName: 'Adeola Stores', style: 'minimal' },
      });
      expect(publicPdf.status).toBe(200);
      expect(publicPdf.headers['content-type']).toContain('application/pdf');
      expect(publicPdf.body.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      const pubBox = mediaBox(publicPdf.body);
      expect(pubBox.width).toBeGreaterThan(590);
      const ownerAfter = await api().get(`/api/v1/invoices/${inv.id}`).set(auth(u.token));
      expect(ownerAfter.body.invoice.customerSignature).toBeNull();

      // Invalid signature payload is rejected before rendering.
      const badSig = await postPdf(`/api/v1/public/invoices/${slug}/pdf`, null, { customerSignature: { displayName: '' } });
      expect(badSig.status).toBe(422);

      // 3) Access control and link lifecycle
      const stranger = await registerAndVerify();
      expect((await postPdf(`/api/v1/invoices/${inv.id}/pdf`, stranger.token)).status).toBe(404);
      expect((await postPdf(`/api/v1/invoices/${inv.id}/pdf`, null)).status).toBe(401);
      expect((await postPdf('/api/v1/public/invoices/doesnotexist/pdf', null)).status).toBe(404);
      await api().post(`/api/v1/invoices/${inv.id}/revoke-link`).set(auth(u.token));
      expect((await postPdf(`/api/v1/public/invoices/${slug}/pdf`, null)).status).toBe(410);
      // The owner can still download their own receipt after stopping the customer link.
      expect((await postPdf(`/api/v1/invoices/${inv.id}/pdf`, u.token)).status).toBe(200);

      // 4) Thermal layout → single 80mm-wide page (80mm ≈ 226.8pt)
      const t = await registerAndVerify();
      await setupBusiness(t.token, {
        templateConfig: { ...businessPayload().templateConfig, layoutStyle: 'thermal-pos' },
      });
      const thermalInv = await createInvoice(t.token, {
        items: [{ description: 'Ankara fabric (yard)', quantity: 6, unitPriceMinor: 350000 }],
        discountMinor: 0,
        vatRate: 0,
      });
      expect(thermalInv.status).toBe(201);
      const thermalPdf = await postPdf(`/api/v1/public/invoices/${thermalInv.body.invoice.publicSlug}/pdf`, null);
      expect(thermalPdf.status).toBe(200);
      const box = mediaBox(thermalPdf.body);
      expect(box).toBeTruthy();
      expect(box.width).toBeGreaterThan(223);
      expect(box.width).toBeLessThan(231);
      expect(box.height).toBeGreaterThan(200);

      // 5) Premium Business design (Heritage Booklet) → A4 PDF via the same headless renderer
      const premium = await registerAndVerify();
      await api().post('/api/v1/payments/dev-set-plan').set(auth(premium.token)).send({ plan: 'business' });
      const premiumBiz = await api()
        .put('/api/v1/business')
        .set(auth(premium.token))
        .send(businessPayload({ templateConfig: { ...businessPayload().templateConfig, layoutStyle: 'heritage-booklet' } }));
      expect(premiumBiz.status).toBe(200);
      const premiumInv = await createInvoice(premium.token, {
        items: [{ description: 'Smart TV 43 inch', quantity: 1, unitPriceMinor: 32000000 }],
        discountMinor: 0,
        vatRate: 7.5,
      });
      expect(premiumInv.status).toBe(201);
      expect(premiumInv.body.invoice.businessSnapshot.templateConfig.layoutStyle).toBe('heritage-booklet');
      const premiumPdf = await postPdf(`/api/v1/public/invoices/${premiumInv.body.invoice.publicSlug}/pdf`, null);
      expect(premiumPdf.status).toBe(200);
      expect(premiumPdf.headers['content-type']).toContain('application/pdf');
      expect(premiumPdf.headers['x-pdf-cached']).toBe('false');
      const premiumBox = mediaBox(premiumPdf.body);
      expect(premiumBox).toBeTruthy();
      expect(premiumBox.width).toBeGreaterThan(590);
      expect(premiumBox.width).toBeLessThan(600);
    } finally {
      if (prevBase === undefined) delete process.env.PDF_BASE_URL;
      else process.env.PDF_BASE_URL = prevBase;
      if (prevCache === undefined) delete process.env.PDF_CACHE_DIR;
      else process.env.PDF_CACHE_DIR = prevCache;
      // Close the shared headless browser first so its keep-alive sockets don't hold the test server open.
      if (pdfModule) await pdfModule.closeBrowser().catch(() => {});
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }, 240000);
});

describe('Team & locations (Business plan + active 14-day Pro trial)', () => {
  let emailSeq = 0;
  function uniqueEmail(prefix = 'staff') {
    emailSeq += 1;
    return `${prefix}.${Date.now()}.${emailSeq}@example.com`;
  }

  async function postLocation(token, overrides = {}) {
    return api()
      .post('/api/v1/team/locations')
      .set(auth(token))
      .send({ name: 'Lekki Branch', address: '12 Admiralty Way, Lekki', phone: '08030001111', ...overrides });
  }

  async function postStaff(token, overrides = {}) {
    const email = overrides.email || uniqueEmail();
    const password = overrides.password || 'TempPass123!';
    const res = await api()
      .post('/api/v1/team/staff')
      .set(auth(token))
      .send({
        fullName: 'Ada Receptionist',
        phone: overrides.phone,
        locationIds: overrides.locationIds || [],
        ...overrides,
        email,
        password,
      });
    return { res, email, password };
  }

  async function staffLoginAndSetPassword(email, tempPassword, newPassword = 'StaffPass123!') {
    const login = await api().post('/api/v1/auth/login').send({ identifier: email, password: tempPassword });
    expect(login.status).toBe(200);
    expect(login.body.user.accountType).toBe('staff');
    expect(login.body.user.mustChangePassword).toBe(true);
    const blocked = await api().get('/api/v1/invoices').set(auth(login.body.accessToken));
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const changed = await api()
      .post('/api/v1/users/me/password')
      .set(auth(login.body.accessToken))
      .send({ currentPassword: tempPassword, newPassword });
    expect(changed.status).toBe(200);
    expect(changed.body.user.mustChangePassword).toBe(false);
    return {
      token: changed.body.accessToken,
      refreshToken: changed.body.refreshToken,
      user: changed.body.user,
      loginUser: login.body.user,
    };
  }

  it('lets a trial account create locations & staff, with 3-location and 5-staff limits', async () => {
    const u = await registerAndVerify();
    expect(u.user.entitlements.isTrial).toBe(true);
    expect(u.user.entitlements.features.teamManagement).toBe(true);

    const before = await api().get('/api/v1/team').set(auth(u.token));
    expect(before.status).toBe(200);
    expect(before.body.team).toMatchObject({
      enabled: true,
      isTrial: true,
      limits: { staff: 5, locations: 3 },
      usage: { staff: 0, locations: 0 },
    });

    await setupBusiness(u.token);
    const locs = [];
    for (let i = 0; i < 3; i++) {
      const r = await postLocation(u.token, { name: `Branch ${i + 1}` });
      expect(r.status).toBe(201);
      expect(r.body.location.name).toBe(`Branch ${i + 1}`);
      locs.push(r.body.location);
    }
    const fourth = await postLocation(u.token, { name: 'Branch 4' });
    expect(fourth.status).toBe(403);
    expect(fourth.body.error.code).toBe('TEAM_LIMIT_REACHED');

    const missingLoc = await postStaff(u.token, { locationIds: [] });
    expect(missingLoc.res.status).toBe(422);
    expect(missingLoc.res.body.error.fields.locationIds).toBeTruthy();

    const created = [];
    for (let i = 0; i < 5; i++) {
      const s = await postStaff(u.token, {
        fullName: `Staffer ${i + 1}`,
        email: uniqueEmail(`staff${i}`),
        locationIds: [locs[i % 3].id],
      });
      expect(s.res.status).toBe(201);
      expect(s.res.body.staff).toMatchObject({
        fullName: `Staffer ${i + 1}`,
        role: 'receptionist',
        status: 'active',
        mustChangePassword: true,
      });
      expect(s.res.body.staff.locationIds).toEqual([locs[i % 3].id]);
      expect(s.res.body.staff.passwordHash).toBeUndefined();
      created.push(s);
    }
    const sixth = await postStaff(u.token, { locationIds: [locs[0].id] });
    expect(sixth.res.status).toBe(403);
    expect(sixth.res.body.error.code).toBe('TEAM_LIMIT_REACHED');

    const after = await api().get('/api/v1/team').set(auth(u.token));
    expect(after.body.team.usage).toEqual({ staff: 5, locations: 3 });
    expect(after.body.team.staff).toHaveLength(5);

    const dup = await api()
      .post('/api/v1/team/staff')
      .set(auth(u.token))
      .send({ fullName: 'Dup Staff', email: created[0].email, locationIds: [locs[0].id], password: 'TempPass123!' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_TAKEN');
  }, 90000);

  it('generates short, unique login-only emails for staff from name, branch and business while keeping manual emails', async () => {
    const u = await registerAndVerify({ fullName: 'Owner Email' });
    await setupBusiness(u.token, { businessName: 'Visual Prints Ltd' });
    const lekki = (await postLocation(u.token, { name: 'Lekki Branch' })).body.location;

    // Auto-generated: Ada Okafor + Lekki Branch + Visual Prints Ltd
    const first = await api()
      .post('/api/v1/team/staff')
      .set(auth(u.token))
      .send({ fullName: 'Ada Okafor', locationIds: [lekki.id], password: 'TempPass123!', generateEmail: true });
    expect(first.status).toBe(201);
    expect(first.body.staff.email).toBe('ada.lekki@visualprints.receipts.online');
    expect(first.body.staff.emailAutoGenerated).toBe(true);

    // Same name + branch + business gets a numeric suffix; manual emails still work
    const second = await api()
      .post('/api/v1/team/staff')
      .set(auth(u.token))
      .send({ fullName: 'Ada Okafor', locationIds: [lekki.id], password: 'TempPass123!', generateEmail: true });
    expect(second.status).toBe(201);
    expect(second.body.staff.email).toBe('ada.lekki2@visualprints.receipts.online');
    const manualEmail = uniqueEmail('manualstaff');
    const manual = await api()
      .post('/api/v1/team/staff')
      .set(auth(u.token))
      .send({ fullName: 'Manual Staff', email: manualEmail, locationIds: [lekki.id], password: 'TempPass123!' });
    expect(manual.status).toBe(201);
    expect(manual.body.staff.email).toBe(manualEmail);
    expect(manual.body.staff.emailAutoGenerated).toBe(false);

    // Overview exposes business name + auto flag for the form preview / staff list
    const overview = await api().get('/api/v1/team').set(auth(u.token));
    expect(overview.body.team.businessName).toBe('Visual Prints Ltd');
    expect(overview.body.team.staff.find((s) => s.email === first.body.staff.email).emailAutoGenerated).toBe(true);

    // Staff signs in with the generated email; it is login-only, so email-based forgot-password is blocked
    const login = await api()
      .post('/api/v1/auth/login')
      .send({ identifier: 'ada.lekki@visualprints.receipts.online', password: 'TempPass123!' });
    expect(login.status).toBe(200);
    expect(login.body.user).toMatchObject({ accountType: 'staff', emailAutoGenerated: true, mustChangePassword: true });
    const forgotAuto = await api()
      .post('/api/v1/auth/forgot-password')
      .send({ identifier: 'ada.lekki@visualprints.receipts.online' });
    expect(forgotAuto.status).toBe(422);
    expect(forgotAuto.body.error.code).toBe('STAFF_EMAIL_AUTO');
    expect(forgotAuto.body.error.message).toMatch(/business owner/i);

    // Owner resets the password from Team & locations as usual
    const reset = await api()
      .post(`/api/v1/team/staff/${first.body.staff.id}/reset-password`)
      .set(auth(u.token))
      .send({ password: 'ResetTemp456!' });
    expect(reset.status).toBe(200);
    const loginAfterReset = await api()
      .post('/api/v1/auth/login')
      .send({ identifier: 'ada.lekki@visualprints.receipts.online', password: 'ResetTemp456!' });
    expect(loginAfterReset.status).toBe(200);

    // Manual staff email keeps the normal forgot-password flow
    const forgotManual = await api().post('/api/v1/auth/forgot-password').send({ identifier: manualEmail });
    expect(forgotManual.status).toBe(200);

    // Missing email without generateEmail is still rejected with a field error
    const missing = await api()
      .post('/api/v1/team/staff')
      .set(auth(u.token))
      .send({ fullName: 'No Email', locationIds: [lekki.id], password: 'TempPass123!' });
    expect(missing.status).toBe(422);
    expect(missing.body.error.fields.email).toBeTruthy();
  });

  it('lets staff sign in with email + temporary password, forces a password change, and blocks owner-only areas', async () => {
    const u = await registerAndVerify({ fullName: 'Owner One' });
    await setupBusiness(u.token);
    const loc = (await postLocation(u.token, { name: 'Lekki Branch' })).body.location;
    const { res: created, email, password } = await postStaff(u.token, {
      fullName: 'Ada Receptionist',
      locationIds: [loc.id],
      phone: '08031112222',
    });
    expect(created.status).toBe(201);
    expect(created.body.team.usage.staff).toBe(1);

    // Staff sign in with email, never phone/OTP
    const badLogin = await api().post('/api/v1/auth/login').send({ identifier: '08031112222', password });
    expect(badLogin.status).toBe(401);
    const otpReq = await api().post('/api/v1/auth/otp/request').send({ phone: '08031112222' });
    expect(otpReq.status).toBe(403);
    expect(otpReq.body.error.code).toBe('STAFF_EMAIL_LOGIN_ONLY');

    const login = await api().post('/api/v1/auth/login').send({ identifier: email, password });
    expect(login.status).toBe(200);
    expect(login.body.user).toMatchObject({ accountType: 'staff', mustChangePassword: true, email });
    expect(login.body.user.phone).toBe('+2348031112222');
    expect(login.body.user.staff).toMatchObject({
      role: 'receptionist',
      status: 'active',
      locationIds: [loc.id],
    });
    // Inherits the owner's trial entitlements (including Team & locations)
    expect(login.body.user.entitlements.isTrial).toBe(true);
    expect(login.body.user.entitlements.features.teamManagement).toBe(true);
    expect(login.body.user.entitlements.features.customBranding).toBe(true);

    // Blocked from the workspace until the temporary password is changed
    const blocked = await api().get('/api/v1/invoices').set(auth(login.body.accessToken));
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const meBefore = await api().get('/api/v1/auth/me').set(auth(login.body.accessToken));
    expect(meBefore.status).toBe(200);
    expect(meBefore.body.user.mustChangePassword).toBe(true);

    const changed = await api()
      .post('/api/v1/users/me/password')
      .set(auth(login.body.accessToken))
      .send({ currentPassword: password, newPassword: 'StaffPass123!' });
    expect(changed.status).toBe(200);
    expect(changed.body.user.mustChangePassword).toBe(false);
    expect(changed.body.accessToken).toBeTruthy();
    const token = changed.body.accessToken;

    const list = await api().get('/api/v1/invoices').set(auth(token));
    expect(list.status).toBe(200);
    expect(list.body.items).toEqual([]);

    const biz = await api().get('/api/v1/business').set(auth(token));
    expect(biz.status).toBe(200);
    expect(biz.body.business.businessName).toBe('Chinedu & Sons Building Materials');
    expect(biz.body.business.locations.map((l) => l.id)).toEqual([loc.id]);

    // Owner-only areas are blocked for staff
    const forbidden = [
      ['put', '/api/v1/business', businessPayload()],
      ['post', '/api/v1/business/media', { kind: 'logo', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` }],
      ['get', '/api/v1/business/payment-account'],
      ['get', '/api/v1/invoices/stats'],
      ['get', '/api/v1/invoices/export.csv'],
      ['get', '/api/v1/payments/quotes'],
      ['post', '/api/v1/team/locations', { name: 'Nope' }],
      ['get', '/api/v1/users/me/export'],
      ['delete', '/api/v1/users/me', { password: 'StaffPass123!' }],
    ];
    for (const [method, path, body] of forbidden) {
      let req = api()[method](path).set(auth(token));
      if (body !== undefined) req = req.send(body);
      const r = await req;
      expect(r.status).toBe(403);
    }
  }, 90000);

  it('records location + issuer attribution, scopes receptionists to their locations, and keeps staff details private', async () => {
    const u = await registerAndVerify({ fullName: 'Owner Two' });
    await setupBusiness(u.token);
    const lekki = (
      await postLocation(u.token, { name: 'Lekki Branch', address: '12 Admiralty Way, Lekki', phone: '08030001111' })
    ).body.location;
    const ikeja = (
      await postLocation(u.token, { name: 'Ikeja Branch', address: '5 Allen Avenue, Ikeja', phone: '08030002222' })
    ).body.location;
    const ada = await postStaff(u.token, {
      fullName: 'Ada Receptionist',
      email: uniqueEmail('ada'),
      phone: '08031110001',
      locationIds: [lekki.id],
    });
    expect(ada.res.status).toBe(201);
    const bola = await postStaff(u.token, {
      fullName: 'Bola Receptionist',
      email: uniqueEmail('bola'),
      phone: '08031110002',
      locationIds: [ikeja.id],
    });
    expect(bola.res.status).toBe(201);
    const adaSession = await staffLoginAndSetPassword(ada.email, ada.password);
    const bolaSession = await staffLoginAndSetPassword(bola.email, bola.password);

    // Staff must issue from their own assigned location
    const noLoc = await api()
      .post('/api/v1/invoices')
      .set(auth(adaSession.token))
      .send(invoicePayload({ locationId: undefined }));
    expect(noLoc.status).toBe(422);
    expect(noLoc.body.error.fields.locationId).toBeTruthy();
    const wrongLoc = await api()
      .post('/api/v1/invoices')
      .set(auth(adaSession.token))
      .send(invoicePayload({ locationId: ikeja.id }));
    expect(wrongLoc.status).toBe(403);
    expect(wrongLoc.body.error.code).toBe('LOCATION_FORBIDDEN');

    // Ada issues a receipt at Lekki
    const receipt = await api()
      .post('/api/v1/invoices')
      .set(auth(adaSession.token))
      .send(
        invoicePayload({
          documentType: 'RECEIPT',
          locationId: lekki.id,
          customer: { name: 'Walk-in Customer', phone: '08029990000', email: '', address: '' },
          items: [{ description: 'Ankara fabric', quantity: 2, unitPriceMinor: 500000 }],
          discountMinor: 0,
          vatRate: 0,
        })
      );
    expect(receipt.status).toBe(201);
    const rec = receipt.body.invoice;
    expect(rec.userId).toBe(u.user.id);
    expect(rec.locationId).toBe(lekki.id);
    expect(rec.locationName).toBe('Lekki Branch');
    expect(rec.issuedBy).toMatchObject({ fullName: 'Ada Receptionist', role: 'receptionist' });
    expect(String(rec.issuedBy.userId)).toBe(adaSession.user.id);
    expect(rec.businessSnapshot.location).toMatchObject({
      name: 'Lekki Branch',
      address: '12 Admiralty Way, Lekki',
    });
    expect(rec.businessSnapshot.location.phone).toMatch(/8030001111$/);

    // Public payload exposes the branch contact details, never the staff member
    const pub = await api().get(`/api/v1/public/invoices/${rec.publicSlug}`);
    expect(pub.status).toBe(200);
    expect(pub.body.business.location).toEqual(rec.businessSnapshot.location);
    expect(pub.body.invoice.issuedBy).toBeUndefined();
    expect(pub.body.business.issuedBy).toBeUndefined();
    expect(JSON.stringify(pub.body)).not.toContain('Ada Receptionist');
    expect(JSON.stringify(pub.body)).not.toContain(ada.email);

    // Owner issues receipts at Lekki, Ikeja and the main office
    const ownerLekki = await createInvoice(u.token, {
      locationId: lekki.id,
      items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 1000000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(ownerLekki.status).toBe(201);
    expect(ownerLekki.body.invoice.issuedBy).toMatchObject({ fullName: 'Owner Two', role: 'owner' });
    const ownerIkeja = await createInvoice(u.token, {
      locationId: ikeja.id,
      items: [{ description: 'Paint', quantity: 1, unitPriceMinor: 700000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(ownerIkeja.status).toBe(201);
    expect(ownerIkeja.body.invoice.locationName).toBe('Ikeja Branch');
    const ownerMain = await createInvoice(u.token, {
      items: [{ description: 'Service', quantity: 1, unitPriceMinor: 300000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    expect(ownerMain.status).toBe(201);
    expect(ownerMain.body.invoice.locationId).toBeNull();
    expect(ownerMain.body.invoice.businessSnapshot.location).toBeNull();

    // Owner sees every receipt and can filter by location or issuer
    const all = await api().get('/api/v1/invoices').set(auth(u.token));
    expect(all.body.total).toBe(4);
    const ownerListLekki = await api().get(`/api/v1/invoices?locationId=${lekki.id}`).set(auth(u.token));
    expect(ownerListLekki.body.total).toBe(2);
    const byAda = await api().get(`/api/v1/invoices?issuedBy=${adaSession.user.id}`).set(auth(u.token));
    expect(byAda.body.total).toBe(1);
    expect(byAda.body.items[0].id).toBe(rec.id);
    expect(byAda.body.items[0]).toMatchObject({
      locationName: 'Lekki Branch',
      issuedBy: { fullName: 'Ada Receptionist', role: 'receptionist' },
    });
    const byMe = await api().get('/api/v1/invoices?issuedBy=me').set(auth(u.token));
    expect(byMe.body.total).toBe(3); // ownerLekki + ownerIkeja + ownerMain

    // Staff lists are location-scoped: Ada sees Lekki (2), Bola sees Ikeja (1)
    const adaList = await api().get('/api/v1/invoices').set(auth(adaSession.token));
    expect(adaList.status).toBe(200);
    expect(adaList.body.total).toBe(2);
    expect(new Set(adaList.body.items.map((i) => i.id))).toEqual(new Set([rec.id, ownerLekki.body.invoice.id]));
    const adaMine = await api().get('/api/v1/invoices?issuedBy=me').set(auth(adaSession.token));
    expect(adaMine.body.total).toBe(1);
    expect(adaMine.body.items[0].id).toBe(rec.id);
    const bolaList = await api().get('/api/v1/invoices').set(auth(bolaSession.token));
    expect(bolaList.body.total).toBe(1);
    expect(bolaList.body.items[0].id).toBe(ownerIkeja.body.invoice.id);
    const bolaCross = await api().get('/api/v1/invoices?locationId=' + lekki.id).set(auth(bolaSession.token));
    expect(bolaCross.status).toBe(403);
    expect(bolaCross.body.error.code).toBe('LOCATION_FORBIDDEN');
    const bolaTrash = await api().get('/api/v1/invoices?trash=1').set(auth(bolaSession.token));
    expect(bolaTrash.status).toBe(403);

    // Cross-location access is impossible (404 hides existence)
    const bolaPeek = await api().get(`/api/v1/invoices/${rec.id}`).set(auth(bolaSession.token));
    expect(bolaPeek.status).toBe(404);
    const bolaPay = await api()
      .post(`/api/v1/invoices/${ownerLekki.body.invoice.id}/payments`)
      .set(auth(bolaSession.token))
      .send({ full: true, method: 'cash' });
    expect(bolaPay.status).toBe(404);

    // Ada can record a payment on an unpaid invoice from her own location (front-desk flow)
    const paid = await api()
      .post(`/api/v1/invoices/${ownerLekki.body.invoice.id}/payments`)
      .set(auth(adaSession.token))
      .send({ full: true, method: 'cash' });
    expect(paid.status).toBe(201);
    expect(paid.body.invoice.status).toBe('PAID');
    expect(paid.body.invoice.documentType).toBe('RECEIPT');
    expect(paid.body.invoice.issuedBy.fullName).toBe('Owner Two'); // issuer unchanged by payment recording
    const paymentId = paid.body.invoice.payments[0]._id;

    // Receptionists cannot edit/delete/void/reverse finalized receipts (owner only)
    const editAttempt = await api()
      .put(`/api/v1/invoices/${ownerLekki.body.invoice.id}`)
      .set(auth(adaSession.token))
      .send(invoicePayload({ locationId: lekki.id }));
    expect(editAttempt.status).toBe(403);
    expect(editAttempt.body.error.code).toBe('STAFF_FORBIDDEN');
    const deleteAttempt = await api().delete(`/api/v1/invoices/${ownerLekki.body.invoice.id}`).set(auth(adaSession.token));
    expect(deleteAttempt.status).toBe(403);
    const reverseAttempt = await api()
      .post(`/api/v1/invoices/${ownerLekki.body.invoice.id}/payments/${paymentId}/reverse`)
      .set(auth(adaSession.token));
    expect(reverseAttempt.status).toBe(403);
    const revokeAttempt = await api().post(`/api/v1/invoices/${rec.id}/revoke-link`).set(auth(adaSession.token));
    expect(revokeAttempt.status).toBe(403);

    // Staff drafts are private to that staff login and finalize cleanly under the owner's business
    const draftKey = `staff-draft-${Date.now()}`;
    const draftSave = await api()
      .post('/api/v1/invoices/drafts')
      .set(auth(adaSession.token))
      .send({ draftKey, data: { customerName: 'Draft Customer' } });
    expect(draftSave.status).toBe(200);
    const draftPayload = invoicePayload({
      documentType: 'RECEIPT',
      locationId: lekki.id,
      draftKey,
      clientRequestId: `staff-req-${Date.now()}`,
      customer: { name: 'Draft Customer', phone: '', email: '', address: '' },
      items: [{ description: 'Tailoring', quantity: 1, unitPriceMinor: 400000 }],
      discountMinor: 0,
      vatRate: 0,
    });
    const draftFinal = await api().post('/api/v1/invoices').set(auth(adaSession.token)).send(draftPayload);
    expect(draftFinal.status).toBe(201);
    expect(draftFinal.body.invoice.issuedBy.fullName).toBe('Ada Receptionist');
    expect(draftFinal.body.invoice.userId).toBe(u.user.id);
    const draftReplay = await api().post('/api/v1/invoices').set(auth(adaSession.token)).send(draftPayload);
    expect(draftReplay.status).toBe(200);
    expect(draftReplay.body.invoice.id).toBe(draftFinal.body.invoice.id);
  }, 90000);

  it('gates team access to Business or the trial, suspends staff when it lapses, and lets the owner disable/reset/remove staff', async () => {
    const u = await registerAndVerify({ fullName: 'Owner Three' });
    await setupBusiness(u.token);
    // Trial allows team creation + staff login
    const loc = (await postLocation(u.token, { name: 'Aba Branch' })).body.location;
    const ada = await postStaff(u.token, {
      fullName: 'Ada Aba',
      email: uniqueEmail('ada.aba'),
      locationIds: [loc.id],
    });
    const session = await staffLoginAndSetPassword(ada.email, ada.password);

    // End trial → Free: team locked, existing staff suspended
    await endTrial(u);
    const meFree = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(meFree.body.user.entitlements.isTrial).toBe(false);
    expect(meFree.body.user.entitlements.features.teamManagement).toBe(false);
    const teamFree = await api().get('/api/v1/team').set(auth(u.token));
    expect(teamFree.status).toBe(200);
    expect(teamFree.body.team).toMatchObject({ enabled: false, usage: { staff: 1, locations: 1 } });
    const lockedLoc = await postLocation(u.token, { name: 'Blocked Branch' });
    expect(lockedLoc.status).toBe(403);
    expect(lockedLoc.body.error.code).toBe('TEAM_FEATURE_REQUIRED');
    expect(lockedLoc.body.error.meta.requiredPlan).toBe('business');
    const lockedStaff = await postStaff(u.token, { locationIds: [loc.id] });
    expect(lockedStaff.res.status).toBe(403);
    expect(lockedStaff.res.body.error.code).toBe('TEAM_FEATURE_REQUIRED');
    const staffBlocked = await api().get('/api/v1/invoices').set(auth(session.token));
    expect(staffBlocked.status).toBe(403);
    expect(staffBlocked.body.error.code).toBe('TEAM_INACTIVE');
    const staffLoginBlocked = await api().post('/api/v1/auth/login').send({ identifier: ada.email, password: 'StaffPass123!' });
    expect(staffLoginBlocked.status).toBe(403);
    expect(staffLoginBlocked.body.error.code).toBe('TEAM_INACTIVE');

    // Paid Pro does NOT include Team & locations
    await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'pro' });
    const mePro = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(mePro.body.user.entitlements.effectivePlan).toBe('pro');
    expect(mePro.body.user.entitlements.features.teamManagement).toBe(false);
    expect((await postLocation(u.token, { name: 'Still Blocked' })).status).toBe(403);
    expect((await api().get('/api/v1/invoices').set(auth(session.token))).status).toBe(403);

    // Business plan unlocks team again (existing staff + new locations)
    await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'business' });
    const meBiz = await api().get('/api/v1/auth/me').set(auth(u.token));
    expect(meBiz.body.user.entitlements.features.teamManagement).toBe(true);
    const teamBiz = await api().get('/api/v1/team').set(auth(u.token));
    expect(teamBiz.body.team.enabled).toBe(true);
    const loc2 = await postLocation(u.token, { name: 'Aba Road Branch' });
    expect(loc2.status).toBe(201);
    const staffWorks = await api().get('/api/v1/invoices').set(auth(session.token));
    expect(staffWorks.status).toBe(200);

    // Disable → immediate block + no login; re-enable restores access
    const staffId = session.user.id;
    const disabled = await api().patch(`/api/v1/team/staff/${staffId}`).set(auth(u.token)).send({ status: 'disabled' });
    expect(disabled.status).toBe(200);
    expect(disabled.body.staff.status).toBe('disabled');
    const blockedDisabled = await api().get('/api/v1/invoices').set(auth(session.token));
    expect(blockedDisabled.status).toBe(403);
    expect(blockedDisabled.body.error.code).toBe('STAFF_DISABLED');
    const loginDisabled = await api().post('/api/v1/auth/login').send({ identifier: ada.email, password: 'StaffPass123!' });
    expect(loginDisabled.status).toBe(403);
    expect(loginDisabled.body.error.code).toBe('STAFF_DISABLED');
    const enabled = await api()
      .patch(`/api/v1/team/staff/${staffId}`)
      .set(auth(u.token))
      .send({ status: 'active', fullName: 'Ada Updated', locationIds: [loc.id, loc2.body.location.id] });
    expect(enabled.status).toBe(200);
    expect(enabled.body.staff.fullName).toBe('Ada Updated');
    expect(enabled.body.staff.locationIds).toHaveLength(2);
    const loginAgain = await api().post('/api/v1/auth/login').send({ identifier: ada.email, password: 'StaffPass123!' });
    expect(loginAgain.status).toBe(200);

    // Owner password reset invalidates the old password and forces a fresh temporary password
    const resetPw = await api()
      .post(`/api/v1/team/staff/${staffId}/reset-password`)
      .set(auth(u.token))
      .send({ password: 'ResetTemp456!' });
    expect(resetPw.status).toBe(200);
    expect(resetPw.body.staff.mustChangePassword).toBe(true);
    const oldPw = await api().post('/api/v1/auth/login').send({ identifier: ada.email, password: 'StaffPass123!' });
    expect(oldPw.status).toBe(401);
    const afterReset = await staffLoginAndSetPassword(ada.email, 'ResetTemp456!', 'FinalPass789!');

    // Remove staff: receipts keep their attribution, the login stops working, and the seat is freed
    const lastReceipt = await api()
      .post('/api/v1/invoices')
      .set(auth(afterReset.token))
      .send(
        invoicePayload({
          documentType: 'RECEIPT',
          locationId: loc.id,
          customer: { name: 'Final Customer', phone: '', email: '', address: '' },
          items: [{ description: 'Item', quantity: 1, unitPriceMinor: 100000 }],
          discountMinor: 0,
          vatRate: 0,
        })
      );
    expect(lastReceipt.status).toBe(201);
    const removed = await api().delete(`/api/v1/team/staff/${staffId}`).set(auth(u.token));
    expect(removed.status).toBe(200);
    expect(removed.body.team.usage.staff).toBe(0);
    const removedAccess = await api().get('/api/v1/invoices').set(auth(afterReset.token));
    expect(removedAccess.status).toBe(401);
    const removedLogin = await api().post('/api/v1/auth/login').send({ identifier: ada.email, password: 'FinalPass789!' });
    expect(removedLogin.status).toBe(401);

    const ownerList = await api().get('/api/v1/invoices').set(auth(u.token));
    expect(ownerList.body.total).toBe(1);
    expect(ownerList.body.items[0].issuedBy.fullName).toBe('Ada Updated');
    expect(ownerList.body.items[0].locationName).toBe('Aba Branch');
    // The freed seat can be reused
    const replacement = await postStaff(u.token, { fullName: 'New Receptionist', locationIds: [loc.id] });
    expect(replacement.res.status).toBe(201);
  }, 90000);

  it('handles location edits safely (frozen receipts, reassignment needed) and exports location/issuer columns for Business', async () => {
    const u = await registerAndVerify({ fullName: 'Owner Four' });
    await setupBusiness(u.token);
    const l1 = (
      await postLocation(u.token, { name: 'Yaba Branch', address: '1 Herbert Macaulay Way', phone: '08035550001' })
    ).body.location;
    const l2 = (await postLocation(u.token, { name: 'Surulere Branch' })).body.location;
    const profile = await api().get('/api/v1/business').set(auth(u.token));
    expect(profile.body.business.locations).toHaveLength(2);

    const s = await postStaff(u.token, {
      fullName: 'Chidi Clerk',
      email: uniqueEmail('chidi'),
      locationIds: [l1.id],
    });
    const staffId = s.res.body.staff.id;
    const staffSession = await staffLoginAndSetPassword(s.email, s.password);

    await endTrial(u);
    await api().post('/api/v1/payments/dev-set-plan').set(auth(u.token)).send({ plan: 'business' });

    // Staff receipt at Yaba
    const inv = await api()
      .post('/api/v1/invoices')
      .set(auth(staffSession.token))
      .send(
        invoicePayload({
          documentType: 'RECEIPT',
          locationId: l1.id,
          customer: { name: 'Yaba Buyer', phone: '', email: '', address: '' },
          items: [{ description: 'Rice bag', quantity: 1, unitPriceMinor: 1200000 }],
          discountMinor: 0,
          vatRate: 0,
        })
      );
    expect(inv.status).toBe(201);

    // Cannot delete a location while a staff member is only assigned to it
    const delBlocked = await api().delete(`/api/v1/team/locations/${l1.id}`).set(auth(u.token));
    expect(delBlocked.status).toBe(409);
    expect(delBlocked.body.error.code).toBe('LOCATION_IN_USE');

    // Reassign the staff member to Surulere, rename it, then remove Yaba
    const reassign = await api()
      .patch(`/api/v1/team/staff/${staffId}`)
      .set(auth(u.token))
      .send({ locationIds: [l2.id] });
    expect(reassign.status).toBe(200);
    expect(reassign.body.staff.locationIds).toEqual([l2.id]);
    const rename = await api()
      .put(`/api/v1/team/locations/${l2.id}`)
      .set(auth(u.token))
      .send({ name: 'Surulere Main', address: '9 Bode Thomas', phone: '08035550002' });
    expect(rename.status).toBe(200);
    expect(rename.body.location.name).toBe('Surulere Main');
    const del = await api().delete(`/api/v1/team/locations/${l1.id}`).set(auth(u.token));
    expect(del.status).toBe(200);

    // Existing receipt keeps its frozen Yaba snapshot (also on the public link)
    const old = await api().get(`/api/v1/invoices/${inv.body.invoice.id}`).set(auth(u.token));
    expect(old.body.invoice.businessSnapshot.location.name).toBe('Yaba Branch');
    const pubOld = await api().get(`/api/v1/public/invoices/${inv.body.invoice.publicSlug}`);
    expect(pubOld.body.business.location.name).toBe('Yaba Branch');

    // Staff reassigned to Surulere can no longer open the Yaba receipt
    const staffOld = await api().get(`/api/v1/invoices/${inv.body.invoice.id}`).set(auth(staffSession.token));
    expect(staffOld.status).toBe(404);

    // New receipt from staff uses the renamed branch
    const inv2 = await api()
      .post('/api/v1/invoices')
      .set(auth(staffSession.token))
      .send(
        invoicePayload({
          documentType: 'RECEIPT',
          locationId: l2.id,
          customer: { name: 'Surulere Buyer', phone: '', email: '', address: '' },
          items: [{ description: 'Beans bag', quantity: 1, unitPriceMinor: 900000 }],
          discountMinor: 0,
          vatRate: 0,
        })
      );
    expect(inv2.status).toBe(201);
    expect(inv2.body.invoice.businessSnapshot.location).toMatchObject({
      name: 'Surulere Main',
      address: '9 Bode Thomas',
    });

    // Business CSV export includes Location + Issued By columns
    const csv = await api().get('/api/v1/invoices/export.csv').set(auth(u.token));
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('Location');
    expect(csv.text).toContain('Issued By');
    expect(csv.text).toContain('Yaba Branch');
    expect(csv.text).toContain('Surulere Main');
    expect(csv.text).toContain('Chidi Clerk');
    expect(csv.text).toContain('receptionist');

    // Staff can't export
    const staffCsv = await api().get('/api/v1/invoices/export.csv').set(auth(staffSession.token));
    expect(staffCsv.status).toBe(403);
  }, 90000);
});
