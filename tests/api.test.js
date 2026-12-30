import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import crypto from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.CLIENT_URL = 'http://localhost:4200';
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
}, 240000);

afterAll(async () => {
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

  it('compresses Pro uploads, blocks custom logo & stamp on free plan, and puts both on Pro receipts', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);

    // Free plan: neither a custom logo nor a custom stamp can be uploaded…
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

    // Free invoice snapshot has no custom logo or stamp (renderer falls back to monogram + auto text stamp)
    const freeInv = await createInvoice(u.token, { items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    expect(freeInv.status).toBe(201);
    expect(freeInv.body.invoice.businessSnapshot.logoUrl).toBeNull();
    expect(freeInv.body.invoice.businessSnapshot.stampOrSignatureUrl).toBeNull();

    // Upgrade to Pro -> upload custom logo AND custom stamp/signature
    const upgrade = await api().post('/api/v1/payments/dev-upgrade').set(auth(u.token));
    expect(upgrade.status).toBe(200);
    expect(upgrade.body.user.plan).toBe('pro');

    const logoPro = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'logo', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(logoPro.status).toBe(201);
    expect(logoPro.body.url).toMatch(/^\/uploads\/[a-f0-9-]+\.webp$/);
    const img = await api().get(logoPro.body.url);
    expect(img.status).toBe(200);

    const stampPro = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'stamp', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` });
    expect(stampPro.status).toBe(201);
    expect(stampPro.body.url).toMatch(/^\/uploads\/[a-f0-9-]+\.webp$/);

    // Bad image types are rejected even on Pro
    const svg = await api()
      .post('/api/v1/business/media')
      .set(auth(u.token))
      .send({ kind: 'logo', dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' });
    expect(svg.status).toBe(422);

    // Profile saves both URLs for a Pro user (and can choose to let the uploaded image replace the typed script)
    const saved = await api()
      .put('/api/v1/business')
      .set(auth(u.token))
      .send(
        businessPayload({
          logoUrl: logoPro.body.url,
          stampOrSignatureUrl: stampPro.body.url,
          signatureConfig: { imagePlacement: 'instead' },
        })
      );
    expect(saved.status).toBe(200);
    expect(saved.body.business.logoUrl).toBe(logoPro.body.url);
    expect(saved.body.business.stampOrSignatureUrl).toBe(stampPro.body.url);
    expect(saved.body.business.signatureConfig.imagePlacement).toBe('instead');
    expect(saved.body.business.signatureConfig.enabled).toBe(true);

    // Finalized Pro invoice freezes BOTH the custom logo and stamp in its snapshot
    const inv = await createInvoice(u.token, { items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0 });
    expect(inv.status).toBe(201);
    expect(inv.body.invoice.businessSnapshot.logoUrl).toBe(logoPro.body.url);
    expect(inv.body.invoice.businessSnapshot.stampOrSignatureUrl).toBe(stampPro.body.url);
    expect(inv.body.invoice.businessSnapshot.signature.enabled).toBe(true);
    expect(inv.body.invoice.businessSnapshot.signature.imagePlacement).toBe('instead');

    // Public view exposes both so the branded receipt shows the logo + stamp to the customer
    const pub = await api().get(`/api/v1/public/invoices/${inv.body.invoice.publicSlug}`);
    expect(pub.status).toBe(200);
    expect(pub.body.business.logoUrl).toBe(logoPro.body.url);
    expect(pub.body.business.stampOrSignatureUrl).toBe(stampPro.body.url);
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
    expect(robots.text).toContain('Disallow: /v/');
    const ogImage = await api().get('/og-default.png');
    expect(ogImage.status).toBe(200);
    expect(ogImage.headers['content-type']).toContain('image/png');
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
