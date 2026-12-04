import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {calculateProtectedPrice,calculatePricingPreview,defaultPriceReserves,normalizePriceReserves,regularPriceReserves,minimumBasicSalePrice,reserveCoverageGaps,protectedGradeBasic,PROTECTED_PRICING_STYLE,highestActiveGrade} from "../src/services/protectedPriceSetup.js";
import {recalculateAllProductsForGrades} from "../src/services/oldDmsPricingService.js";
import catalog from "../src/routes/catalog.js";
import {Product,CustomerGrade,PriceDiscountRule,Hsn,CompanyProfile} from "../src/models/index.js";
import {financialModels} from "../src/services/accountingService.js";
const reserves={cashPct:3,monthlyTargetPct:2,yearlyTargetPct:1,gradePct:15,otherPct:0,quantitySlabs:[{min:10,max:99,discountPct:2},{min:100,max:null,discountPct:5}]};
const query=value=>({select(){return this;},sort(){return this;},skip(){return this;},limit(){return this;},lean:async()=>value,then(resolve,reject){return Promise.resolve(value).then(resolve,reject);}});
const response=()=>({statusCode:200,status(code){this.statusCode=code;return this;},json(payload){this.payload=payload;return this;}});
const handler=catalog.stack.find(layer=>layer.route?.path==="/old-dms-price-list/products/:id/pricing-setup").route.stack.at(-1).handle;
test.beforeEach(t=>{t.mock.method(CompanyProfile,"findOne",()=>query(null));});

test("MRP reverses sequential discounts and GST while protecting a 3% return on landed cost",()=>{
  const result=calculateProtectedPrice({salePrice:103,landedCost:100,gstRate:18,reserves,gradeFloor:15});
  const actual=result.mrp/1.18/1.15/1.03/1.05/1.02/1.01;
  assert.ok(actual>=103-1e-8);
  assert.equal(result.salePrice,103);assert.equal(result.minimumSalePrice,103);
  assert.ok(result.profitPct>=3);
  assert.ok(result.quantityScenarios.every(row=>row.netBasic>=103));
  assert.ok(protectedGradeBasic(result,5)>protectedGradeBasic(result,15));
  const traceTotal=result.discountSteps.reduce((sum,step)=>sum+Math.round(step.amount*100),0);
  assert.equal(Math.round(result.mrpExGst*100)-traceTotal,Math.round(result.finalBasic*100));
});

test("invalid prices, insufficient grade protection and overlapping slabs are rejected",()=>{
  const base={salePrice:103,landedCost:100,gstRate:18,reserves};
  assert.throws(()=>calculateProtectedPrice({...base,salePrice:102.99}),/at least 103/);
  assert.throws(()=>calculateProtectedPrice({...base,landedCost:-1}),/valid landed cost/);
  assert.throws(()=>calculateProtectedPrice({...base,gradeFloor:20}),/highest customer grade/);
  assert.throws(()=>calculateProtectedPrice({...base,reserves:{...reserves,cashPct:100}}),/below 100/);
  assert.throws(()=>normalizePriceReserves({...reserves,quantitySlabs:[{min:0,max:100,discountPct:2},{min:100,max:200,discountPct:3}]}),/overlap/);
  assert.equal(minimumBasicSalePrice(100.01),103.02);
});

