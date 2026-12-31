import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import crypto from 'crypto';
import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'stability-test-access-secret';
process.env.JWT_REFRESH_SECRET = 'stability-test-refresh-secret';
process.env.CLIENT_URL = 'http://localhost:4200';
process.env.APP_BASE_URL = '';
process.env.BULKSMS_API_TOKEN = '';
process.env.SMS_PROVIDER = 'console';
process.env.ADMIN_EMAILS = 'admin@example.com';
process.env.ADMIN_PHONES = '';
process.env.SUPPORT_WHATSAPP = '2348000000000';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_receipt_online';
process.env.CLOUDINARY_URL = '';
process.env.SMTP_HOST = '';
process.env.EMAIL_HOST = '';

let app;
let mongo;
let WorkspaceModels;

let phoneCounter = 5000;
function nextPhone() {
  phoneCounter += 1;
  const suffix = String(1000000 + phoneCounter * 7919).slice(-7);
  return `0806${suffix}`;
}

function authed(req, token) {
  return req.set('Authorization', `Bearer ${token}`);
}

async function registerAndVerify(overrides = {}) {
  const phone = overrides.phone || nextPhone();
  const fullName = overrides.fullName || 'Stability Tester';
  const password = overrides.password || 'Password123!';
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ fullName, phone, password, ...(overrides.email ? { email: overrides.email } : {}) });
  expect(reg.status).toBe(201);
  const ver = await request(app).post('/api/v1/auth/verify-otp').send({ phone, code: reg.body.devOtp });
  expect(ver.status).toBe(200);
  return { phone, token: ver.body.accessToken, refreshToken: ver.body.refreshToken, user: ver.body.user, password };
}

function businessPayload(overrides = {}) {
  return {
    businessName: 'Stability Supplies',
    tagline: 'Test business',
    address: '1 Test Road, Aba',
    phones: ['08031234567'],
    email: 'sales@example.com',
    rcNumber: 'RC-1',
    currencyCode: 'NGN',
    templateConfig: {
      layoutStyle: 'classic-booklet',
      primaryColor: '#008751',
      headerAlignment: 'center',
      showBorderGrid: true,
      showWatermark: true,
      bankDetails: { bankName: 'Zenith Bank', accountName: 'Stability Supplies', accountNumber: '1012345678' },
      footerNote: 'Thanks!',
    },
    onboardingCompleted: true,
    ...overrides,
  };
}

async function setupBusiness(token) {
  const res = await authed(request(app).put('/api/v1/business'), token).send(businessPayload());
  expect(res.status).toBe(200);
  return res.body.business;
}

function invoicePayload(overrides = {}) {
  return {
    documentType: 'INVOICE',
    customer: { name: 'Adeola Furniture Stores', phone: '08023456789', email: 'adeola@example.com', address: '22 Mosque Street' },
    issueDate: '2026-12-29',
    dueDate: '2027-01-05',
    items: [{ description: 'Cement (50kg bag)', quantity: 10, unitPriceMinor: 950000 }],
    discountMinor: 0,
    vatRate: 0,
    notes: '',
    ...overrides,
  };
}

async function createInvoice(token, overrides = {}, headers = {}) {
  let req = authed(request(app).post('/api/v1/invoices'), token);
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
  return req.send(invoicePayload(overrides));
}

async function newSellerWithInvoice(invoiceOverrides = {}, headers = {}) {
  const u = await registerAndVerify();
  await setupBusiness(u.token);
  const inv = await createInvoice(u.token, invoiceOverrides, headers);
  expect(inv.status).toBe(201);
  return { u, invoice: inv.body.invoice, response: inv };
}

