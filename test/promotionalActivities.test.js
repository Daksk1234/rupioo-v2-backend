import test from 'node:test';
import assert from 'node:assert/strict';
import promotions from '../src/routes/promotions.js';
import targets from '../src/routes/targets.js';
import {GenericRecord,PriceDiscountRule,Product,Target,CustomerLink,User} from '../src/models/index.js';
import {normalizePromotionalActivity,promotionSetup,assertPromotionEditable} from '../src/services/promotionalActivityService.js';
import {buildTargetPlan} from '../src/services/targetPlanning.js';
import {syncTargetRollups} from '../src/services/targetAllocationService.js';
import {canPageAction} from '../src/config/permissionPageMap.js';

const query=value=>({select(){return this;},sort(){return this;},lean:async()=>value});
const auth={tenantKey:'TENANT',sub:'ADMIN',role:'SUPERADMIN',apps:['dms']};
const request=(body={},extra={})=>({auth,body,params:{id:'ID'},query:{financialYear:'2026-27'},...extra});
const response=()=>({code:200,status(code){this.code=code;return this;},json(payload){this.payload=payload;return this;}});
const handler=(router,path,method)=>router.stack.find(layer=>layer.route?.path===path&&layer.route.methods[method]).route.stack.at(-1).handle;
const activity={_id:'ACT',title:'Festival',data:{ActivityName:'Festival',FromDate:'2026-11-01',ToDate:'2026-11-30'},status:'ACTIVE'};

test('activity dates and old DMS inclusive duration validate before writing',()=>{
  assert.equal(normalizePromotionalActivity({...activity.data}).data.NoOfDays,30);
  for(const changes of [{FromDate:'2026-02-30'},{ToDate:'2026-10-31'},{ActivityName:''},{status:'DELETED'}])assert.throws(()=>normalizePromotionalActivity({...activity.data,...changes}));
});

test('percentage, amount and product promotion setups preserve old DMS reward structures',async t=>{
  t.mock.method(Product,'countDocuments',async filter=>{assert.equal(filter.tenantKey,'TENANT');return filter._id.$in.length;});
  for(const config of [{percentageWise:[{totalAmount:1000,percentageDiscount:2}]},{amountWise:[{totalAmount:1000,percentageAmount:50}]},{productWise:[{productId:'P1',targetQty:10,freeProduct:'P2',freeProductQty:2}]}]){
    const row=await promotionSetup('TENANT',{name:'Offer',promotion:config},activity);
    assert.equal(row.activityId,'ACT');assert.equal(row.target.source,'DMS_FINAL');assert.equal(row.promotion.activity.FromDate,'2026-11-01');
  }
  t.mock.method(Product,'countDocuments',async()=>0);
  await assert.rejects(promotionSetup('TENANT',{promotion:{productWise:[{productId:'OTHER',targetQty:10,discountAmount:10}]}},activity),/belonging/);
});

test('awarded promotions cannot change earning formula but activity renaming is allowed',async t=>{
  t.mock.method(GenericRecord,'exists',async()=>true);
  const promotion={activity:activity.data,amountWise:[{totalAmount:1000,percentageAmount:50}]},rule={name:'Offer',code:'OFFER',promotion};
  await assert.rejects(assertPromotionEditable('TENANT',rule,{...promotion,amountWise:[{totalAmount:1000,percentageAmount:100}]}),/already has awarded/);
  await assertPromotionEditable('TENANT',rule,{...promotion,activity:{...activity.data,ActivityName:'Renamed'}});
});

test('activity creation ignores browser tenant and owner fields',async t=>{
  let saved;t.mock.method(GenericRecord,'create',async row=>{saved=row;return row;});
  const res=response();await handler(promotions,'/activities','post')(request({...activity.data,tenantKey:'ATTACKER',createdBy:'OTHER'}),res);
  assert.equal(res.code,201);assert.equal(saved.tenantKey,'TENANT');assert.equal(saved.createdBy,'ADMIN');assert.equal(saved.resource,'promotional-activities');
});

test('deactivating an activity deactivates only linked tenant promotion rules',async t=>{
  t.mock.method(GenericRecord,'findOneAndUpdate',async filter=>{assert.equal(filter.tenantKey,'TENANT');return activity;});
  let changed;t.mock.method(PriceDiscountRule,'updateMany',async filter=>{changed=filter;});
  const res=response();await handler(promotions,'/activities/:id','delete')(request(),res);
  assert.deepEqual(changed,{tenantKey:'TENANT',activityId:'ACT'});assert.equal(res.code,200);
});

test('promotional activity and target mutations enforce assigned screen permissions',async()=>{
  for(const [router,path,method] of [[promotions,'/activities','post'],[promotions,'/:id','delete'],[targets,'/yearly','post'],[targets,'/:id/month','put']]){
    const res=response();await handler(router,path,method)(request({}, {auth:{...auth,role:'USER',permissions:[]}}),res);assert.equal(res.code,403);
  }
  assert.equal(canPageAction(['dms.sales.promotional_activity.view'],'/dms/promotional-activities','view'),true);
});

