/**
 * SMS delivery abstraction.
 * Uses Termii when TERMII_API_KEY + TERMII_SENDER_ID are configured;
 * otherwise falls back to logging to the server console (dev) and marks the
 * result as dev so non-production routes may surface a devOtp for testing.
 */
async function sendSms(phone, text) {
  const apiKey = process.env.TERMII_API_KEY;
  const sender = process.env.TERMII_SENDER_ID;

  if (apiKey && sender) {
    try {
      const response = await fetch('https://api.ng.termii.com/api/sms/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: String(phone || '').replace(/\D/g, ''),
          from: sender,
          sms: text,
          type: 'plain',
          channel: 'generic',
          api_key: apiKey,
        }),
      });
      if (!response.ok) {
        throw new Error(`Termii responded with HTTP ${response.status}`);
      }
      return { provider: 'termii', dev: false };
    } catch (err) {
      console.error('[sms] Termii delivery failed, falling back to console:', err.message);
    }
  }

  console.log(`[sms:console] to=${phone} :: ${text}`);
  return { provider: 'console', dev: true };
}

module.exports = { sendSms };