test("entering basic estimates missing product cost and allows the calculation to be saved",()=>{
  const config={salePrice:4.14,landedCost:0,gstRate:18,gradePct:15,reserves:{cashPct:3,quantitySlabs:[{min:0,max:null,discountPct:3}],monthlyTargetPct:3,yearlyTargetPct:2,otherPct:0}};
  const preview=calculatePricingPreview(config);
  const expected=4.14*1.03*1.03*1.03*1.02*1.15*1.18;
  assert.equal(preview.salePrice,4.14);assert.equal(preview.mrp,Math.round(expected*100)/100);
  assert.deepEqual(preview.buildSteps.map(step=>step.code),['CASH','QUANTITY','MONTHLY','YEARLY','GRADE']);
  assert.equal(preview.gradeDiscountPct,15);assert.equal(preview.reserves.otherPct,0);
  assert.ok(preview.gstAmountExact>0);assert.equal(preview.profitPct,3);
  assert.equal(preview.costKnown,false);assert.equal(preview.canSave,true);
  assert.equal(preview.validationError,'');assert.equal(preview.landedCostSource,'BASIC_ESTIMATE');
  assert.equal(preview.landedCost,4.14/1.03);
  assert.ok(calculatePricingPreview({...config,salePrice:4.50}).mrp>preview.mrp);
  const reverse=calculatePricingPreview({...config,mode:'MRP_TO_SALE',mrp:preview.mrp});
  assert.equal(reverse.salePrice,4.14);
  assert.equal(reverse.landedCost,reverse.salePrice/1.03);assert.equal(reverse.canSave,true);
  assert.deepEqual(calculateProtectedPrice(config),preview);
  assert.throws(()=>calculateProtectedPrice({...config,salePrice:0}),/basic sale price/);
});

test('missing and blank product landed price estimate cost without rounding it into a false minimum',()=>{
  for(const landedCost of [undefined,null,'',0]){
    const price=calculateProtectedPrice({salePrice:4.14,landedCost,gstRate:18,gradePct:15});
    assert.equal(price.landedCost,4.14/1.03);assert.equal(price.landedCostEstimated,true);
    assert.equal(price.productLandedPrice,0);assert.equal(price.minimumSalePrice,4.14);
    assert.equal(price.mrp,5.62);assert.equal(price.canSave,true);
  }
  const productCost=calculateProtectedPrice({salePrice:103,landedCost:100,gstRate:18});
  assert.equal(productCost.landedCost,100);assert.equal(productCost.landedCostSource,'PRODUCT');
  assert.equal(productCost.landedCostEstimated,false);
});

test("below-minimum input still shows its actual MRP preview without replacing the entered basic",()=>{
  const config={salePrice:102,landedCost:100,gstRate:18,reserves:{otherPct:0},gradePct:15};
  const preview=calculatePricingPreview(config);
  assert.equal(preview.salePrice,102);assert.equal(preview.mrp,138.41);
  assert.equal(preview.canSave,false);assert.match(preview.validationError,/at least 103/);
  assert.throws(()=>calculateProtectedPrice(config),/at least 103/);
  const valid=calculatePricingPreview({...config,salePrice:103});
  assert.equal(valid.canSave,true);
  assert.deepEqual(valid,calculateProtectedPrice({...config,salePrice:103}));
});

test("pricing defaults include cash, quantity, monthly and yearly target rules and flag insufficient coverage",()=>{
  const rules=[{basis:"CASH",slabs:[{discountPct:2},{discountPct:3}]},{basis:"QUANTITY",slabMetric:"QUANTITY",slabs:[{min:10,max:99,discountPct:2},{min:100,max:null,discountPct:5}]},{basis:"TARGET",slabs:[{discountPct:2}]},{basis:"YEARLY_TARGET",slabs:[{discountPct:1}]}];
  const defaults=defaultPriceReserves(rules,[{discountPct:15}]);
  assert.deepEqual(defaults,reserves);
  assert.deepEqual(reserveCoverageGaps(defaults,rules,[{discountPct:15}]),[]);
  assert.match(reserveCoverageGaps({...defaults,cashPct:1},rules,[{discountPct:15}]).join(" "),/Cash.*3%/);
});

test('simultaneous target rules compound added percentages, while cash alternatives use their highest rate',()=>{
  const defaults=defaultPriceReserves([{basis:'YEARLY_TARGET',defaultPct:1},{basis:'YEARLY_TARGET',defaultPct:1},{basis:'CASH',defaultPct:2},{basis:'CASH',defaultPct:3}],[]);
  assert.equal(defaults.yearlyTargetPct,2.01);assert.equal(defaults.cashPct,3);
});

