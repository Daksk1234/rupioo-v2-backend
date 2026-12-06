import {gstTypeFromLocations} from "./deliveryLocalityService.js";
import {allocateMoney, buildInvoiceTaxSummary, roundMoney as round2} from "./invoiceMath.js";
const clean = value => String(value || "").trim().toUpperCase();
export const gstStateCode = value => clean(value).match(/^\d{2}(?:[A-Z]|$)/)?.[0].slice(0,2) || "";

export function purchaseTaxTreatment({companyGstin,companyState,supplierGstin,supplierState,purchaseType = "GST"} = {}) {
  const companyStateCode = gstStateCode(companyGstin) || gstStateCode(companyState);
  const supplierStateCode = gstStateCode(supplierGstin) || gstStateCode(supplierState);
  const locationType = gstTypeFromLocations({companyGstin:companyStateCode,customerGstin:supplierStateCode,companyState,customerState:supplierState});
  const gstType = clean(purchaseType) === "NON_GST" ? "NONE" : clean(purchaseType) === "IMPORT" ? "IGST" : locationType;
  return {gstType,regionType:locationType === "CGST_SGST" ? "LOCAL" : "OUTSIDE",companyStateCode,supplierStateCode};
}

// Match invoice-level discount/charge rounding, then retain the tax split on
// each line so lists and GST reports agree with the saved invoice totals.
export function allocatePurchaseTax(items, billTax, gstType) {
  const summary = billTax.rows ? billTax : buildInvoiceTaxSummary(items.map((item, index) => ({...item, productId: item.productId || String(index)})), billTax.discount, billTax.charges || 0, gstType);
  const groups = new Map();
  for (const item of items) {
    const key = `${item.hsnSnapshot || "NA"}|${item.gstRateSnapshot}`;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(item);
  }
  for (const group of groups.values()) {
    const summaryRow = summary.rows.find(row => !row.isCharge && row.hsn === String(group[0].hsnSnapshot || "NA") && row.rate === Number(group[0].gstRateSnapshot));
    const total = summaryRow?.tax || 0;
    const centralTax=gstType === "CGST_SGST" ? round2(total/2) : 0;
    const taxes = allocateMoney(total, group.map(item => Math.max(0, Number(item.taxable)-Number(item.priceListDiscountShare||0))));
    group.forEach((item,index)=>{
      item.netTax = taxes[index];
    });
    let centralAllocated=0,remainingTax=total;
    for (const item of group) {
      remainingTax=round2(remainingTax-item.netTax);
      const remainingCentral=round2(centralTax-centralAllocated);
      item.cgst=gstType === "CGST_SGST" ? Math.max(round2(Math.max(0,remainingCentral-remainingTax)),Math.min(item.netTax,remainingCentral,round2(total ? centralTax*item.netTax/total : 0))) : 0;
      centralAllocated=round2(centralAllocated+item.cgst);
    }
  }
  const chargeItem = [...items].reverse().find(item=>item.gstRateSnapshot===billTax.maxGst);
  if (chargeItem) {
    chargeItem.netTax=round2(chargeItem.netTax+billTax.chargesTax);
    if (gstType === "CGST_SGST") chargeItem.cgst=round2(chargeItem.cgst+round2(billTax.chargesTax/2));
  }
  items.forEach(item=>{
    item.sgst = gstType === "CGST_SGST" ? round2(item.netTax-item.cgst) : 0;
    item.igst = gstType === "IGST" ? item.netTax : 0;
  });
  const cgstTotal=round2(items.reduce((sum,item)=>sum+item.cgst,0));
  return {cgstTotal,sgstTotal:gstType === "CGST_SGST" ? round2(billTax.taxTotal-cgstTotal) : 0,igstTotal:gstType === "IGST" ? billTax.taxTotal : 0};
}
