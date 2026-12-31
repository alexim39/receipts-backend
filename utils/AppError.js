const DEFAULT_FIXES = {
  400: 'Check the request and try again.',
  401: 'Log in again and retry.',
  402: 'Upgrade your plan or wait until your monthly quota resets.',
  403: 'You do not have access to this action. Upgrade your plan or contact support if you think this is a mistake.',
  404: 'Check the link or refresh the page and try again.',
  409: 'Refresh the page to get the latest state and try again.',
  413: 'Choose a smaller file and try again.',
  422: 'Check the highlighted fields and try again.',
  429: 'Wait a moment and try again.',
  500: 'Please try again. If the problem continues, contact support.',
  502: 'Please try again in a moment. If it keeps happening, contact support.',
  503: 'Please try again in a moment. If it keeps happening, contact support.',
};

function defaultFix(status) {
  return DEFAULT_FIXES[status] || 'Please try again.';
}

class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.fix = extra.fix || defaultFix(status);
    if (extra.fields) this.fields = extra.fields;
    if (extra.meta) this.meta = extra.meta;
  }
}

module.exports = { AppError, defaultFix };
