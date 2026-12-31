/**
 * Lightweight in-process circuit breaker for third-party providers (Paystack, SMS, SMTP).
 *
 * After `failureThreshold` consecutive provider failures the breaker OPENS for `cooldownMs`:
 * calls fail fast with CircuitOpenError instead of hanging every request. Once the cooldown
 * elapses one trial request is allowed (HALF-OPEN): success closes the breaker, failure re-opens it.
 *
 * Only provider-outage failures should be counted; callers pass `shouldCount` so business errors
 * (e.g. Paystack 400 invalid account number) never trip the breaker.
 */

class CircuitOpenError extends Error {
  constructor(provider) {
    super(`${provider} circuit breaker is open`);
    this.name = 'CircuitOpenError';
    this.code = 'CIRCUIT_OPEN';
    this.provider = provider;
  }
}

function envNumber(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const breakers = new Map();

function createBreaker(name, options = {}) {
  const failureThreshold = Number(options.failureThreshold) > 0 ? Number(options.failureThreshold) : envNumber('CIRCUIT_BREAKER_THRESHOLD', 3);
  const cooldownMs = Number(options.cooldownMs) > 0 ? Number(options.cooldownMs) : envNumber('CIRCUIT_BREAKER_COOLDOWN_MS', 60000);

  const state = {
    name,
    status: 'closed', // closed | open | half-open
    failures: 0,
    openedAt: null,
    nextAttemptAt: null,
    halfOpenInFlight: false,
    lastError: '',
    lastFailureAt: null,
    lastSuccessAt: null,
  };

  function snapshot() {
    return {
      name: state.name,
      status: state.status,
      failures: state.failures,
      failureThreshold,
      cooldownMs,
      openedAt: state.openedAt,
      nextAttemptAt: state.nextAttemptAt,
      lastError: state.lastError,
      lastFailureAt: state.lastFailureAt,
      lastSuccessAt: state.lastSuccessAt,
    };
  }

  function beforeCall() {
    const now = Date.now();
    if (state.status === 'open') {
      if (state.nextAttemptAt && now >= new Date(state.nextAttemptAt).getTime()) {
        state.status = 'half-open';
        state.halfOpenInFlight = true;
        return;
      }
      throw new CircuitOpenError(name);
    }
    if (state.status === 'half-open') {
      if (state.halfOpenInFlight) throw new CircuitOpenError(name);
      state.halfOpenInFlight = true;
    }
  }

  function onSuccess() {
    state.status = 'closed';
    state.failures = 0;
    state.openedAt = null;
    state.nextAttemptAt = null;
    state.halfOpenInFlight = false;
    state.lastError = '';
    state.lastSuccessAt = new Date().toISOString();
  }

  function onFailure(err) {
    const now = Date.now();
    state.failures += 1;
    state.halfOpenInFlight = false;
    state.lastError = String((err && err.message) || err || 'error').slice(0, 240);
    state.lastFailureAt = new Date().toISOString();
    if (state.status === 'half-open' || state.failures >= failureThreshold) {
      state.status = 'open';
      state.openedAt = new Date(now).toISOString();
      state.nextAttemptAt = new Date(now + cooldownMs).toISOString();
    }
  }

  /**
   * Run `fn` through the breaker.
   * @param {() => Promise<any>} fn
   * @param {{ shouldCount?: (err: Error) => boolean }} [opts]
   */
  async function exec(fn, opts = {}) {
    beforeCall();
    try {
      const result = await fn();
      onSuccess();
      return result;
    } catch (err) {
      const counts = typeof opts.shouldCount === 'function' ? opts.shouldCount(err) : true;
      if (counts) onFailure(err);
      else onSuccess(); // provider answered (business error) => provider is healthy
      throw err;
    }
  }

  function reset() {
    state.status = 'closed';
    state.failures = 0;
    state.openedAt = null;
    state.nextAttemptAt = null;
    state.halfOpenInFlight = false;
    state.lastError = '';
    state.lastFailureAt = null;
    state.lastSuccessAt = null;
  }

  const breaker = { name, exec, snapshot, reset, state };
  breakers.set(name, breaker);
  return breaker;
}

function getBreaker(name) {
  return breakers.get(name) || null;
}

function snapshotAll() {
  const out = {};
  for (const [name, breaker] of breakers.entries()) out[name] = breaker.snapshot();
  return out;
}

function resetAll() {
  for (const breaker of breakers.values()) breaker.reset();
}

module.exports = {
  CircuitOpenError,
  createBreaker,
  getBreaker,
  snapshotAll,
  resetAll,
  // Shared breakers used by provider clients.
  paystackBreaker: createBreaker('paystack'),
  smsBreaker: createBreaker('sms'),
  emailBreaker: createBreaker('smtp'),
};
