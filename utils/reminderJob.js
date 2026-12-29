const cron = require('node-cron');
const { runDailyMaintenance } = require('../services/plan.service');

let task = null;

/**
 * Daily maintenance at 08:00 Africa/Lagos:
 *  - downgrade expired Pro plans
 *  - purge soft-deleted invoices older than 30 days
 *  - log due/overdue reminder counts
 */
function startReminderJob() {
  if (task) return task;
  task = cron.schedule(
    '0 8 * * *',
    async () => {
      try {
        const summary = await runDailyMaintenance();
        console.log('[maintenance]', JSON.stringify(summary));
      } catch (err) {
        console.error('[maintenance] failed:', err.message);
      }
    },
    { timezone: 'Africa/Lagos' }
  );
  return task;
}

function stopReminderJob() {
  if (task) {
    task.stop();
    task = null;
  }
}

module.exports = { startReminderJob, stopReminderJob };
