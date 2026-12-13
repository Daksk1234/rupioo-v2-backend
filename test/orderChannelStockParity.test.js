import test from 'node:test';
import assert from 'node:assert/strict';
import {collectSalesStock} from '../src/services/pendingStockService.js';
import {buildStockAnalysisReport} from '../src/services/stockAnalysisReportService.js';
import {dmsAvailableStockMap} from '../src/services/dmsAvailableStockService.js';
const tenantKey='TENANT-A',financialYear='2026-27',pid='507f1f77bcf86cd799439011';
const product={_id:pid,tenantKey,name:'PRODUCT A',status:'ACTIVE',openingStock:5001,openingRate:10,openingFinancialYear:'2025-26',currentStock:201};
const order=(id,channel,qty,fy=financialYear,extra={})=>({_id:id,orderNo:id,tenantKey,financialYear:fy,date:new Date(`${fy.slice(0,4)}-12-09`),orderChannel:channel,source:channel==='DMS_WEB'?'WEB':'MANUAL',status:'SUBMITTED',workflowStatus:channel==='SALESPERSON_ON_BEHALF'?'OTP_PENDING':'ORDER_PLACED',reservation:{status:channel==='CUSTOMER'?'RESERVED':'NONE'},items:[{productId:pid,qty,rate:10,reservedQty:channel==='CUSTOMER'?qty:0,packedQty:0,invoicedQty:0}],...extra});
function query(data){return {select(){return this},sort(){return this},limit(){return this},lean:async()=>data};}
const master=data=>({find:()=>query(data),findOne:()=>query(data)});
function fixture(orders,invoices=[]){
 const model=(docs,fy)=>({aggregate(pipeline){assert.deepEqual(pipeline[0].$match,{tenantKey,financialYear:fy});return {allowDiskUse:async()=>docs.filter(x=>x.tenantKey===tenantKey&&x.financialYear===fy).map(x=>Object.fromEntries(Object.entries(x).filter(([k])=>pipeline[1].$project[k])))}}});
 const empty={aggregate:()=>({allowDiskUse:async()=>[]})};
 return {ProfileModel:master({financialYear,financialYears:['2025-26',financialYear]}),ProductModel:master([product]),WarehouseModel:master([]),getModels:(t,fy)=>{assert.equal(t,tenantKey);return {SalesOrder:model(orders,fy),SalesInvoice:model(invoices,fy),PurchaseInvoice:empty,Challan:empty}}};
}
const report=(deps,extra={})=>buildStockAnalysisReport({tenantKey,financialYear,reportType:'ALL_IN_ONE',includePendingDetails:true,...extra},deps);
test('DMS, customer and salesperson creation payloads are counted equally, before reservation',async()=>{
 const orders=[order('DMS-1','DMS_WEB',100),order('APP-1','CUSTOMER',200),order('SP-1','SALESPERSON_ON_BEHALF',300),order('OTHER','DMS_WEB',999,financialYear,{tenantKey:'OTHER-TENANT'})];
 const deps=fixture(orders); const r=await report(deps);assert.equal(r.rows[0].pendingQty,600);assert.equal(r.rows[0].closingQty,4401);
 assert.deepEqual(r.pendingOrderDetails.map(x=>[x.channel,x.qty]),[['DMS_WEB',100],['CUSTOMER',200],['SALESPERSON_ON_BEHALF',300]]);
 const map=await dmsAvailableStockMap({tenantKey,financialYear,productIds:[pid],buildReport:args=>buildStockAnalysisReport(args,deps)});assert.equal(map.get(pid),4401);
});
test('prior-year undelivered DMS order remains visible in pending without double deduction',async()=>{
 const deps=fixture([order('OLD','DMS_WEB',100,'2025-26'),order('NEW','CUSTOMER',200)]);
 const r=await report(deps);assert.equal(r.rows[0].openingQty,5001);assert.equal(r.rows[0].pendingQty,300);assert.equal(r.rows[0].closingQty,4701);
 assert.deepEqual(r.pendingOrderDetails.map(x=>x.financialYear),['2025-26','2026-27']);
});
test('DMS invoicing does not release pending; delivered DMS order moves to outward once',async()=>{
 const o=order('DMS-1','DMS_WEB',100);const i={_id:'I1',tenantKey,financialYear,sourceOrderId:o._id,billingMode:'ORDER',invoiceType:'INVOICE',status:'POSTED',workflowStatus:'INVOICED',items:o.items,date:o.date};
 let r=await report(fixture([o],[i]));assert.equal(r.rows[0].pendingQty,100);assert.equal(r.rows[0].outwardQty,0);
 o.status='CONVERTED';o.workflowStatus='DELIVERED';i.workflowStatus='DELIVERED';r=await report(fixture([o],[i]));assert.equal(r.rows[0].pendingQty,0);assert.equal(r.rows[0].outwardQty,100);assert.equal(r.rows[0].closingQty,4901);
});
test('cancelled DMS order releases quantity; pending audit is optional',async()=>{
 const o=order('DMS-1','DMS_WEB',100);o.status='CANCELLED';o.workflowStatus='CANCELLED';const r=await report(fixture([o]));assert.equal(r.rows[0].pendingQty,0);assert.deepEqual(r.pendingOrderDetails,[]);
 assert.equal('pendingDetails' in collectSalesStock({orders:[order('1','DMS_WEB',100)],productIds:[pid]}),false);
});
