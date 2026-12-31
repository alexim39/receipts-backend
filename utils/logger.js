/**
 * Minimal structured JSON logger.
 * - One JSON object per line so production logs can be filtered by level / event / requestId.
 * - Redacts sensitive keys (tokens, passwords, OTPs, secrets) from metadata before writing.
 * - Silent in the test environment unless LOG_IN_TEST=true.
 */
const REDACTED = '[redacted]';
const SENSITIVE_KEY_RE = /^(authorization|password|passwordHash|newPassword|currentPassword|token|accessToken|refreshToken|resetToken|otp|code|otpHash|secret|apiKey|api_key|tokenHash|paystackKey|authorization_url|clientSecret|refresh_token)$/i;

function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    if (value instanceof Error) {
      return { name: value.name, message: value.message, ...(value.code ? { code: value.code } : {}) };
    }
    if (value instanceof Date) return value.toISOString();
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(key)) out[key] = REDACTED;
      else out[key] = redact(val, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 1000) return `${value.slice(0, 1000)}…`;
  return value;
}

function enabled() {
  if (process.env.NODE_ENV === 'test' && process.env.LOG_IN_TEST !== 'true') return false;
  if (process.env.SILENT === 'true') return false;
  return true;
}

function write(level, message, fields = {}) {
  if (!enabled()) return;
  const line = { ts: new Date().toISOString(), level, msg: String(message || '') };
  if (fields && typeof fields === 'object') Object.assign(line, redact(fields));
  const text = JSON.stringify(line);
  if (level === 'error') console.error(text);
  else if (level === 'warn') console.warn(text);
  else console.log(text);
}

const logger = {
  info: (message, fields) => write('info', message, fields),
  warn: (message, fields) => write('warn', message, fields),
  error: (message, fields) => write('error', message, fields),
  debug: (message, fields) => {
    if (String(process.env.LOG_LEVEL || '').toLowerCase() === 'debug') write('debug', message, fields);
  },
  redact,
};

module.exports = logger;
