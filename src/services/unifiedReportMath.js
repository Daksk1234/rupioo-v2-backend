const cents = v => Math.round((Number(v) || 0) * 100);
const amount = v => v / 100;
const has = v => v !== undefined && v !== null && Number.isFinite(Number(v));
// Integer paise allocation. The final paise residual goes to the largest fractional shares.
export function allocate(total, weights, explicit = []) {
  const target = cents(total);
  if (explicit.length === weights.length && explicit.every(has) && explicit.reduce((s,v)=>s+cents(v),0) === target) return explicit.map(v=>amount(cents(v)));
  if (!weights.length) return [];
  const safe=weights.map(v=>Math.max(0,Number(v)||0));
  const pool=safe.reduce((s,v)=>s+v,0);
  const raw=safe.map(v=>Math.abs(target)*(pool?v/pool:1/safe.length));
  const parts=raw.map(Math.floor);
  let residual=Math.abs(target)-parts.reduce((s,v)=>s+v,0);
  const order=raw.map((v,i)=>i).sort((a,b)=>(raw[b]-parts[b])-(raw[a]-parts[a])||a-b);
  for(let i=0;residual>0;i++,residual--)parts[order[i%order.length]]++;
  return parts.map(v=>amount(Math.sign(target)*v || 0));
}
export const MONEY_FIELDS=['basicAmount','cgst','sgst','igst','discount','charges','roundOff','grandTotal'];
export function totals(rows, fields=MONEY_FIELDS){return Object.fromEntries(fields.map(k=>[k,amount(rows.reduce((s,r)=>s+cents(r[k]),0))]));}
export function invoiceAmounts(invoice, {purchase=false, interstate=false}={}) {
  const items=invoice.items?.length?invoice.items:[{}];
  const weights=items.map(it=>has(it.taxable)?Number(it.taxable):Number(it.qty||0)*Number(it.basicRate??it.rate??0));
  const subtotal=invoice.subtotal??weights.reduce((a,b)=>a+b,0);
  const basic=allocate(subtotal,weights,weights);
  const discount=allocate(invoice.billDiscount??0,basic,items.map(it=>it.billDiscountShare??it.priceListDiscountShare));
  const charges=allocate(invoice.otherCharges??0,basic,items.map(it=>it.billChargeShare));
  const taxable=basic.map((v,i)=>amount(cents(v)-cents(discount[i])+cents(charges[i])));
  const taxTotal=invoice.taxTotal??items.reduce((s,it)=>s+Number(it.netTax??it.tax??(Number(it.cgst||0)+Number(it.sgst||0)+Number(it.igst||0))),0);
  const taxWeights=items.map((it,i)=>Number(it.netTax??(has(it.gstRateSnapshot)?taxable[i]*Number(it.gstRateSnapshot)/100:it.tax??(Number(it.cgst||0)+Number(it.sgst||0)+Number(it.igst||0)))));
  const tax=allocate(taxTotal,taxWeights,items.map(it=>it.netTax??it.tax));
  // Prefer persisted GST components when they reconcile with the invoice tax.
  const saved= ['cgst','sgst','igst'].map(k=>items.reduce((s,it)=>s+cents(it[k]),0));
  const savedHeader=['cgstTotal','sgstTotal','igstTotal'].map(k=>cents(invoice[k]));
  const totalTaxCents=cents(taxTotal);
  const components=savedHeader.reduce((s,v)=>s+v,0)===totalTaxCents?savedHeader:saved.reduce((s,v)=>s+v,0)===totalTaxCents?saved:interstate?[0,0,totalTaxCents]:[Math.round(totalTaxCents/2),totalTaxCents-Math.round(totalTaxCents/2),0];
  const cgst=allocate(amount(components[0]),tax,items.map(it=>it.cgst));
  const sgst=allocate(amount(components[1]),tax,items.map(it=>it.sgst));
  const igst=allocate(amount(components[2]),tax,items.map(it=>it.igst));
  const roundOff=allocate(invoice.roundOff??0,taxable);
  const grand=basic.map((v,i)=>amount(cents(v)-cents(discount[i])+cents(charges[i])+cents(cgst[i])+cents(sgst[i])+cents(igst[i])+cents(roundOff[i])));
  // Do not silently lose historical invoice-level residuals: preserve saved grand total.
  if(has(invoice.grandTotal))grand[grand.length-1]=amount(cents(grand.at(-1))+cents(invoice.grandTotal)-grand.reduce((s,v)=>s+cents(v),0));
  return items.map((item,i)=>({item,basicAmount:basic[i],discount:discount[i],charges:charges[i],cgst:cgst[i],sgst:sgst[i],igst:igst[i],roundOff:roundOff[i],grandTotal:grand[i]}));
}
export const SUMMARY_COLUMNS = [['date','Date'],['number','Invoice Number'],['warehouse','Warehouse'],['partyName','Party Name'],['personName','Sales Person Name'],['territory','Territory'],['productName','Product Name'],['hsn','HSN Code'],['paymentType','Payment Type'],['basicAmount','Basic Amount'],['cgst','CGST'],['sgst','SGST'],['igst','IGST'],['discount','Discount'],['charges','Charges'],['roundOff','Round Off'],['grandTotal','Grand Total']];
export const PARTY_COLUMNS=[['partyName','Party Name'],['personName','Sales Person Name'],['mobile','Party Mobile Number'],['pendingOrderAmount','Pending Order Amount'],['territory','Territory'],['creditPeriod','Credit Period'],['dueDays','Due Days'],['status','Party Status'],['lastPaymentDate','Last Payment Received Date'],['currentBalance','Current Balance']];
export const FILTER_KEYS=['partyType','registrationType','partyKey','productKey','hsn','personKey','territory','warehouse','paymentType','status'];
export function filterRows(rows, filters={}) {return rows.filter(r=>FILTER_KEYS.every(k=>!filters[k]||String(r[k]??'')===String(filters[k])));}
