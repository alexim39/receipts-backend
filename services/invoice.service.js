const crypto = require('crypto');
const mongoose = require('mongoose');
const { nanoid } = require('nanoid');
const Invoice = require('../models/Invoice');
const BusinessProfile = require('../models/BusinessProfile');
const User = require('../models/User');
const SearchMiss = require('../models/SearchMiss');
const { logAudit } = require('../utils/audit');
const { computeTotals, summarizePayments } = require('../utils/money');
const { currencySymbol, SAVED_ITEMS_MAX, SAVED_CUSTOMERS_MAX, FOOTER_DEFAULT } = require('../utils/constants');
const { todayWAT, isValidMonth, monthRangeWAT, dueState } = require('../utils/dates');
const { normalizePhone } = require('../utils/phone');
const { nextNumber } = require('../utils/counter');
const { AppError } = require('../utils/AppError');
const { ensureQuota, getQuota, startTrialIfEligible } = require('./plan.service');
const { toWaMeLink, smsHref } = require('../utils/phone');
const { whatsappMessage, reminderMessage, publicLink } = require('./share.service');
const { buildSignatureSnapshot, buildCustomerSignatureRef, publicCustomerSignature } = require('../utils/signature');
const { normalizeTemplateId, effectiveTemplateId } = require('../utils/templates');
const { resolveEntitlements } = require('./entitlements');
const { requireActiveContext, assertOwner } = require('./team.service');
const notifications = require('./notification.service');

const SETTING_KEYS = ['fullName'];

/* ------------------------------------------------------------------ */
/* Concurrency helpers (optimistic compare-and-swap on invoice __v)    */
/* ------------------------------------------------------------------ */

function plainPayments(inv) {
  return (inv.payments || []).map((p) => (typeof p.toObject === 'function' ? p.toObject() : p));
}

/** Save derived invoice fields only if nobody else changed the invoice since we read it. */
async function casSaveInvoice(inv, fields) {
  return Invoice.findOneAndUpdate(
    { _id: inv._id, __v: inv.__v || 0 },
    { $set: fields, $inc: { __v: 1 } },
    { new: true }
  );
}

const CONFLICT_RETRY = 5;

function concurrentUpdateError() {
  return new AppError(409, 'CONFLICT', 'This invoice was updated by another request at the same time.', {
    fix: 'Refresh the invoice and try again.',
    meta: { retry_after: 1 },
  });
}

const FINALIZE_LOCK_TTL_MS = 30000;

/** Per-user mutex so quota check + finalize cannot race past the plan limit. */
async function acquireFinalizeLock(userId, lockId) {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - FINALIZE_LOCK_TTL_MS);
  const locked = await User.findOneAndUpdate(
    {
      _id: userId,
      $or: [{ finalizeLockAt: null }, { finalizeLockAt: { $exists: false } }, { finalizeLockAt: { $lt: staleBefore } }],
    },
    { $set: { finalizeLockAt: now, finalizeLockId: lockId } },
    { new: true }
  );
  return !!locked;
}

async function releaseFinalizeLock(userId, lockId) {
  await User.updateOne({ _id: userId, finalizeLockId: lockId }, { $set: { finalizeLockAt: null, finalizeLockId: '' } }).catch(() => {});
}

/** Additive response hint telling the client what to do next (never replaces existing fields). */
function buildNextSteps(inv, extras = {}) {
  if (!inv) return null;
  const status = inv.status || 'UNPAID';
  const isPaid = status === 'PAID';
  const link = inv.publicSlug && !inv.shareRevoked ? publicLink(inv) : null;
  return {
    invoice_id: String(inv._id),
    invoice_number: inv.receiptNumber || inv.invoiceNumber || '',
    status,
    balance_due_minor: inv.balanceDueMinor || 0,
    document_type: inv.documentType || 'INVOICE',
    public_link: link,
    next_action: isPaid ? 'share_receipt' : link ? 'share_invoice' : 'regenerate_link',
    ...extras,
  };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertObjectId(id) {
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');
  }
  return id;
}

/**
 * Freeze the business profile onto an invoice. `effectivePlan` gates premium designs: a saved
 * template that is no longer included in the owner's plan falls back to Classic booklet for new
 * invoices (existing finalized snapshots never change). Omit `effectivePlan` to keep any valid
 * saved design (backfill/legacy helpers).
 */
function businessSnapshotFrom(business, effectivePlan = null) {
  const t = business.templateConfig || {};
  const bank = t.bankDetails || {};
  return {
    businessName: business.businessName || '',
    tagline: business.tagline || '',
    address: business.address || '',
    phones: Array.isArray(business.phones) ? business.phones.slice(0, 5) : [],
    email: business.email || '',
    rcNumber: business.rcNumber || '',
    currencyCode: business.currencyCode || 'NGN',
    logoUrl: business.logoUrl || null,
    stampOrSignatureUrl: business.stampOrSignatureUrl || null,
    templateConfig: {
      layoutStyle: effectiveTemplateId(t.layoutStyle, effectivePlan),
      primaryColor: t.primaryColor || '#008751',
      headerAlignment: t.headerAlignment === 'left' ? 'left' : 'center',
      showBorderGrid: t.showBorderGrid !== false,
      showWatermark: t.showWatermark !== false,
      bankDetails: {
        bankName: bank.bankName || '',
        accountName: bank.accountName || '',
        accountNumber: bank.accountNumber || '',
      },
      footerNote: t.footerNote || FOOTER_DEFAULT,
    },
    capturedAt: new Date(),
  };
}

function cleanCustomer(customer) {
  const c = customer || {};
  const rawPhone = String(c.phone || '').trim();
  return {
    name: String(c.name || '').trim(),
    phone: rawPhone ? normalizePhone(rawPhone) || rawPhone : '',
    email: String(c.email || '').trim().toLowerCase(),
    address: String(c.address || '').trim(),
  };
}

async function findOwnedInvoice(userId, id, { includeDeleted = false } = {}) {
  assertObjectId(id);
  const doc = await Invoice.findOne({ _id: id, userId, isDraft: false });
  if (!doc || (!includeDeleted && doc.isDeleted)) {
    throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');
  }
  return doc;
}

function locationObjectIds(locationIds) {
  return (locationIds || []).filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(String(id)));
}

/**
 * Find an invoice the current actor may access:
 *  - owner: any invoice of their business (userId = owner id, which includes staff-issued invoices)
 *  - receptionist: only invoices issued at their assigned location(s) for the same business
 */
async function findAccessibleInvoice(user, id, { includeDeleted = false, ctx = null } = {}) {
  assertObjectId(id);
  const c = ctx || (await requireActiveContext(user));
  const query = c.isStaff
    ? {
        _id: id,
        businessId: c.businessId,
        isDraft: false,
        locationId: { $in: locationObjectIds(c.staffLocationIds) },
      }
    : { _id: id, userId: c.ownerId, isDraft: false };
  const doc = await Invoice.findOne(query);
  if (!doc || (!includeDeleted && doc.isDeleted)) {
    throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');
  }
  return doc;
}

