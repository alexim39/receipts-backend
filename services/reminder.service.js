/**
 * Automated payment reminders (paid tiers, opt-in per business).
 *
 * Daily job: finds UNPAID/PARTIAL invoices with a due date within the next 3 days ("due")
 * or already past due ("overdue"), then sends the customer an email and/or SMS.
 *  - Idempotent: one reminder per invoice + kind + channel (ReminderLog.dedupeKey unique).
 *  - Respects entitlements: plan must include automatedReminders; SMS uses a monthly
 *    fair-use allowance (User.reminderSmsUsed, reset each WAT month).
 *  - Never sends for paid, deleted, draft or link-revoked invoices.
 */
const Invoice = require('../models/Invoice');
const BusinessProfile = require('../models/BusinessProfile');
const User = require('../models/User');
const ReminderLog = require('../models/ReminderLog');
const { resolveEntitlements } = require('./entitlements');
const { sendMail, smtpConfigured } = require('../utils/emailService');
const { sendSms, smsConfigured } = require('../utils/sms');
const { todayWAT, addDays, monthRangeWAT } = require('../utils/dates');
const { formatMoney } = require('../utils/money');
const { publicLink } = require('./share.service');
const { escapeHtml } = require('../utils/ogMeta');
const { isProd } = require('../utils/constants');
const { maskPhone } = require('../utils/phone');
const platformConfig = require('./platformConfig.service');

function docNumber(inv) {
  if (inv.documentType === 'RECEIPT') return inv.receiptNumber || inv.invoiceNumber || '';
  return inv.invoiceNumber || '';
}

/** Replace {{token}} placeholders in admin-managed notification templates. */
function renderTemplate(template, vars) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key] ?? '') : '';
  });
}

function reminderVars(inv) {
  const snap = inv.businessSnapshot || {};
  const code = snap.currencyCode || 'NGN';
  const business = snap.businessName || 'Your supplier';
  const customerName = (inv.customer && inv.customer.name) || 'there';
  const number = docNumber(inv);
  const balance = formatMoney(inv.balanceDueMinor || 0, code);
  const duePart = inv.dueDate ? `The payment is due on ${inv.dueDate}.` : '';
  const dueSuffix = inv.dueDate ? ` is due on ${inv.dueDate}` : ' is still unpaid';
  const link = publicLink(inv);
  return { business, customer: customerName, customerName, number, balance, duePart, dueSuffix, link, businessName: business };
}

