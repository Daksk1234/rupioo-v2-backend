// Normalized selection flags for price-list invoice discounts and other charges.
export function invoiceChargeOptions(value = {}) {
  return Object.fromEntries(['cd', 'quantityDiscount', 'monthlyDiscount', 'other'].map(key => [key, value?.[key] === true]));
}
