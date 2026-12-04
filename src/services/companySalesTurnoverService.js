import {financialModels} from "./accountingService.js";

// Sales for the company and invoice financial year, before GST. Customer
// turnover and non-posting Performa invoices do not affect this print setting.
export async function companySalesTurnover({tenantKey,financialYear}) {
  const {SalesInvoice}=financialModels(tenantKey,financialYear);
  const rows=await SalesInvoice.aggregate([
    {$match:{tenantKey,financialYear,status:{$in:["POSTED","COMPLETED"]},invoiceType:{$ne:"PERFORMA"}}},
    {$group:{_id:null,total:{$sum:{$ifNull:["$taxableTotal",{$cond:[
      {$ne:[{$ifNull:["$subtotal",null]},null]},
      {$add:[{$subtract:["$subtotal",{$ifNull:["$billDiscount",0]}]},{$ifNull:["$otherCharges",0]}]},
      {$subtract:[{$subtract:[{$ifNull:["$grandTotal",0]},{$ifNull:["$taxTotal",0]}]},{$ifNull:["$roundOff",0]}]},
    ]}]}}}},
  ]);
  return Math.max(0,Number(rows[0]?.total)||0);
}
