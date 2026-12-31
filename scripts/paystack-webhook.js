#!/usr/bin/env node
/**
 * Configure/check the Paystack webhook endpoint for Receipts.online.
 *
 * Usage:
 *   npm run paystack:webhook -- --list
 *   npm run paystack:webhook -- --url https://<public-host>/api/v1/payments/webhook [--ping]
 *   npm run paystack:webhook -- --ping [--url https://<public-host>/api/v1/payments/webhook]
 *
 * Uses PAYSTACK_SECRET_KEY (or legacy PAYSTACKTOKEN). Test and live keys manage separate endpoint
 * lists. The URL must be public HTTPS and end with /api/v1/payments/webhook — localhost cannot
 * receive Paystack webhooks (use a tunnel such as ngrok/cloudflared for local testing).
 */
const backend = require('path').join(__dirname, '..');
require('dotenv').config({ path: require('path').join(backend, '.env') });

const DEFAULT_EVENTS = ['charge.success', 'refund.processed', 'charge.dispute.create', 'charge.dispute.remind', 'charge.dispute.resolve'];
const API_BASE = (process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co').replace(/\/$/, '');

function argValue(name, fallback = '') {
  const i = process.argv.indexOf(name);
  if (i === -1) return fallback;
  return process.argv[i + 1] || fallback;
}
function flag(name) {
  return process.argv.includes(name);
}
function key() {
  return process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACKTOKEN || '';
}
function modeHint(k) {
  if (k.startsWith('sk_live')) return 'LIVE';
  if (k.startsWith('sk_test')) return 'TEST';
  return 'UNKNOWN';
}
function normalizeUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

async function api(method, pathname, body) {
  const k = key();
  const res = await fetch(`${API_BASE}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${k}`,
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, json };
}

async function main() {
  const k = key();
  if (!k) {
    console.error('No Paystack key found. Set PAYSTACK_SECRET_KEY (or PAYSTACKTOKEN) in backend/.env.');
    process.exit(1);
  }
  const url = normalizeUrl(argValue('--url', ''));
  const doList = flag('--list');
  const doPing = flag('--ping');
  const events = argValue('--events', '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  console.log(`Paystack mode: ${modeHint(k)}`);

  if (!doList && !url && !doPing) {
    console.log('Nothing to do. Use --list, or --url https://<public-host>/api/v1/payments/webhook [--ping].');
    return;
  }
  if (url) {
    if (!/^https:\/\//i.test(url)) {
      console.error('Webhook URL must be public HTTPS (Paystack rejects http:// and localhost).');
      process.exit(1);
    }
    if (/\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url)) {
      console.error('Webhook URL cannot be localhost. Use a public HTTPS tunnel (ngrok/cloudflared) forwarding to this backend, or your deployed domain.');
      process.exit(1);
    }
    if (!/\/api\/v1\/payments\/webhook\/?$/i.test(url)) {
      console.warn('Warning: the expected Receipts.online webhook path ends with /api/v1/payments/webhook.');
    }
  }

  const listed = await api('GET', '/integration/webhooks/endpoints?limit=50');
  if (!listed.ok) {
    console.error(`Could not read webhook endpoints (HTTP ${listed.status}): ${(listed.json && listed.json.message) || 'request failed'}`);
    console.error('If this is 403, your integration does not have Webhook Endpoints API access (or the key is restricted).');
    console.error('Add the webhook URL manually in Paystack Dashboard → Developers → Webhooks (or Settings → API Keys & Webhooks):');
    console.error('  https://<public-host>/api/v1/payments/webhook');
    process.exitCode = 1;
    return;
  }
  let endpoints = (listed.json && listed.json.data) || [];
  const describe = (e) => `${e.webhook_url_code}  enabled=${e.enabled}  ${e.webhook_url}`;
  if (doList || (!url && !doPing)) {
    if (!endpoints.length) console.log('No webhook endpoints configured.');
    else endpoints.forEach((e) => console.log(describe(e)));
    if (doList && !url && !doPing) return;
  }

  let target = null;
  if (url) {
    target = endpoints.find((e) => normalizeUrl(e.webhook_url).toLowerCase() === url.toLowerCase()) || null;
    const payload = {
      name: 'Receipts.online payments',
      url,
      events: events.length ? events : DEFAULT_EVENTS,
      enabled: true,
    };
    const saved = target
      ? await api('PATCH', `/integration/webhooks/endpoints/${encodeURIComponent(target.webhook_url_code)}`, payload)
      : await api('POST', '/integration/webhooks/endpoints', { name: payload.name, url: payload.url, events: payload.events });
    if (!saved.ok) {
      console.error(`Could not ${target ? 'update' : 'create'} webhook endpoint (HTTP ${saved.status}): ${(saved.json && saved.json.message) || 'request failed'}`);
      process.exitCode = 1;
      return;
    }
    target = saved.json.data;
    const evList = Array.isArray(target.events) ? target.events : payload.events;
    console.log(`Webhook endpoint ${saved.status === 201 ? 'created' : 'updated'}:`);
    console.log(`  code: ${target.webhook_url_code}`);
    console.log(`  url:  ${target.webhook_url}`);
    console.log(`  events: ${evList.join(', ')}`);
    console.log(`  enabled: ${target.enabled !== false}`);
  }

  if (doPing) {
    if (!target) {
      target = url ? null : endpoints[0] || null;
    }
    if (!target) {
      console.error('No matching webhook endpoint to ping. Pass --url when creating one.');
      process.exitCode = 1;
      return;
    }
    const ping = await api('POST', `/integration/webhooks/endpoints/${encodeURIComponent(target.webhook_url_code)}/ping`);
    if (!ping.ok) {
      console.error(`Ping failed (HTTP ${ping.status}): ${(ping.json && ping.json.message) || 'request failed'}`);
      process.exitCode = 1;
      return;
    }
    const data = (ping.json && ping.json.data) || {};
    console.log(`Ping ${target.webhook_url}: ok=${data.ok} http_status=${data.http_status} latency_ms=${data.latency_ms}`);
    if (!data.ok) {
      console.error('Paystack could not get a 2xx from that URL. Make sure the backend is publicly reachable over HTTPS at that exact URL, returns 200, and is not behind a redirect/login.');
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error('paystack-webhook failed:', err.message);
  process.exit(1);
});
