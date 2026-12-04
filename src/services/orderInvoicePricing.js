// The order rate already includes its initial grade; do not deduct it again.
export function orderItemInvoicePrice(item = {}) {
  const value = Number(item.basicRate ?? item.rate ?? item.listRate ?? 0);
  const gradeDiscountPct = Math.min(100, Math.max(0, Number(item.gradeDiscountPct ?? item.discountPct) || 0));
  return { basicRate: Number.isFinite(value) ? value : 0, gradeDiscountPct };
}