test("Other allowance defaults to zero even when unrelated pricing discount masters exist",()=>{
  const rules=[{code:'TRADE',mode:'FIXED',defaultPct:8.74},{code:'SPECIAL',basis:'SPECIAL',slabs:[{discountPct:12}]},{code:'FEST',basis:'FESTIVAL',defaultPct:5}];
  const defaults=defaultPriceReserves(rules,[{code:'LOW',discountPct:5},{code:'HIGH',discountPct:15}]);
  assert.equal(defaults.otherPct,0);assert.equal(defaults.gradePct,15);
  assert.deepEqual(reserveCoverageGaps(defaults,rules,[{discountPct:15}]),[]);
  const price=calculateProtectedPrice({salePrice:103,landedCost:100,gstRate:18,reserves:regularPriceReserves(defaults),gradePct:15});
  assert.equal(price.regularReserves.otherPct,0);assert.equal(price.otherAllowanceLoadingExact,0);
  assert.equal(price.gradeDiscountPct,15);assert.equal(price.gradeFactor,1/1.15);
  assert.deepEqual(price.buildSteps.map(step=>step.code),['GRADE']);
  const blank=calculateProtectedPrice({salePrice:103,landedCost:100,gstRate:18,reserves:{otherPct:''},gradePct:15});
  assert.equal(blank.mrp,price.mrp);assert.equal(blank.regularReserves.otherPct,0);
});

test("frontend and backend use the same pricing calculator",async()=>{
  const [server,client]=await Promise.all([readFile(new URL("../src/services/protectedPriceSetup.js",import.meta.url),"utf8"),readFile(new URL("../../frontend/src/lib/protectedPriceSetup.js",import.meta.url),"utf8")]);
  assert.equal(server.replaceAll("\r\n","\n"),client.replaceAll("\r\n","\n"));
});

test("the baseline is the highest active grade, including after the highest grade is reduced",()=>{
  const grades=[{code:"LOW",discountPct:5},{code:"HIGH",discountPct:15},{code:"OFF",discountPct:50,status:"INACTIVE"}];
  assert.equal(highestActiveGrade(grades).code,"HIGH");
  assert.equal(defaultPriceReserves([],grades).gradePct,15);
  assert.equal(highestActiveGrade([]),null);
});

test("saving pricing uses authoritative cost and GST and persists the setup without rewriting discount masters",async t=>{
  t.mock.method(CompanyProfile,"findOne",()=>query({commonPricingDiscounts:{version:1,reserves}}));
  const product={_id:"P",landedCost:100,gstRate:18,minimumProfitPct:3,toObject(){return {...this};},async save(){this.saved=true;}};
  t.mock.method(Product,"findOne",filter=>{assert.deepEqual(filter,{_id:"P",tenantKey:"T",status:"ACTIVE"});return query(product);});
  t.mock.method(CustomerGrade,"find",()=>query([{code:"A",discountPct:15}]));
  t.mock.method(PriceDiscountRule,"find",()=>query([]));
  t.mock.method(Hsn,"find",()=>query([]));
  const auth={tenantKey:"T",role:"SUPERADMIN",sub:"U"},body={name:"Standard pricing",salePrice:103,reserves,expectedLandedCost:100,expectedGstRate:18};
  let res=response();await handler({auth,params:{id:"P"},body:{...body,salePrice:102,landedCost:1}},res);
  assert.equal(res.statusCode,400);assert.equal(product.saved,undefined);
  res=response();await handler({auth,params:{id:"P"},body:{...body,expectedLandedCost:99}},res);
  assert.equal(res.statusCode,409);
  res=response();await handler({auth,params:{id:"P"},body},res);
  assert.equal(res.statusCode,201);assert.equal(product.saved,true);
  assert.equal(product.priceListSettings.pricingStyle,PROTECTED_PRICING_STYLE);
  assert.deepEqual(product.priceListSettings.discountReserves,regularPriceReserves(reserves));
  assert.equal(product.priceListSettings.gradeDiscountPct,15);
  assert.equal(product.landedCost,100);assert.ok(product.mrp>103);assert.equal(product.salePrice,103);
  for(const gradePct of [5,25]){
    res=response();await handler({auth,params:{id:"P"},body:{...body,reserves:{...reserves,gradePct}}},res);
    assert.equal(res.statusCode,201);
    assert.equal(product.priceListSettings.discountReserves.gradePct,undefined);
    assert.equal(product.priceListSettings.gradeDiscountPct,15);
    assert.equal(product.priceListSettings.targetGradeCode,"A");
  }
  res=response();await handler({auth,params:{id:"P"},body:{...body,reserves:{...reserves,cashPct:99}}},res);
  assert.equal(res.statusCode,201);assert.equal(product.priceListSettings.discountReserves.cashPct,3);
  res=response();await handler({auth,params:{id:"P"},body:{...body,expectedCommonVersion:0}},res);
  assert.equal(res.statusCode,409);
});

