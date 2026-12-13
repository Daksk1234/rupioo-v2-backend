import test from "node:test";
import assert from "node:assert/strict";
import { collectPendingStock, aggregatePendingStock, collectSalesStock } from "../src/services/pendingStockService.js";

const item = (qty, extra = {}) => ({productId:"P1", qty, rate:10, ...extra});
const order = (extra = {}) => ({_id:"O1", orderNo:"SO-1", status:"SUBMITTED", workflowStatus:"ORDER_PLACED", items:[item(100)], ...extra});
const invoice = (qty, extra = {}) => ({sourceOrderId:"O1", billingMode:"ORDER", invoiceType:"INVOICE", status:"POSTED", workflowStatus:"INVOICED", items:[item(qty)], ...extra});
const pending = (orders, invoices = []) => collectPendingStock({orders, invoices, productIds:["P1"]})[0]?.qty || 0;

test("new order deducts from available closing stock before reservation, OTP or invoicing", () => {
  for (const workflowStatus of ["ORDER_PLACED", "OTP_PENDING", "CREDIT_HOLD", "VERIFIED", "STOCK_RESERVED", "SENT_TO_WAREHOUSE", "PACKING", "PACKED", "SENT_TO_ORDER_DESK"]) {
    const p = pending([order({workflowStatus})]);
    assert.equal(p, 100, workflowStatus);
    assert.equal(5001 - p, 4901);
  }
});
test("partial or full invoice does not replace pending order quantity or deduct it twice", () => {
  assert.equal(pending([order()], [invoice(40)]), 100);
  assert.equal(pending([order()], [invoice(100)]), 100);
  assert.equal(pending([order()], [invoice(40),invoice(60)]), 100);
});
test("only delivered order moves to outward; invoice delivery flag alone does not change pending", () => {
  assert.equal(pending([order({status:"CONVERTED",workflowStatus:"DELIVERED"})], [invoice(100,{workflowStatus:"DELIVERED"})]), 0);
  assert.equal(5001 - 0 - 100, 4901);
  assert.equal(pending([order({workflowStatus:"INVOICED_PARTIAL"})], [invoice(40,{workflowStatus:"DELIVERED"})]), 100);
  assert.equal(pending([order()], [invoice(100,{delivery:{deliveredAt:new Date()}})]), 100);
});
test("all terminal orders and drafts excluded; completed cancellation releases quantity", () => {
  for (const workflowStatus of ["DELIVERED","REJECTED","CANCELLED","DRAFT"]) assert.equal(pending([order({workflowStatus})]),0);
  assert.equal(pending([order({status:"DRAFT"})]),0);
  assert.equal(pending([order({status:"CANCELLED"})],[invoice(100,{status:"CANCELLED"})]),0);
  assert.equal(pending([order({items:[item(100,{cancelledQty:10,returnedQty:5})]})]),90);
});
test("proforma, cancelled invoices and unrelated direct invoices do not replace order quantities", () => {
  for (const extra of [{invoiceType:"PERFORMA"},{invoiceType:"PROFORMA"},{status:"CANCELLED"},{status:"DRAFT"},{sourceOrderId:"",billingMode:"DIRECT",orderNo:"SO-1"}]) assert.equal(pending([order()],[invoice(40,extra)]),100);
});
test("duplicate lines, multiple orders, legacy order-number linkage and product filters", () => {
  const orders = [order({items:[item(40),item(60),item(999,{productId:"OTHER"})]}), order({_id:"O2",orderNo:"SO-2",items:[item(20)]})];
  assert.equal(pending(orders,[invoice(40,{sourceOrderId:"",orderNo:"SO-1",workflowStatus:"DELIVERED"})]),120);
  assert.equal(pending(orders,[invoice(40)]),120);
  assert.equal(pending(orders,[invoice(40,{sourceOrderId:"different",orderNo:"SO-1"})]),120);
});
test("a saved quantity edit and deleted order are reflected without mutating counters", () => {
  assert.equal(pending([order({items:[item(125,{reservedQty:0})]})]),125);
  assert.equal(pending([]),0);
});
test("database adapter scopes to actual order and invoice collections and normalizes product IDs", async () => {
  const calls = [];
  const model = (name, docs) => ({aggregate(pipeline){calls.push({name,pipeline});return {allowDiskUse:async()=>docs}}});
  const result = await aggregatePendingStock({SalesOrder:model("orders",[order({reservation:{status:"NONE"}})]),SalesInvoice:model("invoices",[invoice(40)])}, "T1", "2026-27", ["P1"]);
  assert.deepEqual(result,[{_id:"P1",qty:100,value:1000}]);
  assert.equal(calls.length,2);
  for (const {pipeline} of calls) {
    assert.deepEqual(pipeline[0],{$match:{tenantKey:"T1",financialYear:"2026-27"}});
    assert.ok(pipeline[1].$project.items);
  }
});
test("new website order with zero reservation, packed and invoiced counters still counts saved net quantity",()=>{
  assert.equal(pending([order({orderChannel:"DMS_WEB",reservation:{status:"NONE"},items:[item(100,{reservedQty:0,packedQty:0,invoicedQty:0})]})]),100);
});

