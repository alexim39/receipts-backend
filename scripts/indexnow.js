/**
 * Submit every public URL (static pages + prerendered guides) to IndexNow — used by
 * Bing (and therefore Copilot/ChatGPT search), Yandex, Naver and Seznam.
 *
 * Setup:
 *   1. Generate a key (8–128 chars: letters, digits, hyphen), e.g. `openssl rand -hex 16`.
 *   2. Add INDEXNOW_KEY=<key> to .env (and production env) and restart the backend —
 *      it serves the verification file at https://receipts.online/<key>.txt automatically.
 *   3. Run `npm run seo:indexnow` after each deploy / new guide.
 */
require('dotenv').config();
const { frontendDistDir } = require('../app');
const seo = require('../utils/seo');
const { clientUrl } = require('../utils/constants');

async function main() {
  const key = seo.indexNowKey();
  if (!key) {
    console.error('INDEXNOW_KEY is missing or invalid. Use 8–128 characters: letters, digits or hyphens.');
    process.exitCode = 1;
    return;
  }
  const base = clientUrl().replace(/\/$/, '');
  const urls = seo.indexNowUrls(frontendDistDir());
  const host = new URL(base).host;
  const res = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      host,
      key,
      keyLocation: `${base}/${key}.txt`,
      urlList: urls,
    }),
  });
  console.log(`IndexNow: submitted ${urls.length} URL(s) for ${host} → HTTP ${res.status}${res.ok ? ' (accepted)' : ''}`);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (text) console.error(text.slice(0, 300));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('IndexNow failed:', err.message);
  process.exitCode = 1;
});
