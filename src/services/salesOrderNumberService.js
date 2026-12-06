import { financialModels } from "./accountingService.js";
import { CompanyProfile } from "../models/index.js";
import { suffixForFinancialYear } from "./documentNumberService.js";
const clean = v => String(v ?? "").trim();
export async function orderNumberSeries({ tenantKey, financialYear, SalesOrder }) {
  const company = await CompanyProfile.findOne({ tenantKey }).select("salesInvoicePrefix salesInvoiceSuffix").lean();
  const prefix = clean(company?.salesInvoicePrefix);
  if (!prefix) throw Object.assign(new Error("Set Sales Invoice Prefix in Company Profile before creating orders"), { statusCode: 409 });
  const suffix = suffixForFinancialYear(company?.salesInvoiceSuffix || financialYear, financialYear);
  const start = `${prefix}-ORD-`, end = `-${suffix}`;
  const rows = await SalesOrder.find({ tenantKey, financialYear }).select("orderNo -_id").lean();
  const highest = rows.reduce((max, row) => {
    const n = clean(row.orderNo);
    const middle = n.startsWith(start) && n.endsWith(end) ? n.slice(start.length, -end.length) : "";
    return /^\d+$/.test(middle) && Number.isSafeInteger(Number(middle)) ? Math.max(max, Number(middle)) : max;
  }, 0);
  const Counter=financialModels(tenantKey,financialYear).SalesOrderCounter;
  const key=JSON.stringify([tenantKey,prefix,suffix]);
  const current=await Counter.findById(key).lean();
  const serial=1+Math.max(highest,Number(current?.next||0));
  return { prefix, suffix, serial, invoiceNo: `${start}${serial}${end}`, orderNo: `${start}${serial}${end}`, financialYear };
}
export async function chooseOrderNumber({ tenantKey, financialYear, SalesOrder, manual, excludeId }) {
  let orderNo=clean(manual);
  if(!orderNo){
    const series=await orderNumberSeries({tenantKey,financialYear,SalesOrder});
    const Counter=financialModels(tenantKey,financialYear).SalesOrderCounter;
    const key=JSON.stringify([tenantKey,series.prefix,series.suffix]);
    try { await Counter.updateOne({_id:key},{$max:{next:series.serial-1}},{upsert:true,setDefaultsOnInsert:false}); }
    catch(e){if(e.code!==11000)throw e;await Counter.updateOne({_id:key},{$max:{next:series.serial-1}});}
    for(let attempt=0;attempt<20;attempt++){
      const counter=await Counter.findOneAndUpdate({_id:key},{$inc:{next:1}},{new:true});
      orderNo=`${series.prefix}-ORD-${counter.next}-${series.suffix}`;
      if(!await SalesOrder.exists({tenantKey,financialYear,orderNo}))break;
      orderNo="";
    }
    if(!orderNo)throw Object.assign(new Error("Could not reserve order number; retry"),{statusCode:409});
  }
  if (orderNo.length > 100) throw Object.assign(new Error("Order number is too long"), { statusCode: 400 });
  if (await SalesOrder.exists({ tenantKey, financialYear, orderNo, ...(excludeId ? { _id: { $ne: excludeId } } : {}) })) throw Object.assign(new Error("Order number already exists. Refresh or enter another number."), { statusCode: 409 });
  return orderNo;
}
