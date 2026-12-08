import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {calculateSalesInvoice, calculatePurchaseInvoice} from "../src/routes/transactions.js";
import {CompanyProfile, Product, CustomerLink, GenericRecord, PriceDiscountRule, Hsn,CustomerGrade,Target} from "../src/models/index.js";
import mongoose from 'mongoose';
import {CompanyTargetPlan} from '../src/models/companyTargetPlan.js';
import {calculateProtectedPrice,PRICING_CALCULATION_METHOD} from "../src/services/protectedPriceSetup.js";
import {productInvoiceBasicRate} from '../../frontend/src/lib/invoiceGradePricing.js';
import {financialModels} from "../src/services/accountingService.js";
import * as serverMath from "../src/services/invoiceMath.js";
import * as clientMath from "../../frontend/src/lib/invoiceMath.js";
import {computeInvoiceAdjustments, restoreInvoiceAdjustments, calculateOldDmsLanded} from "../../frontend/src/lib/invoiceAdjustments.js";
import {buildHsnRows} from "../src/services/masterInvoicePdfService.js";
import {buildHsnReport, buildGstr1} from "../src/services/gstReportsService.js";

const {roundMoney, calculateInvoiceLine, buildInvoiceTaxSummary, savedInvoiceBasicRate} = serverMath;
const query = value => ({select(){return this;}, sort(){return this;}, limit(){return this;}, lean:async()=>value,
  then(resolve, reject){return Promise.resolve(value).then(resolve, reject);}});

function fixture(t, hsnRows = []) {
  const tenantKey = "INVOICE_CALCULATION_TEST", financialYear = "2026-27";
  const auth = {tenantKey, role:"SUPERADMIN", sub:"admin"};
  const product = {_id:"PRODUCT", name:"Product", hsnCode:"4411", gstRate:18, currentStock:1000000, openingStock:1000000, warehouseId:"WAREHOUSE", mrp:118, salePrice:100};
  const party = {globalCustomerId:"PARTY", systemKey:"CASH", localName:"CASH", paymentType:"CASH", status:"ACTIVE", addresses:[{type:"BILLING", state:"Assam"}]};
  t.mock.method(Hsn,"find",()=>query(hsnRows));
  t.mock.method(Product, "find", ()=>query([product]));
  t.mock.method(CompanyProfile, "findOne", ()=>query({gstin:"18ABCDE1234F1Z5", state:"Assam", city:"Guwahati"}));
  t.mock.method(CustomerLink, "findOne", ()=>query(party));
  t.mock.method(GenericRecord, "findOne", ()=>query({_id:"WAREHOUSE", title:"Main"}));
  t.mock.method(GenericRecord, "find", ()=>query([{_id:"WAREHOUSE", title:"Main"}]));
  t.mock.method(PriceDiscountRule, "find", ()=>query([]));
  t.mock.method(Target, "findOne", ()=>query(null));
  t.mock.method(CompanyTargetPlan,'findOne',()=>query(null));
  const models = financialModels(tenantKey, financialYear);
  const aggregate = () => Object.assign(Promise.resolve([]), {allowDiskUse(){return this;}});
  t.mock.method(models.SalesInvoice, "aggregate", aggregate);
  t.mock.method(models.PurchaseInvoice, "aggregate", aggregate);
  t.mock.method(models.Challan, "aggregate", aggregate);
  const base = {financialYear, date:"2026-11-27", customerGlobalId:"PARTY", supplierGlobalId:"PARTY", warehouseId:"WAREHOUSE", purchaseType:"GST"};
  return {auth, base, models, product,party};
}

test("browser and server deploy identical invoice math", async()=>{
  const server = await readFile(new URL("../src/services/invoiceMath.js", import.meta.url), "utf8");
  const client = await readFile(new URL("../../frontend/src/lib/invoiceMath.js", import.meta.url), "utf8");
  assert.equal(server.replaceAll("\r\n", "\n"), client.replaceAll("\r\n", "\n"));
});