test('customer allocations reconcile to company and hierarchy records in the current tenant',async t=>{
  const financialYear='2026-27',company={...buildTargetPlan({financialYear,annual:{sales:1000.01}}),financialYear,level:'COMPANY',entityId:'TENANT'};
  t.mock.method(Target,'findOne',()=>query(company));t.mock.method(Target,'exists',async()=>false);
  t.mock.method(CustomerLink,'find',()=>query([{globalCustomerId:'C1',localName:'First',salespersonId:'SP'},{globalCustomerId:'C2',localName:'Second',salespersonId:'SP'}]));
  t.mock.method(User,'find',()=>query([{_id:'SP',name:'Sales',assignedToUserId:'MGR'},{_id:'MGR',name:'Manager'}]));
  let allocations=[];t.mock.method(Target,'bulkWrite',async ops=>{if(ops[0].updateOne.filter.level==='CUSTOMER')allocations=ops.map(op=>({...op.updateOne.filter,...op.updateOne.update.$set}));});
  t.mock.method(Target,'find',()=>query(allocations));t.mock.method(Target,'updateMany',async()=>({}));t.mock.method(Target,'findOneAndUpdate',async()=>({}));
  const res=response();await handler(targets,'/distribute','post')(request({financialYear}),res);
  assert.equal(res.code,200,JSON.stringify(res.payload));assert.equal(allocations.length,2);
  assert.equal(Math.round(allocations.reduce((sum,row)=>sum+row.annual.sales,0)*100),100001);
  assert.ok(allocations.every(row=>row.tenantKey==='TENANT'&&row.monthly.length===12));
});

test('stale and cross-tenant target edits cannot overwrite a target',async t=>{
  const target={...buildTargetPlan({financialYear:'2027-28',annual:{sales:12000}}),_id:'ID',financialYear:'2027-28',tenantKey:'TENANT',level:'CUSTOMER',entityId:'C1',version:2};
  t.mock.method(Target,'findOne',filter=>{assert.equal(filter.tenantKey,'TENANT');return query(target);});
  t.mock.method(Target,'findOneAndUpdate',async filter=>{assert.equal(filter.version,2);assert.equal(filter.tenantKey,'TENANT');return null;});
  const res=response();await handler(targets,'/:id/month','put')(request({month:'2027-04',annual:{sales:1200},tenantKey:'OTHER',entityId:'OTHER'}),res);
  assert.equal(res.code,409);assert.match(res.payload.message,/changed/);
});

test('existing assignments cannot be silently replaced by distribution',async t=>{
  t.mock.method(Target,'findOne',()=>query({status:'PUBLISHED'}));t.mock.method(Target,'exists',async()=>true);
  t.mock.method(Target,'bulkWrite',async()=>assert.fail('Existing targets must not be replaced'));
  const res=response();await handler(targets,'/distribute','post')(request(),res);
  assert.equal(res.code,409);
});

test('saving a customer month persists the new amount and recalculates salesperson, manager and company',async t=>{
  const financialYear='2099-00';let customer={...buildTargetPlan({financialYear,annual:{sales:1200}}),_id:'ID',tenantKey:'TENANT',financialYear,level:'CUSTOMER',entityId:'C1',version:1,status:'PUBLISHED'};
  t.mock.method(Target,'findOne',()=>query(customer));
  t.mock.method(Target,'find',()=>query([customer]));
  t.mock.method(CustomerLink,'find',()=>query([{globalCustomerId:'C1',localName:'First',salespersonId:'SP'}]));
  t.mock.method(User,'find',()=>query([{_id:'SP',name:'Sales',assignedToUserId:'MGR'},{_id:'MGR',name:'Manager'}]));
  let companyPlan,hierarchy=[];
  t.mock.method(Target,'findOneAndUpdate',async(filter,update)=>{if(filter.level==='COMPANY'){companyPlan=update.$set;return companyPlan;}customer={...customer,...update.$set,version:2};return customer;});
  t.mock.method(Target,'bulkWrite',async ops=>{hierarchy=ops.map(op=>op.updateOne.update.$set);});
  t.mock.method(Target,'updateMany',async()=>({}));
  const res=response();await handler(targets,'/:id/month','put')(request({month:'2099-11',annual:{sales:200},productTargets:[],expectedVersion:1}),res);
  assert.equal(res.code,200,JSON.stringify(res.payload));assert.equal(customer.monthly.find(row=>row.month==='2099-11').sales,200);
  assert.equal(customer.annual.sales,1300);assert.equal(companyPlan.annual.sales,1300);
  assert.equal(hierarchy.length,2);assert.ok(hierarchy.every(row=>row.annual.sales===1300));
});

test('a stale browser version is rejected before saving an edited month',async t=>{
  t.mock.method(Target,'findOne',()=>query({_id:'ID',version:5}));
  t.mock.method(Target,'findOneAndUpdate',async()=>assert.fail('Must reject before saving'));
  const res=response();await handler(targets,'/:id/month','put')(request({expectedVersion:4}),res);
  assert.equal(res.code,409);
});
