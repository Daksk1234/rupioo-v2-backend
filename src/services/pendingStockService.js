// Stock is classified by the order's delivery lifecycle, not invoice creation.
// One shared calculation for the closing report, outward report and sales availability.
const INVALID_INVOICE = new Set(['DELETED','CANCELLED','VOID','DRAFT','PERFORMA','PROFORMA','CONVERTING','CONVERTED']);
const INACTIVE_ORDER = new Set(['DRAFT','CANCELLED','REJECTED','DELETED','VOID']);
const text = x => String(x ?? '').trim();
const upper = x => text(x).toUpperCase();
const number = x => Number.isFinite(Number(x)) ? Number(x) : 0;
const positive = x => Math.max(0, number(x));
const round = x => Math.round((x + Number.EPSILON) * 100) / 100;
const validDate = x => x != null && x !== '' && Number.isFinite(new Date(x).getTime());
const activeOrder = o => !INACTIVE_ORDER.has(upper(o.status)) && !INACTIVE_ORDER.has(upper(o.workflowStatus));
const validInvoice = i => !INVALID_INVOICE.has(upper(i.status)) && !['PERFORMA','PROFORMA'].includes(upper(i.invoiceType));
export function isPendingOrderInvoice(i) {
  return Boolean(text(i.sourceOrderId) || upper(i.billingMode) === 'ORDER');
}
export function isFinalOrderInvoice(i) {
  const state = upper(i.workflowStatus);
  if (state === 'DELIVERED') return true;
  // Transporter handover records also populate deliveredAt; that is NOT customer delivery.
  if (state === 'HANDED_TO_TRANSPORTER' || upper(i.delivery?.deliveryMode) === 'TRANSPORTER_HANDOVER') return false;
  return validDate(i.delivery?.deliveredAt);
}