test("sales, purchases, preview and PDF agree for precise prices, quantities, discounts and charges", async t=>{
  const {auth, base, models} = fixture(t);
  const cases = [
    [{qty:300, rate:100/3, gstRate:18}],
    [{qty:1000, rate:1.11, discountPct:5, gstRate:18}],
    [{qty:3, rate:100/3, gstRate:5}],
    [{qty:123.45, rate:12.3456789, discountPct:7.5, gstRate:12}],
    [{qty:100, rate:0, gstRate:18}],
    [{qty:3, rate:1.005, gstRate:18}],
    [{qty:1, rate:100.01, gstRate:5}, {qty:1, rate:100.01, gstRate:12}, {qty:1, rate:100.01, gstRate:18}],
  ];
  for (const entries of cases) {
    for (const adjustments of [[], [{type:"Discount", method:"Percentage", value:10}, {type:"Charges", method:"Amount", value:2.37}]]) {
      const items = entries.map(row=>({productId:"PRODUCT", ...row}));
      const previewRows = items.map(row=>({...row, hsnCode:"4411", ...clientMath.calculateInvoiceLine(row)}));
      const adjustment = computeInvoiceAdjustments(roundMoney(previewRows.reduce((sum,row)=>sum+row.taxable,0)), adjustments);
      const preview = clientMath.buildInvoiceTaxSummary(previewRows, adjustment.discountTotal, adjustment.chargesTotal, "CGST_SGST");
      const body = {...base, billDiscount:adjustment.discountTotal, otherCharges:adjustment.chargesTotal, adjustments:adjustment.applied,
        expectedSubtotal:preview.subtotal, expectedTaxableTotal:preview.taxableTotal, expectedTaxTotal:preview.taxTotal, expectedGrandTotal:preview.grand};
      const salesRows = items.map(row=>({...row, hsnCode:"4411", ...clientMath.calculateInvoiceLine({...row, discountPct:0})}));
      const salesPreview = clientMath.buildInvoiceTaxSummary(salesRows, 0, adjustment.chargesTotal, "CGST_SGST");
      const sales = await calculateSalesInvoice({auth, body:{...body,
        expectedSubtotal:salesPreview.subtotal,expectedTaxableTotal:salesPreview.taxableTotal,expectedTaxTotal:salesPreview.taxTotal,expectedGrandTotal:salesPreview.grand,
        items:items.map(row=>({...row, basicRate:row.rate}))}});
      const purchase = await calculatePurchaseInvoice({auth, body:{...body, items}});
      for (const [result, expected] of [[sales, salesPreview], [purchase, preview]]) {
        assert.equal(result.taxableTotal, expected.taxableTotal);
        assert.equal(result.taxTotal, expected.taxTotal);
        assert.equal(result.grandTotal, expected.grand);
        assert.equal(result.roundOff, expected.roundOff);
        assert.equal(roundMoney(result.items.reduce((sum,row)=>sum+row.cgst+row.sgst+row.igst,0)), result.taxTotal);
        assert.equal(roundMoney(result.items.reduce((sum,row)=>sum+row.cgst,0)), expected.cgstTotal);
        const print = buildHsnRows({...result, billDiscount:result === sales ? 0 : body.billDiscount, otherCharges:body.otherCharges});
        assert.deepEqual(print.rows, expected.rows);
      }
      const persisted = new models.SalesInvoice({...sales, adjustments:sales.adjustments}).toObject();
      assert.deepEqual(persisted.items.map(savedInvoiceBasicRate), sales.items.map(row=>row.basicRate));
      assert.deepEqual(restoreInvoiceAdjustments(persisted).map(row=>[row.method,row.value]), adjustments.filter(row=>row.type==="Charges").map(row=>[row.method,row.value]));
      const loaded = persisted.items.map(item=>({...item, rate:savedInvoiceBasicRate(item), gstRate:item.gstRateSnapshot}));
      assert.deepEqual(loaded.map(calculateInvoiceLine).map(row=>row.taxable), sales.items.map(row=>row.taxable));
    }
  }
});

