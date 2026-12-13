import test from 'node:test';
import assert from 'node:assert/strict';
import {buildStockAnalysisReport} from '../src/services/stockAnalysisReportService.js';
import {buildClosingStockRows} from '../src/services/closingStockService.js';
import {dmsAvailableStockMap} from '../src/services/dmsAvailableStockService.js';
const tenantKey='T1', financialYear='2026-27';
const product={_id:'P1',tenantKey,name:'TEST PRODUCT',status:'ACTIVE',openingStock:5001,openingRate:10,openingFinancialYear:financialYear,currentStock:201};
const date=new Date('2026-12-09T00:00:00Z');
const line=(qty)=>({productId:'P1',qty,rate:10,reservedQty:0,packedQty:0,invoicedQty:0});
const order={_id:'O1',tenantKey,financialYear,date,orderNo:'SO-1',status:'SUBMITTED',workflowStatus:'ORDER_PLACED',orderChannel:'DMS_WEB',reservation:{status:'NONE'},items:[line(100)]};
const invoice={tenantKey,financialYear,date,sourceOrderId:'O1',billingMode:'ORDER',invoiceType:'INVOICE',status:'POSTED',workflowStatus:'INVOICED',items:[line(40)]};
function query(data){return {select(){return this},sort(){return this},limit(){return this},lean:async()=>data};}
const master=(data)=>({find(){return query(data)},findOne(){return query(data)}});
function fixture(){
  const state={orders:[],invoices:[]};
  const scoped=docs=>docs.filter(x=>x.tenantKey===tenantKey&&x.financialYear===financialYear);
  const models={
    SalesOrder:{find(){return query(scoped(state.orders))},aggregate(pipeline){assert.deepEqual(pipeline[0].$match,{tenantKey,financialYear}); return {allowDiskUse:async()=>scoped(state.orders)}}},
    SalesInvoice:{find(){return query(scoped(state.invoices))},aggregate(pipeline){return {allowDiskUse:async()=>{
      assert.deepEqual(pipeline[0].$match,{tenantKey,financialYear});
      assert.ok(pipeline[1].$project.items);return scoped(state.invoices);
    }}}},
    PurchaseInvoice:{find(){return query([])},aggregate(){return {allowDiskUse:async()=>[]}}},
    Challan:{find(){return query([])},aggregate(){return {allowDiskUse:async()=>[]}}},
  };
  const deps={ProfileModel:master({financialYear,financialYears:[financialYear]}),ProductModel:master([product]),WarehouseModel:master([]),getModels:(t,fy)=>{assert.equal(t,tenantKey);assert.equal(fy,financialYear);return models}};
  async function check(pending,outward,closing){
    for(const reportType of ['ALL_IN_ONE','CLOSING']){
      const report=await buildStockAnalysisReport({tenantKey,financialYear,reportType},deps);
      assert.equal(report.rows[0].pendingQty,pending);assert.equal(report.totals.pendingQty,pending);assert.equal(report.rows[0].outwardQty,outward);assert.equal(report.rows[0].closingQty,closing);
    }
    const available=await dmsAvailableStockMap({tenantKey,financialYear,productIds:['P1'],buildReport:args=>buildStockAnalysisReport(args,deps)});
    assert.equal(available.get('P1'),closing);
    const legacy=await buildClosingStockRows({tenantKey,financialYear,period:{from:'2026-04-01',to:'2027-03-31'},models,ProductModel:deps.ProductModel,WarehouseModel:deps.WarehouseModel});
    assert.equal(legacy.rows[0].stockInOrderQty,pending);assert.equal(legacy.rows[0].outwardQty,outward);assert.equal(legacy.rows[0].closingQty,closing);
  }
  return {state,check};
}
test('saved order flows through both actual report services and sales availability without waiting for reservation',async()=>{
  const {state,check}=fixture(); await check(0,0,5001);
  state.orders=[structuredClone(order)]; await check(100,0,4901);
  state.orders[0].items[0].qty=125; await check(125,0,4876);
  state.orders[0].items[0].qty=100; state.invoices=[structuredClone(invoice)]; await check(100,0,4901);
  state.invoices[0].workflowStatus='DELIVERED'; await check(100,0,4901);
  state.orders[0].status='CONVERTED'; state.orders[0].workflowStatus='DELIVERED'; await check(0,40,4961);
  state.invoices[0].items[0].qty=100; await check(0,100,4901);
});
test('cancelled or deleted orders release pending stock',async()=>{
  const {state,check}=fixture();state.orders=[structuredClone(order)]; await check(100,0,4901);
  state.orders[0].status='CANCELLED';state.orders[0].workflowStatus='CANCELLED';await check(0,0,5001);
  state.orders=[];await check(0,0,5001);
});

test('converted undelivered order with mismatched invoice quantity remains pending in both reports and availability',async()=>{
 const {state,check}=fixture();state.orders=[{...structuredClone(order),status:'CONVERTED',workflowStatus:'INVOICED'}];state.invoices=[{...structuredClone(invoice),items:[line(125)]}];await check(100,0,4901);
 state.invoices[0].items=[line(100)];state.orders[0].workflowStatus='HANDED_TO_TRANSPORTER';state.invoices[0].workflowStatus='HANDED_TO_TRANSPORTER';state.invoices[0].delivery={deliveredAt:date,deliveryMode:'TRANSPORTER_HANDOVER'};await check(100,0,4901);
 state.orders[0].workflowStatus='DELIVERED';state.invoices[0].workflowStatus='DELIVERED';state.invoices[0].delivery.deliveryMode='TRANSPORTER_BN';await check(0,100,4901);
});
