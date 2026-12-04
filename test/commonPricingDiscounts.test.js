import test from "node:test";
import assert from "node:assert/strict";
import catalog from "../src/routes/catalog.js";
import productRoutes from "../src/routes/products.js";
import {CompanyProfile,CustomerGrade,PriceDiscountRule,Product,Hsn} from "../src/models/index.js";
import {commonPricingContext,commonProductPrice,applySavedCommonPrices} from "../src/services/commonPricingDiscounts.js";
import {calculateProtectedPrice,regularPriceReserves,PRICING_CALCULATION_METHOD} from "../src/services/protectedPriceSetup.js";
import {financialModels} from "../src/services/accountingService.js";

const query=value=>({select(){return this;},sort(){return this;},lean:async()=>value,then(resolve,reject){return Promise.resolve(value).then(resolve,reject);}});
const response=()=>({statusCode:200,status(code){this.statusCode=code;return this;},json(payload){this.payload=payload;return this;}});
const save=catalog.stack.find(layer=>layer.route?.path==="/old-dms-price-list/common-discounts"&&layer.route.methods.put).route.stack.at(-1).handle;
const reserves={cashPct:3,monthlyTargetPct:2,yearlyTargetPct:1,gradePct:15,otherPct:0,quantitySlabs:[{min:0,max:null,discountPct:3}]};
const grades=[{code:"LOW",discountPct:5},{code:"HIGH",discountPct:15}];
const auth={tenantKey:"COMMON_TEST",sub:"ADMIN",role:"SUPERADMIN"};
function fixture(t){
  const company={commonPricingDiscounts:{version:1,reserves}};
  const products=[{_id:"P1",name:"One",category:"C1",landedCost:100,salePrice:103,gstRate:18,priceListSettings:{enabled:true,salePrice:103,discountReserves:{cashPct:99}}},{_id:"P2",name:"Two",category:"C2",landedCost:200,salePrice:220,gstRate:5,priceListSettings:{enabled:true,mode:"MRP_TO_SALE",mrp:900,salePrice:220,discountReserves:{cashPct:1}}}];
  t.mock.method(CompanyProfile,"findOne",filter=>{assert.equal(filter.tenantKey,auth.tenantKey);return query(company);});
  t.mock.method(CustomerGrade,"find",filter=>{assert.equal(filter.tenantKey,auth.tenantKey);return query(grades);});
  t.mock.method(PriceDiscountRule,"find",()=>query([]));t.mock.method(Product,"find",()=>query(products));t.mock.method(Hsn,"find",()=>query([]));
  const models=financialModels(auth.tenantKey,"2026-27");t.mock.method(models.SalesInvoice,"aggregate",async()=>[]);t.mock.method(models.PurchaseInvoice,"aggregate",async()=>[]);
  let operations=[],writes=0;
  t.mock.method(CompanyProfile,"findOneAndUpdate",async(filter,update)=>{assert.equal(filter.tenantKey,auth.tenantKey);assert.equal(filter["commonPricingDiscounts.version"],1);company.commonPricingDiscounts=update.$set.commonPricingDiscounts;writes++;return company;});
  t.mock.method(Product,"bulkWrite",async ops=>{operations=ops;return {modifiedCount:ops.length};});
  return {company,products,body:{reserves:{...reserves,cashPct:5,gradePct:90},expectedVersion:1,financialYear:"2026-27"},operations:()=>operations,writes:()=>writes};
}

test("common percentages override product differences while retaining individual basic prices",()=>{
  const context={configured:true,version:2,reserves,highestGradeCode:"HIGH"};
  const first=commonProductPrice({_id:"P1",landedCost:100,gstRate:18,priceListSettings:{enabled:true,salePrice:103,discountReserves:{cashPct:50}}},context);
  const second=commonProductPrice({_id:"P2",landedCost:200,gstRate:18,priceListSettings:{enabled:true,salePrice:206,discountReserves:{cashPct:1}}},context);
  assert.deepEqual(first.priceListSettings.discountReserves,second.priceListSettings.discountReserves);
  assert.equal(first.salePrice,103);assert.equal(second.salePrice,206);
  assert.equal(first.priceListSettings.commonDiscountVersion,2);
});

