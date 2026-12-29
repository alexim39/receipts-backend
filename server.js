require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('./config/db');
const { createApp } = require('./app');
const { startReminderJob } = require('./utils/reminderJob');

const PORT = Number(process.env.PORT || 5000);

async function main() {
  await connectDB();
  const app = createApp();

  if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_CRON !== 'true') {
    startReminderJob();
  }

  const server = app.listen(PORT, () => {
    console.log(`Receipts.online API listening on http://localhost:${PORT}`);
    if (!process.env.JWT_SECRET || !process.env.JWT_REFRESH_SECRET) {
      console.warn('[warn] JWT_SECRET / JWT_REFRESH_SECRET are using development defaults. Set them in .env before production.');
    }
  });

  const shutdown = () => {
    server.close(async () => {
      await mongoose.disconnect().catch(() => {});
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('Failed to start server:', err.message);
  process.exit(1);
});