export function collectSalesStock({orders = [], invoices = [], productIds = [], includePendingDetails = false}) {
  const wanted = new Set(productIds.map(text));
  const pending = new Map(), outward = new Map();
  const pendingDetails = [];
  const describePending = (o, item, qty, kind = "ORDER") => {
    if (!includePendingDetails || !wanted.has(text(item.productId)) || !(qty > 0)) return;
    pendingDetails.push({ orderId: text(o._id), orderNo: text(o.orderNo || o.invoiceNo), financialYear: text(o.financialYear), date: o.date || null, channel: upper(o.orderChannel) || (upper(o.source) === "WEB" ? "DMS_WEB" : kind === "ORDER" ? "UNKNOWN" : "LEGACY_INVOICE"), workflowStatus: upper(o.workflowStatus), status: upper(o.status), productId: text(item.productId), qty: round(qty), kind });
  };
  const byId = new Map(), byNo = new Map(), byInvoiceId = new Map(), byInvoiceNo = new Map();
  const linked = new Map();
  for (const o of orders) {
    if (text(o._id)) byId.set(text(o._id),o);
    if (text(o.orderNo)) byNo.set(text(o.orderNo),o);
    for (const ref of [o.invoice, ...(o.invoices || [])].filter(Boolean)) {
      if (text(ref.invoiceId)) byInvoiceId.set(text(ref.invoiceId),o);
      if (text(ref.invoiceNo)) byInvoiceNo.set(text(ref.invoiceNo),o);
    }
  }
  function add(map,pid,qty,value,date) {
    if (!wanted.has(pid) || !(qty > 0)) return;
    const row = map.get(pid) || {_id:pid,qty:0,value:0};
    row.qty += qty; row.value += value;
    if (map === outward && (!row.lastDate || (validDate(date) && new Date(date) >= new Date(row.lastDate)))) {
      row.lastDate = validDate(date) ? new Date(date) : null;
      row.lastQty = qty; row.lastRate = value / qty;
    }
    map.set(pid,row);
  }
  const lineValue = (i,qty) => number(i.taxable ?? (qty * number(i.effectiveRate ?? i.rate ?? i.basicRate)));
  const addInvoice = (map, i) => {
    for (const item of i.items || []) {
      const qty = positive(item.qty);
      add(map,text(item.productId),qty,lineValue(item,qty),i.date);
      if (map === pending) describePending(i,item,qty,"LEGACY_INVOICE");
    }
  };
  // Index invoice links, but never replace an existing order's pending quantity
  // with quantities from an undelivered invoice. Direct invoices stay independent.
  for (const i of invoices) {
    if (!validInvoice(i)) continue;
    const order = byId.get(text(i.sourceOrderId)) || byInvoiceId.get(text(i._id)) || byInvoiceNo.get(text(i.invoiceNo)) || (isPendingOrderInvoice(i) ? byNo.get(text(i.orderNo)) : null);
    if (!order) {
      if (!isPendingOrderInvoice(i) || isFinalOrderInvoice(i)) addInvoice(outward,i);
      else addInvoice(pending,i); // legacy orphaned order invoice
      continue;
    }
    if (!linked.has(order)) linked.set(order,[]);
    linked.get(order).push(i);
  }
  for (const o of orders) {
    if (!activeOrder(o)) continue;
    const orderInvoices = linked.get(o) || [];
    // The persisted order workflow, not the invoice's posting/delivery flags,
    // owns the transition from pending to outward for an order.
    if (upper(o.workflowStatus) === 'DELIVERED') {
      const confirmed = orderInvoices.filter(isFinalOrderInvoice);
      // The delivery endpoint bills the actually supplied quantity. A short
      // supply must not leave the completed order's remainder pending.
      const billed = confirmed.length ? confirmed : orderInvoices;
      if (billed.length) {
        for (const i of billed) addInvoice(outward,i);
      } else {
        // Legacy delivered order without a valid linked invoice: use its
        // saved quantity, not a second independent deduction.
        for (const i of o.items || []) {
          const full = positive(i.qty);
          const qty = Math.max(0,full - positive(i.cancelledQty));
          if (qty) add(outward,text(i.productId),qty,lineValue(i,full)*qty/full,o.lastWorkflowAt || o.date);
        }
      }
      continue;
    }
    // ALL active saved order quantities count immediately and stay pending
    // until the order is DELIVERED or cancelled. A linked invoice cannot
    // replace or reduce the order quantity while its delivery is pending.
    for (const i of o.items || []) {
      const full = positive(i.qty);
      const qty = Math.max(0,full - positive(i.cancelledQty));
      if (qty) {
        add(pending,text(i.productId),qty,lineValue(i,full)*qty/full);
        describePending(o,i,qty);
      }
    }
  }
  const rows = map => [...map.values()].map(r=>({...r,qty:round(r.qty),value:round(r.value),...(r.lastRate!=null?{lastRate:round(r.lastRate)}:{})}));
  return {pending:rows(pending),outward:rows(outward), ...(includePendingDetails ? {pendingDetails} : {})};
}
export function collectPendingStock(args) { return collectSalesStock(args).pending; }

// Read actual FY collections using the tenant/FY scope. Normalize product IDs
// in the collector. Do not filter by workflow, reservation or product IDs in
// Mongo: an invoice may be linked to an order by its saved invoice reference.
export async function aggregateSalesStock(models,tenantKey,financialYear,productIds,{includePendingDetails=false}={}) {
  if (!productIds.length) return {pending:[],outward:[]};
  const scope = {tenantKey,financialYear};
  const [orders,invoices] = await Promise.all([
    models.SalesOrder.aggregate([
      {$match:scope}, {$project:{_id:1,orderNo:1,financialYear:1,orderChannel:1,source:1,status:1,workflowStatus:1,items:1,invoice:1,invoices:1,date:1,lastWorkflowAt:1}}
    ]).allowDiskUse(true),
    models.SalesInvoice.aggregate([
      {$match:scope}, {$project:{_id:1,financialYear:1,invoiceNo:1,sourceOrderId:1,orderNo:1,billingMode:1,invoiceType:1,status:1,workflowStatus:1,'delivery.deliveredAt':1,'delivery.deliveryMode':1,items:1,date:1}}
    ]).allowDiskUse(true)
  ]);
  return collectSalesStock({orders,invoices,productIds,includePendingDetails});
}
export async function aggregatePendingStock(...args) {return (await aggregateSalesStock(...args)).pending;}