test('old reverse setups retain Basic when adopting added percentages, then reload with the same MRP',()=>{
  const context={configured:true,version:2,reserves:regularPriceReserves(reserves),gradeDiscount:{percent:15},highestGradeCode:'HIGH'};
  const old={landedCost:3.78,gstRate:18,salePrice:4.03,mrp:6.26,priceListSettings:{enabled:true,mode:'MRP_TO_SALE',salePrice:4.03,mrp:6.26,commonDiscountVersion:2}};
  const migrated=commonProductPrice(old,context);
  assert.equal(migrated.salePrice,4.03);assert.equal(migrated.priceListSettings.mode,'SALE_TO_MRP');
  assert.equal(migrated.priceListSettings.calculationMethod,PRICING_CALCULATION_METHOD);
  assert.equal(migrated.mrp,calculateProtectedPrice({salePrice:4.03,landedCost:3.78,gstRate:18,reserves:context.reserves,gradePct:15}).mrp);
  assert.equal(commonProductPrice(migrated,context).mrp,migrated.mrp);
  const current={...old,priceListSettings:{...old.priceListSettings,calculationMethod:PRICING_CALCULATION_METHOD}};
  const reversed=commonProductPrice(current,context);
  assert.equal(reversed.mrp,6.26);assert.equal(reversed.priceListSettings.mode,'MRP_TO_SALE');
  const expected=6.26/1.18/1.15/1.01/1.02/1.03/1.03;
  assert.ok(Math.abs(reversed.commonPrice.basicExact-expected)<1e-10);
});

test("saving common discounts refreshes every category, keeps basics and forces the highest grade",async t=>{
  const f=fixture(t),res=response();await save({auth,body:f.body},res);
  assert.equal(res.statusCode,200);assert.equal(f.writes(),1);assert.equal(res.payload.data.updated,2);
  assert.equal(f.company.commonPricingDiscounts.version,2);assert.equal(f.company.commonPricingDiscounts.reserves.gradePct,undefined);
  assert.deepEqual(res.payload.data.gradeDiscount,{code:"HIGH",percent:15});
  assert.equal(f.operations().length,2);
  for(const [index,operation] of f.operations().entries()){
    const update=operation.updateOne.update.$set,source=f.products[index];
    assert.equal(operation.updateOne.filter.tenantKey,auth.tenantKey);
    assert.equal(update.salePrice,source.salePrice);
    assert.equal(update.priceListSettings.discountReserves.cashPct,5);
    assert.equal(update.priceListSettings.mode,"SALE_TO_MRP");
    assert.equal(update.mrp,calculateProtectedPrice({salePrice:source.salePrice,landedCost:source.landedCost,gstRate:source.gstRate,reserves:{...reserves,cashPct:5}}).mrp);
  }
});

test('estimated landed price follows Basic across save and reload and yields to the first actual product cost',async t=>{
  const f=fixture(t);
  const product={_id:'NO_PURCHASE',name:'Before purchase',landedCost:0,salePrice:4.14,averagePurchasePrice:999,gstRate:18,priceListSettings:{enabled:true,salePrice:4.14,landedCostSnapshot:800}};
  f.products.push(product);
  const res=response();await save({auth,body:f.body},res);
  assert.equal(res.statusCode,200);assert.equal(res.payload.data.needsPricing.length,0);
  const saved=f.operations().find(op=>op.updateOne.filter._id===product._id).updateOne.update.$set;
  assert.equal(saved.priceListSettings.landedCostSnapshot,4.14/1.03);
  assert.equal(saved.priceListSettings.landedCostSource,'BASIC_ESTIMATE');assert.equal(saved.landedCost,undefined);
  Object.assign(product,saved);
  const context=await commonPricingContext(auth.tenantKey);
  const loaded=commonProductPrice(product,context);
  assert.equal(loaded.commonPrice.landedCost,4.14/1.03);assert.equal(loaded.mrp,saved.mrp);
  const changed=commonProductPrice({...product,priceListSettings:{...product.priceListSettings,salePrice:5.15}},context);
  assert.equal(changed.commonPrice.landedCost,5.15/1.03);
  const purchased=commonProductPrice({...product,landedCost:3},context);
  assert.equal(purchased.commonPrice.landedCost,3);assert.equal(purchased.priceListSettings.landedCostSource,'PRODUCT');
  const tooCostly=commonProductPrice({...product,landedCost:5},context);
  assert.match(tooCostly.commonPricingError,/at least 5.15/);
});

