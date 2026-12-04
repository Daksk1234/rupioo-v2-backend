import test from 'node:test';
import assert from 'node:assert/strict';
import {CompanyTargetPlan} from '../src/models/companyTargetPlan.js';
import {Product,Target} from '../src/models/index.js';
import {CustomerLink,User} from '../src/models/index.js';
import mongoose from 'mongoose';
import {normalizeTargetDraft,saveCompanyTargetDraft,targetProductCatalog} from '../src/services/companyTargetDraftService.js';
import routes from '../src/routes/companyTargets.js';
const body={targetName:'Growth plan',targetType:'PRODUCT',targetPeriod:'YEARLY',startsOn:'2026-11-01',endsOn:'2027-03-31',allocationMode:'HISTORY',productTargets:[{productId:'P1',productName:'Plate',primaryQty:'',secondaryQty:'',basicPrice:4.03,secondarySize:100}]};
test('draft save preserves incomplete product rows without creating active target snapshots',async t=>{
  t.mock.method(Target,'insertMany',()=>assert.fail('Saving a draft must never activate allocations'));
  t.mock.method(CompanyTargetPlan,'create',async values=>{assert.equal(values.tenantKey,'TENANT');assert.equal(values.status,'DRAFT');assert.equal(values.financialYear,'2026-27');assert.equal(values.createdBy,'ADMIN');assert.equal(values.config.productTargets[0].primaryQty,'');assert.equal(values.config.productTargets[0].basicPrice,4.03);assert.equal(values.activeRevision,undefined);return {_id:'DRAFT1',version:0,...values};});
  const saved=await saveCompanyTargetDraft({tenantKey:'TENANT',actorId:'ADMIN',body});assert.equal(saved._id,'DRAFT1');
});
test('draft update is tenant scoped, version checked and cannot overwrite a published target',async t=>{
  t.mock.method(CompanyTargetPlan,'findOneAndUpdate',(filter,update)=>{assert.deepEqual(filter,{_id:'DRAFT1',tenantKey:'TENANT',status:'DRAFT',version:2});assert.equal(update.$inc.version,1);assert.equal(update.$set.config.productTargets[0].secondaryQty,10);return {lean:async()=>({_id:'DRAFT1',version:3})};});
  const saved=await saveCompanyTargetDraft({tenantKey:'TENANT',actorId:'ADMIN',draftId:'DRAFT1',expectedVersion:2,body:{...body,productTargets:[{...body.productTargets[0],primaryQty:1000,secondaryQty:10}]}});assert.equal(saved.version,3);
  t.mock.method(CompanyTargetPlan,'findOneAndUpdate',()=>({lean:async()=>null}));
  await assert.rejects(saveCompanyTargetDraft({tenantKey:'TENANT',draftId:'DRAFT1',expectedVersion:2,body}),error=>error.statusCode===409);
  await assert.rejects(saveCompanyTargetDraft({tenantKey:'TENANT',draftId:'DRAFT1',body}),error=>error.statusCode===409);
});
test('draft input cannot set publication state or inject server-computed sales history',()=>{
  const form=normalizeTargetDraft({...body,status:'PUBLISHED',activeRevision:'fake',tenantKey:'OTHER',baselineSales:99999});
  for(const key of ['status','activeRevision','tenantKey','baselineSales'])assert.equal(form[key],undefined);
  assert.throws(()=>normalizeTargetDraft({...body,endsOn:'2026-01-01'}),/start and end date/);
});
test('target catalogue pages include every active tenant product with a deterministic order',async t=>{
  t.mock.method(Product,'find',filter=>{assert.deepEqual(filter,{tenantKey:'TENANT',status:'ACTIVE'});return {select(fields){assert.ok(fields.includes('subCategory'));assert.ok(!fields.includes('image'));return this;},sort(order){assert.deepEqual(order,{category:1,subCategory:1,name:1,_id:1});return this;},skip(value){assert.equal(value,500);return this;},limit(value){assert.equal(value,500);return this;},lean:async()=>[{_id:'P501'}]};});
  t.mock.method(Product,'countDocuments',async()=>501);
  const result=await targetProductCatalog('TENANT',{page:2,limit:500});assert.equal(result.meta.total,501);assert.equal(result.meta.pages,2);assert.equal(result.items[0]._id,'P501');
});
test('sales staff cannot read private draft forms',()=>{
  const middleware=routes.stack.find(layer=>layer.handle.name==='requireDraftAdmin');let continued=false;
  const res={status(code){this.code=code;return this;},json(body){this.body=body;return this;}};
  middleware.handle({method:'GET',auth:{role:'SALES_PERSON'}},res,()=>{continued=true;});assert.equal(continued,false);assert.equal(res.code,403);
});
test('publishing a saved draft activates the same scheme and rejects stale draft versions',async t=>{
  const query=value=>({select(){return this;},populate(){return this;},sort(){return this;},lean:async()=>value});
  t.mock.method(CustomerLink,'find',()=>query([{globalCustomerId:'C1',localName:'Buyer',salespersonId:'SP',partyType:'DEBITOR'}]));
  t.mock.method(User,'find',()=>query([{_id:'SP',name:'Sales'}]));
  t.mock.method(mongoose.connection,'getClient',()=>({db:()=>({listCollections:()=>({hasNext:async()=>false})})}));
  t.mock.method(CompanyTargetPlan,'findOne',filter=>{assert.equal(filter.tenantKey,'TENANT');assert.equal(filter.status,'DRAFT');return query({_id:'SAVED',tenantKey:'TENANT',version:2,status:'DRAFT',config:body});});
  t.mock.method(CompanyTargetPlan,'create',()=>assert.fail('Publishing must reuse the saved draft'));
  let inserted=0;
  t.mock.method(Target,'insertMany',async rows=>{inserted++;assert.ok(rows.every(row=>row.schemeId==='SAVED'));});
  t.mock.method(CompanyTargetPlan,'findOneAndUpdate',(filter,update)=>{assert.equal(filter._id,'SAVED');assert.equal(filter.version,2);assert.equal(update.$set.status,'PUBLISHED');return query({_id:'SAVED',version:3});});
  const handler=routes.stack.find(layer=>layer.route?.path==='/'&&layer.route.methods.post).route.stack.at(-1).handle;
  const response=()=>({status(code){this.code=code;return this;},json(payload){this.payload=payload;return this;}}),res=response();
  await handler({auth:{tenantKey:'TENANT',sub:'ADMIN'},body:{...body,targetType:'AMOUNT',amount:1000,draftId:'SAVED',expectedVersion:2}},res);
  assert.equal(res.code,201);assert.equal(res.payload.data.id,'SAVED');assert.equal(inserted,1);
  const stale=response();await handler({auth:{tenantKey:'TENANT',sub:'ADMIN'},body:{...body,targetType:'AMOUNT',amount:1000,draftId:'SAVED',expectedVersion:1}},stale);
  assert.equal(stale.code,409);assert.equal(inserted,1);
});
