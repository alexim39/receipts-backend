/**
 * Live end-to-end smoke test against a RUNNING Receipts.online server and its real database.
 * It behaves like a real customer/business owner:
 *   register -> OTP verify -> OTP login -> forgot/reset password -> business setup ->
 *   automatic digital signature defaults -> free-plan gating -> draft + finalize invoice ->
 *   OG/public view -> optional customer signature -> claim payment -> partial/full payment ->
 *   receipt conversion -> payment reversal -> link revoke/regenerate -> reminder + email share ->
 *   free quota wall -> upgrade to Pro -> custom logo + stamp uploads + edited signature settings ->
 *   Pro receipt snapshot/public projection -> data export -> account deletion (cascade).
 *
 * A unique throwaway account is created and deleted at the end (even on failure).
 * Requires the server to run with NODE_ENV !== production so OTP codes are returned as `devOtp`.
 *
 * Usage:  node scripts/live-smoke.js            (defaults to http://localhost:5000)
 *         SMOKE_BASE_URL=http://host:5000 node scripts/live-smoke.js
 */
require('dotenv').config();
const sharp = require('sharp');

const BASE = (process.env.SMOKE_BASE_URL || 'http://localhost:5000').replace(/\/$/, '');
const API = `${BASE}/api/v1`;
const CLOUDINARY_ENABLED = !!(process.env.CLOUDINARY_URL || '').trim();
const fullUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : `${BASE}${u}`);
const MEDIA_URL_RE = CLOUDINARY_ENABLED
  ? /^https:\/\/res\.cloudinary\.com\/.+\/image\/upload\/.+\.webp$/i
  : /^\/uploads\/[a-f0-9-]+\.webp$/;

let passed = 0;
const created = { phone: null, password: 'SmokePass123!', token: null };

function ok(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
  passed += 1;
  console.log(`  ✓ ${message}`);
}

async function call(method, path, body, token) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (err) {
    data = { raw: text };
  }
  return { status: res.status, body: data };
}

