/** Helpers to classify MongoDB driver errors (query timeouts, duplicate keys). */

function isQueryTimeoutError(err) {
  if (!err) return false;
  if (err.code === 50 || err.codeName === 'MaxTimeMSExpired') return true;
  if (err.name === 'MongooseError' && /buffering timed out/i.test(err.message || '')) return true;
  const msg = String(err.message || '');
  return /exceeded time limit|maxTimeMS|operation was aborted due to timeout/i.test(msg);
}

function isDuplicateKeyError(err) {
  return !!err && err.code === 11000;
}

module.exports = { isQueryTimeoutError, isDuplicateKeyError };