test("unauthorised, stale and overlapping common settings cannot change prices",async t=>{
  const f=fixture(t);
  for(const [role,body,status] of [["USER",f.body,403],["SUPERADMIN",{...f.body,expectedVersion:0},409],["SUPERADMIN",{...f.body,reserves:{...reserves,quantitySlabs:[{min:0,max:10,discountPct:1},{min:10,max:null,discountPct:2}]}},400]]){
    const res=response();await save({auth:{...auth,role},body},res);assert.equal(res.statusCode,status);
  }
  assert.equal(f.writes(),0);assert.equal(f.operations().length,0);
});

test("missing Basic prices are flagged without blocking the company-wide policy",async t=>{
  const f=fixture(t);f.products.push({_id:"NO_COST",name:"Needs cost",landedCost:0,gstRate:18,mrp:900});
  const res=response();await save({auth,body:f.body},res);
  assert.equal(res.statusCode,200);assert.equal(res.payload.data.needsPricing.length,1);
  assert.equal(f.operations().at(-1).updateOne.update.$set.mrp,0);
  assert.match(f.operations().at(-1).updateOne.update.$set.priceListSettings.commonPricingError,/basic sale price/);
});

test("regular structure saves independently of product GST errors and cannot change customer grades or GST",async t=>{
  const f=fixture(t);f.products[0].gstRate=125;
  const res=response();await save({auth,body:{...f.body,reserves:{...f.body.reserves,gradePct:100,gstRate:0},salePrice:0}},res);
  assert.equal(res.statusCode,200);assert.equal(f.writes(),1);
  assert.equal(f.company.commonPricingDiscounts.reserves.cashPct,5);
  assert.equal(f.company.commonPricingDiscounts.reserves.gradePct,undefined);
  assert.equal(res.payload.data.gradeDiscount.percent,15);
  assert.equal(f.company.commonPricingDiscounts.reserves.gstRate,undefined);
  assert.equal(f.products[0].gstRate,125);
  assert.deepEqual(grades,[{code:"LOW",discountPct:5},{code:"HIGH",discountPct:15}]);
  assert.match(res.payload.data.needsPricing.find(row=>row.id==="P1").reason,/GST/);
  for(const op of f.operations())assert.equal(op.updateOne.update.$set.gstRate,undefined);
});

test("the saved policy stays authoritative if a compatibility price refresh fails",async t=>{
  const f=fixture(t);t.mock.method(Product,"bulkWrite",async()=>{throw new Error("cache interrupted");});
  const res=response();await save({auth,body:f.body},res);
  assert.equal(res.statusCode,200);assert.ok(res.payload.data.cacheWarning);
  const effective=await applySavedCommonPrices(f.products,auth.tenantKey);
  assert.equal(effective[0].priceListSettings.discountReserves.cashPct,5);
  assert.equal(effective[1].priceListSettings.discountReserves.cashPct,5);
  assert.equal(effective[0].salePrice,103);assert.equal(effective[1].salePrice,220);
});

test("initial common defaults come from one company setup rather than the selected product",async t=>{
  const f=fixture(t);delete f.company.commonPricingDiscounts;
  t.mock.method(Product,"findOne",filter=>{assert.equal(filter.tenantKey,auth.tenantKey);assert.equal(filter["priceListSettings.enabled"],true);return query({priceListSettings:{discountReserves:reserves}});});
  const context=await commonPricingContext(auth.tenantKey);
  assert.equal(context.configured,false);assert.equal(context.version,0);
  assert.deepEqual(context.reserves,regularPriceReserves(reserves));
  assert.deepEqual(context.gradeDiscount,{code:"HIGH",percent:15});
});

