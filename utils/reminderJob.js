const cron = require('node-cron');
const { runDailyMaintenance } = require('../services/plan.service');
const { processAutomatedReminders } = require('../services/reminder.service');

let task = null;
let running = false;

async function runDailyJobs(now = new Date()) {
  const maintenance = await runDailyMaintenance(now);
  const reminders = await processAutomatedReminders(now);
  return { maintenance, reminders };
}

/**
 * Daily maintenance at 08:00 Africa/Lagos:
 *  - downgrade expired paid plans (data preserved)
 *  - purge soft-deleted invoices older than 30 days
 *  - log due/overdue reminder counts
 *  - send opt-in automated payment reminders (paid tiers, fair-use SMS allowance)
 */
function startReminderJob() {
  if (task) return task;
  task = cron.schedule(
    '0 8 * * *',
    async () => {
      if (running) return;
      running = true;
      try {
        const summary = await runDailyJobs();
        console.log('[maintenance]', JSON.stringify(summary));
      } catch (err) {
        console.error('[maintenance] failed:', err.message);
      } finally {
        running = false;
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

module.exports = { startReminderJob, stopReminderJob, runDailyJobs };
