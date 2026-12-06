// Keep this dependency-free module in sync with frontend/src/lib/invoiceMath.js.
// The parity regression test covers both independently deployed applications.
export const roundMoney = value => {
  const n = Number(value) || 0;
  return Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100;
};

export function calculateInvoiceLine({ qty = 0, rate = 0, discountPct = 0, gstRate = 0 } = {}) {
  const effectiveRate = Number(rate) * (1 - Number(discountPct) / 100);
  // Round the extended amount, never the unit price before multiplication.
  const taxable = roundMoney(effectiveRate * Number(qty));
  const tax = roundMoney(taxable * Number(gstRate) / 100);
  return { effectiveRate, taxable, tax, lineTotal: roundMoney(taxable + tax) };
}

export function savedInvoiceBasicRate(item = {}) {
  if (item.basicRate != null) return Number(item.basicRate);
  const factor = 1 - Number(item.discountPct || 0) / 100;
  if (factor > 0) {
    const effectiveRate = item.taxable != null && Number(item.qty) > 0
      ? Number(item.taxable) / Number(item.qty) : Number(item.effectiveRate || 0);
    return effectiveRate / factor;
  }
  return Number(item.rate || 0) / (1 + Number(item.gstRateSnapshot || 0) / 100);
}

// Allocate whole paise by largest remainder. Independent rounding of each share
// can create/lose money or leave a negative residual on the final product.
export function allocateMoney(total, weights = []) {
  const cents = Math.round(Math.max(0, Number(total) || 0) * 100);
  const safe = weights.map(value => Math.max(0, Number(value) || 0));
  const base = safe.reduce((sum, value) => sum + value, 0);
  if (!base) return safe.map((_, index) => index === 0 ? cents / 100 : 0);
  const shares = safe.map((value, index) => {
    const exact = cents * value / base;
    return { index, cents: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });
  let remaining = cents - shares.reduce((sum, row) => sum + row.cents, 0);
  for (const row of [...shares].sort((a, b) => b.remainder - a.remainder || a.index - b.index)) {
    if (remaining > 0) { row.cents++; remaining--; }
  }
  return shares.map(row => row.cents / 100);
}

export function buildInvoiceTaxSummary(rows = [], discountTotal = 0, chargesTotal = 0, gstType = "") {
  const groups = new Map();
  const type = String(gstType).toUpperCase();
  for (const row of rows || []) {
    if (!row?.productId) continue;
    const taxable = Math.max(0, roundMoney(row.taxable));
    const rate = type === "NONE" ? 0 : Math.max(0, Number(row.gstRate ?? row.gstRateSnapshot) || 0);
    const hsn = String(row.hsnCode || row.hsnSnapshot || "NA");
    const key = `${hsn}|${rate}`;
    const group = groups.get(key) || { hsn, rate, rawTaxable: 0, explicitDiscount: 0 };
    group.rawTaxable = roundMoney(group.rawTaxable + taxable);
    group.explicitDiscount = roundMoney(group.explicitDiscount + Number(row.priceListDiscountShare || 0));
    groups.set(key, group);
  }
  const grouped = [...groups.values()];
  const subtotal = roundMoney(grouped.reduce((sum, row) => sum + row.rawTaxable, 0));
  const discount = Math.min(subtotal, Math.max(0, roundMoney(discountTotal)));
  const explicit = roundMoney(grouped.reduce((sum,row)=>sum+row.explicitDiscount,0));
  const discounts = explicit > 0 && explicit === discount ? grouped.map(row=>row.explicitDiscount) : allocateMoney(discount, grouped.map(row => row.rawTaxable));
  const charges = Math.max(0, roundMoney(chargesTotal));
  const maxRate = Math.max(0, ...grouped.map(row => row.rate));
  const out = grouped.map((row, index) => ({ ...row, taxable: roundMoney(row.rawTaxable - discounts[index]), isCharge: false }));
  if (charges > 0) out.push({ hsn: `CHARGES @ ${maxRate}%`, rate: maxRate, taxable: charges, isCharge: true });
  for (const row of out) {
    row.tax = type === "NONE" ? 0 : roundMoney(row.taxable * row.rate / 100);
    row.cgst = type === "IGST" || type === "NONE" ? 0 : roundMoney(row.tax / 2);
    row.sgst = type === "IGST" || type === "NONE" ? 0 : roundMoney(row.tax - row.cgst);
    row.igst = type === "IGST" ? row.tax : 0;
    row.total = roundMoney(row.taxable + row.tax);
  }
  const sum = key => roundMoney(out.reduce((total, row) => total + row[key], 0));
  const taxableTotal = sum("taxable"), taxTotal = sum("tax");
  const gross = roundMoney(taxableTotal + taxTotal), grand = Math.round(gross);
  return { rows: out, subtotal, discount, charges, maxRate, taxableTotal, taxTotal,
    cgstTotal: sum("cgst"), sgstTotal: sum("sgst"), igstTotal: sum("igst"),
    gross, grand, roundOff: roundMoney(grand - gross) };
}