/** Resolve and authorize the branch/location an invoice is being issued from. */
function resolveInvoiceLocation(ctx, rawLocationId) {
  const business = ctx.business;
  const locations = business && Array.isArray(business.locations) ? business.locations : [];
  const has = rawLocationId !== undefined && rawLocationId !== null && String(rawLocationId).trim() !== '';
  const find = (id) => locations.find((l) => String(l._id) === String(id));

  if (ctx.isStaff) {
    if (!has) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Choose the location you are issuing from.', {
        fields: { locationId: 'Choose a location' },
      });
    }
    const loc = find(rawLocationId);
    if (!loc || !(ctx.staffLocationIds || []).includes(String(loc._id))) {
      throw new AppError(403, 'LOCATION_FORBIDDEN', 'You can only issue receipts for your assigned location.');
    }
    return {
      locationId: loc._id,
      locationName: loc.name || '',
      locationSnapshot: { name: loc.name || '', address: loc.address || '', phone: loc.phone || '' },
    };
  }

  if (!has) return { locationId: null, locationName: '', locationSnapshot: null };
  const loc = find(rawLocationId);
  if (!loc) {
    throw new AppError(422, 'VALIDATION_ERROR', 'That location no longer exists. Choose another location.', {
      fields: { locationId: 'Choose a valid location' },
    });
  }
  return {
    locationId: loc._id,
    locationName: loc.name || '',
    locationSnapshot: { name: loc.name || '', address: loc.address || '', phone: loc.phone || '' },
  };
}

/** Persist new customer/item entries the owner asked to remember. */
async function maybeSaveSavedEntries(user, body, businessArg = null) {
  if (!body.saveCustomer && !body.saveItems) return;
  const business = businessArg || (await BusinessProfile.findOne({ userId: user._id }));
  if (!business) return;
  let changed = false;

  if (body.saveCustomer && body.customer && String(body.customer.name || '').trim()) {
    const name = String(body.customer.name).trim();
    const phone = body.customer.phone ? normalizePhone(String(body.customer.phone)) || String(body.customer.phone).trim() : '';
    const entry = {
      name,
      phone,
      email: String(body.customer.email || '').trim().toLowerCase(),
      address: String(body.customer.address || '').trim(),
    };
    const existing = business.savedCustomers.find(
      (c) => (phone && c.phone === phone) || (!phone && c.name.toLowerCase() === name.toLowerCase())
    );
    if (existing) {
      existing.name = entry.name;
      existing.phone = entry.phone;
      existing.email = entry.email;
      existing.address = entry.address;
      changed = true;
    } else if (business.savedCustomers.length < SAVED_CUSTOMERS_MAX) {
      business.savedCustomers.push(entry);
      changed = true;
    }
  }

  if (body.saveItems && Array.isArray(body.items)) {
    for (const item of body.items) {
      const description = String(item.description || '').trim();
      const price = Number(item.unitPriceMinor);
      if (!description || !Number.isInteger(price) || price < 0) continue;
      const existing = business.savedItems.find((s) => s.description.toLowerCase() === description.toLowerCase());
      if (existing) {
        existing.defaultUnitPriceMinor = price;
        changed = true;
      } else if (business.savedItems.length < SAVED_ITEMS_MAX) {
        business.savedItems.push({ description, defaultUnitPriceMinor: price });
        changed = true;
      }
    }
  }

  if (changed) await business.save();
}

/* ------------------------------------------------------------------ */
/* Drafts                                                              */
/* ------------------------------------------------------------------ */

async function upsertDraft(user, draftKey, data) {
  const key = String(draftKey || '').trim();
  if (!key || key.length > 80) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Draft key is missing.', { fields: { draftKey: 'Draft key is missing' } });
  }
  const ctx = await requireActiveContext(user);
  const payload = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  // Never allow a late autosave to turn an already-finalized invoice back into a draft.
  // Finalized invoices always carry the owner's userId (even when a staff member issued them).
  const finalized = await Invoice.findOne({ userId: ctx.ownerId, draftKey: key, isDraft: false }).select('_id').lean();
  if (finalized) {
    throw new AppError(409, 'DRAFT_ALREADY_FINALIZED', 'This draft has already been saved as an invoice.');
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const doc = await Invoice.findOneAndUpdate(
        { userId: user._id, draftKey: key },
        { $set: { isDraft: true, draftKey: key, draftData: payload }, $setOnInsert: { userId: user._id } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      return { draftKey: doc.draftKey, updatedAt: doc.updatedAt };
    } catch (err) {
      if (err && err.code === 11000 && attempt < 2) continue;
      throw err;
    }
  }
  throw new AppError(500, 'INTERNAL_ERROR', 'Could not save the draft. Please try again.');
}

async function getDraft(user, draftKey) {
  const doc = await Invoice.findOne({ userId: user._id, draftKey: String(draftKey), isDraft: true }).lean();
  if (!doc) throw new AppError(404, 'NOT_FOUND', 'We could not find that draft.');
  return { draftKey: doc.draftKey, data: doc.draftData || {}, updatedAt: doc.updatedAt };
}

async function deleteDraft(user, draftKey) {
  const result = await Invoice.deleteOne({ userId: user._id, draftKey: String(draftKey), isDraft: true });
  if (!result.deletedCount) throw new AppError(404, 'NOT_FOUND', 'We could not find that draft.');
  return { deleted: true };
}

/* ------------------------------------------------------------------ */
/* Finalize / create                                                   */
/* ------------------------------------------------------------------ */

function syncDocumentTypeAfterPayment(inv) {
  // A document that still owes money cannot remain an official receipt.
  if (inv.status !== 'PAID' && inv.documentType === 'RECEIPT') {
    inv.documentType = 'INVOICE';
    inv.receiptNumber = undefined;
  }
}

/**
 * Recompute paid/balance/status and remember the latest active payment method
 * (used for the dashboard "Paid online" badge). Mirrors summarizePayments().
 */
function applyPaymentSummary(inv) {
  const summary = summarizePayments(inv.grandTotalMinor, inv.payments);
  inv.amountPaidMinor = summary.amountPaidMinor;
  inv.balanceDueMinor = summary.balanceDueMinor;
  inv.status = summary.status;
  const reversed = new Set(
    (inv.payments || [])
      .filter((p) => p.type === 'reversal' && p.reversalOf)
      .map((p) => String(p.reversalOf))
  );
  const active = (inv.payments || []).filter((p) => p.type === 'payment' && !reversed.has(String(p._id)));
  inv.lastPaymentMethod = active.length ? active[active.length - 1].method || '' : '';
  return summary;
}