test("discount allocation preserves every paise across HSNs, and both tax components add up", ()=>{
  const rows = [5,12,18].map((gstRate,index)=>({productId:String(index),hsnCode:String(index),gstRate,taxable:0.01}));
  const summary = buildInvoiceTaxSummary(rows,0.02,0,"CGST_SGST");
  assert.equal(summary.taxableTotal,0.01);
  assert.equal(summary.rows.reduce((sum,row)=>sum+row.taxable,0),0.01);
  const odd = buildInvoiceTaxSummary([{productId:"P",taxable:0.1,gstRate:5}],0,0,"CGST_SGST");
  assert.equal(odd.taxTotal,0.01);
  assert.equal(odd.cgstTotal+odd.sgstTotal,odd.taxTotal);
});

test("full discounts cannot create negative product costs and landed preview matches saved values", async t=>{
  const {auth, base} = fixture(t);
  const rows = Array.from({length:4},()=>({productId:"PRODUCT",qty:1,rate:0.01,taxable:0.01,gstRate:18}));
  for (const [billDiscount,otherCharges] of [[0.02,0],[0.04,0],[0.02,0.03]]) {
    const body = {...base,items:rows,billDiscount,otherCharges,transportationCost:0.05};
    const purchase = await calculatePurchaseInvoice({auth,body});
    const landed = calculateOldDmsLanded(rows,body,purchase.taxableTotal,{discountTotal:billDiscount,chargesTotal:otherCharges});
    assert.ok(purchase.items.every(row=>row.netTaxable>=0&&row.billDiscountShare>=0));
    assert.equal(roundMoney(purchase.items.reduce((sum,row)=>sum+row.netTaxable,0)),purchase.taxableTotal);
    assert.deepEqual(landed.itemRates.map(row=>row.landedRate),purchase.items.map(row=>row.landedCostSnapshot));
  }
});

test("sales refuses changed screen totals and invalid rates before posting", async t=>{
  const {auth,base}=fixture(t);
  const body={...base,items:[{productId:"PRODUCT",qty:300,basicRate:100/3,gstRate:18}]};
  await assert.rejects(calculateSalesInvoice({auth,body:{...body,expectedGrandTotal:11799}}),/Sales Invoice calculation mismatch/);
  for(const value of [-1,NaN,Infinity]) await assert.rejects(calculateSalesInvoice({auth,body:{...body,items:[{...body.items[0],basicRate:value}]}}),/Invalid quantity\/rate/);
});

test("editing a legacy sales line retains its extended basic amount and zero GST", ()=>{
  const item={qty:2,taxable:1938.51,effectiveRate:969.255,discountPct:0,gstRateSnapshot:0};
  assert.equal(calculateInvoiceLine({qty:item.qty,rate:savedInvoiceBasicRate(item),gstRate:item.gstRateSnapshot}).taxable,1938.51);
  assert.equal(savedInvoiceBasicRate({...item,basicRate:0}),0);
});

test("GST rate and HSN reports reconcile to the invoice for tiny amounts and mixed HSNs", async t=>{
  t.mock.method(GenericRecord,"find",()=>query([]));
  const items = [
    {productId:"P1",hsnSnapshot:"A",gstRateSnapshot:18,taxable:0.03,qty:1,unit:"PCS"},
    {productId:"P2",hsnSnapshot:"B",gstRateSnapshot:18,taxable:0.03,qty:1,unit:"PCS"},
    {productId:"P3",hsnSnapshot:"A",gstRateSnapshot:18,taxable:0.03,qty:1,unit:"BOX"},
  ];
  for (const billDiscount of [0,0.02,0.08]) {
    const summary=buildInvoiceTaxSummary(items,billDiscount,0.03,"CGST_SGST");
    const invoice={items,date:"2026-11-27",gstType:"CGST_SGST",billDiscount,otherCharges:0.03,
      taxableTotal:summary.taxableTotal,taxTotal:summary.taxTotal,grandTotal:summary.grand,roundOff:summary.roundOff};
    const args={reportContext:{sales:[invoice],purchases:[],company:{},linkMap:new Map()}};
    const hsn=await buildHsnReport(args);
    assert.equal(hsn.totals.all.taxableAmount,summary.taxableTotal);
    assert.equal(hsn.totals.all.cgstAmt,summary.cgstTotal);
    assert.equal(hsn.totals.all.sgstAmt,summary.sgstTotal);
    const gstr=await buildGstr1(args);
    assert.equal(gstr.sections.B2CS[0].taxableValue,summary.taxableTotal);
    assert.equal(gstr.sections.B2CS[0].cgst,summary.cgstTotal);
    assert.equal(gstr.sections.B2CS[0].sgst,summary.sgstTotal);
  }
});


