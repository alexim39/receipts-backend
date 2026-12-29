const { currencySymbol, CURRENCY_CODES } = require('./constants');
const { AppError } = require('./AppError');

function toInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (!Number.isInteger(value)) return null;
  return value;
}

/**
 * Server-side money math. All amounts are integers in minor units (kobo/cents).
 * line total = round(quantity * unitPriceMinor); quantity allows 2 decimals.
 * VAT is exclusive (added on top of subtotal - discount); rounding is half-up.
 */
function computeTotals({ items, discountMinor = 0, vatRate = 0 }) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Add at least one item with a price.', {
      fields: { items: 'Add at least one item' },
    });
  }
  if (items.length > 200) {
    throw new AppError(422, 'VALIDATION_ERROR', 'An invoice cannot have more than 200 items.', {
      fields: { items: 'Too many items (max 200)' },
    });
  }

  const discount = toInt(discountMinor ?? 0);
  if (discount === null || discount < 0) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Discount must be a whole amount of 0 or more.', {
      fields: { discountMinor: 'Enter a valid discount amount' },
    });
  }

  const rate = Number(vatRate ?? 0);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    throw new AppError(422, 'VALIDATION_ERROR', 'VAT must be between 0 and 100.', {
      fields: { vatRate: 'Enter a VAT rate between 0 and 100' },
    });
  }

  const cleanItems = items.map((item, index) => {
    const description = String(item.description ?? '').trim();
    const quantityRaw = Number(item.quantity);
    const unitPriceMinor = toInt(Number(item.unitPriceMinor));

    if (!description) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Add a description for every item.', {
        fields: { [`items.${index}.description`]: 'Describe this item' },
      });
    }
    if (!Number.isFinite(quantityRaw) || quantityRaw <= 0) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Item quantity must be more than zero.', {
        fields: { [`items.${index}.quantity`]: 'Quantity must be more than zero' },
      });
    }
    if (quantityRaw > 1000000) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Item quantity is too large.', {
        fields: { [`items.${index}.quantity`]: 'Quantity is too large' },
      });
    }
    if (unitPriceMinor === null || unitPriceMinor < 0) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Item price must be a whole amount of 0 or more.', {
        fields: { [`items.${index}.unitPriceMinor`]: 'Enter a valid price' },
      });
    }
    const quantity = Math.round(quantityRaw * 100) / 100;
    const totalMinor = Math.round(quantity * unitPriceMinor);
    return { description, quantity, unitPriceMinor, totalMinor };
  });

  const subTotalMinor = cleanItems.reduce((sum, item) => sum + item.totalMinor, 0);

  if (discount > subTotalMinor) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Discount cannot be more than the subtotal.', {
      fields: { discountMinor: 'Discount cannot be more than the subtotal' },
    });
  }

  const taxable = subTotalMinor - discount;
  const vatAmountMinor = Math.round((taxable * rate) / 100);
  const grandTotalMinor = taxable + vatAmountMinor;

  return {
    items: cleanItems,
    subTotalMinor,
    discountMinor: discount,
    vatRate: rate,
    vatAmountMinor,
    grandTotalMinor,
  };
}

/**
 * Derive payment summary from the append-only payment log.
 * Reversal entries (type: 'reversal') subtract from the paid total.
 */
function summarizePayments(grandTotalMinor, payments = []) {
  let paid = 0;
  for (const p of payments || []) {
    if (!p) continue;
    const amount = Number(p.amountMinor) || 0;
    if (p.type === 'reversal') paid -= amount;
    else paid += amount;
  }
  paid = Math.max(0, Math.min(paid, Number.MAX_SAFE_INTEGER));
  const balance = Math.max(0, grandTotalMinor - paid);
  let status = 'UNPAID';
  if (balance <= 0) status = 'PAID';
  else if (paid > 0) status = 'PARTIAL';
  return { amountPaidMinor: paid, balanceDueMinor: balance, status };
}

function formatMoney(minor, currencyCode = 'NGN') {
  const code = CURRENCY_CODES.includes(currencyCode) ? currencyCode : 'NGN';
  const value = (Number(minor) || 0) / 100;
  try {
    return new Intl.NumberFormat('en-NG', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
  } catch (e) {
    return `${currencySymbol(code)}${value.toFixed(2)}`;
  }
}

module.exports = { computeTotals, summarizePayments, formatMoney };