async function finalizeInvoice(user, body) {
  const ctx = await requireActiveContext(user);
  const owner = ctx.ownerUser;
  const ownerId = ctx.ownerId;

  // 1. Idempotent replay by clientRequestId (fast path — no lock needed)
  if (body.clientRequestId) {
    const existing = await Invoice.findOne({ userId: ownerId, clientRequestId: body.clientRequestId, isDraft: false });
    if (existing) return { invoice: existing, created: false };
  }

  // 2. If finalizing a known draft, return it when already finalized
  if (body.draftKey) {
    const alreadyFinalized = await Invoice.findOne({ userId: ownerId, draftKey: body.draftKey, isDraft: false });
    if (alreadyFinalized) return { invoice: alreadyFinalized, created: false };
  }

  // Serialize finalize per business owner so two concurrent requests cannot both pass the quota check.
  const lockId = crypto.randomUUID();
  const locked = await acquireFinalizeLock(ownerId, lockId);
  if (!locked) {
    throw new AppError(409, 'REQUEST_IN_PROGRESS', 'Another invoice is being saved right now. Please try again in a moment.', {
      fix: 'Wait a second and try again.',
      meta: { retry_after: 1 },
    });
  }

  try {
    // Re-check replays now that we hold the lock (a concurrent duplicate may have just completed).
    if (body.clientRequestId) {
      const existing = await Invoice.findOne({ userId: ownerId, clientRequestId: body.clientRequestId, isDraft: false });
      if (existing) return { invoice: existing, created: false };
    }
    let draftDoc = null;
    if (body.draftKey) {
      const alreadyFinalized = await Invoice.findOne({ userId: ownerId, draftKey: body.draftKey, isDraft: false });
      if (alreadyFinalized) return { invoice: alreadyFinalized, created: false };
      // Drafts belong to whoever was composing them (owner or staff login).
      draftDoc = await Invoice.findOne({ userId: user._id, draftKey: body.draftKey, isDraft: true });
    }

    // 3. New accounts already started the one-time 14-day Pro trial at sign-up; this call is
    //    only a fallback for legacy free accounts (idempotent, no-op when already used/active).
    //    Quota is then checked against the owner's effective plan (trial = unlimited).
    if (!ctx.isStaff) await startTrialIfEligible(owner);
    await ensureQuota(owner);

    // 4. Business snapshot, location & totals
    const business = ctx.business;
    if (!business) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Set up your business profile first.', {
        fields: { business: 'Set up your business profile first' },
      });
    }
    const location = resolveInvoiceLocation(ctx, body.locationId);
    const totals = computeTotals({
      items: body.items,
      discountMinor: body.discountMinor ?? 0,
      vatRate: body.vatRate ?? 0,
    });

    const isReceipt = body.documentType === 'RECEIPT';
    const invoiceNumber = await nextNumber(business._id, isReceipt ? 'RCT' : 'INV');
    const publicSlug = nanoid(10);

    const payments = [];
    if (isReceipt && totals.grandTotalMinor > 0) {
      payments.push({ amountMinor: totals.grandTotalMinor, type: 'payment', method: 'other', reference: 'Created as receipt' });
    }
    const summary = summarizePayments(totals.grandTotalMinor, payments);

    // Digital signature: auto-generated from the owner's filled-in details and frozen on the snapshot.
    // Template gating: downgraded/expired accounts fall back to Classic booklet for new invoices.
    const finalizedAt = new Date();
    const ent = resolveEntitlements(owner);
    const snapshot = businessSnapshotFrom(business, ent.effectivePlan);
    snapshot.location = location.locationSnapshot;
    snapshot.capturedAt = finalizedAt;
    snapshot.signature = buildSignatureSnapshot(owner, business, {
      invoiceNumber,
      grandTotalMinor: totals.grandTotalMinor,
      finalizedAt,
    });

    const data = {
      // Owner-issued and staff-issued receipts both belong to the owner's business (userId = owner),
      // so every existing report, reminder, quota and payment flow includes them automatically.
      userId: ownerId,
      businessId: business._id,
      locationId: location.locationId,
      locationName: location.locationName,
      issuedBy: { userId: user._id, fullName: user.fullName || '', role: ctx.role },
      isDraft: false,
      documentType: isReceipt ? 'RECEIPT' : 'INVOICE',
      invoiceNumber,
      receiptNumber: isReceipt ? invoiceNumber : undefined,
      publicSlug,
      shareRevoked: false,
      customer: cleanCustomer(body.customer),
      issueDate: body.issueDate || todayWAT(),
      dueDate: body.dueDate || null,
      items: totals.items,
      subTotalMinor: totals.subTotalMinor,
      discountMinor: totals.discountMinor,
      vatRate: totals.vatRate,
      vatAmountMinor: totals.vatAmountMinor,
      grandTotalMinor: totals.grandTotalMinor,
      amountPaidMinor: summary.amountPaidMinor,
      balanceDueMinor: summary.balanceDueMinor,
      status: summary.status,
      payments,
      lastPaymentMethod: isReceipt && totals.grandTotalMinor > 0 ? 'other' : '',
      paymentClaimedAt: null,
      lastReminderSentAt: null,
      businessSnapshot: snapshot,
      customerSignature: null,
      notes: String(body.notes || '').trim(),
      isDeleted: false,
      deletedAt: null,
      finalizedAt,
    };
    if (body.clientRequestId) data.clientRequestId = body.clientRequestId;
    if (body.draftKey) data.draftKey = body.draftKey;

    try {
      let invoice;
      let created = true;
      if (draftDoc) {
        Object.assign(draftDoc, data);
        draftDoc.draftData = undefined;
        invoice = await draftDoc.save();
        if (!ctx.isStaff) await maybeSaveSavedEntries(user, body, business);
      } else {
        invoice = await Invoice.create(data);
        if (!ctx.isStaff) await maybeSaveSavedEntries(user, body, business);
      }
      await logAudit({
        actor: user,
        action: 'invoice.finalize',
        entityType: 'Invoice',
        entityId: invoice._id,
        invoiceId: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        businessId: invoice.businessId,
        ownerUserId: ownerId,
        amountMinor: invoice.grandTotalMinor,
        currencyCode: (invoice.businessSnapshot && invoice.businessSnapshot.currencyCode) || 'NGN',
        before: null,
        after: {
          status: invoice.status,
          amountPaidMinor: invoice.amountPaidMinor,
          balanceDueMinor: invoice.balanceDueMinor,
          documentType: invoice.documentType,
          receiptNumber: invoice.receiptNumber || null,
        },
        meta: {
          documentType: invoice.documentType,
          clientRequestId: body.clientRequestId || '',
          issuedByRole: ctx.role,
          locationId: location.locationId ? String(location.locationId) : '',
          locationName: location.locationName || '',
        },
      });
      return { invoice, created };
    } catch (err) {
      if (err && err.code === 11000 && body.clientRequestId) {
        const existing = await Invoice.findOne({ userId: ownerId, clientRequestId: body.clientRequestId, isDraft: false });
        if (existing) return { invoice: existing, created: false };
      }
      throw err;
    }
  } finally {
    await releaseFinalizeLock(ownerId, lockId);
  }
}