test('saving without a purchase persists the calculation and estimated cost; a later product cost takes precedence',async t=>{
  t.mock.method(CompanyProfile,'findOne',()=>query({commonPricingDiscounts:{version:1,reserves:{}}}));
  const product={_id:'P',landedCost:0,averagePurchasePrice:999,gstRate:18,toObject(){return {...this};},async save(){this.saved=true;}};
  t.mock.method(Product,'findOne',()=>query(product));
  t.mock.method(CustomerGrade,'find',()=>query([{code:'HIGH',discountPct:15}]));
  t.mock.method(PriceDiscountRule,'find',()=>query([]));t.mock.method(Hsn,'find',()=>query([]));
  const auth={tenantKey:'T',role:'SUPERADMIN'},body={name:'Before purchase',salePrice:4.14,expectedLandedCost:0,expectedGstRate:18,expectedCommonVersion:1,landedCost:500};
  let res=response();await handler({auth,params:{id:'P'},body},res);
  assert.equal(res.statusCode,201);assert.equal(product.saved,true);
  assert.equal(product.landedCost,0);assert.equal(product.salePrice,4.14);assert.equal(product.mrp,5.62);
  assert.equal(product.priceListSettings.landedCostSnapshot,4.14/1.03);
  assert.equal(product.priceListSettings.landedCostSource,'BASIC_ESTIMATE');
  assert.equal(res.payload.data.price.canSave,true);
  product.landedCost=5;
  res=response();await handler({auth,params:{id:'P'},body},res);
  assert.equal(res.statusCode,409);
  res=response();await handler({auth,params:{id:'P'},body:{...body,expectedLandedCost:5}},res);
  assert.equal(res.statusCode,400);assert.match(res.payload.message,/at least 5.15/);
  res=response();await handler({auth,params:{id:'P'},body:{...body,expectedLandedCost:5,salePrice:5.50}},res);
  assert.equal(res.statusCode,201);assert.equal(product.landedCost,5);
  assert.equal(product.priceListSettings.landedCostSnapshot,5);assert.equal(product.priceListSettings.landedCostSource,'PRODUCT');
});

test("manual price saves ignore a submitted lower grade baseline",async t=>{
  const product={_id:"P",landedCost:100,async save(){this.saved=true;}};
  t.mock.method(Product,"findOne",()=>query(product));
  t.mock.method(CustomerGrade,"find",()=>query([{code:"LOW",discountPct:5},{code:"HIGH",discountPct:15}]));
  t.mock.method(PriceDiscountRule,"find",()=>query([]));
  const manual=catalog.stack.find(layer=>layer.route?.path==="/old-dms-price-list/products/:id/manual").route.stack.at(-1).handle;
  const res=response();await manual({auth:{tenantKey:"T",role:"SUPERADMIN"},params:{id:"P"},body:{salePrice:103,gstRate:18,targetGradeCode:"LOW"}},res);
  assert.equal(res.statusCode,200);
  assert.equal(product.priceListSettings.targetGradeCode,"HIGH");
  assert.equal(product.mrp,139.78);
});

