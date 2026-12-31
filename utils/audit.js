/**
 * Money / ownership audit helper. Writes an append-only AuditLog row and emits a structured log line.
 * Best-effort: an audit write failure is logged but never blocks the underlying business action.
 */
const AuditLog = require('../models/AuditLog');
const logger = require('./logger');

function actorFromUser(user, actorType = 'user') {
  if (!user) return { actorId: null, actorType: 'system', actorName: 'system', actorPhone: '' };
  return {
    actorId: user._id || null,
    actorType,
    actorName: user.fullName || user.name || '',
    actorPhone: user.phone || '',
  };
}

/**
 * @param {object} entry
 * @param {object} [entry.actor]        user-like { _id, fullName, phone }
 * @param {'user'|'admin'|'system'|'public'} [entry.actorType]
 * @param {string} entry.action         e.g. payment.record, payment.reverse, payment.online_credit
 * @param {object} [entry.req]          express request (adds requestId + ip)
 */
async function logAudit(entry = {}) {
  const actor = entry.actor ? actorFromUser(entry.actor, entry.actorType || 'user') : {
    actorId: null,
    actorType: entry.actorType || 'system',
    actorName: entry.actorName || 'system',
    actorPhone: entry.actorPhone || '',
  };
  const doc = {
    ...actor,
    action: String(entry.action || 'unknown'),
    entityType: entry.entityType || 'Invoice',
    entityId: entry.entityId !== undefined && entry.entityId !== null ? String(entry.entityId) : '',
    invoiceId: entry.invoiceId || null,
    invoiceNumber: entry.invoiceNumber || '',
    businessId: entry.businessId || null,
    ownerUserId: entry.ownerUserId || entry.userId || null,
    amountMinor: typeof entry.amountMinor === 'number' && Number.isFinite(entry.amountMinor) ? entry.amountMinor : null,
    currencyCode: entry.currencyCode || 'NGN',
    before: entry.before ?? null,
    after: entry.after ?? null,
    meta: entry.meta && typeof entry.meta === 'object' ? entry.meta : {},
    requestId: (entry.req && entry.req.id) || entry.requestId || '',
    ip: (entry.req && (entry.req.ip || (entry.req.socket && entry.req.socket.remoteAddress))) || entry.ip || '',
  };
  try {
    const created = await AuditLog.create(doc);
    logger.info('audit', {
      event: 'audit',
      action: doc.action,
      actorId: doc.actorId ? String(doc.actorId) : null,
      actorType: doc.actorType,
      entityType: doc.entityType,
      entityId: doc.entityId,
      invoiceNumber: doc.invoiceNumber,
      amountMinor: doc.amountMinor,
      currencyCode: doc.currencyCode,
      before: doc.before,
      after: doc.after,
      requestId: doc.requestId,
    });
    return created;
  } catch (err) {
    logger.error('audit write failed', { event: 'audit_error', action: doc.action, error: err.message, requestId: doc.requestId });
    return null;
  }
}

module.exports = { logAudit, actorFromUser };