async function updateInvoice(user, id, body) {
  assertOwner(user, 'Only the business owner can edit a finalized receipt.');
  for (let attempt = 0; attempt < CONFLICT_RETRY; attempt += 1) {
    const inv = await findOwnedInvoice(user._id, id);
    if (inv.isDeleted) throw new AppError(404, 'NOT_FOUND', 'We could not find that invoice.');

    const totals = computeTotals({
      items: body.items,
      discountMinor: body.discountMinor ?? 0,
      vatRate: body.vatRate ?? 0,
    });

    if (totals.grandTotalMinor < inv.amountPaidMinor) {
      throw new AppError(422, 'VALIDATION_ERROR', 'The new total cannot be less than the amount already paid.', {
        fields: { items: 'Undo the payment first if you need to lower the total.' },
      });
    }

    const before = {
      amountPaidMinor: inv.amountPaidMinor,
      balanceDueMinor: inv.balanceDueMinor,
      status: inv.status,
      grandTotalMinor: inv.grandTotalMinor,
    };

    inv.customer = cleanCustomer(body.customer);
    inv.issueDate = body.issueDate || inv.issueDate;
    inv.dueDate = body.dueDate || null;
    inv.items = totals.items;
    inv.subTotalMinor = totals.subTotalMinor;
    inv.discountMinor = totals.discountMinor;
    inv.vatRate = totals.vatRate;
    inv.vatAmountMinor = totals.vatAmountMinor;
    inv.grandTotalMinor = totals.grandTotalMinor;
    if (body.notes !== undefined) inv.notes = String(body.notes || '').trim();

    applyPaymentSummary(inv);
    syncDocumentTypeAfterPayment(inv);

    const updated = await casSaveInvoice(inv, {
      customer: inv.customer,
      issueDate: inv.issueDate,
      dueDate: inv.dueDate,
      items: inv.items,
      subTotalMinor: inv.subTotalMinor,
      discountMinor: inv.discountMinor,
      vatRate: inv.vatRate,
      vatAmountMinor: inv.vatAmountMinor,
      grandTotalMinor: inv.grandTotalMinor,
      notes: inv.notes,
      amountPaidMinor: inv.amountPaidMinor,
      balanceDueMinor: inv.balanceDueMinor,
      status: inv.status,
      lastPaymentMethod: inv.lastPaymentMethod || '',
      documentType: inv.documentType,
      receiptNumber: inv.receiptNumber || null,
    });
    if (!updated) continue; // concurrent payment/edit won the race — reread and re-apply

    await maybeSaveSavedEntries(user, body);
    await logAudit({
      actor: user,
      action: 'invoice.update',
      entityType: 'Invoice',
      entityId: updated._id,
      invoiceId: updated._id,
      invoiceNumber: updated.invoiceNumber,
      businessId: updated.businessId,
      ownerUserId: user._id,
      amountMinor: updated.grandTotalMinor,
      currencyCode: (updated.businessSnapshot && updated.businessSnapshot.currencyCode) || 'NGN',
      before,
      after: {
        amountPaidMinor: updated.amountPaidMinor,
        balanceDueMinor: updated.balanceDueMinor,
        status: updated.status,
        grandTotalMinor: updated.grandTotalMinor,
      },
      meta: {},
    });
    return updated;
  }
  throw concurrentUpdateError();
}

/* ------------------------------------------------------------------ */
/* Payments                                                            */
/* ------------------------------------------------------------------ */

async function recordPayment(user, id, body) {
  const ctx = await requireActiveContext(user);
  for (let attempt = 0; attempt < CONFLICT_RETRY; attempt += 1) {
    const inv = await findAccessibleInvoice(user, id, { ctx });

    if (body.clientRequestId) {
      const duplicate = inv.payments.find((p) => p.type === 'payment' && p.clientRequestId === body.clientRequestId);
      if (duplicate) return { invoice: inv, replayed: true };
    }

    if (inv.balanceDueMinor <= 0) {
      throw new AppError(409, 'INVOICE_ALREADY_PAID', 'This has already been marked as paid.');
    }

    const amountMinor = body.full ? inv.balanceDueMinor : body.amountMinor;
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Enter an amount greater than zero.', {
        fields: { amountMinor: 'Enter an amount greater than zero' },
      });
    }
    if (amountMinor > inv.balanceDueMinor) {
      throw new AppError(422, 'VALIDATION_ERROR', 'The amount cannot be more than the balance due.', {
        fields: { amountMinor: 'Amount cannot be more than the balance due' },
      });
    }

    const before = {
      amountPaidMinor: inv.amountPaidMinor,
      balanceDueMinor: inv.balanceDueMinor,
      status: inv.status,
      documentType: inv.documentType,
    };

    inv.payments.push({
      amountMinor,
      type: 'payment',
      method: body.method || 'transfer',
      reference: String(body.reference || '').trim(),
      ...(body.clientRequestId ? { clientRequestId: body.clientRequestId } : {}),
    });

    applyPaymentSummary(inv);

    if (inv.status === 'PAID' && inv.documentType === 'INVOICE') {
      inv.documentType = 'RECEIPT';
      inv.receiptNumber = await nextNumber(inv.businessId, 'RCT');
    }

    // Compare-and-swap: only apply if nobody else touched this invoice since we read it.
    // A concurrent duplicate with the same clientRequestId loses, retries, then returns replayed.
    const updated = await casSaveInvoice(inv, {
      payments: plainPayments(inv),
      amountPaidMinor: inv.amountPaidMinor,
      balanceDueMinor: inv.balanceDueMinor,
      status: inv.status,
      lastPaymentMethod: inv.lastPaymentMethod || '',
      documentType: inv.documentType,
      receiptNumber: inv.receiptNumber || null,
    });
    if (!updated) continue;

    await logAudit({
      actor: user,
      action: 'payment.record',
      entityType: 'Invoice',
      entityId: updated._id,
      invoiceId: updated._id,
      invoiceNumber: updated.invoiceNumber,
      businessId: updated.businessId,
      ownerUserId: ctx.ownerId,
      amountMinor,
      currencyCode: (updated.businessSnapshot && updated.businessSnapshot.currencyCode) || 'NGN',
      before,
      after: {
        amountPaidMinor: updated.amountPaidMinor,
        balanceDueMinor: updated.balanceDueMinor,
        status: updated.status,
        documentType: updated.documentType,
        receiptNumber: updated.receiptNumber || null,
      },
      meta: { method: body.method || 'transfer', reference: String(body.reference || '').trim(), clientRequestId: body.clientRequestId || '' },
    });
    return { invoice: updated, replayed: false };
  }
  throw concurrentUpdateError();
}

