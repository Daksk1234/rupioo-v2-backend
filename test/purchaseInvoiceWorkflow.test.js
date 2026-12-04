import test from "node:test";
import assert from "node:assert/strict";
import transactions,{calculatePurchaseInvoice} from "../src/routes/transactions.js";
import {CompanyProfile,Product,CustomerLink,GlobalCustomer,User,GenericRecord,Hsn} from "../src/models/index.js";
import {financialModels} from "../src/services/accountingService.js";
import {purchaseTaxTreatment,allocatePurchaseTax} from "../src/services/purchaseInvoiceRules.js";
import reference from "../src/routes/reference.js";

const tenantKey="PURCHASE_RULES_TEST",financialYear="2026-27";
const query=value=>({select(){return this;},sort(){return this;},skip(){return this;},limit(){return this;},session(){return this;},async lean(){return value;},then(resolve,reject){return Promise.resolve(value).then(resolve,reject);}});
const handler=(path,method)=>transactions.stack.find(layer=>layer.route?.path===path&&layer.route.methods[method]).route.stack.at(-1).handle;
const response=()=>({statusCode:200,status(code){this.statusCode=code;return this;},json(payload){this.payload=payload;return this;}});

test("purchase context reads the signed company's state and active warehouses",async t=>{
  t.mock.method(CompanyProfile,"findOne",filter=>{assert.deepEqual(filter,{tenantKey});return query({gstin:"18ABCDE1234F1Z5",state:"Assam"});});
  t.mock.method(GenericRecord,"find",filter=>{assert.deepEqual(filter,{tenantKey,app:"dms",resource:"warehouses",status:"ACTIVE"});return query([{_id:"WAREHOUSE",title:"Main"}]);});
  const route=reference.stack.find(layer=>layer.route?.path==="/purchase-entry-context").route.stack.at(-1).handle;
  const res=response();await route({auth:{tenantKey}},res);
  assert.deepEqual(res.payload.data,{companyGstin:"18ABCDE1234F1Z5",companyState:"Assam",warehouses:[{id:"WAREHOUSE",name:"Main"}]});
});
function fixture(t) {
  const product={_id:"PRODUCT",name:"Product",sku:"SKU",hsnCode:"OLD",gstRate:18,currentStock:0};
  const company={gstin:"18ABCDE1234F1Z5",state:"Assam"};
  const supplier={globalCustomerId:"SUPPLIER",localName:"Supplier",partyType:"CREDITOR",status:"ACTIVE",gstin:"18AKRPJ2121L1ZY",addresses:[{type:"BILLING",state:"Assam"}]};
  t.mock.method(Hsn,"find",()=>query([]));
  t.mock.method(Product,"find",()=>query([product]));
  t.mock.method(CompanyProfile,"findOne",()=>query(company));
  t.mock.method(CustomerLink,"findOne",()=>query(supplier));
  t.mock.method(CustomerLink,"find",()=>query([supplier]));
  t.mock.method(GlobalCustomer,"find",()=>query([]));
  t.mock.method(User,"find",()=>query([]));
  t.mock.method(GenericRecord,"exists",async()=>true);
  const body={invoiceNo:"OLD-NO",date:"2026-11-26",financialYear,supplierGlobalId:"SUPPLIER",supplierGstin:supplier.gstin,purchaseType:"GST",items:[{productId:"PRODUCT",qty:10,rate:100,gstRate:18,warehouseId:"WAREHOUSE-A",warehouseName:"First warehouse",hsnCode:"4411",grossUnit:"BAG",netUnit:"PCS"}]};
  return {product,company,supplier,body,auth:{tenantKey,role:"SUPERADMIN",sub:"admin"}};
}

test("same company/supplier state code applies local CGST and SGST; different codes apply IGST",async t=>{
  const {body,auth,company}=fixture(t);
  let calc=await calculatePurchaseInvoice({auth,body:{...body,gstType:"IGST"}});
  assert.equal(calc.regionType,"LOCAL");assert.equal(calc.gstType,"CGST_SGST");
  assert.equal(calc.companyStateCode,"18");assert.equal(calc.supplierStateCode,"18");
  assert.equal(calc.cgstTotal,90);assert.equal(calc.sgstTotal,90);assert.equal(calc.igstTotal,0);
  assert.equal(calc.items[0].cgst,90);assert.equal(calc.grandTotal,1180);
  calc=await calculatePurchaseInvoice({auth,body:{...body,supplierGstin:"27AKRPJ2121L1ZA"}});
  assert.equal(calc.regionType,"OUTSIDE");assert.equal(calc.gstType,"IGST");assert.equal(calc.igstTotal,180);
  company.gstin="27ABCDE1234F1Z5";
  calc=await calculatePurchaseInvoice({auth,body:{...body,supplierGstin:"27AKRPJ2121L1ZA"}});
  assert.equal(calc.regionType,"LOCAL");assert.equal(calc.cgstTotal,90);
});

