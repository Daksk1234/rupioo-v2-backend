import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {Target,CustomerLink,CompanyProfile,User} from '../src/models/index.js';
import {CompanyTargetPlan,readTargetSales,publishCompanyTarget,mobileCompanyTargets,targetPlanningContext} from '../src/services/companyTargetService.js';
import {capacityHierarchy,allocateCompanyTarget} from '../src/services/companyTargetEngine.js';
import {financialModels} from '../src/services/accountingService.js';
import customerRoutes from '../src/routes/customerApp.js';
import companyRoutes from '../src/routes/companyTargets.js';
import customerMasterRoutes from '../src/routes/customers.js';
const config={targetName:'Scheme',targetType:'AMOUNT',startsOn:'2026-11-01',endsOn:'2027-03-31',annual:{sales:1000},productTargets:[],allocationMode:'EQUAL',customerIds:['C1','C2']};
const nodes=()=>allocateCompanyTarget(config,capacityHierarchy([{globalCustomerId:'C1',localName:'Private first customer',salespersonId:'SP1'},{globalCustomerId:'C2',localName:'Private other customer',salespersonId:'SP2'}],[{_id:'SP1',name:'First salesperson'},{_id:'SP2',name:'Other salesperson'}],{allocationMode:'EQUAL'}));
const query=value=>({select(){return this;},sort(){return this;},lean:async()=>value});
const response=()=>({code:200,status(code){this.code=code;return this;},json(payload){this.payload=payload;return this;}});
const plan={_id:'PLAN',tenantKey:'TENANT',activeRevision:'ACTIVE',version:2,config,...config};
test('target planning selects debtor customers, excluding purchase-side suppliers before assignment checks',async t=>{
  t.mock.method(CustomerLink,'find',filter=>{assert.equal(filter.tenantKey,'TENANT');assert.equal(filter.status,'ACTIVE');assert.ok(filter.partyType.$in.includes('DEBITOR'));assert.ok(!filter.partyType.$in.includes('CREDITOR'));assert.ok(!filter.partyType.$in.includes('BOTH'));return query([{globalCustomerId:'BUYER',partyType:'DEBITOR',salespersonId:'SP'}]);});
  t.mock.method(User,'find',()=>({select(){return this;},populate(){return this;},lean:async()=>[{_id:'SP',name:'Sales'}]}));
  const context=await targetPlanningContext('TENANT');assert.deepEqual(capacityHierarchy(context.customers,context.users)[0].customerIds,['BUYER']);
});
test('a creditor can use the assignment endpoint without a pincode or salesperson and stale assignments are cleared',async t=>{
  let saved=0;const link={globalCustomerId:'SUPPLIER',partyType:'CREDITOR',salespersonId:'OLD',save:async()=>{saved++;}};
  t.mock.method(CustomerLink,'findOne',async filter=>{assert.equal(filter.tenantKey,'TENANT');return link;});
  t.mock.method(User,'find',()=>assert.fail('Do not look up salesperson assignment for a creditor'));
  const handler=customerMasterRoutes.stack.find(layer=>layer.route?.path==='/:globalId/assign-salesperson').route.stack.at(-1).handle,res=response();
  await handler({auth:{role:'SUPERADMIN',tenantKey:'TENANT',sub:'ADMIN'},params:{globalId:'SUPPLIER'},body:{salespersonId:'SP'}},res);
  assert.equal(res.code,200);assert.equal(res.payload.data.requiresAssignment,false);assert.equal(link.salespersonId,'');assert.equal(saved,1);
});
function source(t){
  t.mock.method(CompanyTargetPlan,'find',filter=>{assert.equal(filter.tenantKey,'TENANT');return query([plan]);});
  t.mock.method(Target,'find',filter=>{assert.equal(filter.tenantKey,'TENANT');assert.equal(filter.allocationRevision,'ACTIVE');return query(nodes());});
  t.mock.method(mongoose.connection,'getClient',()=>({db:()=>({listCollections:()=>({hasNext:async()=>true})})}));
  const {SalesInvoice}=financialModels('TENANT','2026-27');
  t.mock.method(SalesInvoice,'aggregate',async stages=>{
    assert.equal(stages[0].$match.status,'POSTED');assert.deepEqual(stages[0].$match.invoiceType,{$ne:'PERFORMA'});
    assert.equal(stages[0].$match.date.$gte.toISOString(),'2026-11-01T00:00:00.000Z');
    return [{sales:[{_id:{customer:'C1'},sales:100},{_id:{customer:'C2'},sales:800}],products:[]}];
  });
}
test('target source reads only posted customer sales inside the exact period across FY stores',async()=>{
  const calls=[];
  const result=await readTargetSales({tenantKey:'TENANT',from:'2026-11-15',to:'2027-04-10',customerIds:['C1']},{collectionExists:async()=>true,modelsFor:(tenantKey,financialYear)=>({SalesInvoice:{aggregate:async stages=>{calls.push({tenantKey,financialYear,stages});return [{sales:[{_id:{customer:'C1'},sales:50}],products:[]}];}}})});
  assert.equal(result.sales.reduce((sum,row)=>sum+row.sales,0),100);assert.deepEqual(calls.map(row=>row.financialYear),['2026-27','2027-28']);
  for(const call of calls){const match=call.stages[0].$match;assert.equal(match.tenantKey,'TENANT');assert.equal(match.status,'POSTED');assert.deepEqual(match.customerGlobalId,{$in:['C1']});assert.deepEqual(match.invoiceType,{$ne:'PERFORMA'});assert.equal(match.date.$gte.toISOString(),'2026-11-15T00:00:00.000Z');assert.equal(match.date.$lte.toISOString(),'2027-04-10T23:59:59.999Z');}
});
test('new allocation snapshots are complete before the active revision changes and never reuse Mongo IDs',async t=>{
  const events=[];
  t.mock.method(Target,'insertMany',async rows=>{events.push('snapshots');assert.ok(rows.every(row=>row._id===undefined&&row.schemeId==='PLAN'&&row.source==='COMPANY_HIERARCHY_V2'));assert.equal(rows.length,nodes().length);for(const row of rows){assert.ok(row.monthly.every(month=>month._id===undefined));assert.equal(new Target(row).validateSync(),undefined);}});
  t.mock.method(CompanyTargetPlan,'findOneAndUpdate',(filter,update)=>{events.push('publish');assert.equal(filter.tenantKey,'TENANT');assert.equal(filter.version,2);assert.ok(update.$set.activeRevision);return query({...plan,version:3,activeRevision:update.$set.activeRevision});});
  // Branch revision clones lean Mongo records, including embedded month IDs.
  const saved=nodes().map(node=>({...node,_id:new mongoose.Types.ObjectId(),monthly:node.monthly.map(month=>({...month,_id:new mongoose.Types.ObjectId()}))}));
  const result=await publishCompanyTarget(plan,config,structuredClone(saved),{actorId:'ADMIN'});
  assert.equal(result.version,3);assert.deepEqual(events,['snapshots','publish']);
});
test('a concurrent update cannot replace the published target revision',async t=>{
  t.mock.method(Target,'insertMany',async()=>[]);t.mock.method(CompanyTargetPlan,'findOneAndUpdate',()=>query(null));
  await assert.rejects(publishCompanyTarget(plan,config,nodes(),{actorId:'ADMIN'}),error=>error.statusCode===409);
  assert.equal(plan.activeRevision,'ACTIVE');
});
test('customer mobile balances contain only the signed-in customer target and achievement',async t=>{
  source(t);const result=await mobileCompanyTargets({tenantKey:'TENANT',financialYear:'2026-27',customerGlobalId:'C1'});
  assert.equal(result.items.length,1);assert.equal(result.items[0].target,500);assert.equal(result.items[0].achieved,100);assert.equal(result.items[0].balance,400);
  assert.equal(JSON.stringify(result).includes('Private other customer'),false);assert.equal(result.refreshAfterSeconds,15);
});
test('salesperson balances follow current permitted customers after reassignment',async t=>{
  source(t);const result=await mobileCompanyTargets({tenantKey:'TENANT',financialYear:'2026-27',userId:'SP1',visibleCustomerIds:['C2']});
  assert.equal(result.items[0].target,500);assert.equal(result.items[0].achieved,800);assert.equal(result.items[0].balance,0);assert.equal(result.items[0].overAchievement,300);
});
test('customer target endpoint ignores a browser-supplied customer identity',async t=>{
  source(t);
  t.mock.method(CompanyProfile,'findOne',()=>query({tenantKey:'TENANT',status:'ACTIVE'}));
  t.mock.method(CustomerLink,'findOne',filter=>{assert.equal(filter.globalCustomerId,'C1');assert.equal(filter.tenantKey,'TENANT');return query({status:'ACTIVE',globalCustomerId:'C1'});});
  const handler=customerRoutes.stack.find(layer=>layer.route?.path==='/targets').route.stack.at(-1).handle,res=response();
  await handler({headers:{'x-customer-supplier-id':'SUPPLIER'},query:{customerGlobalId:'C2'},customerAuth:{globalCustomerId:'C1'}},res);
  assert.equal(res.code,200);assert.equal(res.payload.data.items[0].achieved,100);
});
test('a supplier creditor has no customer app sales targets',async t=>{
  t.mock.method(CompanyProfile,'findOne',()=>query({tenantKey:'TENANT',status:'ACTIVE'}));
  t.mock.method(CustomerLink,'findOne',()=>query({status:'ACTIVE',globalCustomerId:'SUPPLIER',partyType:'CREDITOR'}));
  t.mock.method(CompanyTargetPlan,'find',()=>assert.fail('Do not load customer targets for a creditor'));
  const handler=customerRoutes.stack.find(layer=>layer.route?.path==='/targets').route.stack.at(-1).handle,res=response();
  await handler({headers:{'x-customer-supplier-id':'COMPANY'},query:{},customerAuth:{globalCustomerId:'SUPPLIER'}},res);
  assert.equal(res.code,200);assert.deepEqual(res.payload.data.items,[]);
});
test('only Super Admin can revise capacities and target allocations',()=>{
  const res=response();let continued=false;
  companyRoutes.stack[1].handle({method:'PUT',auth:{role:'SALES_PERSON',permissions:['dms.sales.target_creation.edit']}},res,()=>{continued=true;});
  assert.equal(res.code,403);assert.equal(continued,false);
});