async function reversePayment(user, id, paymentId) {
  assertOwner(user, 'Only the business owner can undo payments.');
  assertObjectId(paymentId);
  for (let attempt = 0; attempt < CONFLICT_RETRY; attempt += 1) {
    const inv = await findOwnedInvoice(user._id, id);

    const payment = inv.payments.id(paymentId);
    if (!payment || payment.type !== 'payment') {
      throw new AppError(404, 'NOT_FOUND', 'We could not find that payment.');
    }
    const already = inv.payments.some((p) => p.type === 'reversal' && p.reversalOf && String(p.reversalOf) === String(payment._id));
    if (already) {
      throw new AppError(409, 'ALREADY_REVERSED', 'This payment has already been undone.');
    }

    const before = {
      amountPaidMinor: inv.amountPaidMinor,
      balanceDueMinor: inv.balanceDueMinor,
      status: inv.status,
      documentType: inv.documentType,
    };
    const amountMinor = payment.amountMinor;

    inv.payments.push({
      amountMinor,
      type: 'reversal',
      method: payment.method,
      reversalOf: payment._id,
      reference: payment.reference || '',
    });

    applyPaymentSummary(inv);
    syncDocumentTypeAfterPayment(inv);

    const updated = await casSaveInvoice(inv, {
      payments: plainPayments(inv),
      amountPaidMinor: inv.amountPaidMinor,
      balanceDueMinor: inv.balanceDueMinor,
      status: inv.status,
      lastPaymentMethod: inv.lastPaymentMethod || '',
      documentType: inv.documentType,
      receiptNumber: inv.receiptNumber || null,
    });
    if (!updated) continue;

    await logAudit({
      actor: user,
      action: 'payment.reverse',
      entityType: 'Invoice',
      entityId: updated._id,
      invoiceId: updated._id,
      invoiceNumber: updated.invoiceNumber,
      businessId: updated.businessId,
      ownerUserId: user._id,
      amountMinor,
      currencyCode: (updated.businessSnapshot && updated.businessSnapshot.currencyCode) || 'NGN',
      before,
      after: {
        amountPaidMinor: updated.amountPaidMinor,
        balanceDueMinor: updated.balanceDueMinor,
        status: updated.status,
        documentType: updated.documentType,
        receiptNumber: updated.receiptNumber || null,
      },
      meta: { paymentId: String(paymentId), method: payment.method, reference: payment.reference || '' },
    });
    return updated;
  }
  throw concurrentUpdateError();
}

/* ------------------------------------------------------------------ */
/* List / stats / misc owner operations                                */
/* ------------------------------------------------------------------ */

/**
 * Compact, frozen design metadata for dashboard grid thumbnails (from the invoice's
 * businessSnapshot so every card matches the document's original branding/layout even after
 * the business later changes its profile or template). Small and safe for list responses.
 */
function listPreview(snapshot) {
  const snap = snapshot || {};
  const t = snap.templateConfig || {};
  return {
    businessName: String(snap.businessName || '').slice(0, 160),
    tagline: String(snap.tagline || '').slice(0, 120),
    logoUrl: snap.logoUrl || null,
    layoutStyle: t.layoutStyle || 'classic-booklet',
    primaryColor: t.primaryColor || '#008751',
    headerAlignment: t.headerAlignment === 'left' ? 'left' : 'center',
    showWatermark: t.showWatermark !== false,
    showBorderGrid: t.showBorderGrid !== false,
  };
}

function listItem(doc, currencyCode) {
  return {
    id: String(doc._id),
    documentType: doc.documentType,
    invoiceNumber: doc.invoiceNumber,
    receiptNumber: doc.receiptNumber || null,
    customerName: (doc.customer && doc.customer.name) || '',
    grandTotalMinor: doc.grandTotalMinor || 0,
    amountPaidMinor: doc.amountPaidMinor || 0,
    balanceDueMinor: doc.balanceDueMinor || 0,
    status: doc.status,
    /** Latest active payment method (e.g. 'online') — drives the dashboard "Paid online" badge. */
    lastPaymentMethod: doc.lastPaymentMethod || '',
    paidOnline: doc.status === 'PAID' && doc.lastPaymentMethod === 'online',
    issueDate: doc.issueDate,
    dueDate: doc.dueDate || null,
    dueState: doc.status === 'PAID' ? null : dueState(doc.dueDate),
    publicSlug: doc.publicSlug || null,
    shareRevoked: !!doc.shareRevoked,
    paymentClaimed: !!doc.paymentClaimedAt,
    lastReminderSentAt: doc.lastReminderSentAt || null,
    /** Branch/location and internal issuer attribution (owner dashboard / staff workspace). */
    locationId: doc.locationId ? String(doc.locationId) : null,
    locationName: doc.locationName || '',
    issuedBy: doc.issuedBy
      ? {
          userId: doc.issuedBy.userId ? String(doc.issuedBy.userId) : null,
          fullName: doc.issuedBy.fullName || '',
          role: doc.issuedBy.role || 'owner',
        }
      : null,
    finalizedAt: doc.finalizedAt || doc.createdAt,
    currencyCode,
    currencySymbol: currencySymbol(currencyCode),
    /** Frozen branding/layout summary for the dashboard grid paper thumbnail. */
    preview: listPreview(doc.businessSnapshot),
  };
}

function encodeCursor(doc) {
  const t = doc.finalizedAt instanceof Date ? doc.finalizedAt : new Date(doc.finalizedAt);
  return Buffer.from(JSON.stringify({ t: t.toISOString(), i: String(doc._id) })).toString('base64url');
}

function decodeCursor(raw) {
  if (!raw) return null;
  try {
    const obj = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (!obj || !obj.t || !mongoose.isValidObjectId(obj.i)) return null;
    const d = new Date(obj.t);
    if (Number.isNaN(d.getTime())) return null;
    return { finalizedAt: d, id: new mongoose.Types.ObjectId(obj.i) };
  } catch {
    return null;
  }
}

/** Zero-result search log (what users want but don't have yet). */
async function logSearchMiss(userId, scope, query) {
  const q = String(query || '').trim().slice(0, 120);
  if (!q) return;
  await SearchMiss.create({
    userId: userId || null,
    scope,
    query: q,
    normalized: q.toLowerCase().replace(/\s+/g, ' '),
  }).catch(() => null);
}

