import test from 'node:test';
import assert from 'node:assert/strict';
import {buildTargetPlan,splitTargetPlan,splitTargetValue,aggregateTargetPlans,editTargetMonth,targetMonths,targetHierarchy,targetRound} from '../src/services/targetPlanning.js';
import {enrichTargetAchievements,postedTargetAchievement} from '../src/services/targetAchievementService.js';
import {CustomerVisit} from '../src/models/index.js';

const fy='2026-27';
const products=new Map([['P1',{name:'One',qtyInBag:10,basicUnit:'PCS',salePrice:3.33}],['P2',{name:'Two',qtyInBag:5,basicUnit:'PCS',salePrice:1.01}]]);
const plan=()=>buildTargetPlan({financialYear:fy,annual:{collection:12000,visits:24},productTargets:[{productId:'P1',primaryQty:100,basicPrice:3.33},{productId:'P2',secondaryQty:3,basicPrice:1.01}]},products);
const total=(rows,key)=>targetRound(rows.reduce((sum,row)=>sum+Number(row[key]||0),0));

test('old DMS yearly product targets use packing conversions and sum to April–March',()=>{
  const target=plan();
  assert.equal(target.annual.sales,348.15);assert.equal(target.productTargets[1].primaryQty,15);
  assert.equal(target.monthly[0].month,'2026-04');assert.equal(target.monthly.at(-1).month,'2027-03');
  assert.equal(total(target.monthly,'sales'),348.15);assert.equal(total(target.monthly,'collection'),12000);
  for(const product of target.productTargets){
    const months=target.monthly.flatMap(month=>month.productTargets.filter(row=>row.productId===product.productId));
    assert.equal(total(months,'primaryQty'),product.primaryQty);assert.equal(total(months,'targetAmount'),product.targetAmount);
  }
  assert.throws(()=>targetMonths('2026-28'),/financial year/);
});

test('many customer allocations preserve every paise and quantity through hierarchy rollups',()=>{
  const target=plan(),customers=splitTargetPlan(target,37,fy),combined=aggregateTargetPlans(customers,fy);
  assert.deepEqual(combined.annual,target.annual);
  assert.deepEqual(combined.productTargets.map(row=>[row.productId,row.primaryQty,row.targetAmount]),target.productTargets.map(row=>[row.productId,row.primaryQty,row.targetAmount]));
  for(let i=0;i<12;i++)assert.equal(combined.monthly[i].sales,target.monthly[i].sales);
  assert.deepEqual(splitTargetValue(.02,3),[.01,.01,0]);
});

test('negative, invalid, duplicate and other-company product targets cannot be published',()=>{
  for(const rows of [[{productId:'P3',primaryQty:1}],[{productId:'P1',primaryQty:-1}],[{productId:'P1',primaryQty:NaN}],[{productId:'P1',primaryQty:1},{productId:'P1',primaryQty:2}]])assert.throws(()=>buildTargetPlan({financialYear:fy,productTargets:rows},products));
  assert.throws(()=>buildTargetPlan({financialYear:fy,annual:{sales:Infinity}}));
});

test('editing November can apply to upcoming months while completed months remain frozen',()=>{
  const target={...plan(),financialYear:fy};
  const edited=editTargetMonth(target,{month:'November',annual:{sales:900},productTargets:[],applyFuture:true},products,new Date('2026-11-15'));
  assert.deepEqual(edited.monthly.slice(0,7),target.monthly.slice(0,7));
  assert.ok(edited.monthly.slice(7).every(row=>row.sales===900&&row.productTargets.length===0&&row.isEdited));
  assert.equal(edited.annual.sales,total(edited.monthly,'sales'));
  assert.throws(()=>editTargetMonth(target,{month:'October',annual:{sales:1}},products,new Date('2026-11-15')),/Completed month/);
});

test('salesperson and manager allocations follow ownership and reporting ancestors with cycle protection',()=>{
  const customers=[{globalCustomerId:'C1',salespersonId:'SP'},{globalCustomerId:'C2',salespersonId:'MGR'},{globalCustomerId:'SUPPLIER',partyType:'CREDITOR',salespersonId:'SP'}];
  const users=[{_id:'SP',name:'Sales',assignedToUserId:'MGR'},{_id:'MGR',name:'Manager',assignedToUserId:'HEAD'},{_id:'HEAD',name:'Head',assignedToUserId:'MGR'}];
  const hierarchy=targetHierarchy(customers,users);
  assert.deepEqual(hierarchy.find(row=>row.level==='USER'&&row.entityId==='SP').customerIds,['C1']);
  assert.deepEqual(hierarchy.find(row=>row.level==='MANAGER'&&row.entityId==='MGR').customerIds.sort(),['C1','C2']);
});

test('achievement uses customer, month and product scope for salesperson/manager rollups',()=>{
  const customers=[{globalCustomerId:'C1',localName:'Customer 1',salespersonId:'SP'},{globalCustomerId:'C2',localName:'Other',salespersonId:'OTHER'}];
  const users=[{_id:'SP',name:'Sales',assignedToUserId:'MGR'},{_id:'MGR',name:'Manager'}];
  const targets=[{...plan(),financialYear:fy,level:'CUSTOMER',entityId:'C1'},{...plan(),financialYear:fy,level:'USER',entityId:'SP'},{...plan(),financialYear:fy,level:'MANAGER',entityId:'MGR'}];
  const actual={sales:[{_id:{customer:'C1',month:'2026-11'},sales:200},{_id:{customer:'C2',month:'2026-11'},sales:9999}],collections:[{_id:{customer:'C1',month:'2026-11'},collection:100}],visits:[{_id:{customer:'C1',month:'2026-11'},visits:2}],products:[{_id:{customer:'C1',month:'2026-11',product:'P1'},qty:20,amount:66.6}]};
  const result=enrichTargetAchievements(targets,actual,customers,users);
  for(const target of result){assert.equal(target.achievement.sales,200);assert.equal(target.achievement.collection,100);assert.equal(target.achievement.visits,2);assert.equal(target.productTargets[0].achievedQty,20);assert.equal(target.monthly.find(row=>row.month==='2026-04').achievement.sales,0);}
});

test('posted source queries are FY/date/tenant scoped, exclude performas and use invoice-discount sales basis',async t=>{
  let invoiceQuery,receiptQuery,visitQuery;
  t.mock.method(CustomerVisit,'aggregate',async stages=>{visitQuery=stages[0].$match;return [];});
  await postedTargetAchievement({tenantKey:'TENANT',financialYear:fy,asOf:'2026-11-29'},{collectionExists:async()=>true,modelsFor:()=>({SalesInvoice:{aggregate:async stages=>{invoiceQuery=stages;return [{totals:[],products:[]}];}},Receipt:{aggregate:async stages=>{receiptQuery=stages[0].$match;return [];}}})});
  assert.equal(invoiceQuery[0].$match.tenantKey,'TENANT');assert.equal(invoiceQuery[0].$match.status,'POSTED');assert.deepEqual(invoiceQuery[0].$match.invoiceType,{$ne:'PERFORMA'});
  assert.equal(invoiceQuery[1].$facet.totals[0].$group.sales.$sum,'$subtotal');
  assert.equal(invoiceQuery[0].$match.date.$gte.toISOString(),'2026-04-01T00:00:00.000Z');assert.equal(receiptQuery.date.$lte.toISOString(),'2026-11-29T23:59:59.999Z');
  assert.equal(visitQuery.financialYear,fy);assert.equal(visitQuery.status,'COMPLETED');
});
