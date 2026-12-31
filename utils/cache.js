/**
 * Tiny in-memory TTL cache used for safe fallback data (e.g. serve the last good public pricing
 * or receipt payload marked `status: 'slow'` if the database query times out).
 * Per-process only — not a source of truth; writes and money actions always hit MongoDB.
 */
function createCache({ maxEntries = 500 } = {}) {
  const store = new Map();

  function get(key) {
    const hit = store.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      store.delete(key);
      return undefined;
    }
    return hit.value;
  }

  function set(key, value, ttlMs) {
    if (!(ttlMs > 0)) return value;
    if (store.has(key)) store.delete(key);
    store.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (store.size > maxEntries) {
      const oldest = store.keys().next().value;
      store.delete(oldest);
    }
    return value;
  }

  function del(key) {
    store.delete(key);
  }

  function clear() {
    store.clear();
  }

  return { get, set, del, clear, get size() { return store.size; } };
}

const cache = createCache();

module.exports = { createCache, cache };