async function makeImageDataUrl(label, bg, fg) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="240">
    <rect width="360" height="240" rx="18" fill="${bg}"/>
    <text x="180" y="146" font-family="Arial, Helvetica, sans-serif" font-size="56" font-weight="bold" fill="${fg}" text-anchor="middle">${label}</text>
  </svg>`;
  const buf = await sharp(Buffer.from(svg)).png().toBuffer();
  return `data:image/png;base64,${buf.toString('base64')}`;
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function main() {
  console.log(`Receipts.online LIVE smoke test → ${BASE}\n`);
  const health = await call('GET', '/health');
  ok(health.status === 200 && health.body.ok === true, 'server health endpoint responds');

  const pricing = await call('GET', '/public/pricing');
  ok(pricing.status === 200 && pricing.body.free.limit === 10, 'public pricing loads (Free = 10 invoices/month)');
  ok(pricing.body.free.features.some((f) => /share by whatsapp, email or link/i.test(f)) && !pricing.body.free.features.some((f) => /sms/i.test(f)), 'Free features list has no SMS');
  ok(pricing.body.pro.features[0] === 'All free tier features' && pricing.body.pro.features.some((f) => /sms/i.test(f)), 'Pro features start with “All free tier features” and include SMS');
  ok(pricing.body.pro.features.some((f) => /custom logo, stamp or signature/i.test(f)), 'Pro features mention custom logo, stamp or signature image');
  ok(Array.isArray(pricing.body.tiers) && pricing.body.tiers.map((t) => t.id).join(',') === 'free,starter,pro,business', 'pricing exposes all 4 tiers (Free, Starter, Pro, Business)');
  ok(pricing.body.tiers.find((t) => t.id === 'starter').priceNgn === 1000 && pricing.body.tiers.find((t) => t.id === 'business').priceNgn === 7500, 'Starter ₦1,000/mo and Business ₦7,500/mo listed');
  ok(pricing.body.trial && pricing.body.trial.days === 14 && pricing.body.trial.plan === 'pro', '14-day Pro trial advertised in pricing');

  /* ------------------------- 1. Register + OTP ------------------------- */
  console.log('\n1) Register a new business owner account');
  const phone = `080${String(Date.now()).slice(-8)}`;
  created.phone = phone;
  const reg = await call('POST', '/auth/register', { fullName: 'Adeola Balogun', phone, password: created.password, email: `smoke.${phone}@example.com` });
  ok(reg.status === 201 && reg.body.requiresOtp === true, 'register returns requiresOtp with normalized phone');
  ok(/^\+234/.test(reg.body.phone), `phone normalized to E.234 (${reg.body.phone})`);
  ok(/^\d{6}$/.test(reg.body.devOtp || ''), 'dev OTP returned by non-production server');

  const wrongOtp = await call('POST', '/auth/verify-otp', { phone, code: '000000' });
  ok(wrongOtp.status === 400 && wrongOtp.body.error.code === 'OTP_INVALID', 'wrong OTP is rejected');

  const verify = await call('POST', '/auth/verify-otp', { phone, code: reg.body.devOtp });
  ok(verify.status === 200 && verify.body.user.phoneVerified === true && verify.body.accessToken, 'OTP verified — account active and logged in');
  ok(!JSON.stringify(verify.body).includes('passwordHash'), 'API never exposes passwordHash');
  let token = verify.body.accessToken;
  let refreshToken = verify.body.refreshToken;
  created.token = token;
  const userId = verify.body.user.id;

  const me = await call('GET', '/auth/me', undefined, token);
  ok(me.status === 200 && me.body.user.phone === reg.body.phone, '/auth/me returns the logged-in user');

  /* ------------------------- 2. Login variants + refresh ------------------------- */
  console.log('\n2) Login, OTP login, token refresh & forgot/reset password');
  const login = await call('POST', '/auth/login', { identifier: phone, password: created.password });
  ok(login.status === 200 && login.body.accessToken, 'login with local phone format works');

  const badLogin = await call('POST', '/auth/login', { identifier: phone, password: 'WrongPass123!' });
  ok(badLogin.status === 401 && badLogin.body.error.code === 'INVALID_CREDENTIALS', 'wrong password is rejected');

  const rotated = await call('POST', '/auth/refresh', { refreshToken });
  ok(rotated.status === 200 && rotated.body.refreshToken !== refreshToken, 'refresh token rotates');
  token = rotated.body.accessToken;
  refreshToken = rotated.body.refreshToken;
  created.token = token;

  const otpReq = await call('POST', '/auth/otp/request', { phone });
  ok(otpReq.status === 200 && otpReq.body.devOtp, 'OTP login code requested');
  const otpLogin = await call('POST', '/auth/otp/login', { phone, code: otpReq.body.devOtp });
  ok(otpLogin.status === 200 && otpLogin.body.accessToken, 'login with OTP works');

  const forgot = await call('POST', '/auth/forgot-password', { identifier: phone });
  ok(forgot.status === 200 && forgot.body.devOtp, 'forgot-password sends reset code');
  const verifyReset = await call('POST', '/auth/verify-reset-otp', { identifier: phone, code: forgot.body.devOtp });
  ok(verifyReset.status === 200 && verifyReset.body.resetToken, 'reset code verified — reset token issued');
  const newPassword = 'NewSmokePass456!';
  const reset = await call('POST', '/auth/reset-password', { resetToken: verifyReset.body.resetToken, password: newPassword });
  ok(reset.status === 200 && reset.body.reset === true, 'password reset succeeds');
  const oldLogin = await call('POST', '/auth/login', { identifier: phone, password: created.password });
  ok(oldLogin.status === 401, 'old password no longer works');
  const newLogin = await call('POST', '/auth/login', { identifier: phone, password: newPassword });
  ok(newLogin.status === 200 && newLogin.body.accessToken, 'login with new password works');
  created.password = newPassword;
  token = newLogin.body.accessToken;
  refreshToken = newLogin.body.refreshToken;
  created.token = token;
  const oldRefresh = await call('POST', '/auth/refresh', { refreshToken: verify.body.refreshToken });
  ok(oldRefresh.status === 401, 'sessions were revoked on password reset');

  /* ------------------------- 3. Business profile ------------------------- */
  console.log('\n3) Business profile ("mirror") setup');
  const today = new Date().toISOString().slice(0, 10);
  const businessPayload = {
    businessName: 'Adeola Fashion & Fabrics',
    tagline: 'Bespoke tailoring & ready-to-wear',
    address: '12 Allen Avenue, Ikeja, Lagos',
    phones: ['08031234567', '08099887766'],
    email: 'hello@adeolafashion.ng',
    rcNumber: 'RC-7654321',
    currencyCode: 'NGN',
    templateConfig: {
      layoutStyle: 'modern-corporate',
      primaryColor: '#008751',
      headerAlignment: 'left',
      showBorderGrid: false,
      showWatermark: true,
      bankDetails: { bankName: 'GTBank', accountName: 'Adeola Fashion & Fabrics', accountNumber: '0123456789' },
      footerNote: 'Thank you for your patronage!',
    },
    savedItems: [
      { description: 'Ankara fabric (yard)', defaultUnitPriceMinor: 350000 },
      { description: 'Sewing — native wear', defaultUnitPriceMinor: 1500000 },
    ],
    savedCustomers: [{ name: 'Tunde Motors', phone: '08023456789', email: 'tunde@example.com', address: '5 Opebi Road, Lagos' }],
    onboardingCompleted: true,
  };
  const bizPut = await call('PUT', '/business', businessPayload, token);
  ok(bizPut.status === 200 && bizPut.body.business.businessName === 'Adeola Fashion & Fabrics', 'business profile saved');
  ok(bizPut.body.business.phones[0] === '+2348031234567' && bizPut.body.business.currencySymbol === '₦', 'phones normalized & currency symbol derived');
  const bizGet = await call('GET', '/business', undefined, token);
  ok(bizGet.body.business.templateConfig.layoutStyle === 'modern-corporate' && bizGet.body.business.savedItems.length === 2, 'profile persists in the database');
  const sigDefaults = bizGet.body.business.signatureConfig;
  ok(
    sigDefaults &&
      sigDefaults.enabled === true &&
      sigDefaults.displayName === 'Adeola Balogun' &&
      sigDefaults.title === 'Authorised Signatory' &&
      sigDefaults.email === `smoke.${phone}@example.com` &&
      sigDefaults.phone === '+2348031234567',
    'automatic digital signature defaults derive from the owner’s filled-in details (name, title, email, phone)'
  );

  /* ------------------------- 4. Free plan gating ------------------------- */
  console.log('\n4) Free-plan gating (custom logo & stamp are Pro features)');
  const logoDataUrl = await makeImageDataUrl('MY LOGO', '#008751', '#ffffff');
  const stampDataUrl = await makeImageDataUrl('PAID', '#f7e6e6', '#b91c1c');
  const freeLogo = await call('POST', '/business/media', { kind: 'logo', dataUrl: logoDataUrl }, token);
  ok(freeLogo.status === 403 && freeLogo.body.error.code === 'PRO_FEATURE' && freeLogo.body.error.meta.feature === 'logo', 'Free plan cannot upload a custom logo (403 PRO_FEATURE)');
  const freeStamp = await call('POST', '/business/media', { kind: 'stamp', dataUrl: stampDataUrl }, token);
  ok(freeStamp.status === 403 && freeStamp.body.error.meta.feature === 'stamp', 'Free plan cannot upload a custom stamp/signature (403 PRO_FEATURE)');

  /* ------------------------- 5. Invoice draft -> finalize ------------------------- */
  console.log('\n5) Invoice: draft autosave → finalize → server-side totals → snapshot');
  const draftKey = `smoke-draft-${Date.now()}`;
  const draft = await call('POST', '/invoices/drafts', { draftKey, data: { customerName: 'Tunde Motors', notes: 'Draft in progress' } }, token);
  ok(draft.status === 200 && draft.body.draftKey === draftKey, 'server draft autosave works');
  const draftGet = await call('GET', `/invoices/drafts/${draftKey}`, undefined, token);
  ok(draftGet.status === 200 && draftGet.body.data.customerName === 'Tunde Motors', 'draft can be restored');

  const clientRequestId = `smoke-req-${Date.now()}`;
  const invoicePayload = {
    draftKey,
    clientRequestId,
    documentType: 'INVOICE',
    customer: { name: 'Tunde Motors', phone: '08023456789', email: 'tunde@example.com', address: '5 Opebi Road, Lagos' },
    issueDate: today,
    dueDate: addDays(today, 7),
    items: [
      { description: 'Ankara fabric (yard)', quantity: 6, unitPriceMinor: 350000 },
      { description: 'Sewing — native wear', quantity: 2, unitPriceMinor: 1500000 },
    ],
    discountMinor: 100000,
    vatRate: 7.5,
    notes: 'Delivery on Friday.',
    saveCustomer: true,
    saveItems: true,
  };
  const fin = await call('POST', '/invoices', invoicePayload, token);
  ok(fin.status === 201 && fin.body.invoice.invoiceNumber === 'INV-0001', 'invoice finalized with number INV-0001');
  const inv = fin.body.invoice;
  ok(inv.subTotalMinor === 5100000, 'line totals + subtotal correct (₦51,000.00)');
  ok(inv.vatAmountMinor === 375000 && inv.grandTotalMinor === 5375000, 'fixed discount + 7.5% VAT computed server-side (grand ₦53,750.00)');
  ok(inv.status === 'UNPAID' && inv.balanceDueMinor === 5375000, 'new invoice is UNPAID with full balance due');
  ok(inv.customer.phone === '+2348023456789', 'customer phone normalized to E.164');
  ok(inv.businessSnapshot.businessName === 'Adeola Fashion & Fabrics' && inv.businessSnapshot.templateConfig.bankDetails.accountNumber === '0123456789', 'business snapshot frozen on the invoice');
  ok(inv.businessSnapshot.logoUrl === null && inv.businessSnapshot.stampOrSignatureUrl === null, 'free-plan snapshot uses monogram + automatic text stamp (no custom logo/stamp)');
  const sig = inv.businessSnapshot.signature || {};
  ok(sig.enabled === true && sig.displayName === 'Adeola Balogun' && sig.title === 'Authorised Signatory', 'invoice snapshot carries the automatic digital signature (name + title)');
  ok(sig.email === `smoke.${phone}@example.com` && sig.phone === '+2348031234567' && sig.style === 'classic' && sig.imagePlacement === 'above', 'signature shows email + phone by default with classic style');
  ok(/^DS-[0-9A-F]{8}$/.test(sig.ref || '') && !!sig.signedAt, 'signature has a signed timestamp and verification reference (DS-XXXXXXXX)');
  const trialMe = await call('GET', '/auth/me', undefined, token);
  ok(
    trialMe.status === 200 && trialMe.body.user.entitlements.isTrial === true && trialMe.body.user.entitlements.effectivePlan === 'pro' && trialMe.body.user.entitlements.limits.monthlyInvoices === null,
    'first finalized invoice auto-started the one-time 14-day Pro trial (unlimited invoices, Pro features)'
  );

  const replay = await call('POST', '/invoices', invoicePayload, token);
  ok(replay.status === 200 && replay.body.invoice.id === inv.id, 'retried finalize is idempotent (no duplicate invoice)');

  const bizAfter = await call('GET', '/business', undefined, token);
  ok(bizAfter.body.business.savedCustomers.some((c) => c.name === 'Tunde Motors'), 'customer remembered for next time');
  ok(bizAfter.body.business.savedItems.length >= 2, 'frequently sold items remembered');

  /* ------------------------- 6. Public view + OG ------------------------- */
  console.log('\n6) Public customer link, privacy allowlist & WhatsApp/OG preview');
  const slug = inv.publicSlug;
  const pub = await call('GET', `/public/invoices/${slug}`);
  ok(pub.status === 200 && pub.body.invoice.invoiceNumber === 'INV-0001', 'public link opens without login');
  const pubRaw = JSON.stringify(pub.body);
  ok(!pubRaw.includes('tunde@example.com') && !pubRaw.includes('+2348023456789'), 'customer phone/email are NOT exposed publicly');
  ok(!pubRaw.includes('passwordHash') && !pubRaw.includes('userId') && !pubRaw.includes('savedCustomers'), 'internal ids/saved data are NOT exposed publicly');
  ok(pub.body.invoice.customer.name === 'Tunde Motors' && pub.body.business.templateConfig.bankDetails.accountNumber === '0123456789', 'customer name + bank details shown to customer');
  ok(pub.body.business.signature && pub.body.business.signature.ref === sig.ref && pub.body.business.signature.displayName === 'Adeola Balogun', 'public view exposes the owner signature + reference');
  ok(pub.body.invoice.customerSignature === null, 'no customer signature until the customer adds one');
  const ogRes = await fetch(`${BASE}/v/${slug}`, { headers: { 'User-Agent': 'WhatsApp/2.23' } });
  const ogHtml = await ogRes.text();
  ok(ogRes.status === 200 && ogHtml.includes('property="og:title"') && ogHtml.includes('INV-0001') && ogHtml.includes('Adeola Fashion'), 'server injects OG meta for rich WhatsApp previews');
  ok(ogHtml.includes('noindex, nofollow'), 'public page is noindex');
  const unknownSlug = await call('GET', '/public/invoices/doesnotexist');
  ok(unknownSlug.status === 404, 'unknown link returns 404');

  console.log('\n6b) Optional customer signature (saved to this receipt)');
  const badCustSig = await call('POST', `/public/invoices/${slug}/signature`, { email: 'x@example.com' });
  ok(badCustSig.status === 422, 'customer signature requires a name');
  const custSign = await call('POST', `/public/invoices/${slug}/signature`, { displayName: 'Tunde Motors', email: 'tunde@example.com', phone: '08023456789', style: 'casual' });
  ok(
    custSign.status === 200 &&
      custSign.body.customerSignature.displayName === 'Tunde Motors' &&
      custSign.body.customerSignature.phone === '+2348023456789' &&
      /^CS-[0-9A-F]{8}$/.test(custSign.body.customerSignature.ref || ''),
    'customer can optionally save a signature to the receipt (CS-XXXXXXXX ref)'
  );
  const pubSigned = await call('GET', `/public/invoices/${slug}`);
  ok(pubSigned.body.invoice.customerSignature && pubSigned.body.invoice.customerSignature.ref === custSign.body.customerSignature.ref, 'saved customer signature appears on the public receipt');

  /* ------------------------- 7. Claim + payments + reversal ------------------------- */
  console.log('\n7) “I’ve sent payment”, partial/full payment, receipt conversion & reversal');
  const claim = await call('POST', `/public/invoices/${slug}/claim-payment`);
  ok(claim.status === 200 && claim.body.claimed === true, 'customer can report “I’ve sent payment”');
  const list1 = await call('GET', '/invoices', undefined, token);
  ok(list1.body.items[0].paymentClaimed === true, 'owner dashboard shows “Customer says paid” flag');

  const partial = await call('POST', `/invoices/${inv.id}/payments`, { amountMinor: 2000000, method: 'transfer', reference: 'TRX-1001', clientRequestId: 'smoke-pay-1' }, token);
  ok(partial.status === 201 && partial.body.invoice.status === 'PARTIAL' && partial.body.invoice.balanceDueMinor === 3375000, 'partial payment recorded (balance ₦33,750.00)');
  const over = await call('POST', `/invoices/${inv.id}/payments`, { amountMinor: 99999999, method: 'cash' }, token);
  ok(over.status === 422, 'overpayment is rejected');

  const full = await call('POST', `/invoices/${inv.id}/payments`, { full: true, method: 'cash' }, token);
  ok(full.status === 201 && full.body.invoice.status === 'PAID' && full.body.invoice.balanceDueMinor === 0, 'full payment marks invoice PAID');
  ok(full.body.invoice.documentType === 'RECEIPT' && full.body.invoice.receiptNumber === 'RCT-0001' && full.body.invoice.invoiceNumber === 'INV-0001', 'converted to RECEIPT (RCT-0001) while keeping INV-0001/public link');
  const paidPublic = await call('GET', `/public/invoices/${slug}`);
  ok(paidPublic.body.invoice.status === 'PAID' && paidPublic.body.invoice.receiptNumber === 'RCT-0001', 'public link now shows the PAID receipt');
  const claimPaid = await call('POST', `/public/invoices/${slug}/claim-payment`);
  ok(claimPaid.status === 409 && claimPaid.body.error.code === 'INVOICE_ALREADY_PAID', 'claiming payment on a PAID receipt is rejected');

  const lastPayment = full.body.invoice.payments[full.body.invoice.payments.length - 1];
  const reversed = await call('POST', `/invoices/${inv.id}/payments/${lastPayment._id}/reverse`, {}, token);
  ok(reversed.status === 200 && reversed.body.invoice.status === 'PARTIAL' && reversed.body.invoice.documentType === 'INVOICE' && reversed.body.invoice.receiptNumber === null, 'undo payment restores PARTIAL invoice & clears receipt number');
  const fullAgain = await call('POST', `/invoices/${inv.id}/payments`, { full: true, method: 'transfer' }, token);
  ok(fullAgain.status === 201 && fullAgain.body.invoice.status === 'PAID' && fullAgain.body.invoice.receiptNumber === 'RCT-0002', 'paying again issues next receipt number RCT-0002');

  /* ------------------------- 8. Reminder, email, link lifecycle ------------------------- */
  console.log('\n8) Reminder, email share, stop sharing / regenerate link');
  const reminded = await call('POST', `/invoices/${inv.id}/mark-reminded`, {}, token);
  ok(reminded.status === 200 && !!reminded.body.invoice.lastReminderSentAt, 'reminder timestamp saved');
  const email = await call('POST', `/invoices/${inv.id}/email`, {}, token);
  if (email.status === 200) {
    ok(['console', 'smtp'].includes(email.body.delivery), `email share endpoint responds (${email.body.delivery} delivery)`);
  } else {
    const code = email.body && email.body.error && email.body.error.code;
    ok([502, 503].includes(email.status) && ['EMAIL_SEND_FAILED', 'EMAIL_NOT_CONFIGURED'].includes(code), `email share endpoint fails gracefully (${email.status} ${code}) — check EMAIL_* SMTP config`);
  }

  const revoked = await call('POST', `/invoices/${inv.id}/revoke-link`, {}, token);
  ok(revoked.status === 200 && revoked.body.invoice.shareRevoked === true, 'link sharing stopped');
  const gone = await call('GET', `/public/invoices/${slug}`);
  ok(gone.status === 410 && gone.body.error.code === 'LINK_UNAVAILABLE', 'revoked link returns 410 LINK_UNAVAILABLE');
  const regen = await call('POST', `/invoices/${inv.id}/regenerate-link`, {}, token);
  const newSlug = regen.body.invoice.publicSlug;
  ok(regen.status === 200 && newSlug !== slug, 'regenerated a new share link');
  ok((await call('GET', `/public/invoices/${newSlug}`)).status === 200 && (await call('GET', `/public/invoices/${slug}`)).status === 404, 'new link works, old link is 404');

  /* ------------------------- 9. Free quota wall ------------------------- */
  console.log('\n9) Free monthly limit (10 finalized invoices) → upgrade → Pro');
  // The trial auto-started on INV-0001 (step 5). End it with the dev-only helper so the Free quota wall applies.
  const endTrial = await call(
    'POST',
    '/payments/dev-set-plan',
    {
      plan: 'free',
      trialUsed: true,
      trialStartedAt: new Date(Date.now() - 16 * 86400000).toISOString(),
      trialEndsAt: new Date(Date.now() - 2 * 86400000).toISOString(),
    },
    token
  );
  ok(
    endTrial.status === 200 && endTrial.body.user.entitlements.isTrial === false && endTrial.body.user.entitlements.effectivePlan === 'free',
    'trial expired (dev helper) → account is back on Free with data intact'
  );
  for (let i = 2; i <= 10; i += 1) {
    const r = await call('POST', '/invoices', { ...invoicePayload, draftKey: undefined, clientRequestId: `smoke-quota-${i}`, customer: { name: `Customer ${i}`, phone: '08023456789' }, items: [{ description: 'Ankara fabric (yard)', quantity: 1, unitPriceMinor: 350000 }], discountMinor: 0, vatRate: 0, saveCustomer: false, saveItems: false }, token);
    if (r.status !== 201) throw new Error(`Expected invoice ${i} to be created, got ${r.status}: ${JSON.stringify(r.body)}`);
  }
  ok(true, 'invoices #2–#10 created on the Free plan');
  const eleventh = await call('POST', '/invoices', { ...invoicePayload, draftKey: undefined, clientRequestId: 'smoke-quota-11', customer: { name: 'Customer 11' }, items: [{ description: 'Item', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0, vatRate: 0 }, token);
  ok(eleventh.status === 402 && eleventh.body.error.code === 'PLAN_LIMIT_REACHED' && eleventh.body.error.meta.limit === 10 && eleventh.body.error.meta.used === 10, '11th invoice blocked with friendly 402 PLAN_LIMIT_REACHED');
  const stats = await call('GET', '/invoices/stats', undefined, token);
  ok(stats.status === 200 && stats.body.quota.used === 10 && stats.body.quota.limit === 10 && stats.body.totalIssued === 10, 'dashboard stats & quota are accurate');
  const listAtLimit = await call('GET', '/invoices', undefined, token);
  ok(listAtLimit.body.total === 10, 'existing invoices remain accessible at the limit');

  const up = await call('POST', '/payments/dev-upgrade', {}, token);
  ok(up.status === 200 && up.body.user.plan === 'pro' && !!up.body.user.planRenewsAt, 'account upgraded to Pro (non-production upgrade endpoint)');
  const eleventhAfter = await call('POST', '/invoices', { ...invoicePayload, draftKey: undefined, clientRequestId: 'smoke-quota-11b', customer: { name: 'Customer 11' }, items: [{ description: 'Item', quantity: 1, unitPriceMinor: 100000 }], discountMinor: 0, vatRate: 0 }, token);
  ok(eleventhAfter.status === 201 && eleventhAfter.body.invoice.invoiceNumber === 'INV-0011', 'quota lifted — invoice INV-0011 created on Pro');

  /* ------------------------- 10. Pro custom logo & stamp on receipt ------------------------- */
  console.log('\n10) Pro: custom logo + custom stamp/signature on the receipt');
  const storageLabel = CLOUDINARY_ENABLED ? 'Cloudinary' : 'local /uploads';
  const logoUp = await call('POST', '/business/media', { kind: 'logo', dataUrl: logoDataUrl }, token);
  ok(logoUp.status === 201 && MEDIA_URL_RE.test(logoUp.body.url), `Pro user uploads custom logo as WebP to ${storageLabel}`);
  const stampUp = await call('POST', '/business/media', { kind: 'stamp', dataUrl: stampDataUrl }, token);
  ok(stampUp.status === 201 && MEDIA_URL_RE.test(stampUp.body.url), `Pro user uploads custom stamp/signature as WebP to ${storageLabel}`);
  if (CLOUDINARY_ENABLED) {
    ok(logoUp.body.provider === 'cloudinary' && stampUp.body.provider === 'cloudinary', 'uploads report Cloudinary as the storage provider');
  }
  const mediaRes = await fetch(fullUrl(logoUp.body.url));
  ok(mediaRes.status === 200 && (mediaRes.headers.get('content-type') || '').startsWith('image/'), 'uploaded logo is served as an image');
  const stampMediaRes = await fetch(fullUrl(stampUp.body.url));
  ok(stampMediaRes.status === 200 && (stampMediaRes.headers.get('content-type') || '').startsWith('image/'), 'uploaded stamp is served as an image');

  const bizPro = await call(
    'PUT',
    '/business',
    {
      ...businessPayload,
      logoUrl: logoUp.body.url,
      stampOrSignatureUrl: stampUp.body.url,
      signatureConfig: { displayName: 'Adeola B.', title: 'Creative Director', showPhone: false, style: 'casual', imagePlacement: 'instead' },
    },
    token
  );
  ok(bizPro.status === 200 && bizPro.body.business.logoUrl === logoUp.body.url && bizPro.body.business.stampOrSignatureUrl === stampUp.body.url, 'Pro profile saves both custom logo and stamp');
  ok(
    bizPro.body.business.signatureConfig.displayName === 'Adeola B.' &&
      bizPro.body.business.signatureConfig.title === 'Creative Director' &&
      bizPro.body.business.signatureConfig.showPhone === false &&
      bizPro.body.business.signatureConfig.style === 'casual' &&
      bizPro.body.business.signatureConfig.imagePlacement === 'instead',
    'owner can edit signature details, hide phone, change style and let the uploaded image replace the typed script'
  );
  const proInvRes = await call('POST', '/invoices', { ...invoicePayload, draftKey: undefined, clientRequestId: 'smoke-pro-invoice', customer: { name: 'Pro Branding Customer', phone: '08023456789' }, items: [{ description: 'Custom outfit', quantity: 1, unitPriceMinor: 2500000 }], discountMinor: 0, vatRate: 0, saveCustomer: false, saveItems: false }, token);
  ok(proInvRes.status === 201, 'Pro invoice created');
  const proInv = proInvRes.body.invoice;
  ok(proInv.businessSnapshot.logoUrl === logoUp.body.url && proInv.businessSnapshot.stampOrSignatureUrl === stampUp.body.url, 'receipt snapshot freezes BOTH custom logo and custom stamp/signature');
  const proSig = proInv.businessSnapshot.signature || {};
  ok(
    proSig.displayName === 'Adeola B.' && proSig.title === 'Creative Director' && proSig.phone === '' && proSig.style === 'casual' && proSig.imagePlacement === 'instead' && /^DS-[0-9A-F]{8}$/.test(proSig.ref || ''),
    'Pro receipt signature uses the edited details (phone hidden, image replaces typed script)'
  );
  const proPub = await call('GET', `/public/invoices/${proInv.publicSlug}`);
  ok(proPub.status === 200 && proPub.body.business.logoUrl === logoUp.body.url && proPub.body.business.stampOrSignatureUrl === stampUp.body.url, 'public receipt exposes both custom logo and stamp for rendering');
  ok(proPub.body.business.signature && proPub.body.business.signature.ref === proSig.ref && proPub.body.business.signature.imagePlacement === 'instead', 'public Pro receipt exposes the custom signature settings');
  const proOgRes = await fetch(`${BASE}/v/${proInv.publicSlug}`);
  const proOg = await proOgRes.text();
  ok(
    proOg.includes(`/og/invoice/${proInv.publicSlug}.png`) && proOg.includes('og:image:width') && proOg.includes('noindex, nofollow') && (proOgRes.headers.get('x-robots-tag') || '').includes('noindex'),
    'receipt page sends noindex (meta + header) and a generated 1200x630 OG card URL'
  );
  ok(proOg.includes('<noscript>') && proOg.includes('Adeola Fashion &amp; Fabrics'), 'receipt HTML includes a readable noscript summary for non-JS crawlers');
  const ogCardRes = await fetch(`${BASE}/og/invoice/${proInv.publicSlug}.png`);
  ok(ogCardRes.status === 200 && (ogCardRes.headers.get('content-type') || '').startsWith('image/png'), 'receipt OG card is served as a PNG image');
  const smRes = await fetch(`${BASE}/sitemap.xml`);
  const smText = await smRes.text();
  ok(smRes.status === 200 && (smRes.headers.get('content-type') || '').includes('xml') && smText.includes('<loc>') && smText.includes('/pricing'), 'sitemap.xml served as XML with public pages');
  const llmsRes = await fetch(`${BASE}/llms.txt`);
  const llmsText = await llmsRes.text();
  ok(llmsRes.status === 200 && (llmsRes.headers.get('content-type') || '').includes('text/plain') && llmsText.includes('# Receipts.online') && llmsText.includes('## Key facts'), 'llms.txt served for AI answer engines');

  /* ------------------------- 11. Export & delete ------------------------- */
  console.log('\n11) Data export & account deletion (cascade)');
  const expRes = await fetch(`${API}/users/me/export`, { headers: { Authorization: `Bearer ${token}` } });
  const expText = await expRes.text();
  const exp = JSON.parse(expText);
  ok(expRes.status === 200 && exp.user.phone === reg.body.phone && exp.business.businessName === 'Adeola Fashion & Fabrics' && exp.invoices.length === 12, 'export contains user, business and all 12 invoices');
  ok(!expText.includes('passwordHash') && !expText.includes('otpHash'), 'export contains no secrets');

  const del = await call('DELETE', '/users/me', { password: created.password }, token);
  ok(del.status === 200 && del.body.deleted === true, 'account deleted');
  created.token = null;
  const afterDeleteLogin = await call('POST', '/auth/login', { identifier: phone, password: created.password });
  ok(afterDeleteLogin.status === 401, 'deleted account can no longer log in');
  ok((await call('GET', `/public/invoices/${proInv.publicSlug}`)).status === 404, 'deleted account public links stop working');
  if (CLOUDINARY_ENABLED) {
    // Cloudinary CDN invalidation is asynchronous — verify via the Admin API that the assets were destroyed.
    const { v2: cloudinary } = require('cloudinary');
    cloudinary.config({ cloudinary_url: process.env.CLOUDINARY_URL, secure: true });
    const folder = (process.env.CLOUDINARY_FOLDER || 'receipts-v1').trim().replace(/^\/+|\/+$/g, '');
    const listing = await cloudinary.api.resources({
      type: 'upload',
      prefix: `${folder}/business/${proInv.businessId}`,
      max_results: 10,
    });
    ok(listing.resources.length === 0, 'Cloudinary assets destroyed on account deletion (Admin API shows none for the business)');
  } else {
    ok((await fetch(fullUrl(logoUp.body.url))).status === 404, 'uploaded media removed on account deletion');
    ok((await fetch(fullUrl(stampUp.body.url))).status === 404, 'uploaded stamp/signature removed on account deletion');
  }

  console.log(`\nALL LIVE SMOKE CHECKS PASSED (${passed} assertions)`);
  console.log(`Temp account ${phone} (${userId}) was deleted; database left clean.`);
}

main().catch(async (err) => {
  console.error('\nLIVE SMOKE TEST FAILED:', err.message);
  if (created.token && created.phone) {
    try {
      const res = await call('DELETE', '/users/me', { password: created.password }, created.token);
      console.error(`Cleanup attempt for ${created.phone}: HTTP ${res.status}`);
    } catch (e) {
      console.error('Cleanup failed:', e.message);
    }
  }
  process.exitCode = 1;
});
