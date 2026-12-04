import test from "node:test";
import assert from "node:assert/strict";
import reference from "../src/routes/reference.js";
import catalog from "../src/routes/catalog.js";
import master from "../src/routes/master.js";
import products from "../src/routes/products.js";
import {User,InvoiceAdjustmentMaster,Hsn} from "../src/models/index.js";
import {cleanFormLayout} from "../src/services/formLayoutService.js";
import {normalizeAdjustmentMaster} from "../src/services/invoiceAdjustmentMasters.js";
import {gstDate,hsnRateOnDate,validateRateSchedule} from "../src/services/hsnRateHistory.js";
const handler=(router,path,method)=>router.stack.find(layer=>layer.route?.path===path&&layer.route.methods[method]).route.stack.at(-1).handle;
const response=()=>({statusCode:200,status(code){this.statusCode=code;return this;},json(body){this.payload=body;return this;}});
const query=value=>({select(){return this;},sort(){return this;},lean:async()=>value});

test("layout dimensions persist only on the signed-in user's selected form",async t=>{
  t.mock.method(User,"findOneAndUpdate",async(filter,update)=>{
    assert.deepEqual(filter,{_id:"CURRENT_USER",status:"ACTIVE"});
    assert.deepEqual(update,{$set:{"formLayouts.sales-invoice":{product:240,productHeight:52}}});
    return {_id:"CURRENT_USER"};
  });
  let res=response();await handler(reference,"/form-layouts/:formId","put")({auth:{sub:"CURRENT_USER"},params:{formId:"sales-invoice"},body:{userId:"OTHER_USER",layout:{product:240,productHeight:52}}},res);
  assert.equal(res.statusCode,200);assert.deepEqual(res.payload.data.layout,{product:240,productHeight:52});
  t.mock.method(User,"findOne",filter=>{assert.equal(filter._id,"CURRENT_USER");return query({formLayouts:{"sales-invoice":{product:240,productHeight:52},product:{name:320}}});});
  res=response();await handler(reference,"/form-layouts/:formId","get")({auth:{sub:"CURRENT_USER"},params:{formId:"sales-invoice"}},res);
  assert.deepEqual(res.payload.data.layout,{product:240,productHeight:52});
  assert.throws(()=>cleanFormLayout({product:-2}));assert.throws(()=>cleanFormLayout({"$bad":200}));
});

test("invoice adjustment library stays company-scoped and restricts master changes",async t=>{
  const row={title:"Freight",type:"Charges",method:"Amount",value:100,appliesTo:"BOTH",status:"ACTIVE"};
  assert.deepEqual(normalizeAdjustmentMaster(row),row);
  assert.throws(()=>normalizeAdjustmentMaster({...row,value:-1}));
  t.mock.method(InvoiceAdjustmentMaster,"find",filter=>{assert.deepEqual(filter,{tenantKey:"COMPANY"});return query([row]);});
  let res=response();await handler(catalog,"/invoice-adjustments","get")({auth:{tenantKey:"COMPANY"}},res);
  assert.equal(res.payload.data.items[0].title,"Freight");
  res=response();await handler(catalog,"/invoice-adjustments","post")({auth:{tenantKey:"COMPANY",role:"USER"},body:row},res);
  assert.equal(res.statusCode,403);
  t.mock.method(InvoiceAdjustmentMaster,"create",async doc=>{assert.equal(doc.tenantKey,"COMPANY");return doc;});
  res=response();await handler(catalog,"/invoice-adjustments","post")({auth:{tenantKey:"COMPANY",role:"SUPERADMIN"},body:{...row,tenantKey:"OTHER"}},res);
  assert.equal(res.statusCode,201);
});

test("HSN schedule changes activate on the Indian effective day and retain the original rate",()=>{
  const row={gstRate:18,cessRate:1,rateHistory:[{effectiveFrom:"2026-12-01",gstRate:5,cessRate:0},{effectiveFrom:"2027-01-01",gstRate:0,cessRate:0}]};
  assert.equal(hsnRateOnDate(row,"2026-11-30").gstRate,18);
  assert.equal(hsnRateOnDate(row,"2026-12-01").gstRate,5);
  assert.equal(hsnRateOnDate(row,"2027-01-01").gstRate,0);
  assert.equal(hsnRateOnDate(row,"2026-11-30T18:29:59Z").gstRate,18);
  assert.equal(gstDate(new Date("2026-11-30T18:30:00Z")),"2026-12-01");
  assert.equal(hsnRateOnDate(row,new Date("2026-11-30T18:30:00Z")).gstRate,5);
  assert.equal(row.gstRate,18);
  assert.throws(()=>validateRateSchedule({codes:["4411"],gstRate:5,effectiveFrom:"2026-02-30"}));
});

test("multi-HSN schedule is stored atomically per HSN without overwriting base GST or invoice data",async t=>{
  const records=[{_id:"A",code:"4411",gstRate:18,cessRate:0},{_id:"B",code:"4819",gstRate:12,cessRate:0}];
  t.mock.method(Hsn,"find",()=>query(records));
  t.mock.method(Hsn,"bulkWrite",async operations=>{
    assert.equal(operations.length,2);
    for(const op of operations){const update=op.updateOne.update;assert.ok(Array.isArray(update));assert.deepEqual(Object.keys(update[0].$set),["rateHistory"]);assert.equal(update[0].$set.rateHistory.$concatArrays[1][0].$literal.gstRate,5);}
    return {modifiedCount:2};
  });
  const res=response();await handler(master,"/hsn/rate-schedules","post")({auth:{sub:"MASTER"},body:{codes:["4411","4819"],gstRate:5,effectiveFrom:"2026-12-01"}},res);
  assert.equal(res.statusCode,200);assert.equal(res.payload.data.updated,2);
});

test("product creation rejects missing category or subcategory",async()=>{
  for(const category of [{category:"",subCategory:"S"},{category:"C",subCategory:""}]){
    const res=response();await handler(products,"/","post")({auth:{tenantKey:"COMPANY",role:"SUPERADMIN"},body:{name:"Product",...category}},res);
    assert.equal(res.statusCode,400);assert.match(res.payload.message,/Category and Sub Category/);
  }
});