/** Typo-tolerant suggestions with drop-one-word + similar-in-scope fallback for 0-result searches. */
async function fallbackSuggestions(user, q, scopeFilter = {}) {
  const ctx = await requireActiveContext(user);
  let suggestions = await searchSuggestions(user, q);
  if (!suggestions.length) {
    const tokens = String(q || '')
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 3);
    if (tokens.length > 1) {
      const merged = [];
      for (const token of tokens) {
        const part = await searchSuggestions(user, token);
        for (const s of part) if (!merged.includes(s)) merged.push(s);
        if (merged.length >= 5) break;
      }
      suggestions = merged.slice(0, 5);
    }
  }
  if (!suggestions.length) {
    // Similar in scope: recent documents under the same filters (e.g. same status / trash).
    const extra = { ...scopeFilter };
    const isDeleted = extra.isDeleted !== undefined ? extra.isDeleted : false;
    delete extra.isDeleted;
    const base = ctx.isStaff
      ? {
          businessId: ctx.businessId,
          locationId: { $in: locationObjectIds(ctx.staffLocationIds) },
          isDraft: false,
          isDeleted: false,
        }
      : { userId: ctx.ownerId, isDraft: false, isDeleted };
    const similar = await Invoice.find({ ...base, ...extra })
      .sort({ finalizedAt: -1 })
      .limit(3)
      .select('customer.name invoiceNumber')
      .lean();
    suggestions = Array.from(
      new Set(similar.map((r) => (r.customer && r.customer.name) || r.invoiceNumber).filter(Boolean))
    ).slice(0, 3);
  }
  return suggestions;
}

async function listInvoices(user, query = {}) {
  const ctx = await requireActiveContext(user);
  const page = Math.max(1, parseInt(query.page || '1', 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(query.limit || '20', 10) || 20));
  const trash = query.trash === '1' || query.trash === 'true';
  if (ctx.isStaff && trash) {
    throw new AppError(403, 'STAFF_FORBIDDEN', 'Only the business owner can view deleted receipts.');
  }
  const sortByDue = query.sort === 'due';
  const baseFilter = ctx.isStaff
    ? {
        businessId: ctx.businessId,
        locationId: { $in: locationObjectIds(ctx.staffLocationIds) },
        isDraft: false,
        isDeleted: false,
      }
    : { userId: ctx.ownerId, isDraft: false, isDeleted: trash };

  if (query.status && ['UNPAID', 'PARTIAL', 'PAID'].includes(query.status)) {
    baseFilter.status = query.status;
  }
  if (query.locationId) {
    const raw = String(query.locationId).trim();
    if (!mongoose.isValidObjectId(raw)) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Choose a valid location.');
    }
    if (ctx.isStaff && !(ctx.staffLocationIds || []).includes(raw)) {
      throw new AppError(403, 'LOCATION_FORBIDDEN', 'You can only view receipts for your assigned locations.');
    }
    baseFilter.locationId = new mongoose.Types.ObjectId(raw);
  }

  const and = [];
  if (query.issuedBy) {
    const raw = String(query.issuedBy).trim();
    if (raw === 'me') {
      if (ctx.isStaff) {
        baseFilter['issuedBy.userId'] = ctx.actor._id;
      } else {
        // Legacy invoices (before team attribution) were all issued by the owner.
        and.push({ $or: [{ 'issuedBy.userId': ctx.ownerId }, { issuedBy: null }] });
      }
    } else if (mongoose.isValidObjectId(raw)) {
      baseFilter['issuedBy.userId'] = new mongoose.Types.ObjectId(raw);
    } else {
      throw new AppError(422, 'VALIDATION_ERROR', 'Choose a valid staff member.');
    }
  }

  const q = query.q ? String(query.q).trim().slice(0, 80) : '';
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    and.push({ $or: [{ 'customer.name': rx }, { invoiceNumber: rx }, { receiptNumber: rx }] });
  }

  const filter = and.length ? { $and: [baseFilter, ...and] } : baseFilter;
  const sort = sortByDue ? { dueDate: 1, finalizedAt: -1, _id: -1 } : { finalizedAt: -1, _id: -1 };
  const cursor = !sortByDue ? decodeCursor(query.cursor) : null;
  const listFilter = cursor
    ? {
        $and: [
          filter,
          {
            $or: [
              { finalizedAt: { $lt: cursor.finalizedAt } },
              { finalizedAt: cursor.finalizedAt, _id: { $lt: cursor.id } },
            ],
          },
        ],
      }
    : filter;

  const docsQuery = Invoice.find(listFilter)
    .sort(sort)
    .limit(limit + 1)
    // businessSnapshot is kept so list rows can expose the compact frozen preview metadata.
    .select('-items -payments -notes -draftData')
    .lean();
  if (!cursor) docsQuery.skip((page - 1) * limit);

  const [fetched, total] = await Promise.all([docsQuery, Invoice.countDocuments(filter)]);

  const hasMore = fetched.length > limit;
  const docs = hasMore ? fetched.slice(0, limit) : fetched;
  const nextCursor = hasMore && !sortByDue && docs.length ? encodeCursor(docs[docs.length - 1]) : null;

  const currencyCode = (ctx.business && ctx.business.currencyCode) || 'NGN';
  const response = {
    items: docs.map((d) => listItem(d, currencyCode)),
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    hasMore,
    nextCursor,
    currencyCode,
    currencySymbol: currencySymbol(currencyCode),
  };

  // Never return an empty array without context: tell the client why it is empty and what to do.
  if (!docs.length) {
    if (q) {
      await logSearchMiss(ctx.actor._id, 'invoices', q);
      const scope = {
        isDeleted: ctx.isStaff ? false : trash,
        ...(baseFilter.status ? { status: baseFilter.status } : {}),
        ...(query.locationId ? { locationId: baseFilter.locationId } : {}),
      };
      const suggestions = await fallbackSuggestions(user, q, scope);
      response.meta = {
        reason: 'no_matches',
        next_action: suggestions.length ? 'try_suggestion' : 'clear_search',
        search: { query: q, suggestions },
      };
    } else if (trash) {
      response.meta = { reason: 'trash_empty', next_action: 'none' };
    } else {
      response.meta = { reason: 'no_invoices_yet', next_action: 'create_invoice' };
    }
  }
  return response;
}