const stock = (orders,invoices=[]) => {
  const r=collectSalesStock({orders,invoices,productIds:['P1']});
  return [r.pending[0]?.qty||0,r.outward[0]?.qty||0];
};
test('order quantity is authoritative before delivery even if converted or invoice quantity differs',()=>{
  for(const workflowStatus of ['ORDER_PLACED','INVOICED','OUT_FOR_DELIVERY','HANDED_TO_TRANSPORTER','CLOSED','RETURNED_TO_WAREHOUSE','CANCELLATION_IN_PROCESS']){
    assert.deepEqual(stock([order({status:'CONVERTED',workflowStatus})],[invoice(125,{workflowStatus:'INVOICED'})]),[100,0]);
  }
});
test('legacy handover deliveredAt is not delivery; official phase2 BN DELIVERED is final',()=>{
  const i=invoice(100,{workflowStatus:'HANDED_TO_TRANSPORTER',delivery:{deliveredAt:new Date(),deliveryMode:'TRANSPORTER_HANDOVER'}});
  assert.deepEqual(stock([order({status:'CONVERTED',workflowStatus:'HANDED_TO_TRANSPORTER'})],[i]),[100,0]);
  i.workflowStatus='DELIVERED';i.delivery.deliveryMode='TRANSPORTER_BN';
  assert.deepEqual(stock([order({status:'CONVERTED',workflowStatus:'DELIVERED'})],[i]),[0,100]);
});
test('explicit delivered order without an invoice record transfers quantity to outward',()=>{
  assert.deepEqual(stock([order({status:'CONVERTED',workflowStatus:'DELIVERED'})]),[0,100]);
});
test('saved invoice references link even legacy invoice with no sourceOrderId',()=>{
  const o=order({invoice:{invoiceId:'I1'}});
  const i=invoice(100,{_id:'I1',billingMode:'DIRECT',sourceOrderId:''});
  assert.deepEqual(stock([o],[i]),[100,0]);
  i.workflowStatus='DELIVERED';assert.deepEqual(stock([o],[i]),[100,0]);o.workflowStatus='DELIVERED';assert.deepEqual(stock([o],[i]),[0,100]);
});
test('completed short delivery removes all pending and counts actual supplied invoice quantity',()=>{
  assert.deepEqual(stock([order({status:'CONVERTED',workflowStatus:'DELIVERED'})],[invoice(40,{workflowStatus:'DELIVERED'}),invoice(60)]),[0,40]);
});
test('cancelled order with undelivered linked invoice releases pending, direct invoice independent',()=>{
  assert.deepEqual(stock([order({status:'CANCELLED'})],[invoice(100),invoice(7,{sourceOrderId:'',billingMode:'DIRECT'})]),[0,7]);
});