test("grade recalculation replaces saved baselines for both pricing methods",async t=>{
  const grades=[{code:"LOW",discountPct:5},{code:"HIGH",discountPct:15}];
  t.mock.method(CustomerGrade,"findOne",()=>query({discountPct:15}));
  t.mock.method(CustomerGrade,"find",()=>query(grades));
  t.mock.method(PriceDiscountRule,"find",()=>query([]));
  t.mock.method(Product,"find",()=>query([
    {_id:"LEGACY",landedCost:100,gstRate:18,priceListSettings:{enabled:true,pricingStyle:"ADDITIVE_V2",mode:"SALE_TO_MRP",salePrice:103,targetGradeCode:"LOW"}},
    {_id:"NEW",landedCost:100,gstRate:18,priceListSettings:{enabled:true,pricingStyle:PROTECTED_PRICING_STYLE,salePrice:103,targetGradeCode:"LOW",discountReserves:{...reserves,gradePct:25}}},
  ]));
  let operations;
  t.mock.method(Product,"bulkWrite",async ops=>{operations=ops;return {};});
  await recalculateAllProductsForGrades("T");
  for(const operation of operations)assert.equal(operation.updateOne.update.$set["priceListSettings.targetGradeCode"],"HIGH");
  assert.equal(operations[0].updateOne.update.$set.mrp,142.99);
  assert.equal(operations[1].updateOne.update.$set["priceListSettings.discountReserves"].gradePct,undefined);
  assert.equal(operations[1].updateOne.update.$set["priceListSettings.gradeDiscountPct"],15);
});

test("many combinations of discounts and tax preserve the protected basic price after MRP rounding",()=>{
  for(const gstRate of [0,5,12,18,28])for(const cashPct of [0,1,3,12.25])for(const gradePct of [0,5,15,30]){
    const result=calculateProtectedPrice({salePrice:127.17,landedCost:123.45,gstRate,reserves:{...reserves,cashPct,gradePct}});
    assert.ok(result.finalBasic>=127.17);
    assert.ok(result.quantityScenarios.every(row=>row.netBasic>=127.17));
    const reverse=calculateProtectedPrice({mode:"MRP_TO_SALE",mrp:result.mrp,landedCost:123.45,gstRate,reserves:{...reserves,cashPct,gradePct}});
    assert.ok(reverse.salePrice>=127.17&&reverse.salePrice<=127.18);
    assert.equal(reverse.mrp,result.mrp);
  }
});

test("8-inch pricing uses normal MRP rounding and the exact inclusive GST formula",()=>{
  const config={landedCost:3.78,gstRate:18,reserves:{cashPct:3,monthlyTargetPct:2,yearlyTargetPct:3,gradePct:15,otherPct:0,quantitySlabs:[{min:0,max:150000,discountPct:1.5},{min:150001,max:250000,discountPct:3}]}};
  const forward=calculateProtectedPrice({...config,salePrice:4.03});
  assert.equal(forward.mrp,6.10);assert.equal(forward.reverseBasic,4.03);
  assert.ok(Math.abs(forward.unroundedMrp-6.0953232136134)<1e-12);
  assert.equal(forward.mrpRoundingReason,"NEAREST_PAISE");
  const reverse=calculateProtectedPrice({...config,mode:"MRP_TO_SALE",mrp:6.26});
  assert.equal(reverse.salePrice,4.14);assert.equal(reverse.mrp,6.26);
  assert.equal(protectedGradeBasic(reverse,15),4.61);
  assert.equal(protectedGradeBasic(reverse,0),5.31);
  // Cash, quantity and target allowances must not be granted automatically
  // when resolving a customer's assigned grade price.
  assert.equal(protectedGradeBasic({...reverse,discountFactor:0.01},15),4.61);
  assert.equal(reverse.quantityScenarios.at(-1).netBasic,4.14);
  assert.equal(reverse.profitPct,9.49);
  assert.ok(Math.abs(reverse.mrpExGstExact-6.26/1.18)<1e-12);
  assert.ok(Math.abs(reverse.gstAmountExact-6.26*18/118)<1e-12);
  assert.ok(Math.abs(reverse.mrpExGstExact+reverse.gstAmountExact-6.26)<1e-12);
  assert.ok(Math.abs(reverse.basicExact-4.13887813917001)<1e-12);
  for(const step of reverse.discountSteps){
    assert.ok(Math.abs(step.afterExact-step.beforeExact/(1+step.percent/100))<1e-12);
    assert.ok(Math.abs(step.beforeExact-step.amountExact-step.afterExact)<1e-12);
  }
  assert.ok(Math.abs(forward.buildExGstExact*1.18-forward.unroundedMrp)<1e-12);
  assert.throws(()=>calculateProtectedPrice({...config,mode:"MRP_TO_SALE",mrp:5}),/at least 3.90/);
});