test("sales and purchases use the scheduled HSN rate for their invoice date even with a stale browser rate",async t=>{
  const registry=[{code:"4411",gstRate:18,rateHistory:[{effectiveFrom:"2026-12-01",gstRate:5}]}];
  const {auth,base,models}=fixture(t,registry);
  for(const [date,rate,tax] of [["2026-11-30",18,180],["2026-12-01",5,50],["2026-12-15",5,50]]){
    const body={...base,date,items:[{productId:"PRODUCT",qty:10,rate:100,basicRate:100,gstRate:18}]};
    const sales=await calculateSalesInvoice({auth,body});
    const purchase=await calculatePurchaseInvoice({auth,body});
    assert.equal(sales.items[0].gstRateSnapshot,rate);assert.equal(purchase.items[0].gstRateSnapshot,rate);
    assert.equal(sales.taxTotal,tax);assert.equal(purchase.taxTotal,tax);
    const saved=new models.SalesInvoice(sales).toObject();
    assert.equal(saved.items[0].gstRateSnapshot,rate);
  }
  assert.equal(registry[0].gstRate,18);
});


test("protected product pricing enforces the minimum entered rate without discount deductions",async t=>{
  const {auth,base,product}=fixture(t);
  product.landedCost=100;product.minimumProfitPct=3;product.priceListSettings={pricingStyle:"DISCOUNT_RESERVE_V3",landedCostSnapshot:100};
  const body={...base,items:[{productId:"PRODUCT",qty:1,basicRate:105,gstRate:18}]};
  await assert.rejects(calculateSalesInvoice({auth,body:{...body,items:[{...body.items[0],basicRate:102}]}}),/at least 103.00/);
  assert.equal((await calculateSalesInvoice({auth,body:{...body,items:[{...body.items[0],discountPct:3}]}})).taxableTotal,105);
  const allowed=await calculateSalesInvoice({auth,body:{...body,billDiscount:2}});
  assert.equal(allowed.taxableTotal,105);
});

test("new sales defaults use the common company policy even when a product's cached MRP is stale",async t=>{
  const {auth,base,product}=fixture(t);
  const reserves={cashPct:3,gradePct:15,monthlyTargetPct:2,yearlyTargetPct:1,quantitySlabs:[{min:0,max:null,discountPct:3}]};
  product.landedCost=100;product.salePrice=103;product.mrp=1;
  t.mock.method(CustomerGrade,"find",()=>query([{code:"HIGH",discountPct:15}]));
  t.mock.method(CompanyProfile,"findOne",()=>query({gstin:"18ABCDE1234F1Z5",state:"Assam",city:"Guwahati",commonPricingDiscounts:{version:1,reserves}}));
  const invoice=await calculateSalesInvoice({auth,body:{...base,items:[{productId:"PRODUCT",qty:1,gstRate:18}]}});
  const expected=calculateProtectedPrice({salePrice:103,landedCost:100,gstRate:18,reserves});
  assert.equal(invoice.items[0].mrpSnapshot,expected.mrp);
  assert.ok(invoice.items[0].basicRate>=103);
  assert.equal(product.mrp,1);
});

