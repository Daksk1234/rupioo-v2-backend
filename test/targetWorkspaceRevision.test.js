import test from 'node:test';
import assert from 'node:assert/strict';
import {capacityHierarchy,allocateCompanyTarget,reviseTargetMonth,normalizeCompanyTarget} from '../src/services/companyTargetEngine.js';
import {buildTargetPlan,splitTargetPlan,aggregateTargetPlans} from '../src/services/targetPlanning.js';
import {salesDepartmentRoles,validateTargetOwners,assertNewYearStart,currentTargetMonth} from '../src/services/targetDepartmentRules.js';
const config={targetName:'Yearly 2026-27',targetType:'AMOUNT',targetPeriod:'YEARLY',startsOn:'2026-12-01',endsOn:'2027-03-31',annual:{sales:4000},productTargets:[],allocationMode:'EQUAL'};
const users=[{_id:'M',name:'Manager',role:'SALES_MANAGER'},{_id:'SP',name:'Sales',role:'SALES_PERSON',assignedToUserId:'M'},{_id:'SP2',name:'Sales2',role:'SALES_PERSON',assignedToUserId:'M'}];
const customers=[{globalCustomerId:'A',salespersonId:'SP'},{globalCustomerId:'B',salespersonId:'SP'},{globalCustomerId:'C',salespersonId:'SP2'}];
const get=(nodes,key)=>nodes.find(node=>node.nodeKey===key);
const months=['2026-12','2027-01','2027-02','2027-03'];
const fixture=()=>allocateCompanyTarget(config,capacityHierarchy(customers,users,{allocationMode:'EQUAL'}));
test('new December FY allocation has four months and divides the full amount across them',()=>{
  const now=new Date('2026-11-30T18:30:00Z');assert.equal(currentTargetMonth(now),'2026-12');assertNewYearStart(config,now);assert.throws(()=>assertNewYearStart({...config,startsOn:'2026-04-01'},now),/Completed months/);
  const nodes=fixture();for(const node of nodes)assert.deepEqual(node.monthly.map(row=>row.month),months);assert.equal(get(nodes,'COMPANY').monthly[0].sales,1000);
  const legacy=buildTargetPlan({financialYear:'2026-27',annual:{sales:4000},startMonth:'2026-12'});assert.deepEqual(legacy.monthly.map(row=>row.month),months);assert.deepEqual(splitTargetPlan(legacy,2,'2026-27')[0].monthly.map(row=>row.month),months);assert.deepEqual(aggregateTargetPlans([legacy],'2026-27').monthly.map(row=>row.month),months);
});
test('monthly role edit only reallocates selected branch and month; updates parents',()=>{
  const nodes=fixture(),changed=reviseTargetMonth(config,nodes,'USER:SP',{month:'2027-01',amount:800});
  assert.equal(get(changed,'USER:SP').monthly[1].sales,800);assert.equal(get(changed,'CUSTOMER:A').monthly[1].sales,400);assert.equal(get(changed,'CUSTOMER:B').monthly[1].sales,400);assert.equal(get(changed,'USER:SP2').monthly[1].sales,500);assert.equal(get(changed,'COMPANY').monthly[1].sales,1300);assert.equal(get(changed,'COMPANY').annual.sales,4300);
  for(const row of nodes)for(const index of [0,2,3])assert.deepEqual(get(changed,row.nodeKey).monthly[index],row.monthly[index]);
  assert.throws(()=>reviseTargetMonth(config,nodes,'USER:SP',{month:'2026-11',amount:100}),/already included/);
});
test('customer edit changes only that customer and ancestors; not the other customer',()=>{
  const nodes=fixture(),changed=reviseTargetMonth(config,nodes,'CUSTOMER:A',{month:'2026-12',amount:100});assert.equal(get(changed,'CUSTOMER:B').monthly[0].sales,250);assert.equal(get(changed,'USER:SP').monthly[0].sales,350);assert.equal(get(changed,'COMPANY').monthly[0].sales,850);assert.equal(get(changed,'COMPANY').annual.sales,3850);
});
test('product edits reconcile quantity and amount, and can clear a single month',()=>{
  const products=new Map([['P',{name:'Plate',qtyInBag:10,salePrice:2}]]),productConfig=normalizeCompanyTarget({...config,targetType:'PRODUCT',productTargets:[{productId:'P',primaryQty:400,basicPrice:2}]},products),nodes=allocateCompanyTarget(productConfig,capacityHierarchy(customers,users,{allocationMode:'EQUAL'}));
  const revised=reviseTargetMonth(productConfig,nodes,'USER:SP',{month:'2027-02',productTargets:[{productId:'P',primaryQty:80,basicPrice:2}]},products);assert.equal(get(revised,'USER:SP').monthly[2].productTargets[0].primaryQty,80);assert.equal(get(revised,'COMPANY').monthly[2].sales,260);assert.deepEqual(get(revised,'COMPANY').monthly[0],get(nodes,'COMPANY').monthly[0]);
  const cleared=reviseTargetMonth(productConfig,revised,'USER:SP',{month:'2027-02',productTargets:[]},products);assert.equal(get(cleared,'USER:SP').monthly[2].sales,0);assert.equal(get(cleared,'COMPANY').monthly[2].sales,100);
});
test('department tabs use arbitrary role ranks and require salesperson and customer at the bottom',()=>{
  const roles=['SALES_MANAGER','TEAM_LEADER','SALES_PERSON','CUSTOMER'].map((code,i)=>({_id:code,name:code,departmentId:'D',code,hierarchyOrder:i+1}));const department=salesDepartmentRoles(roles);assert.equal(department.valid,true);assert.deepEqual(department.roles.map(r=>r.code),roles.map(r=>r.code));assert.equal(salesDepartmentRoles([...roles,{_id:'X',code:'OTHER',departmentId:'D',hierarchyOrder:5}]).valid,false);assert.equal(salesDepartmentRoles(roles.map(row=>row.code==='CUSTOMER'?{...row,departmentId:'OTHER'}:row)).valid,false);
  const userRows=[{_id:'M',role:'SALES_MANAGER',departmentId:'D'},{_id:'T',role:'TEAM_LEADER',departmentId:'D',assignedToUserId:'M'},{_id:'SP',role:'SALES_PERSON',departmentId:'D',assignedToUserId:'T'}];assert.doesNotThrow(()=>validateTargetOwners([customers[0]],userRows,department));assert.throws(()=>validateTargetOwners([customers[0]],userRows.map(row=>row._id==='SP'?{...row,assignedToUserId:'M'}:row),department),/immediately higher/);
});