function reminderEmailContent(inv) {
  const vars = reminderVars(inv);
  const tpl = platformConfig.getNotificationTemplates();
  const subject = renderTemplate(tpl.reminderEmailSubject, vars);
  const text = renderTemplate(tpl.reminderEmailBody, vars);
  const link = vars.link;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#0F172A;background:#FFFFFF;padding:24px;border-radius:12px;border:1px solid #E2E8F0">
    <h2 style="margin:0 0 6px;color:#008751">${escapeHtml(vars.business)}</h2>
    <p style="margin:0 0 16px;color:#475569">Payment reminder for ${escapeHtml(vars.number)}</p>
    <p style="margin:0 0 12px">Hello ${escapeHtml(vars.customer)},</p>
    <p style="margin:0 0 12px">This is a friendly reminder that <strong>${escapeHtml(vars.number)}</strong> has an outstanding balance of <strong>${escapeHtml(vars.balance)}</strong>. ${escapeHtml(vars.duePart)}</p>
    <p style="margin:12px 0 0;white-space:pre-line">${escapeHtml(text)}</p>
    <p style="margin:20px 0 0">
      <a href="${escapeHtml(link)}" style="display:inline-block;background:#008751;color:#FFFFFF;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold">View invoice &amp; pay</a>
    </p>
    <p style="margin:16px 0 0;font-size:12px;color:#64748B">Or open this link: ${escapeHtml(link)}</p>
  </div>`;
  return { subject, text, html };
}

function reminderSmsText(inv) {
  const vars = reminderVars(inv);
  const tpl = platformConfig.getNotificationTemplates();
  return renderTemplate(tpl.reminderSms, vars);
}

/** Reserve a dedupe slot before sending (returns null when this reminder was already handled). */
async function reserveLog(base) {
  try {
    const log = await ReminderLog.create({ ...base, status: 'pending' });
    return log;
  } catch (err) {
    if (err && err.code === 11000) return null;
    throw err;
  }
}

async function processAutomatedReminders(now = new Date()) {
  const summary = {
    candidates: 0,
    businessesChecked: 0,
    sentEmail: 0,
    sentSms: 0,
    failed: 0,
    skippedNoEntitlement: 0,
    skippedSmsCap: 0,
  };

  if (String(process.env.AUTOMATED_REMINDERS_DISABLED || '').toLowerCase() === 'true') return summary;
  if (!platformConfig.getFeatureFlag('automatedRemindersEnabled')) return summary;

  const today = todayWAT(now);
  const soon = addDays(today, 3);
  const month = monthRangeWAT(undefined, now).month;

  const invoices = await Invoice.find({
    isDraft: false,
    isDeleted: false,
    shareRevoked: { $ne: true },
    status: { $in: ['UNPAID', 'PARTIAL'] },
    dueDate: { $type: 'string', $lte: soon },
    finalizedAt: { $ne: null },
  })
    .sort({ dueDate: 1 })
    .limit(500)
    .lean();

  summary.candidates = invoices.length;
  if (!invoices.length) return summary;

  const businessIds = Array.from(new Set(invoices.map((i) => String(i.businessId))));
  const userIds = Array.from(new Set(invoices.map((i) => String(i.userId))));
  const [businesses, users] = await Promise.all([
    BusinessProfile.find({ _id: { $in: businessIds } })
      .select('userId businessName automatedReminders')
      .lean(),
    User.find({ _id: { $in: userIds } })
      .select('plan planRenewsAt planPeriod trialEndsAt trialStartedAt trialUsedAt reminderSmsMonth reminderSmsUsed entitlementOverrides accountStatus')
      .lean(),
  ]);
  const businessById = new Map(businesses.map((b) => [String(b._id), b]));
  const userById = new Map(users.map((u) => [String(u._id), u]));

  const smtpUsable = smtpConfigured() || !isProd(); // dev console fallback is fine; production needs real SMTP
  const smsUsable = smsConfigured() && !String(process.env.AUTOMATED_REMINDER_SMS_DISABLED || '').toLowerCase().startsWith('t');

  for (const inv of invoices) {
    const business = businessById.get(String(inv.businessId));
    const user = userById.get(String(inv.userId));
    if (!business || !user || !business.automatedReminders) continue;
    summary.businessesChecked += 1;

    const ent = resolveEntitlements(user, now);
    if (!ent.features.automatedReminders) {
      summary.skippedNoEntitlement += 1;
      continue;
    }

    const kind = inv.dueDate < today ? 'overdue' : 'due';
    const customer = inv.customer || {};
    let sentAny = false;

    // --- Email ---
    if (customer.email && smtpUsable) {
      const dedupeKey = `${inv._id}:${kind}:email`;
      const log = await reserveLog({
        userId: inv.userId,
        businessId: inv.businessId,
        invoiceId: inv._id,
        kind,
        channel: 'email',
        dedupeKey,
      });
      if (log) {
        try {
          const content = reminderEmailContent(inv);
          const result = await sendMail({ to: customer.email, subject: content.subject, text: content.text, html: content.html });
          await log.updateOne({ status: 'sent', provider: result.delivery, sentAt: new Date() });
          summary.sentEmail += 1;
          sentAny = true;
        } catch (err) {
          await log.updateOne({ status: 'failed', error: String(err.message || err).slice(0, 300) });
          summary.failed += 1;
          console.error(`[reminders] email failed invoice=${inv.invoiceNumber}: ${err.message}`);
        }
      }
    }

    // --- SMS ---
    if (customer.phone && smsUsable && ent.limits.reminderSmsPerMonth > 0) {
      const used = user.reminderSmsMonth === month ? user.reminderSmsUsed || 0 : 0;
      if (used < ent.limits.reminderSmsPerMonth) {
        const dedupeKey = `${inv._id}:${kind}:sms`;
        const log = await reserveLog({
          userId: inv.userId,
          businessId: inv.businessId,
          invoiceId: inv._id,
          kind,
          channel: 'sms',
          dedupeKey,
        });
        if (log) {
          try {
            const result = await sendSms(customer.phone, reminderSmsText(inv), { kind: 'reminder' });
            await log.updateOne({ status: 'sent', provider: result.provider, messageId: result.messageId || '', sentAt: new Date() });
            user.reminderSmsMonth = month;
            user.reminderSmsUsed = used + 1;
            await User.updateOne({ _id: user._id }, { $set: { reminderSmsMonth: month, reminderSmsUsed: used + 1 } });
            summary.sentSms += 1;
            sentAny = true;
            if (result.dev) console.log(`[reminders] SMS logged (console fallback) to=${maskPhone(customer.phone)} invoice=${inv.invoiceNumber}`);
          } catch (err) {
            await log.updateOne({ status: 'failed', error: String(err.message || err).slice(0, 300) });
            summary.failed += 1;
            console.error(`[reminders] sms failed invoice=${inv.invoiceNumber}: ${err.message}`);
          }
        }
      } else {
        summary.skippedSmsCap += 1;
      }
    }

    if (sentAny) {
      await Invoice.updateOne({ _id: inv._id }, { $set: { lastReminderSentAt: new Date() } });
    }
  }

  return summary;
}

module.exports = { processAutomatedReminders, reminderEmailContent, reminderSmsText };