test('invoice defaults apply the assigned grade once before GST',async t=>{
  const {auth,base,product,party}=fixture(t);
  party.gradeCode='HIGH';
  t.mock.method(CustomerGrade,'findOne',()=>query({code:'HIGH',discountPct:15}));
  product.mrp=135.70;product.salePrice=100;product.landedCost=90;
  product.priceListSettings={enabled:true,pricingStyle:'DISCOUNT_RESERVE_V3',calculationMethod:PRICING_CALCULATION_METHOD,salePrice:100,landedCostSnapshot:90};
  const invoice=await calculateSalesInvoice({auth,body:{...base,items:[{productId:'PRODUCT',qty:1,gstRate:18}]}});
  assert.equal(invoice.items[0].basicRate,100);
  assert.equal(invoice.items[0].gradeDiscountPct,15);
  assert.equal(invoice.taxableTotal,100);assert.equal(invoice.taxTotal,18);
  assert.equal(invoice.items[0].basicRate,productInvoiceBasicRate(product,15));
});

test('sales invoices ignore additional discount payloads and apply only the assigned grade',async t=>{
  const {auth,base,party}=fixture(t);
  party.gradeCode='HIGH';party.gradeDiscountPct=50;
  t.mock.method(CustomerGrade,'findOne',()=>query({code:'HIGH',discountPct:15}));
  for(const [model,method] of [[PriceDiscountRule,'find'],[Target,'findOne']]){
    t.mock.method(model,method,()=>{throw new Error('Invoice discount lookup must not run');});
  }
  const body={...base,items:[{productId:'PRODUCT',qty:10,basicRate:100,gstRate:18,discountPct:50,gradeDiscountPct:50}],
    billDiscount:500,selectedDiscountCodes:['QTY','TARGET'],cashDiscountCodes:['CASH'],targetAchievements:{TARGET:{threshold:1,achieved:1000}},
    adjustments:[{type:'Discount',method:'Amount',value:500},{type:'Charges',method:'Amount',value:20}],otherCharges:20};
  for(const invoiceType of ['INVOICE','PERFORMA']){
    const invoice=await calculateSalesInvoice({auth,body:{...body,invoiceType}});
    assert.equal(invoice.lineSubtotal,1000);assert.equal(invoice.taxableTotal,1020);assert.equal(invoice.taxTotal,183.6);
    assert.equal(invoice.grandTotal,1204);assert.equal(invoice.billDiscount,0);assert.equal(invoice.variableDiscountTotal,0);
    assert.equal(invoice.items[0].discountPct,0);assert.equal(invoice.items[0].gradeDiscountPct,15);
    assert.deepEqual(invoice.appliedVariableDiscounts,[]);assert.deepEqual(invoice.appliedPromotionRewards,[]);
    assert.deepEqual(invoice.adjustments.map(row=>row.type),['Charges']);
    const edited=await calculateSalesInvoice({auth,body:{...body,invoiceType},existingInvoice:{...invoice,billDiscount:500,appliedVariableDiscounts:[{code:'OLD',basis:'QUANTITY',amount:500}]}});
    assert.equal(edited.taxableTotal,1020);assert.equal(edited.billDiscount,0);
  }
});

test('removed invoice payment verification cannot finalize old discount drafts',async t=>{
  const {auth,base}=fixture(t);
  await assert.rejects(calculateSalesInvoice({auth,body:{...base,cashDiscountVerificationId:'507f1f77bcf86cd799439011'}}),error=>error.statusCode===410);
});

test('order-linked invoices use entered rates with no additional discounts',async t=>{
  const {auth,base,models}=fixture(t);
  t.mock.method(models.SalesOrder,'findOne',()=>query({warehouseId:'WAREHOUSE',items:[],appliedVariableDiscounts:[{code:'QTY',basis:'QUANTITY',amount:50}]}));
  const body={...base,sourceOrderId:'ORDER',selectedDiscountCodes:['QTY'],billDiscount:100,items:[{productId:'PRODUCT',qty:10,basicRate:100,discountPct:10,gstRate:18}]};
  const invoice=await calculateSalesInvoice({auth,body});
  assert.equal(invoice.variableDiscountTotal,0);assert.equal(invoice.taxableTotal,1000);assert.equal(invoice.grandTotal,1180);
});