test("unsaved Other is zero, historical automatic allowances cannot fill it, and written values survive reload",async t=>{
  const f=fixture(t);delete f.company.commonPricingDiscounts;
  t.mock.method(PriceDiscountRule,'find',()=>query([{code:'TRADE',mode:'FIXED',defaultPct:8.74}]));
  t.mock.method(Product,'findOne',()=>query({priceListSettings:{discountReserves:{...reserves,otherPct:8.74}}}));
  const initial=await commonPricingContext(auth.tenantKey);
  assert.equal(initial.reserves.otherPct,0);assert.equal(initial.gradeDiscount.percent,15);
  f.company.commonPricingDiscounts={version:1,reserves:{...regularPriceReserves(reserves),otherPct:4}};
  const written=await commonPricingContext(auth.tenantKey);
  assert.equal(written.reserves.otherPct,4);assert.equal(written.gradeDiscount.percent,15);
  const res=response();await save({auth,body:{...f.body,reserves:{...f.body.reserves,otherPct:0}}},res);
  assert.equal(res.statusCode,200);assert.equal(res.payload.data.reserves.otherPct,0);
  const reloaded=await commonPricingContext(auth.tenantKey);
  assert.equal(reloaded.reserves.otherPct,0);assert.equal(reloaded.gradeDiscount.percent,15);
});

test("first company-wide save creates version one without a separate settings collection",async t=>{
  const f=fixture(t);delete f.company.commonPricingDiscounts;
  t.mock.method(CompanyProfile,"findOneAndUpdate",async(filter,update)=>{
    assert.equal(filter.tenantKey,auth.tenantKey);assert.ok(Array.isArray(filter.$or));
    assert.equal(update.$set.commonPricingDiscounts.version,1);
    f.company.commonPricingDiscounts=update.$set.commonPricingDiscounts;return f.company;
  });
  const res=response();await save({auth,body:{...f.body,expectedVersion:0}},res);
  assert.equal(res.statusCode,200);assert.equal(res.payload.data.version,1);
  assert.equal(f.operations().length,2);
});

test("save and reload retain a separate highest grade and never invent an Other allowance",async t=>{
  const f=fixture(t),res=response();await save({auth,body:f.body},res);
  assert.equal(res.statusCode,200);
  for(const op of f.operations()){
    Object.assign(f.products.find(row=>row._id===op.updateOne.filter._id),op.updateOne.update.$set);
  }
  const context=await commonPricingContext(auth.tenantKey);
  assert.equal(context.reserves.gradePct,undefined);assert.equal(context.reserves.otherPct,0);
  assert.equal(context.gradeDiscount.percent,15);
  const reloaded=await applySavedCommonPrices(f.products,auth.tenantKey);
  for(const product of reloaded){
    assert.equal(product.priceListSettings.gradeDiscountPct,15);
    assert.equal(product.priceListSettings.discountReserves.gradePct,undefined);
    assert.equal(product.priceListSettings.discountReserves.otherPct,0);
    const original=f.products.find(row=>row._id===product._id);
    assert.equal(product.salePrice,original.salePrice);assert.equal(product.mrp,original.mrp);
    const reverse=calculateProtectedPrice({mode:'MRP_TO_SALE',mrp:product.mrp,landedCost:product.landedCost,gstRate:product.gstRate,reserves:product.priceListSettings.discountReserves,gradePct:product.priceListSettings.gradeDiscountPct});
    assert.equal(reverse.salePrice,product.salePrice);
  }
});

test("staff product reads still enforce the product's private minimum margin",async t=>{
  const f=fixture(t);
  t.mock.method(Product,"findOne",()=>query({...f.products[0],minimumProfitPct:5}));
  const get=productRoutes.stack.find(layer=>layer.route?.path==="/:id"&&layer.route.methods.get).route.stack.at(-1).handle;
  const res=response();await get({auth:{...auth,role:"USER"},params:{id:"P1"},query:{}},res);
  assert.equal(res.statusCode,200);assert.equal(res.payload.data.minimumProfitPct,undefined);
  assert.equal(res.payload.data.mrp,0);assert.match(res.payload.data.commonPricingError,/105.00/);
});
