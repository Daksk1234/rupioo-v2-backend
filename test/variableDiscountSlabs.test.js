import test from "node:test";
import assert from "node:assert/strict";
import {validateDiscountSlabs,variableDiscountSummary,applyVariableDiscountsToOrder} from "../src/services/variableDiscountService.js";
import {orderedDiscounts} from "../src/services/dynamicPriceEngine.js";

const cash={code:"CASH",name:"Value discount",mode:"VARIABLE",basis:"CASH",status:"ACTIVE",slabs:[{min:1000,max:1999.99,discountPct:5},{min:2000,max:null,discountPct:10}]};
test("cash slab boundaries apply one matching discount and no out-of-range discount",()=>{
  assert.equal(variableDiscountSummary([cash],{amount:999.99,cashVerified:true,cashDiscountCodes:["CASH"]}).discount,0);
  assert.equal(variableDiscountSummary([cash],{amount:1000,cashVerified:true,cashDiscountCodes:["CASH"]}).discount,50);
  assert.equal(variableDiscountSummary([cash],{amount:1999.99,cashVerified:true,cashDiscountCodes:["CASH"]}).discount,100);
  assert.equal(variableDiscountSummary([cash],{amount:2000,cashVerified:true,cashDiscountCodes:["CASH"]}).discount,200);
});
test("quantity slabs count total primary units across products and preserve GST totals",()=>{
  const rule={...cash,basis:"QUANTITY",slabs:[{min:10,max:20,discountPct:10}]};
  const priced=applyVariableDiscountsToOrder([{qty:6,taxable:600,gstRateSnapshot:5},{qty:4,taxable:400,gstRateSnapshot:18}],[rule]);
  assert.equal(priced.variableDiscountTotal,100);assert.deepEqual(priced.items.map(i=>i.taxable),[540,360]);assert.equal(priced.taxTotal,91.8);assert.equal(priced.grandTotal,991.8);
});
test("overlapping, negative and invalid slabs are rejected; an unlimited last slab is valid",()=>{
  assert.throws(()=>validateDiscountSlabs({basis:"CASH",slabs:[{min:0,max:100,discountPct:1},{min:100,max:200,discountPct:2}]}),/overlap/);
  assert.throws(()=>validateDiscountSlabs({basis:"CASH",slabs:[{min:10,max:5,discountPct:1}]}),/valid minimum/);
  assert.throws(()=>validateDiscountSlabs({basis:"CASH",slabs:[{min:0,max:10,discountPct:100}]}),/below 100/);
  assert.deepEqual(validateDiscountSlabs({basis:"CASH",slabs:[{min:0,max:"",discountPct:1}]}).slabs,[{min:0,max:null,discountPct:1}]);
});
test("target and inactive discounts do not apply, and invoice slabs do not change product MRP",()=>{
  assert.equal(variableDiscountSummary([{...cash,basis:"TARGET"},{...cash,status:"INACTIVE"}],{amount:2000,quantity:100}).discount,0);
  assert.deepEqual(orderedDiscounts({gradePct:5,rules:[cash]}).map(r=>r.code),["GRADE"]);
});
test("order allocation preserves every cent for unequal lines",()=>{
  const priced=applyVariableDiscountsToOrder([{qty:1,taxable:333.33,gstRateSnapshot:0},{qty:1,taxable:333.33,gstRateSnapshot:0},{qty:1,taxable:333.34,gstRateSnapshot:0}],[{...cash,basis:"QUANTITY",slabMetric:"QUANTITY",slabs:[{min:1,max:3,discountPct:5}]}]);
  assert.equal(priced.items.reduce((sum,i)=>sum+i.variableDiscountShare,0),50);assert.equal(priced.grandTotal,950);
});

test("many small lines never receive negative discounts when rounding",()=>{
  const rule={...cash,basis:"QUANTITY",slabMetric:"AMOUNT",slabs:[{min:0,max:null,discountPct:99}]};
  const priced=applyVariableDiscountsToOrder(Array.from({length:100},()=>({qty:1,taxable:.01,gstRateSnapshot:0})),[rule]);
  assert.equal(priced.variableDiscountTotal,.99);assert.equal(priced.grandTotal,.01);
  assert.ok(priced.items.every(item=>item.variableDiscountShare>=0&&item.variableDiscountShare<=.01));
});