test('default invoice basic avoids rounding through GST and uses the dated GST rate',async t=>{
  const {auth,base,product}=fixture(t,[{code:'4411',gstRate:18,rateHistory:[{effectiveFrom:'2026-12-01',gstRate:5}]}]);
  product.mrp=1.1;product.gstRate=18;
  const invoice=await calculateSalesInvoice({auth,body:{...base,date:'2026-12-01',items:[{productId:'PRODUCT',qty:1000}]}});
  assert.equal(invoice.items[0].basicRate,1.05);assert.equal(invoice.items[0].gstRateSnapshot,5);
  assert.equal(invoice.taxableTotal,1050);assert.equal(invoice.taxTotal,52.5);
});

test('explicit initial rates and saved invoice/order grade snapshots are never discounted again',async t=>{
  const {auth,base,product,party,models}=fixture(t);
  party.gradeCode='HIGH';party.gradeDiscountPct=99;
  t.mock.method(CustomerGrade,'findOne',filter=>{assert.equal(filter.status,'ACTIVE');assert.equal(filter.code,'HIGH');return query({discountPct:15});});
  product.mrp=135.70;product.priceListSettings={calculationMethod:PRICING_CALCULATION_METHOD};
  const body={...base,items:[{productId:'PRODUCT',qty:2,basicRate:100,gradeDiscountPct:99,gstRate:18}]};
  const invoice=await calculateSalesInvoice({auth,body});
  assert.equal(invoice.taxableTotal,200);assert.equal(invoice.items[0].gradeDiscountPct,15);
  t.mock.method(CustomerGrade,'findOne',()=>{throw new Error('Historical grades must not be recalculated');});
  const edited=await calculateSalesInvoice({auth,body,existingInvoice:{...invoice,items:[{...invoice.items[0],gradeDiscountPct:10}]}});
  assert.equal(edited.taxableTotal,200);assert.equal(edited.items[0].gradeDiscountPct,10);
  t.mock.method(CustomerGrade,'findOne',()=>query({discountPct:30}));
  t.mock.method(models.SalesOrder,'findOne',()=>query({warehouseId:'WAREHOUSE',items:[{productId:'PRODUCT',rate:100,gradeDiscountPct:15}]}));
  const ordered=await calculateSalesInvoice({auth,body:{...body,sourceOrderId:'ORDER'}});
  assert.equal(ordered.taxableTotal,200);assert.equal(ordered.items[0].gradeDiscountPct,15);
});

test('missing or inactive assigned grades do not use cached customer or browser discounts',async t=>{
  const {auth,base,party}=fixture(t);
  party.gradeCode='MISSING';party.gradeDiscountPct=50;
  t.mock.method(CustomerGrade,'findOne',()=>query(null));
  const invoice=await calculateSalesInvoice({auth,body:{...base,items:[{productId:'PRODUCT',qty:1,gradeDiscountPct:90}]}});
  assert.equal(invoice.items[0].basicRate,100);assert.equal(invoice.items[0].gradeDiscountPct,0);
});

test('Charges tick choices survive saving and editing without changing invoice arithmetic',async t=>{
  const {auth,base,models}=fixture(t);
  const body={...base,items:[{productId:'PRODUCT',qty:2,basicRate:100,gstRate:18}],chargeOptions:{cd:true,quantityDiscount:false,monthlyDiscount:true,other:true}};
  const invoice=await calculateSalesInvoice({auth,body});
  const saved=new models.SalesInvoice(invoice).toObject();
  assert.deepEqual(saved.chargeOptions,body.chargeOptions);
  assert.equal(invoice.taxableTotal,200);assert.equal(invoice.grandTotal,236);assert.equal(invoice.billDiscount,0);
  const edited=await calculateSalesInvoice({auth,body:{...body,chargeOptions:undefined},existingInvoice:saved});
  assert.deepEqual(edited.chargeOptions,body.chargeOptions);assert.equal(edited.grandTotal,236);
  const cleared=await calculateSalesInvoice({auth,body:{...body,chargeOptions:{}},existingInvoice:saved});
  assert.deepEqual(cleared.chargeOptions,{cd:false,quantityDiscount:false,monthlyDiscount:false,other:false});
});