test("bill adjustments, editable snapshots and landed price persist with tax components that add up",async t=>{
  const {body,auth}=fixture(t);
  const calc=await calculatePurchaseInvoice({auth,body:{...body,billDiscount:100,otherCharges:50,items:[{...body.items[0],hsnCode:"NEW-HSN",netUnit:"METRE",grossUnit:"ROLL",landedRateOverride:155.25}]}});
  assert.equal(calc.taxableTotal,950);assert.equal(calc.taxTotal,171);
  assert.equal(calc.cgstTotal,85.5);assert.equal(calc.sgstTotal,85.5);
  assert.equal(calc.items[0].cgst+calc.items[0].sgst,171);
  assert.equal(calc.items[0].hsnSnapshot,"NEW-HSN");assert.equal(calc.items[0].unit,"METRE");assert.equal(calc.items[0].packingUnit,"ROLL");
  assert.equal(calc.items[0].warehouseId,"WAREHOUSE-A");assert.equal(calc.items[0].landedCostSnapshot,155.25);
  const freeLanded=await calculatePurchaseInvoice({auth,body:{...body,items:[{...body.items[0],landedRateOverride:0}]}});
  assert.equal(freeLanded.items[0].landedCostSnapshot,0);
  const nonGst=await calculatePurchaseInvoice({auth,body:{...body,purchaseType:"NON_GST"}});
  assert.equal(nonGst.taxTotal,0);assert.equal(nonGst.cgstTotal+nonGst.sgstTotal+nonGst.igstTotal,0);
  assert.equal(purchaseTaxTreatment({companyGstin:"18ABCDE1234F1Z5",supplierGstin:"18AKRPJ2121L1ZY",purchaseType:"IMPORT"}).gstType,"IGST");
  await assert.rejects(calculatePurchaseInvoice({auth,body:{...body,expectedGstType:"IGST"}}),/state changed/);
});

test("purchase tax rounding stays nonnegative and balances across small line amounts",()=>{
  const items=Array.from({length:4},()=>({taxable:0.1,hsnSnapshot:"SAME",gstRateSnapshot:5}));
  const split=allocatePurchaseTax(items,{subtotal:0.4,discount:0,maxGst:5,chargesTax:0,taxTotal:0.02},"CGST_SGST");
  assert.deepEqual(split,{cgstTotal:0.01,sgstTotal:0.01,igstTotal:0});
  assert.ok(items.every(row=>row.cgst>=0&&row.sgst>=0&&row.netTax>=0));
});

test("purchase create and edit retain local tax, permit invoice renumbering and repost balanced accounting",async t=>{
  const {body,auth,product}=fixture(t),models=financialModels(tenantKey,financialYear);
  const state={invoice:null,movements:[],ledger:[]};
  t.mock.method(models.PurchaseInvoice,"exists",async filter=>state.invoice?.invoiceNo===filter.invoiceNo&&(!filter._id||filter._id.$ne!==state.invoice._id));
  t.mock.method(models.PurchaseInvoice,"create",async row=>{state.invoice={...row,_id:"INVOICE",async save(){return this;}};return state.invoice;});
  t.mock.method(models.PurchaseInvoice,"findOne",()=>query(state.invoice));
  t.mock.method(Product,"updateOne",async(_filter,update)=>{Object.assign(product,update.$set);return {modifiedCount:1};});
  t.mock.method(models.StockMovement,"create",async row=>{state.movements.push(row);return row;});
  t.mock.method(models.LedgerEntry,"init",async()=>{});
  t.mock.method(models.LedgerEntry,"find",filter=>query(state.ledger.filter(row=>row.transactionId===filter.transactionId&&row.status===filter.status)));
  t.mock.method(models.LedgerEntry,"insertMany",async rows=>{for(const row of rows)state.ledger.push({...row,_id:`LEDGER-${state.ledger.length}`});return rows;});
  t.mock.method(models.LedgerEntry,"bulkWrite",async operations=>{for(const {updateOne:op} of operations){const row=state.ledger.find(item=>item._id===op.filter._id);Object.assign(row,op.update.$set);}return {};});
  let res=response();
  await handler("/purchase-invoices","post")({auth,body,query:{}},res);
  assert.equal(res.statusCode,201,JSON.stringify(res.payload));
  assert.equal(state.invoice.gstType,"CGST_SGST");assert.equal(state.invoice.cgstTotal,90);assert.equal(product.currentStock,10);
  res=response();
  await handler("/purchase-invoices/:id","put")({auth,params:{id:"INVOICE"},query:{financialYear},body:{...body,invoiceNo:"CORRECTED-NO",items:[{...body.items[0],qty:8,rate:120,warehouseId:"WAREHOUSE-B",warehouseName:"Second warehouse",hsnCode:"NEW-HSN",netUnit:"METRE",landedRateOverride:155.25}]}},res);
  assert.equal(res.statusCode,200,JSON.stringify(res.payload));
  assert.equal(state.invoice.invoiceNo,"CORRECTED-NO");assert.equal(state.invoice.cgstTotal,86.4);assert.equal(state.invoice.sgstTotal,86.4);
  assert.equal(state.invoice.items[0].warehouseId,"WAREHOUSE-B");assert.equal(state.invoice.items[0].hsnSnapshot,"NEW-HSN");assert.equal(state.invoice.items[0].landedCostSnapshot,155.25);
  assert.equal(product.currentStock,8);
  assert.ok(state.movements.some(row=>row.type==="PURCHASE_EDIT_REVERSAL"&&row.referenceId==="OLD-NO"&&row.warehouseId==="WAREHOUSE-A"));
  assert.ok(state.movements.some(row=>row.type==="PURCHASE"&&row.referenceId==="CORRECTED-NO"&&row.warehouseId==="WAREHOUSE-B"));
  const active=state.ledger.filter(row=>row.status==="POSTED");
  assert.ok(active.every(row=>row.transactionId==="CORRECTED-NO"));
  assert.ok(Math.abs(active.reduce((sum,row)=>sum+row.debit-row.credit,0))<0.01);
  res=response();await handler("/purchase-invoices/:id","get")({auth,params:{id:"INVOICE"},query:{financialYear}},res);
  assert.equal(res.payload.data.invoiceNo,"CORRECTED-NO");assert.equal(res.payload.data.items[0].unit,"METRE");
});
