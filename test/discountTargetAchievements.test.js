import test from 'node:test';
import assert from 'node:assert/strict';
import {discountTargetAchievements} from '../src/services/discountTargetService.js';
import {Target} from '../src/models/index.js';
const base={tenantKey:'T-1',financialYear:'2026-27',customerGlobalId:'C-1',date:new Date('2026-11-24T00:00:00.000Z')};
const rule={code:'PROMO',basis:'TARGET',target:{source:'SCHEME',metric:'PRODUCT_QUANTITY',productId:'P-1',threshold:100,startDate:'2026-04-01',endDate:'2027-03-31'}};
const fixture=(value=100,exists=true)=>{
  const calls=[];
  return {calls,dependencies:{companyAllocationFor:async()=>null,collectionExists:async()=>exists,modelsFor:(tenantKey,fy)=>({SalesInvoice:{aggregate:async stages=>{calls.push({tenantKey,fy,stages});return [{value}]}}})}};
};
test('product achievements query only the tenant/customer posted product lines in the scheme period',async()=>{
  const f=fixture(110),result=await discountTargetAchievements({...base,rules:[rule]},f.dependencies);
  assert.equal(result.PROMO.achieved,110);assert.equal(result.PROMO.threshold,100);
  const match=f.calls[0].stages[0].$match;
  assert.equal(match.tenantKey,'T-1');assert.equal(match.customerGlobalId,'C-1');assert.equal(match.status,'POSTED');
  assert.deepEqual(match.invoiceType,{$ne:'PERFORMA'});
  assert.equal(match.date.$gte.toISOString(),'2026-04-01T00:00:00.000Z');assert.equal(match.date.$lte.toISOString(),'2026-11-24T23:59:59.999Z');
  assert.deepEqual(f.calls[0].stages[2],{$match:{'items.productId':'P-1'}});
  assert.equal(f.calls[0].stages[3].$group.value.$sum,'$items.qty');
});
test('amount and product amount schemes use their respective saved sale values',async()=>{
  for(const [metric,field] of [['AMOUNT','$subtotal'],['PRODUCT_AMOUNT','$items.taxable']]){
    const f=fixture();await discountTargetAchievements({...base,rules:[{...rule,target:{...rule.target,metric}}]},f.dependencies);
    assert.equal(f.calls[0].stages.at(-1).$group.value.$sum,field);
  }
});
test('schemes across financial years total achievements without creating missing-year collections',async()=>{
  const f=fixture(60),r={...rule,target:{...rule.target,startDate:'2025-04-01'}};
  const result=await discountTargetAchievements({...base,rules:[r]},f.dependencies);
  assert.equal(result.PROMO.achieved,120);assert.deepEqual(f.calls.map(c=>c.fy),['2025-26','2026-27']);
  const missing=fixture(60,false);assert.equal((await discountTargetAchievements({...base,rules:[r]},missing.dependencies)).PROMO.achieved,0);assert.equal(missing.calls.length,0);
});
test('yearly target reads the published target for this customer and FY',async t=>{
  let filter;t.mock.method(Target,'findOne',query=>{filter=query;return {lean:async()=>({annual:{sales:500000}})}});
  const f=fixture(510000),result=await discountTargetAchievements({...base,rules:[{code:'YEARLY',basis:'YEARLY_TARGET'}]},f.dependencies);
  assert.deepEqual(filter,{tenantKey:'T-1',financialYear:'2026-27',level:'CUSTOMER',entityId:'C-1',status:'PUBLISHED'});
  assert.equal(result.YEARLY.threshold,500000);assert.equal(result.YEARLY.achieved,510000);
});
test('out-of-period schemes do not qualify; edits can exclude the original invoice',async()=>{
  const f=fixture();const r={...rule,target:{...rule.target,startDate:'2026-12-01'}};
  assert.deepEqual(await discountTargetAchievements({...base,rules:[r]},f.dependencies),{});assert.equal(f.calls.length,0);
  await discountTargetAchievements({...base,rules:[rule],excludeInvoiceId:'INV-1'},f.dependencies);
  assert.deepEqual(f.calls[0].stages[0].$match._id,{$ne:'INV-1'});
});

test('monthly targets use the published customer assignment and only that calendar month',async t=>{
  t.mock.method(Target,'findOne',()=>({lean:async()=>({annual:{sales:12000},monthly:[{month:'October',sales:900},{month:'2026-11',sales:1500,status:'PUBLISHED'}]})}));
  const f=fixture(1600),result=await discountTargetAchievements({...base,rules:[{code:'MONTHLY',basis:'TARGET',target:{source:'MONTHLY'}}]},f.dependencies);
  assert.equal(result.MONTHLY.threshold,1500);assert.equal(result.MONTHLY.achieved,1600);
  assert.equal(result.MONTHLY.startDate,'2026-11-01');assert.equal(result.MONTHLY.endDate,'2026-11-30');
  assert.equal(f.calls[0].stages[0].$match.date.$gte.toISOString(),'2026-11-01T00:00:00.000Z');
});

test('missing, zero and draft monthly assignments never fall back to an invented annual allocation',async t=>{
  let monthly=[];
  t.mock.method(Target,'findOne',()=>({lean:async()=>({annual:{sales:12000},monthly})}));
  for(const entries of [[],[{month:'11',sales:0}],[{month:'Nov',sales:1000,status:'DRAFT'}]]){
    monthly=entries;const f=fixture(99999);
    assert.deepEqual(await discountTargetAchievements({...base,rules:[{code:'MONTHLY',basis:'TARGET',target:{source:'MONTHLY'}}]},f.dependencies),{});
    assert.equal(f.calls.length,0);
  }
});

test('a newly assigned November scheme clips invoice discount achievement to its effective start',async()=>{
  const f=fixture(1100);
  f.dependencies.companyAllocationFor=async()=>({annual:{sales:1000},startsOn:'2026-11-15',endsOn:'2027-03-31',monthly:[{month:'2026-11',sales:200,status:'PUBLISHED'}]});
  await discountTargetAchievements({...base,rules:[{code:'YEARLY',basis:'YEARLY_TARGET'}]},f.dependencies);
  assert.equal(f.calls[0].stages[0].$match.date.$gte.toISOString(),'2026-11-15T00:00:00.000Z');
  f.calls.length=0;
  const result=await discountTargetAchievements({...base,rules:[{code:'MONTHLY',basis:'TARGET',target:{source:'MONTHLY'}}]},f.dependencies);
  assert.equal(result.MONTHLY.threshold,200);assert.equal(f.calls[0].stages[0].$match.date.$gte.toISOString(),'2026-11-15T00:00:00.000Z');
});


test('quantity targets aggregate all posted customer item quantities, not invoice amounts',async()=>{
  const f=fixture(125);
  const result=await discountTargetAchievements({...base,rules:[{...rule,target:{...rule.target,metric:'QUANTITY',productId:''}}]},f.dependencies);
  assert.equal(result.PROMO.metric,'QUANTITY');assert.equal(result.PROMO.achieved,125);
  assert.deepEqual(f.calls[0].stages[1],{$unwind:'$items'});
  assert.equal(f.calls[0].stages.at(-1).$group.value.$sum,'$items.qty');
  assert.equal(f.calls[0].stages.length,3);
});