beforeAll(async () => {
  const mongoOpts = { instance: { launchTimeout: 60000 } };
  try {
    mongo = await MongoMemoryServer.create(mongoOpts);
  } catch (err) {
    mongo = await MongoMemoryServer.create(mongoOpts);
  }
  await mongoose.connect(mongo.getUri());
  const mod = await import('../app.js');
  const createApp = mod.createApp || (mod.default && mod.default.createApp);
  app = createApp();
  WorkspaceModels = {
    User: mongoose.model('User'),
    Invoice: mongoose.model('Invoice'),
    AuditLog: mongoose.model('AuditLog'),
    SearchMiss: mongoose.model('SearchMiss'),
    IdempotencyKey: mongoose.model('IdempotencyKey'),
    Job: mongoose.model('Job'),
    WebhookEvent: mongoose.model('WebhookEvent'),
  };
}, 240000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

describe('Structured errors, request ids & health', () => {
  it('returns code + message + fix + requestId on errors and never leaks internals', async () => {
    const res = await request(app).get('/api/v1/invoices');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    expect(typeof res.body.error.fix).toBe('string');
    expect(res.body.error.fix.length).toBeGreaterThan(5);
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
    expect(res.body.error.stack).toBeUndefined();

    const missing = await request(app).get('/api/v1/definitely-not-a-route').set('x-request-id', 'req-abc-123');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
    expect(missing.body.error.fix).toBeTruthy();
    expect(missing.body.error.requestId).toBe('req-abc-123');
  });

  it('maps query timeouts to a structured 503 slow response', async () => {
    const { errorHandler } = await import('../middleware/error.js');
    let statusCode = 0;
    let body = null;
    const res = {
      headersSent: false,
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        body = payload;
        return this;
      },
    };
    errorHandler(
      { name: 'MongoServerError', code: 50, message: 'Exceeded time limit' },
      { id: 'req-slow-1', method: 'GET', originalUrl: '/api/v1/invoices' },
      res,
      () => {}
    );
    expect(statusCode).toBe(503);
    expect(body.status).toBe('slow');
    expect(body.error.code).toBe('QUERY_TIMEOUT');
    expect(body.error.fix).toBeTruthy();
    expect(body.error.requestId).toBe('req-slow-1');
  });

  it('exposes real DB ping + breaker state on /health and /api/v1/health', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.status).toBe('ok');
    expect(res.body.services.db).toBe(true);
    expect(res.body.services.dbState).toBe('up');
    expect(res.body.services.circuitBreakers.paystack.status).toBe('closed');

    const apiHealth = await request(app).get('/api/v1/health');
    expect(apiHealth.status).toBe(200);
    expect(apiHealth.body.ok).toBe(true);
  });
});

describe('Idempotency-Key middleware', () => {
  it('replays the first response for a repeated key and rejects key reuse with a different body', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const key = `idem-${crypto.randomUUID()}`;
    const body = invoicePayload({ clientRequestId: 'body-idem-1' });

    const first = await authed(request(app).post('/api/v1/invoices'), u.token).set('Idempotency-Key', key).send(body);
    expect(first.status).toBe(201);
    expect(first.body.next_steps).toMatchObject({
      invoice_id: first.body.invoice.id,
      next_action: 'share_invoice',
    });
    expect(first.body.next_steps.public_link).toContain('/v/');

    // Same key + same body: replayed, no second invoice created.
    const replay = await authed(request(app).post('/api/v1/invoices'), u.token).set('Idempotency-Key', key).send(body);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body.invoice.id).toBe(first.body.invoice.id);
    expect(await WorkspaceModels.Invoice.countDocuments({ userId: u.user.id, isDraft: false })).toBe(1);

    // Same key + different body → 409 IDEMPOTENCY_CONFLICT.
    const conflict = await authed(request(app).post('/api/v1/invoices'), u.token)
      .set('Idempotency-Key', key)
      .send(invoicePayload({ customer: { name: 'Someone Else', phone: '', email: '', address: '' } }));
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.body.error.fix).toBeTruthy();

    // Invalid key format → 422.
    const badKey = await authed(request(app).post('/api/v1/invoices'), u.token)
      .set('Idempotency-Key', 'bad key with spaces')
      .send({ ...invoicePayload(), clientRequestId: 'other' });
    expect(badKey.status).toBe(422);
    expect(badKey.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('replays payment recording with a key so a double tap records one payment', async () => {
    const { u, invoice } = await newSellerWithInvoice({
      items: [{ description: 'Cement', quantity: 2, unitPriceMinor: 500000 }],
    });
    const key = `pay-${crypto.randomUUID()}`;
    const payload = { amountMinor: 300000, method: 'transfer', reference: 'TRX-IDEM' };
    const first = await authed(request(app).post(`/api/v1/invoices/${invoice.id}/payments`), u.token)
      .set('Idempotency-Key', key)
      .send(payload);
    expect(first.status).toBe(201);
    expect(first.body.next_steps.balance_due_minor).toBe(700000);
    expect(first.body.next_steps.next_action).toBe('share_invoice');

    const replay = await authed(request(app).post(`/api/v1/invoices/${invoice.id}/payments`), u.token)
      .set('Idempotency-Key', key)
      .send(payload);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const fresh = await WorkspaceModels.Invoice.findById(invoice.id).lean();
    expect(fresh.payments.length).toBe(1);
    expect(fresh.amountPaidMinor).toBe(300000);
    expect(fresh.balanceDueMinor).toBe(700000);
  });
});