test("cash discount requires both verified payment and explicit selection; orders never grant it",()=>{
  assert.equal(variableDiscountSummary([cash],{amount:2000}).discount,0);
  assert.equal(variableDiscountSummary([cash],{amount:2000,cashDiscountCodes:["CASH"]}).discount,0);
  assert.equal(variableDiscountSummary([cash],{amount:2000,cashVerified:true}).discount,0);
  assert.equal(variableDiscountSummary([cash],{amount:2000,cashVerified:true,cashDiscountCodes:["OTHER"]}).discount,0);
  assert.equal(applyVariableDiscountsToOrder([{qty:1,taxable:2000,gstRateSnapshot:18}],[cash],{cashVerified:true,cashDiscountCodes:["CASH"]}).variableDiscountTotal,0);
});
test("legacy quantity rules cannot qualify on invoice value instead of actual units",()=>{
  const rule={...cash,basis:"QUANTITY",slabMetric:"AMOUNT",slabs:[{min:100000,max:200000,discountPct:2},{min:200001,max:300000,discountPct:3}]};
  assert.equal(variableDiscountSummary([rule],{amount:250000,quantity:1}).discount,0);
  assert.equal(variableDiscountSummary([rule],{amount:1000,quantity:100000}).discount,20);
});
test("festival validity and grade eligibility are enforced at their boundaries",()=>{
  const rule={...cash,basis:"FESTIVAL",startsOn:"2026-11-01",endsOn:"2026-11-30",gradeCodes:["A"]};
  assert.equal(variableDiscountSummary([rule],{amount:2000,date:"2026-11-01",gradeCode:"A"}).discount,200);
  assert.equal(variableDiscountSummary([rule],{amount:2000,date:"2026-11-30",gradeCode:"A"}).discount,200);
  for(const ctx of [{date:"2026-10-31",gradeCode:"A"},{date:"2026-12-01",gradeCode:"A"},{date:"2026-11-15",gradeCode:"B"},{}])assert.equal(variableDiscountSummary([rule],{amount:2000,...ctx}).discount,0);
});
test("target discounts require achieved server target and match achievement percentage slabs",()=>{
  const rule={...cash,basis:"TARGET",slabMetric:"ACHIEVEMENT_PERCENT",slabs:[{min:100,max:149.99,discountPct:2},{min:150,max:null,discountPct:3}]};
  assert.equal(variableDiscountSummary([rule],{amount:1000,targetAchievements:{CASH:{threshold:100,achieved:99}}}).discount,0);
  assert.equal(variableDiscountSummary([rule],{amount:1000,targetAchievements:{CASH:{threshold:100,achieved:100}}}).discount,20);
  assert.equal(variableDiscountSummary([rule],{amount:1000,targetAchievements:{CASH:{threshold:100,achieved:150}}}).discount,30);
  assert.equal(variableDiscountSummary([rule],{amount:1000,targetAchievements:{CASH:{threshold:0,achieved:150}}}).discount,0);
});
test("empty slab fields, reversed festival dates, and invalid target schemes are rejected",()=>{
  assert.throws(()=>validateDiscountSlabs({basis:"CASH",slabs:[{min:"",max:"",discountPct:1}]}));
  assert.throws(()=>validateDiscountSlabs({basis:"CASH",slabs:[{min:0,max:"",discountPct:""}]}));
  assert.throws(()=>validateDiscountSlabs({basis:"FESTIVAL",slabs:[{min:0,discountPct:1}]}),/start and end/);
  assert.throws(()=>validateDiscountSlabs({basis:"FESTIVAL",startsOn:"2026-02-30",endsOn:"2026-12-01",slabs:[{min:0,discountPct:1}]}),/date range/);
  assert.throws(()=>validateDiscountSlabs({basis:"TARGET",slabs:[{min:99,discountPct:1}]}),/100%/);
});