test("reverse calculation reports real MRP rounding differences instead of truncating them",()=>{
  const config={landedCost:1,gstRate:0,reserves:{cashPct:3}};
  const forward=calculateProtectedPrice({...config,salePrice:1.03});
  assert.equal(forward.mrp,1.07);
  assert.ok(Math.abs(forward.basicExact-1.0388349514563107)<1e-12);
  assert.equal(forward.reverseBasic,1.04);
  assert.equal(forward.roundTripDifference,0.01);
  assert.equal(forward.mrpRoundingReason,"MINIMUM_MARGIN");
  assert.equal(calculateProtectedPrice({...config,mode:"MRP_TO_SALE",mrp:1.07}).salePrice,1.04);
});

test("reverse pricing saves calculate basic on the server and retain the entered MRP",async t=>{
  t.mock.method(CompanyProfile,"findOne",()=>query({commonPricingDiscounts:{version:1,reserves:{cashPct:3,monthlyTargetPct:2,yearlyTargetPct:3,quantitySlabs:[{min:0,max:null,discountPct:3}]}}}));
  const product={_id:"P",landedCost:3.78,gstRate:18,toObject(){return {...this};},async save(){this.saved=true;}};
  t.mock.method(Product,"findOne",()=>query(product));
  t.mock.method(CustomerGrade,"find",()=>query([{code:"HIGH",discountPct:15}]));
  t.mock.method(PriceDiscountRule,"find",()=>query([]));t.mock.method(Hsn,"find",()=>query([]));
  const body={name:"8 inch pricing",mode:"MRP_TO_SALE",mrp:6.26,salePrice:999,expectedLandedCost:3.78,expectedGstRate:18,reserves:{cashPct:3,monthlyTargetPct:2,yearlyTargetPct:3,quantitySlabs:[{min:0,max:null,discountPct:3}]}};
  const auth={tenantKey:"T",role:"SUPERADMIN"};
  const res=response();await handler({auth,params:{id:"P"},body},res);
  assert.equal(res.statusCode,201);assert.equal(product.salePrice,4.14);assert.equal(product.mrp,6.26);
  assert.equal(product.priceListSettings.mode,"MRP_TO_SALE");
  assert.equal(product.priceListSettings.salePrice,4.14);
});

test("price-list loading retains slab definitions and the new protected calculation",async t=>{
  t.mock.method(CompanyProfile,"findOne",()=>query({commonPricingDiscounts:{version:1,reserves}}));
  const rules=[{code:"Q",name:"Quantity",basis:"QUANTITY",mode:"VARIABLE",slabMetric:"QUANTITY",slabs:[{min:10,max:null,discountPct:5}],status:"ACTIVE"}];
  const product={_id:"P",name:"Product",landedCost:100,gstRate:18,salePrice:103,priceListSettings:{enabled:true,pricingStyle:PROTECTED_PRICING_STYLE,salePrice:103,minimumSalePrice:103,targetGradeCode:"LOW",discountReserves:{...reserves,gradePct:25}}};
  t.mock.method(Product,"find",()=>query([product]));t.mock.method(Product,"countDocuments",async()=>1);
  t.mock.method(CustomerGrade,"find",()=>query([{code:"LOW",discountPct:5},{code:"A",name:"Grade A",discountPct:15}]));
  t.mock.method(CustomerGrade,"findOne",()=>query({discountPct:15}));
  t.mock.method(PriceDiscountRule,"find",()=>query(rules));
  const models=financialModels("PRICE_SETUP_TEST","2026-27");
  t.mock.method(models.SalesInvoice,"aggregate",async()=>[]);t.mock.method(models.PurchaseInvoice,"aggregate",async()=>[]);
  const get=catalog.stack.find(layer=>layer.route?.path==="/old-dms-price-list/products"&&layer.route.methods.get).route.stack.at(-1).handle;
  const res=response();await get({auth:{tenantKey:"PRICE_SETUP_TEST",role:"SUPERADMIN"},query:{financialYear:"2026-27"}},res);
  assert.equal(res.statusCode,200);
  assert.equal(res.payload.data.items.length,1);
  assert.equal(res.payload.data.discountRules[0].basis,"QUANTITY");
  assert.equal(res.payload.data.discountRules[0].slabs[0].discountPct,5);
  assert.ok(res.payload.data.items[0].mrp>103);
  assert.equal(res.payload.data.items[0].mrp,calculateProtectedPrice({salePrice:103,landedCost:100,gstRate:18,reserves}).mrp);
  assert.equal(res.payload.data.items[0].salePrice,103);
  for(const grade of res.payload.data.items[0].gradePrices){
    assert.equal(grade.basicRate,Math.round(res.payload.data.items[0].mrp/1.18/(1+grade.discountPct/100)*100)/100);
  }
});