async function getStats(user, month) {
  const ctx = await requireActiveContext(user);
  assertOwner(user, 'Only the business owner can view business statistics.');
  const now = new Date();
  const range = monthRangeWAT(isValidMonth(month) ? month : undefined, now);
  const match = {
    userId: ctx.ownerId,
    isDraft: false,
    isDeleted: false,
    finalizedAt: { $gte: range.start, $lt: range.end },
  };

  const agg = await Invoice.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        totalBilledMinor: { $sum: '$grandTotalMinor' },
        totalCollectedMinor: { $sum: '$amountPaidMinor' },
        pendingBalanceMinor: { $sum: '$balanceDueMinor' },
        totalIssued: { $sum: 1 },
        paid: { $sum: { $cond: [{ $eq: ['$status', 'PAID'] }, 1, 0] } },
        partial: { $sum: { $cond: [{ $eq: ['$status', 'PARTIAL'] }, 1, 0] } },
        unpaid: { $sum: { $cond: [{ $eq: ['$status', 'UNPAID'] }, 1, 0] } },
      },
    },
  ]);

  const a = agg[0] || {
    totalBilledMinor: 0,
    totalCollectedMinor: 0,
    pendingBalanceMinor: 0,
    totalIssued: 0,
    paid: 0,
    partial: 0,
    unpaid: 0,
  };

  const business = await BusinessProfile.findOne({ userId: ctx.ownerId }).select('currencyCode').lean();
  const currencyCode = (business && business.currencyCode) || 'NGN';
  const quota = await getQuota(ctx.ownerUser, now);

  return {
    month: range.month,
    totalBilledMinor: a.totalBilledMinor,
    totalCollectedMinor: a.totalCollectedMinor,
    pendingBalanceMinor: a.pendingBalanceMinor,
    totalIssued: a.totalIssued,
    counts: { all: a.totalIssued, paid: a.paid, partial: a.partial, unpaid: a.unpaid },
    quota,
    currencyCode,
    currencySymbol: currencySymbol(currencyCode),
  };
}

async function softDeleteInvoice(user, id) {
  assertOwner(user, 'Only the business owner can delete a receipt.');
  const inv = await findOwnedInvoice(user._id, id);
  inv.isDeleted = true;
  inv.deletedAt = new Date();
  await inv.save();
  await logAudit({
    actor: user,
    action: 'invoice.soft_delete',
    entityType: 'Invoice',
    entityId: inv._id,
    invoiceId: inv._id,
    invoiceNumber: inv.invoiceNumber,
    businessId: inv.businessId,
    ownerUserId: user._id,
    amountMinor: inv.grandTotalMinor,
    currencyCode: (inv.businessSnapshot && inv.businessSnapshot.currencyCode) || 'NGN',
    before: { isDeleted: false, deletedAt: null },
    after: { isDeleted: true, deletedAt: inv.deletedAt },
    meta: {},
  });
  return { deleted: true, id: String(inv._id) };
}

async function restoreInvoice(user, id) {
  assertOwner(user, 'Only the business owner can restore a receipt.');
  const inv = await findOwnedInvoice(user._id, id, { includeDeleted: true });
  const wasDeleted = !!inv.isDeleted;
  inv.isDeleted = false;
  inv.deletedAt = null;
  await inv.save();
  if (wasDeleted) {
    await logAudit({
      actor: user,
      action: 'invoice.restore',
      entityType: 'Invoice',
      entityId: inv._id,
      invoiceId: inv._id,
      invoiceNumber: inv.invoiceNumber,
      businessId: inv.businessId,
      ownerUserId: user._id,
      amountMinor: inv.grandTotalMinor,
      currencyCode: (inv.businessSnapshot && inv.businessSnapshot.currencyCode) || 'NGN',
      before: { isDeleted: true },
      after: { isDeleted: false, deletedAt: null },
      meta: {},
    });
  }
  return inv;
}

async function markReminded(user, id) {
  const inv = await findAccessibleInvoice(user, id);
  inv.lastReminderSentAt = new Date();
  await inv.save();
  return inv;
}

async function revokeLink(user, id) {
  assertOwner(user, 'Only the business owner can stop a share link.');
  const inv = await findOwnedInvoice(user._id, id);
  inv.shareRevoked = true;
  await inv.save();
  return inv;
}

async function regenerateLink(user, id) {
  assertOwner(user, 'Only the business owner can regenerate a share link.');
  const inv = await findOwnedInvoice(user._id, id);
  inv.publicSlug = nanoid(10);
  inv.shareRevoked = false;
  await inv.save();
  return inv;
}

function ownerInvoiceJson(inv, extras = {}) {
  const json = typeof inv.toJSON === 'function' ? inv.toJSON() : { ...inv, id: String(inv._id) };
  return { invoice: { ...json, ...extras } };
}

/* ------------------------------------------------------------------ */
/* Public projection & actions                                         */
/* ------------------------------------------------------------------ */

async function getPublicState(slug) {
  if (!slug || typeof slug !== 'string' || slug.length > 40) return { state: 'not_found' };
  const inv = await Invoice.findOne({ publicSlug: slug, isDraft: false }).lean();
  if (!inv || inv.accountDeleted) return { state: 'not_found' };
  if (inv.isDeleted || inv.shareRevoked) return { state: 'gone', invoice: inv };
  return { state: 'ok', invoice: inv };
}

/**
 * STRICT allowlist — never add customer phone/email, saved data, payments or internal ids here.
 * `options.showFooter` is computed live from the owner's current plan (Pro/Business hide the
 * "Powered by Receipts.online" footer). It is deliberately NOT frozen in the snapshot.
 */
function publicInvoicePayload(inv, options = {}) {
  const snap = inv.businessSnapshot || {};
  const code = snap.currencyCode || 'NGN';
  const t = snap.templateConfig || {};
  const bank = t.bankDetails || {};
  return {
    invoice: {
      documentType: inv.documentType,
      invoiceNumber: inv.invoiceNumber,
      receiptNumber: inv.receiptNumber || null,
      status: inv.status,
      issueDate: inv.issueDate,
      dueDate: inv.dueDate || null,
      customer: {
        name: (inv.customer && inv.customer.name) || '',
        address: (inv.customer && inv.customer.address) || '',
      },
      items: (inv.items || []).map((item) => ({
        description: item.description,
        quantity: item.quantity,
        unitPriceMinor: item.unitPriceMinor,
        totalMinor: item.totalMinor,
      })),
      subTotalMinor: inv.subTotalMinor || 0,
      discountMinor: inv.discountMinor || 0,
      vatRate: inv.vatRate || 0,
      vatAmountMinor: inv.vatAmountMinor || 0,
      grandTotalMinor: inv.grandTotalMinor || 0,
      amountPaidMinor: inv.amountPaidMinor || 0,
      balanceDueMinor: inv.balanceDueMinor || 0,
      notes: inv.notes || '',
      paymentClaimed: !!inv.paymentClaimedAt,
      /** True when the customer can pay the outstanding balance online (Paystack) from this link. */
      canPayOnline: options.canPayOnline === true,
      customerSignature: publicCustomerSignature(inv.customerSignature),
      currencyCode: code,
      currencySymbol: currencySymbol(code),
    },
    business: {
      businessName: snap.businessName || '',
      tagline: snap.tagline || '',
      address: snap.address || '',
      phones: Array.isArray(snap.phones) ? snap.phones : [],
      email: snap.email || '',
      rcNumber: snap.rcNumber || '',
      logoUrl: snap.logoUrl || null,
      stampOrSignatureUrl: snap.stampOrSignatureUrl || null,
      signature: snap.signature || null,
      /** Branch/office details frozen at issue time (customer-facing; staff identity stays private). */
      location: snap.location
        ? { name: snap.location.name || '', address: snap.location.address || '', phone: snap.location.phone || '' }
        : null,
      showFooter: options.showFooter !== false,
      templateConfig: {
        layoutStyle: normalizeTemplateId(t.layoutStyle),
        primaryColor: t.primaryColor || '#008751',
        headerAlignment: t.headerAlignment === 'left' ? 'left' : 'center',
        showBorderGrid: t.showBorderGrid !== false,
        showWatermark: t.showWatermark !== false,
        bankDetails: {
          bankName: bank.bankName || '',
          accountName: bank.accountName || '',
          accountNumber: bank.accountNumber || '',
        },
        footerNote: t.footerNote || FOOTER_DEFAULT,
      },
    },
  };
}