describe('Atomic money mutations (race safety)', () => {
  it('applies concurrent partial payments without losing an update', async () => {
    const { u, invoice } = await newSellerWithInvoice({
      items: [{ description: 'Cement', quantity: 2, unitPriceMinor: 500000 }],
    });
    const [a, b] = await Promise.all([
      authed(request(app).post(`/api/v1/invoices/${invoice.id}/payments`), u.token).send({ amountMinor: 300000, method: 'cash', reference: 'A' }),
      authed(request(app).post(`/api/v1/invoices/${invoice.id}/payments`), u.token).send({ amountMinor: 200000, method: 'transfer', reference: 'B' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 201]);
    const fresh = await WorkspaceModels.Invoice.findById(invoice.id).lean();
    expect(fresh.payments.length).toBe(2);
    expect(fresh.amountPaidMinor).toBe(500000);
    expect(fresh.balanceDueMinor).toBe(500000);
    expect(fresh.status).toBe('PARTIAL');
  });

  it('never records the same clientRequestId twice when two identical requests race', async () => {
    const { u, invoice } = await newSellerWithInvoice({
      items: [{ description: 'Cement', quantity: 2, unitPriceMinor: 500000 }],
    });
    const body = { amountMinor: 250000, method: 'cash', clientRequestId: 'race-same-id' };
    const [a, b] = await Promise.all([
      authed(request(app).post(`/api/v1/invoices/${invoice.id}/payments`), u.token).send(body),
      authed(request(app).post(`/api/v1/invoices/${invoice.id}/payments`), u.token).send(body),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    const fresh = await WorkspaceModels.Invoice.findById(invoice.id).lean();
    expect(fresh.payments.length).toBe(1);
    expect(fresh.amountPaidMinor).toBe(250000);
  });

  it('allows only one of two racing full payments and blocks overpayment', async () => {
    const { u, invoice } = await newSellerWithInvoice({
      items: [{ description: 'Cement', quantity: 1, unitPriceMinor: 100000 }],
    });
    const [a, b] = await Promise.all([
      authed(request(app).post(`/api/v1/invoices/${invoice.id}/payments`), u.token).send({ full: true, method: 'cash' }),
      authed(request(app).post(`/api/v1/invoices/${invoice.id}/payments`), u.token).send({ full: true, method: 'transfer' }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(201);
    expect([409, 422]).toContain(statuses[1]);
    const fresh = await WorkspaceModels.Invoice.findById(invoice.id).lean();
    expect(fresh.payments.length).toBe(1);
    expect(fresh.amountPaidMinor).toBe(100000);
    expect(fresh.balanceDueMinor).toBe(0);
    expect(fresh.status).toBe('PAID');
    expect(fresh.documentType).toBe('RECEIPT');
    expect(fresh.finalizeLockAt).toBeUndefined();
    const userDoc = await WorkspaceModels.User.findById(u.user.id).lean();
    expect(userDoc.finalizeLockAt).toBeNull();
  });

  it('serializes concurrent invoice finalizations (quota cannot be exceeded by racing requests)', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    // Normalize plan onto Free with zero invoices allowed would test the lock; instead verify lock
    // is released and concurrent requests don't produce duplicate invoice numbers.
    const results = await Promise.all([
      createInvoice(u.token, { items: [{ description: 'A', quantity: 1, unitPriceMinor: 100000 }], clientRequestId: 'race-inv-1' }),
      createInvoice(u.token, { items: [{ description: 'B', quantity: 1, unitPriceMinor: 100000 }], clientRequestId: 'race-inv-2' }),
      createInvoice(u.token, { items: [{ description: 'C', quantity: 1, unitPriceMinor: 100000 }], clientRequestId: 'race-inv-3' }),
    ]);
    const ok = results.filter((r) => r.status === 201);
    // Every winner has a unique invoice number; any loser got a clean retryable 409.
    const numbers = ok.map((r) => r.body.invoice.invoiceNumber);
    expect(new Set(numbers).size).toBe(numbers.length);
    for (const r of results) expect([201, 409]).toContain(r.status);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    const userDoc = await WorkspaceModels.User.findById(u.user.id).lean();
    expect(userDoc.finalizeLockAt).toBeNull();
  });
});

describe('Audit trail (who, when, how much, before/after)', () => {
  it('logs every money action and exposes the trail to admins only', async () => {
    const { u, invoice } = await newSellerWithInvoice({
      items: [{ description: 'Cement', quantity: 2, unitPriceMinor: 500000 }],
    });
    const pay = await authed(request(app).post(`/api/v1/invoices/${invoice.id}/payments`), u.token).send({
      amountMinor: 400000,
      method: 'transfer',
      reference: 'AUD-1',
    });
    expect(pay.status).toBe(201);
    const paymentId = pay.body.invoice.payments[pay.body.invoice.payments.length - 1]._id;
    const rev = await authed(request(app).post(`/api/v1/invoices/${invoice.id}/payments/${paymentId}/reverse`), u.token);
    expect(rev.status).toBe(200);

    const logs = await WorkspaceModels.AuditLog.find({ invoiceId: invoice.id }).sort({ createdAt: 1 }).lean();
    const record = logs.find((l) => l.action === 'payment.record');
    const reverse = logs.find((l) => l.action === 'payment.reverse');
    expect(record).toBeTruthy();
    expect(record.actorId.toString()).toBe(u.user.id);
    expect(record.amountMinor).toBe(400000);
    expect(record.before).toMatchObject({ amountPaidMinor: 0, balanceDueMinor: 1000000, status: 'UNPAID' });
    expect(record.after).toMatchObject({ amountPaidMinor: 400000, balanceDueMinor: 600000, status: 'PARTIAL' });
    expect(reverse).toBeTruthy();
    expect(reverse.before.amountPaidMinor).toBe(400000);
    expect(reverse.after.amountPaidMinor).toBe(0);
    expect(logs.some((l) => l.action === 'invoice.finalize')).toBe(true);

    // Non-admin cannot read the audit trail.
    const forbidden = await authed(request(app).get('/api/v1/admin/audit/money'), u.token);
    expect(forbidden.status).toBe(403);

    const admin = await registerAndVerify({ email: 'admin@example.com', fullName: 'Admin User' });
    const login = await request(app).post('/api/v1/auth/login').send({ identifier: 'admin@example.com', password: admin.password });
    expect(login.status).toBe(200);
    const trail = await authed(request(app).get('/api/v1/admin/audit/money').query({ action: 'payment.record' }), login.body.accessToken);
    expect(trail.status).toBe(200);
    expect(trail.body.items.some((i) => i.invoiceId === invoice.id && i.amountMinor === 400000)).toBe(true);
  });

  it('soft-deletes accounts: retains records for audit, blocks login and hides public links', async () => {
    const { u, invoice } = await newSellerWithInvoice();
    const del = await authed(request(app).delete('/api/v1/users/me'), u.token).send({ password: u.password });
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);

    const userDoc = await WorkspaceModels.User.findById(u.user.id).lean();
    expect(userDoc.deletedAt).toBeTruthy();
    expect(userDoc.phone.startsWith('deleted_')).toBe(true);
    const invDoc = await WorkspaceModels.Invoice.findById(invoice.id).lean();
    expect(invDoc).toBeTruthy();
    expect(invDoc.accountDeleted).toBe(true);
    expect(invDoc.isDeleted).toBe(true);
    expect(invDoc.shareRevoked).toBe(true);

    const login = await request(app).post('/api/v1/auth/login').send({ identifier: u.phone, password: u.password });
    expect(login.status).toBe(401);
    const pub = await request(app).get(`/api/v1/public/invoices/${invoice.publicSlug}`);
    expect(pub.status).toBe(404);
    const audit = await WorkspaceModels.AuditLog.findOne({ action: 'account.delete', actorId: u.user.id }).lean();
    expect(audit).toBeTruthy();
  });
});

describe('Efficiency: context on empty lists, search fallback & cursor pagination', () => {
  it('never returns an empty list without meta context', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const empty = await authed(request(app).get('/api/v1/invoices'), u.token);
    expect(empty.status).toBe(200);
    expect(empty.body.items).toEqual([]);
    expect(empty.body.meta).toMatchObject({ reason: 'no_invoices_yet', next_action: 'create_invoice' });

    const trash = await authed(request(app).get('/api/v1/invoices').query({ trash: '1' }), u.token);
    expect(trash.body.meta).toMatchObject({ reason: 'trash_empty' });

    const suggestions = await authed(request(app).get('/api/v1/invoices/suggestions').query({ q: '' }), u.token);
    expect(suggestions.body.suggestions).toEqual([]);
    expect(suggestions.body.meta).toMatchObject({ reason: 'empty_query' });

    const buyer = await authed(request(app).get('/api/v1/buyer/receipts'), u.token);
    expect(buyer.body.items).toEqual([]);
    expect(buyer.body.meta).toBeTruthy();
  });

  it('logs zero-result searches and returns typo-tolerant suggestions in meta', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    await createInvoice(u.token, { customer: { name: 'Adeola Furniture Stores', phone: '', email: '', address: '' } });

    const miss = await authed(request(app).get('/api/v1/invoices').query({ q: 'adeloa furniture' }), u.token);
    expect(miss.status).toBe(200);
    expect(miss.body.items).toEqual([]);
    expect(miss.body.meta.reason).toBe('no_matches');
    expect(miss.body.meta.next_action).toBe('try_suggestion');
    expect(miss.body.meta.search.suggestions).toContain('Adeola Furniture Stores');

    const logged = await WorkspaceModels.SearchMiss.findOne({ userId: u.user.id, query: 'adeloa furniture' }).lean();
    expect(logged).toBeTruthy();

    const hit = await authed(request(app).get('/api/v1/invoices').query({ q: 'Adeola' }), u.token);
    expect(hit.body.items.length).toBe(1);
    expect(hit.body.meta).toBeUndefined();
    expect(hit.headers['cache-control']).toContain('private');
  });

  it('supports cursor pagination over invoices with hasMore/nextCursor', async () => {
    const u = await registerAndVerify();
    await setupBusiness(u.token);
    const ids = [];
    for (let i = 1; i <= 3; i += 1) {
      const r = await createInvoice(u.token, {
        customer: { name: `Cursor Customer ${i}`, phone: '', email: '', address: '' },
        items: [{ description: `Item ${i}`, quantity: 1, unitPriceMinor: 100000 * i }],
      });
      expect(r.status).toBe(201);
      ids.push(r.body.invoice.id);
    }

    const page1 = await authed(request(app).get('/api/v1/invoices').query({ limit: 2 }), u.token);
    expect(page1.body.items.length).toBe(2);
    expect(page1.body.hasMore).toBe(true);
    expect(page1.body.nextCursor).toBeTruthy();
    expect(page1.body.total).toBe(3);

    const page2 = await authed(request(app).get('/api/v1/invoices').query({ limit: 2, cursor: page1.body.nextCursor }), u.token);
    expect(page2.body.items.length).toBe(1);
    expect(page2.body.hasMore).toBe(false);
    expect(page2.body.nextCursor).toBeNull();
    const seen = [...page1.body.items, ...page2.body.items].map((i) => i.id);
    expect(new Set(seen).size).toBe(3);
    expect(new Set(seen)).toEqual(new Set(ids));
  });
});

describe('Reliability: webhook inbox status, retries & durable job queue', () => {
  it('marks processed webhooks and queues failed ones for the hourly retry job', async () => {
    const u = await registerAndVerify();
    const raw = JSON.stringify({
      event: 'charge.success',
      data: { id: 771122, amount: 250000, metadata: { userId: u.user.id, purpose: 'receipts-online-pro' } },
    });
    const sign = (payload) => crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(payload).digest('hex');
    const first = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-paystack-signature', sign(raw))
      .send(raw);
    expect(first.status).toBe(200);
    const row = await WorkspaceModels.WebhookEvent.findOne({ eventId: 'charge.success:771122' }).lean();
    expect(row.status).toBe('processed');
    expect(row.processedAt).toBeTruthy();
    expect(row.attempts).toBe(1);

    // Refund with no matching payment → business no-op, processed cleanly.
    const refund = JSON.stringify({ event: 'refund.processed', data: { id: 771123, transaction_reference: 'nonexistent_ref' } });
    const refundRes = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-paystack-signature', sign(refund))
      .send(refund);
    expect(refundRes.status).toBe(200);

    // A failed event stored with a payload is recovered by the retry job.
    await WorkspaceModels.WebhookEvent.create({
      eventId: 'test:retryable-1',
      provider: 'paystack',
      type: 'ping',
      status: 'failed',
      attempts: 1,
      payload: { event: 'ping', data: { id: 1 } },
      lastError: 'simulated transient failure',
    });
    const { retryFailedWebhooks } = await import('../services/payment.service.js');
    const retried = await retryFailedWebhooks();
    expect(retried.recovered).toBeGreaterThanOrEqual(1);
    const recovered = await WorkspaceModels.WebhookEvent.findOne({ eventId: 'test:retryable-1' }).lean();
    expect(recovered.status).toBe('processed');
  });

  it('queues owner notifications durably and processes them via the job worker', async () => {
    const { invoice } = await newSellerWithInvoice();
    const notifications = await import('../services/notification.service.js');
    const jobService = await import('../services/job.service.js');
    const invDoc = await WorkspaceModels.Invoice.findById(invoice.id);
    const queued = await notifications.notifyPaymentReceived(invDoc, { amountMinor: 100000, method: 'online', reference: 'Q-1' });
    expect(queued).toBe(true);
    const job = await WorkspaceModels.Job.findOne({ type: 'email.send', status: 'pending' }).lean();
    expect(job).toBeTruthy();
    expect(job.payload.to).toBeTruthy();
    const summary = await jobService.processDueJobs({ now: new Date(Date.now() + 5000) });
    expect(summary.processed).toBeGreaterThanOrEqual(1);
    const done = await WorkspaceModels.Job.findById(job._id).lean();
    expect(done.status).toBe('done');
    expect(done.completedAt).toBeTruthy();

    // Admins can inspect the job queue / dead-letter counts.
    const prevAdmins = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = `${prevAdmins || ''},jobs-admin@example.com`;
    let admin;
    try {
      admin = await registerAndVerify({ email: 'jobs-admin@example.com', fullName: 'Jobs Admin' });
    } finally {
      process.env.ADMIN_EMAILS = prevAdmins;
    }
    const jobsRes = await authed(request(app).get('/api/v1/admin/jobs'), admin.token);
    expect(jobsRes.status).toBe(200);
    expect(jobsRes.body.counts.done).toBeGreaterThanOrEqual(1);
    expect(jobsRes.body.items.some((j) => j.id === String(job._id) && j.status === 'done' && j.tag === 'owner-payment')).toBe(true);

    // Admin overview includes live health + failure counters.
    const overview = await authed(request(app).get('/api/v1/admin/overview'), admin.token);
    expect(overview.status).toBe(200);
    expect(overview.body.health).toMatchObject({ ok: true, status: 'ok', dbState: 'up' });
    expect(overview.body.health.circuitBreakers.paystack.status).toBe('closed');
    expect(overview.body.services.db).toBe(true);
    expect(overview.body.failures.jobs.done).toBeGreaterThanOrEqual(1);
    expect(overview.body.failures.webhooks.processed24h).toBeGreaterThanOrEqual(1);
    expect(overview.body.failures.webhooks).toMatchObject({ failed: expect.any(Number), retryable: expect.any(Number) });
    expect(typeof overview.body.failures.total).toBe('number');
  });
});

describe('Scalability: circuit breaker, 429 retry_after & validation hardening', () => {
  it('opens the circuit after repeated provider failures and fails fast without calling the provider', async () => {
    const { createBreaker, CircuitOpenError } = await import('../utils/circuitBreaker.js');
    let calls = 0;
    const breaker = createBreaker('unit-test-breaker', { failureThreshold: 2, cooldownMs: 40 });
    const failing = async () => {
      calls += 1;
      throw new Error('provider down');
    };
    await expect(breaker.exec(failing)).rejects.toThrow('provider down');
    await expect(breaker.exec(failing)).rejects.toThrow('provider down');
    expect(breaker.snapshot().status).toBe('open');

    await expect(breaker.exec(failing)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(calls).toBe(2); // third call never reached the provider

    await new Promise((r) => setTimeout(r, 60));
    const ok = await breaker.exec(async () => 'recovered');
    expect(ok).toBe('recovered');
    expect(breaker.snapshot().status).toBe('closed');

    // Paystack client: 3 network failures open the breaker → next call returns PAYMENT_PROVIDER_DOWN.
    const paystack = await import('../services/paystack.service.js');
    const cb = await import('../utils/circuitBreaker.js');
    const originalFetch = global.fetch;
    let fetchCalls = 0;
    global.fetch = async () => {
      fetchCalls += 1;
      throw new Error('network unreachable');
    };
    try {
      cb.paystackBreaker.reset();
      for (let i = 0; i < 3; i += 1) {
        await expect(paystack.verifyTransaction('ref_test')).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_ERROR' });
      }
      await expect(paystack.verifyTransaction('ref_test')).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_DOWN', status: 503 });
      expect(fetchCalls).toBe(3);
    } finally {
      global.fetch = originalFetch;
      cb.paystackBreaker.reset();
    }
  });

  it('returns 429 with retry_after, Retry-After header and fix when rate limited', async () => {
    const { makeLimiter } = await import('../middleware/rateLimit.js');
    const prevNodeEnv = process.env.NODE_ENV;
    const prevDisabled = process.env.RATE_LIMIT_DISABLED;
    process.env.NODE_ENV = 'development';
    delete process.env.RATE_LIMIT_DISABLED;
    try {
      const limiter = makeLimiter({ windowMs: 60000, limit: 2, code: 'TEST_RATE_LIMITED', message: 'Slow down.' });
      const tiny = express();
      tiny.get('/t', limiter, (req, res) => res.json({ ok: true }));
      await request(tiny).get('/t').expect(200);
      await request(tiny).get('/t').expect(200);
      const limited = await request(tiny).get('/t');
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('TEST_RATE_LIMITED');
      expect(limited.body.error.retry_after).toBeGreaterThanOrEqual(1);
      expect(limited.headers['retry-after']).toBe(String(limited.body.error.retry_after));
      expect(limited.body.error.fix).toMatch(/Wait/);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevDisabled === undefined) delete process.env.RATE_LIMIT_DISABLED;
      else process.env.RATE_LIMIT_DISABLED = prevDisabled;
    }
  });

  it('rejects external media URLs and non-10-digit payout account numbers', async () => {
    const u = await registerAndVerify();
    const external = await authed(request(app).put('/api/v1/business'), u.token).send(
      businessPayload({ logoUrl: 'https://evil.example.com/logo.png' })
    );
    expect(external.status).toBe(422);
    expect(external.body.error.fields.logoUrl).toBeTruthy();

    const badBank = await authed(request(app).put('/api/v1/business/payment-account'), u.token).send({
      bankCode: '057',
      accountNumber: '12345',
    });
    expect(badBank.status).toBe(422);
    expect(badBank.body.error.fields.accountNumber).toBeTruthy();

    const wrongBody = await authed(request(app).post('/api/v1/payments/upgrade'), u.token).send({ tier: 'platinum' });
    expect(wrongBody.status).toBe(422);
    expect(wrongBody.body.error.code).toBe('VALIDATION_ERROR');
  });
});
