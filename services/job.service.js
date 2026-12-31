/**
 * Durable Mongo-backed job queue (outbox) for side-effects that do not need to block the request:
 * owner notification emails today; reminders/media cleanup/anything else can register a handler.
 *
 * - `enqueue(type, payload)` stores a pending Job atomically with the action's response.
 * - `processDueJobs()` claims due jobs atomically (pending → processing), executes the registered
 *   handler, and on failure schedules a retry with exponential backoff until maxAttempts, then
 *   marks the job `failed` (dead-letter visible in MongoDB / admin).
 * - Stale `processing` locks (worker crash) are automatically returned to `pending`.
 */
const Job = require('../models/Job');
const { sendMail } = require('../utils/emailService');
const logger = require('../utils/logger');

const handlers = new Map();
const STALE_LOCK_MS = 5 * 60 * 1000;

function registerHandler(type, fn) {
  handlers.set(String(type), fn);
}

async function enqueue(type, payload = {}, options = {}) {
  return Job.create({
    type: String(type),
    payload: payload && typeof payload === 'object' ? payload : {},
    nextRunAt: options.nextRunAt || new Date(),
    maxAttempts: Number(options.maxAttempts) > 0 ? Number(options.maxAttempts) : 5,
  });
}

function backoffMs(attempts) {
  const base = 30 * 1000;
  const max = 60 * 60 * 1000;
  return Math.min(max, base * Math.pow(2, Math.max(0, attempts - 1)));
}

async function processDueJobs({ limit = 20, now = new Date() } = {}) {
  const summary = { processed: 0, failed: 0 };
  const staleBefore = new Date(now.getTime() - STALE_LOCK_MS);
  await Job.updateMany(
    { status: 'processing', lockedAt: { $lt: staleBefore } },
    { $set: { status: 'pending', lockedAt: null } }
  ).catch(() => {});

  for (let i = 0; i < limit; i += 1) {
    const job = await Job.findOneAndUpdate(
      { status: 'pending', nextRunAt: { $lte: now } },
      { $set: { status: 'processing', lockedAt: now }, $inc: { attempts: 1 } },
      { new: true, sort: { nextRunAt: 1 } }
    );
    if (!job) break;
    const handler = handlers.get(job.type);
    try {
      if (!handler) throw new Error(`No handler registered for job type "${job.type}"`);
      await handler(job.payload || {}, job);
      await Job.updateOne(
        { _id: job._id },
        { $set: { status: 'done', completedAt: new Date(), lockedAt: null, lastError: '' } }
      );
      summary.processed += 1;
    } catch (err) {
      const attempts = job.attempts || 1;
      const maxAttempts = job.maxAttempts || 5;
      const message = String((err && err.message) || err).slice(0, 300);
      if (attempts >= maxAttempts) {
        await Job.updateOne({ _id: job._id }, { $set: { status: 'failed', lockedAt: null, lastError: message } });
        logger.error('job failed permanently', { event: 'job_failed', type: job.type, jobId: String(job._id), attempts, error: message });
      } else {
        await Job.updateOne(
          { _id: job._id },
          { $set: { status: 'pending', lockedAt: null, nextRunAt: new Date(Date.now() + backoffMs(attempts)), lastError: message } }
        );
        logger.warn('job failed, will retry', { event: 'job_retry', type: job.type, jobId: String(job._id), attempts, error: message });
      }
      summary.failed += 1;
    }
  }
  return summary;
}

async function getJobStats() {
  const [pending, processing, done, failed] = await Promise.all([
    Job.countDocuments({ status: 'pending' }),
    Job.countDocuments({ status: 'processing' }),
    Job.countDocuments({ status: 'done' }),
    Job.countDocuments({ status: 'failed' }),
  ]);
  return { pending, processing, done, failed };
}

// Default handlers.
registerHandler('email.send', async (payload) => {
  await sendMail({
    to: payload.to,
    subject: payload.subject || '',
    text: payload.text || '',
    html: payload.html || '',
  });
});

module.exports = { registerHandler, enqueue, processDueJobs, getJobStats, backoffMs };