test("saved pricing builds regular discounts in order, then grade, then GST; reverse undoes that order",()=>{
  const regular={cashPct:10,quantitySlabs:[{min:0,max:null,discountPct:5}],monthlyTargetPct:2,yearlyTargetPct:1,otherPct:4};
  const config={salePrice:104.25,landedCost:100,gstRate:18,reserves:regular,gradePct:20};
  const forward=calculateProtectedPrice(config);
  const codes=['CASH','QUANTITY','MONTHLY','YEARLY','OTHER','GRADE'];
  assert.deepEqual(forward.buildSteps.map(row=>row.code),codes);
  assert.deepEqual(forward.buildSteps.map(row=>row.scope),['REGULAR','REGULAR','REGULAR','REGULAR','REGULAR','GRADE']);
  let running=104.25;
  for(const [i,pct] of [10,5,2,1,4,20].entries()){
    const before=running;running*=1+pct/100;
    assert.ok(Math.abs(forward.buildSteps[i].beforeExact-before)<1e-10);
    assert.ok(Math.abs(forward.buildSteps[i].afterExact-running)<1e-10);
  }
  assert.ok(Math.abs(forward.buildExGstExact-running)<1e-10);
  assert.ok(Math.abs(forward.buildGstExact-running*.18)<1e-10);
  assert.equal(forward.mrp,Math.round(running*1.18*100)/100);
  assert.equal(forward.regularReserves.gradePct,undefined);
  const reverse=calculateProtectedPrice({...config,mode:'MRP_TO_SALE',mrp:forward.mrp});
  assert.deepEqual(reverse.discountSteps.map(row=>row.code),[...codes].reverse());
  assert.equal(reverse.salePrice,104.25);
  assert.ok(Math.abs(reverse.buildExGstExact*1.18-forward.mrp)<1e-10);
});

test("grade and Other remain independent and grade is loaded exactly once",()=>{
  const config={salePrice:103.5,landedCost:100,gstRate:18,reserves:{cashPct:3,otherPct:0,gradePct:99},gradePct:15};
  const a=calculateProtectedPrice(config);
  assert.equal(a.gradeDiscountPct,15);assert.equal(a.regularReserves.otherPct,0);
  assert.deepEqual(a.buildSteps.map(row=>row.code),['CASH','GRADE']);
  const b=calculateProtectedPrice({...config,gradePct:20});
  assert.equal(a.afterRegularExact,b.afterRegularExact);
  assert.equal(a.regularDiscountFactor,b.regularDiscountFactor);
  assert.ok(b.gradeLoadingExact>a.gradeLoadingExact);
  const c=calculateProtectedPrice({...config,reserves:{...config.reserves,otherPct:4}});
  assert.equal(c.gradeDiscountPct,15);assert.equal(c.regularReserves.otherPct,4);
  assert.deepEqual(c.buildSteps.map(row=>row.code),['CASH','OTHER','GRADE']);
  assert.equal(c.buildSteps.filter(row=>row.code==='GRADE').length,1);
  const noGrade=calculateProtectedPrice({...config,gradePct:0});
  assert.equal(noGrade.gradeLoadingExact,0);
  assert.equal(noGrade.buildSteps.some(row=>row.code==='GRADE'),false);
  assert.equal(noGrade.afterRegularExact,noGrade.buildExGstExact);
});
