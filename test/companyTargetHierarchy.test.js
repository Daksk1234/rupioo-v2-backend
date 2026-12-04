import test from 'node:test';
import assert from 'node:assert/strict';
import {capacityHierarchy,allocateCompanyTarget,reviseTargetBranch,normalizeCompanyTarget,targetFilterBounds,targetPeriodSummary,weightedTargetSplit,rollupTargetLeaves} from '../src/services/companyTargetEngine.js';
const config={targetName:'November onward',targetType:'AMOUNT',startsOn:'2026-11-01',endsOn:'2027-03-31',annual:{sales:108000},productTargets:[],allocationMode:'EQUAL'};
function organization(){
  const users=[{_id:'ADMIN',name:'Super Admin',role:'SUPERADMIN'},{_id:'SM',name:'Sales manager',role:'SALES_MANAGER',assignedToUserId:'ADMIN'}],customers=[];
  for(let t=0;t<3;t++){
    const tl=`TL${t}`;users.push({_id:tl,name:tl,role:'TEAM_LEADER',assignedToUserId:'SM'});
    for(let st=0;st<3;st++){
      const senior=`${tl}-STL${st}`;users.push({_id:senior,name:senior,role:'SENIOR_TEAM_LEADER',assignedToUserId:tl});
      for(let s=0;s<4;s++){
        const person=`${senior}-SP${s}`;users.push({_id:person,name:person,role:'SALES_PERSON',assignedToUserId:senior});
        for(let c=0;c<10;c++)customers.push({globalCustomerId:`${person}-C${c}`,localName:`Customer ${customers.length+1}`,salespersonId:person});
      }
    }
  }
  return {users,customers};
}
const fixture=()=>{const org=organization(),hierarchy=capacityHierarchy(org.customers,org.users,{allocationMode:'EQUAL'});return {...org,hierarchy,nodes:allocateCompanyTarget(config,hierarchy)};};
const find=(nodes,key)=>nodes.find(node=>node.nodeKey===key);
test('only debtor customers receive targets; creditors need no salesperson or capacity',()=>{
  const customers=[{globalCustomerId:'BUYER',partyType:'DEBITOR',salespersonId:'SP'},{globalCustomerId:'SUPPLIER',partyType:'CREDITOR'},{globalCustomerId:'OLD_SUPPLIER',partyType:'CREDITOR',salespersonId:'SP'}];
  const hierarchy=capacityHierarchy(customers,[{_id:'SP',name:'Sales'}]);
  const nodes=allocateCompanyTarget({...config,annual:{sales:1000}},hierarchy);
  assert.deepEqual(find(nodes,'COMPANY').customerIds,['BUYER']);
  assert.equal(find(nodes,'CUSTOMER:BUYER').annual.sales,1000);
  assert.equal(nodes.some(node=>node.entityId==='SUPPLIER'||node.entityId==='OLD_SUPPLIER'),false);
  assert.throws(()=>capacityHierarchy([{globalCustomerId:'BUYER',partyType:'DEBITOR'}],[]),/no assigned salesperson/);
});
test('company divides through 3 TLs, 3 STLs per TL, 4 salespeople per STL and 10 customers per salesperson',()=>{
  const {nodes,customers}=fixture();assert.equal(customers.length,360);
  assert.equal(find(nodes,'USER:TL0').annual.sales,36000);assert.equal(find(nodes,'USER:TL0-STL0').annual.sales,12000);
  assert.equal(find(nodes,'USER:TL0-STL0-SP0').annual.sales,3000);assert.equal(find(nodes,'CUSTOMER:TL0-STL0-SP0-C0').annual.sales,300);
  assert.equal(find(nodes,'COMPANY').annual.sales,108000);
  assert.deepEqual(find(nodes,'COMPANY').monthly.map(row=>row.month),['2026-11','2026-12','2027-01','2027-02','2027-03']);
});
test('unequal branch sizes still split at the parent level rather than across all customers globally',()=>{
  const users=[{_id:'A',name:'A'},{_id:'B',name:'B'}],customers=[{globalCustomerId:'C1',salespersonId:'A'},{globalCustomerId:'C2',salespersonId:'B'},{globalCustomerId:'C3',salespersonId:'B'}];
  const nodes=allocateCompanyTarget({...config,annual:{sales:1000}},capacityHierarchy(customers,users,{allocationMode:'EQUAL'}));
  assert.equal(find(nodes,'CUSTOMER:C1').annual.sales,500);assert.equal(find(nodes,'CUSTOMER:C2').annual.sales,250);assert.equal(find(nodes,'CUSTOMER:C3').annual.sales,250);
});
test('historical sales seed capacity and new customers receive a documented cold-start floor',()=>{
  const hierarchy=capacityHierarchy([{globalCustomerId:'C1',salespersonId:'SP'},{globalCustomerId:'C2',salespersonId:'SP'}],[{_id:'SP',name:'Sales'}],{history:{C1:100,C2:0}});
  assert.equal(find(hierarchy,'CUSTOMER:C1').capacityWeight,100);assert.equal(find(hierarchy,'CUSTOMER:C2').capacityWeight,12.5);
  const nodes=allocateCompanyTarget({...config,annual:{sales:900}},hierarchy);
  assert.equal(find(nodes,'CUSTOMER:C1').annual.sales,800);assert.equal(find(nodes,'CUSTOMER:C2').annual.sales,100);
});
test('capacity shares reconcile both across months and for the complete scheme',()=>{
  const hierarchy=capacityHierarchy([{globalCustomerId:'C1',salespersonId:'SP'},{globalCustomerId:'C2',salespersonId:'SP'}],[{_id:'SP',name:'Sales'}],{weights:{'CUSTOMER:C1':3,'CUSTOMER:C2':4}});
  const nodes=allocateCompanyTarget({...config,annual:{sales:1000}},hierarchy);
  assert.equal(find(nodes,'CUSTOMER:C1').annual.sales,428.57);assert.equal(find(nodes,'CUSTOMER:C2').annual.sales,571.43);
  for(let i=0;i<5;i++)assert.equal(Math.round((find(nodes,'CUSTOMER:C1').monthly[i].sales+find(nodes,'CUSTOMER:C2').monthly[i].sales)*100),20000);
});
test('a direct customer override updates every connected ancestor and leaves sibling customers unchanged',()=>{
  const {nodes}=fixture(),key='CUSTOMER:TL0-STL0-SP0-C0';
  const revised=reviseTargetBranch(config,nodes,key,{amount:600});
  assert.equal(find(revised,key).annual.sales,600);assert.equal(find(revised,'USER:TL0-STL0-SP0').annual.sales,3300);
  assert.equal(find(revised,'USER:TL0-STL0').annual.sales,12300);assert.equal(find(revised,'USER:TL0').annual.sales,36300);
  assert.equal(find(revised,'USER:SM').annual.sales,108300);assert.equal(find(revised,'USER:ADMIN').annual.sales,108300);assert.equal(find(revised,'COMPANY').annual.sales,108300);
  assert.equal(find(revised,'CUSTOMER:TL0-STL0-SP0-C1').annual.sales,300);assert.equal(config.annual.sales,108000);
});
test('a manager or TL override redistributes down that branch and recalculates parents',()=>{
  const {nodes}=fixture(),revised=reviseTargetBranch(config,nodes,'USER:TL0',{amount:90000});
  assert.equal(find(revised,'USER:TL0-STL0').annual.sales,30000);assert.equal(find(revised,'USER:TL0-STL0-SP0').annual.sales,7500);
  assert.equal(find(revised,'CUSTOMER:TL0-STL0-SP0-C0').annual.sales,750);assert.equal(find(revised,'USER:TL1').annual.sales,36000);
  assert.equal(find(revised,'COMPANY').annual.sales,162000);
});
test('percentage targets mean growth over server-computed baseline sales',()=>{
  const result=normalizeCompanyTarget({...config,targetType:'PERCENTAGE',growthPct:20},{},{baselineSales:1000});
  assert.equal(result.annual.sales,1200);assert.equal(result.baselineSales,1000);
  assert.throws(()=>normalizeCompanyTarget({...config,targetType:'PERCENTAGE',growthPct:20},{},{baselineSales:0}),/no posted sales/);
});
test('yearly product entry divides through all twelve months or only the remaining active months',()=>{
  const products=new Map([['P1',{name:'Plate',qtyInBag:100,basicUnit:'PCS',packingUnitName:'BAG',salePrice:4.03}]]);
  const hierarchy=capacityHierarchy([{globalCustomerId:'C1',salespersonId:'SP'}],[{_id:'SP',name:'Sales'}]);
  for(const [startsOn,count,primary,secondary,amount] of [['2026-04-01',12,1000,10,4030],['2026-11-01',5,2400,24,9672]]){
    const normalized=normalizeCompanyTarget({...config,targetPeriod:'YEARLY',startsOn,targetType:'PRODUCT',productTargets:[{productId:'P1',secondaryQty:120,basicPrice:4.03}]},products);
    const root=find(allocateCompanyTarget(normalized,hierarchy),'COMPANY');
    assert.equal(root.monthly.length,count);assert.equal(root.annual.sales,48360);
    assert.equal(root.monthly[0].month,startsOn.slice(0,7));
    for(const month of root.monthly){assert.equal(month.productTargets[0].primaryQty,primary);assert.equal(month.productTargets[0].secondaryQty,secondary);assert.equal(month.sales,amount);}
  }
});
test('monthly targets remain in one month and period labels cannot contradict target dates',()=>{
  const normalized=normalizeCompanyTarget({...config,targetPeriod:'MONTHLY',startsOn:'2026-11-01',endsOn:'2026-11-30',amount:1000},new Map());
  const hierarchy=capacityHierarchy([{globalCustomerId:'C1',salespersonId:'SP'}],[{_id:'SP',name:'Sales'}]);
  assert.equal(allocateCompanyTarget(normalized,hierarchy)[0].monthly.length,1);
  assert.throws(()=>normalizeCompanyTarget({...config,targetPeriod:'MONTHLY',amount:1000},new Map()),/must end on 2026-11-30/);
  assert.throws(()=>normalizeCompanyTarget({...config,targetPeriod:'YEARLY',endsOn:'2027-04-01',amount:1000},new Map()),/must end on 2027-03-31/);
});
test('product quantities and every paise reconcile at all hierarchy levels',()=>{
  const {hierarchy}=fixture(),product={productId:'P1',productName:'Plate',primaryQty:1080,basicPrice:4.03,secondarySize:100,targetAmount:4352.4};
  const nodes=allocateCompanyTarget({...config,targetType:'PRODUCT',annual:{sales:4352.4},productTargets:[product]},hierarchy),root=find(nodes,'COMPANY');
  assert.equal(root.productTargets[0].primaryQty,1080);assert.equal(root.annual.sales,4352.4);
  for(const node of nodes.filter(row=>row.children.length)){
    const childTotal=node.children.reduce((sum,key)=>sum+find(nodes,key).annual.sales,0);assert.equal(Math.round(childTotal*100),Math.round(node.annual.sales*100));
  }
  assert.deepEqual(weightedTargetSplit(.02,[1,1,1]),[.01,.01,0]);
});
test('November targets exclude prior months and sales before their exact start date',()=>{
  const {nodes}=fixture(),node=find(nodes,'CUSTOMER:TL0-STL0-SP0-C0'),starts={...config,startsOn:'2026-11-15'};
  const history=[{customerGlobalId:node.entityId,date:'2026-10-31',sales:10000},{customerGlobalId:node.entityId,date:'2026-11-10',sales:1000},{customerGlobalId:node.entityId,date:'2026-11-20',sales:20},{customerGlobalId:'OTHER',date:'2026-11-20',sales:99999}];
  const october=targetPeriodSummary(node,starts,targetFilterBounds(starts,{period:'MONTHLY',periodKey:'2026-10'}),history);
  assert.equal(october.target,0);assert.equal(october.achieved,0);
  const november=targetPeriodSummary(node,starts,targetFilterBounds(starts,{period:'MONTHLY',periodKey:'2026-11'}),history);
  assert.equal(november.target,60);assert.equal(november.achieved,20);assert.equal(november.balance,40);
});
test('quarterly and half-year filters intersect with the scheme and cannot count earlier periods',()=>{
  const {nodes}=fixture(),node=find(nodes,'COMPANY');
  const q1=targetPeriodSummary(node,config,targetFilterBounds(config,{period:'QUARTERLY',periodKey:'1',financialYear:'2026-27'}));
  const q3=targetPeriodSummary(node,config,targetFilterBounds(config,{period:'QUARTERLY',periodKey:'3',financialYear:'2026-27'}));
  const h1=targetPeriodSummary(node,config,targetFilterBounds(config,{period:'HALF_YEARLY',periodKey:'1',financialYear:'2026-27'}));
  assert.equal(q1.target,0);assert.equal(h1.target,0);assert.equal(q3.target,43200);
});
test('hierarchy refresh preserves revised customer targets while moving their connected manager',()=>{
  const users=[{_id:'A',name:'A'},{_id:'B',name:'B'}],original=capacityHierarchy([{globalCustomerId:'C1',salespersonId:'A'}],users,{allocationMode:'EQUAL'}),nodes=allocateCompanyTarget({...config,annual:{sales:500}},original);
  const next=capacityHierarchy([{globalCustomerId:'C1',salespersonId:'B'}],users,{allocationMode:'EQUAL'}),result=rollupTargetLeaves(next,nodes.filter(row=>row.level==='CUSTOMER'));
  assert.equal(find(result,'USER:B').annual.sales,500);assert.equal(find(result,'CUSTOMER:C1').annual.sales,500);assert.equal(result.some(row=>row.nodeKey==='USER:A'),false);
});
test('invalid capacities, unassigned customers and reporting cycles fail before publication',()=>{
  assert.throws(()=>weightedTargetSplit(100,[0,0]),/positive capacity/);assert.throws(()=>weightedTargetSplit(100,[-1,1]),/valid capacity/);
  assert.throws(()=>capacityHierarchy([{globalCustomerId:'C1',localName:'Unassigned'}],[]),/no assigned salesperson/);
  assert.throws(()=>capacityHierarchy([{globalCustomerId:'C1',salespersonId:'A'}],[{_id:'A',assignedToUserId:'B'},{_id:'B',assignedToUserId:'A'}]),/cycle/);
});