/**
 * Optional customer signature saved to the receipt ("Save to this receipt" toggle).
 * Only called when the customer explicitly opts in; otherwise the signature stays on
 * their downloaded/printed copy only.
 */
async function signCustomerInvoice(slug, body) {
  const state = await getPublicState(slug);
  if (state.state === 'not_found') {
    throw new AppError(404, 'NOT_FOUND', "We couldn't find this invoice. Please check the link and try again.");
  }
  if (state.state === 'gone') {
    throw new AppError(410, 'LINK_UNAVAILABLE', 'This link is no longer available. Please contact the business for a new link.');
  }
  const inv = state.invoice;
  const now = new Date();
  const displayName = String(body.displayName || '').trim();
  const rawPhone = String(body.phone || '').trim();
  const sig = {
    displayName,
    email: String(body.email || '').trim().toLowerCase(),
    phone: rawPhone ? normalizePhone(rawPhone) || rawPhone : '',
    style: ['classic', 'casual', 'minimal'].includes(body.style) ? body.style : 'classic',
    signedAt: now,
    ref: buildCustomerSignatureRef(inv.invoiceNumber || inv.receiptNumber || '', displayName, now),
  };
  await Invoice.updateOne({ _id: inv._id }, { $set: { customerSignature: sig } });
  return { customerSignature: publicCustomerSignature(sig) };
}

function editDistance(a, b) {
  const s = String(a || '').toLowerCase();
  const t = String(b || '').toLowerCase();
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[t.length];
}

/**
 * Typo-tolerant suggestions for dashboard search with no results.
 * Compares the query against this user's customer names and invoice numbers.
 */
async function searchSuggestions(user, rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase().slice(0, 60);
  if (!q) return [];
  const ctx = await requireActiveContext(user);
  const scope = ctx.isStaff
    ? { businessId: ctx.businessId, locationId: { $in: locationObjectIds(ctx.staffLocationIds) } }
    : { userId: ctx.ownerId };
  // Bounded sample of the most recent invoices (never scans/returns the whole history).
  const recent = await Invoice.find({ ...scope, isDraft: false, isDeleted: false })
    .sort({ finalizedAt: -1 })
    .limit(500)
    .select('customer.name invoiceNumber')
    .lean();
  const names = recent.map((r) => (r.customer && r.customer.name) || '').filter(Boolean);
  const numbers = recent.map((r) => r.invoiceNumber).filter(Boolean);
  const candidates = Array.from(new Set([...numbers, ...names].map(String))).slice(0, 600);
  const compactQ = q.replace(/[^a-z0-9]/g, '');
  const scored = [];
  for (const c of candidates) {
    const lower = c.toLowerCase();
    const compactC = lower.replace(/[^a-z0-9]/g, '');
    let best = 99;
    const whole = editDistance(compactQ, compactC);
    if (whole <= Math.max(1, Math.min(3, Math.floor(compactQ.length / 3)))) best = whole;
    const qTokens = q.split(/\s+/).filter(Boolean);
    const cTokens = lower.split(/\s+/).filter(Boolean);
    for (const token of cTokens) {
      if (q.length >= 2 && token.startsWith(q)) best = Math.min(best, 0.4);
      const d = editDistance(q, token);
      if (d <= (q.length <= 3 ? 1 : q.length <= 6 ? 2 : 3)) best = Math.min(best, d);
    }
    for (const qt of qTokens) {
      if (qt.length < 3) continue;
      for (const token of cTokens) {
        const d = editDistance(qt, token);
        if (d <= (qt.length <= 4 ? 1 : 2)) best = Math.min(best, d + 0.2);
      }
    }
    if (best <= 3) scored.push({ value: c, score: best });
  }
  return scored
    .sort((a, b) => a.score - b.score || a.value.localeCompare(b.value))
    .slice(0, 5)
    .map((s) => s.value);
}

/**
 * Mark an already-authorized invoice as "customer says they've paid". Shared by the public
 * link flow and the signed-in buyer wallet flow (where the public link may be revoked).
 */
async function claimInvoicePayment(inv) {
  if (inv.status === 'PAID') {
    throw new AppError(409, 'INVOICE_ALREADY_PAID', 'This has already been marked as paid. Thank you!');
  }
  let newlyClaimed = false;
  if (!inv.paymentClaimedAt) {
    const result = await Invoice.updateOne(
      { _id: inv._id, paymentClaimedAt: null },
      { $set: { paymentClaimedAt: new Date() } }
    );
    newlyClaimed = !!(result && result.modifiedCount);
  }
  if (newlyClaimed) {
    // Best-effort email to the owner ("Customer says they've paid") — never blocks the customer.
    notifications.notifyPaymentClaimed(inv).catch(() => {});
  }
  return { claimed: true };
}

async function claimPayment(slug) {
  const state = await getPublicState(slug);
  if (state.state === 'not_found') {
    throw new AppError(404, 'NOT_FOUND', "We couldn't find this invoice. Please check the link and try again.");
  }
  if (state.state === 'gone') {
    throw new AppError(410, 'LINK_UNAVAILABLE', 'This link is no longer available. Please contact the business for a new link.');
  }
  return claimInvoicePayment(state.invoice);
}

module.exports = {
  businessSnapshotFrom,
  cleanCustomer,
  findOwnedInvoice,
  findAccessibleInvoice,
  resolveInvoiceLocation,
  upsertDraft,
  getDraft,
  deleteDraft,
  finalizeInvoice,
  updateInvoice,
  recordPayment,
  reversePayment,
  listInvoices,
  listItem,
  getStats,
  softDeleteInvoice,
  restoreInvoice,
  markReminded,
  revokeLink,
  regenerateLink,
  ownerInvoiceJson,
  getPublicState,
  publicInvoicePayload,
  signCustomerInvoice,
  claimInvoicePayment,
  claimPayment,
  searchSuggestions,
  fallbackSuggestions,
  logSearchMiss,
  encodeCursor,
  decodeCursor,
  buildNextSteps,
  casSaveInvoice,
  plainPayments,
  concurrentUpdateError,
  CONFLICT_RETRY,
  whatsappMessage,
  reminderMessage,
  publicLink,
};
