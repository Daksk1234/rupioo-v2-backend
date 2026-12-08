// Sales availability uses the dedicated FY Closing Stock page, not cached
// Product.currentStock or the older date-range Closing Stock implementation.
import { buildStockAnalysisReport } from "./stockAnalysisReportService.js";

export async function dmsStockSnapshot({ tenantKey, financialYear, productIds, buildReport = buildStockAnalysisReport }) {
  const report = await buildReport({ tenantKey, financialYear, reportType: "CLOSING", productIds });
  return { financialYear: report.financialYear, rows: report.rows.map(row => ({
    productId: String(row.id),
    productName: row.productName,
    openingQty: row.openingQty, inwardQty: row.inwardQty, pendingQty: row.pendingQty,
    outwardQty: row.outwardQty, challanOutwardQty: row.challanOutwardQty,
    closingQty: Number(row.closingQty),
    cachedCurrentStock: row.cachedCurrentStock, cachedReservedStock: row.cachedReservedStock,
    masterOpeningQty: row.masterOpeningQty, selectedFyExplicitOpeningQty: row.selectedFyExplicitOpeningQty,
    baseFinancialYear: row.baseFinancialYear, firstTransactionFinancialYear: row.firstTransactionFinancialYear,
    availableDifference: Math.round((Number(row.closingQty) - Number(row.cachedCurrentStock) + Number(row.cachedReservedStock)) * 100) / 100,
    physicalDifference: Math.round((Number(row.closingQty) + Number(row.pendingQty) - Number(row.cachedCurrentStock)) * 100) / 100,
  })) };
}

export async function dmsAvailableStockMap(options) {
  const report = await dmsStockSnapshot(options);
  return new Map(report.rows.map(row => [row.productId, row.closingQty]));
}

// A document already included in closing stock can reclaim its own quantity
// on edit, but never the quantity of another document.
export function ownPostedDirectQuantities(invoice) {
  const map = new Map();
  if (!invoice || String(invoice.status).toUpperCase() !== "POSTED" ||
      String(invoice.invoiceType).toUpperCase() === "PERFORMA" ||
      String(invoice.invoiceType).toUpperCase() === "PROFORMA" ||
      invoice.sourceOrderId || String(invoice.billingMode).toUpperCase() === "ORDER") return map;
  for (const item of invoice.items || []) {
    const id = String(item.productId);
    map.set(id, (map.get(id) || 0) + Number(item.qty || 0));
  }
  return map;
}
