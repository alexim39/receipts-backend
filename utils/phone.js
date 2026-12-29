/**
 * Normalize a phone number to E.164. Nigerian numbers get special handling:
 *   08031234567, 8031234567, 2348031234567, 02348031234567, +2348031234567 -> +2348031234567
 * Returns null when the input cannot be interpreted as a valid phone number.
 */
function normalizePhone(input) {
  if (typeof input !== 'string') return null;
  const cleaned = input.trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return null;

  const hasPlus = cleaned.startsWith('+');
  const digits = cleaned.replace(/\D/g, '');
  if (!digits) return null;

  if (hasPlus) {
    if (digits.length < 8 || digits.length > 15) return null;
    if (digits.startsWith('0')) return null;
    return `+${digits}`;
  }

  // 0234 + 10 digits (accidental leading zero before country code)
  if (digits.startsWith('0234') && digits.length === 14) {
    const rest = digits.slice(4);
    if (/^[789]\d{9}$/.test(rest)) return `+234${rest}`;
    return null;
  }

  // 234 + 10 digits (optionally with a stray 0)
  if (digits.startsWith('234')) {
    let rest = digits.slice(3);
    if (rest.length === 11 && rest.startsWith('0')) rest = rest.slice(1);
    if (rest.length === 10 && /^[789]\d{9}$/.test(rest)) return `+234${rest}`;
    if (digits.length >= 11 && digits.length <= 15) return `+${digits}`;
    return null;
  }

  // Local Nigerian 11-digit starting with 0
  if (digits.length === 11 && digits.startsWith('0')) {
    const rest = digits.slice(1);
    if (/^[789]\d{9}$/.test(rest)) return `+234${rest}`;
    return null;
  }

  // Local Nigerian 10-digit without leading 0
  if (/^[789]\d{9}$/.test(digits)) return `+234${digits}`;

  // Generic international number without "+"
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}

function isValidE164(phone) {
  return typeof phone === 'string' && /^\+[1-9]\d{7,14}$/.test(phone);
}

function formatLocalPhone(e164) {
  if (typeof e164 !== 'string') return '';
  if (e164.startsWith('+234') && e164.length === 14) return `0${e164.slice(4)}`;
  return e164;
}

function maskPhone(e164) {
  if (typeof e164 !== 'string' || e164.length < 6) return e164 || '';
  return `${e164.slice(0, 6)}•••${e164.slice(-3)}`;
}

function waDigits(e164) {
  return String(e164 || '').replace(/\D/g, '');
}

function toWaMeLink(phone, text) {
  const digits = waDigits(phone);
  const base = `https://wa.me/${digits}`;
  return text ? `${base}?text=${encodeURIComponent(text)}` : base;
}

/**
 * sms: link. iOS expects "&body=" after the number while Android uses "?body=".
 */
function smsHref(phone, text, platform = 'android') {
  const number = phone && phone.startsWith('+') ? phone : `+${waDigits(phone)}`;
  const sep = platform === 'ios' ? '&' : '?';
  return text ? `sms:${number}${sep}body=${encodeURIComponent(text)}` : `sms:${number}`;
}

module.exports = {
  normalizePhone,
  isValidE164,
  formatLocalPhone,
  maskPhone,
  waDigits,
  toWaMeLink,
  smsHref,
};
