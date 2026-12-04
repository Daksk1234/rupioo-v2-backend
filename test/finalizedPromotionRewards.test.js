import test from 'node:test';
import assert from 'node:assert/strict';
import {validateFinalizedPromotion,evaluateFinalizedPromotion,finalizedPromotionDiscount} from '../src/services/finalizedPromotionRules.js';
import {variableDiscountSummary,validateDiscountSlabs} from '../src/services/variableDiscountService.js';
import {reservePromotionRewards,releasePromotionRewards,finalizedPromotionAchievement} from '../src/services/promotionRewardService.js';
import {GenericRecord} from '../src/models/index.js';
const activity={ActivityName:'DMS final campaign',FromDate:'2026-04-01',ToDate:'2027-03-31'};
test('finalized Percentage Wise uses target amount times percentage for each completed multiple',()=>{
  const p=validateFinalizedPromotion({activity,percentageWise:[{totalAmount:100000,percentageDiscount:2}]});
  const [r]=evaluateFinalizedPromotion(p,{amount:250000});assert.equal(r.cycles,2);assert.equal(r.earnedAmount,4000);
  assert.equal(finalizedPromotionDiscount([r],10000).discount,4000);
});
test('finalized Amount Wise and product-to-amount rewards repeat by achieved target multiples',()=>{
  const p={activity,amountWise:[{totalAmount:50000,percentageAmount:1000}]};
  assert.equal(evaluateFinalizedPromotion(p,{amount:150000})[0].earnedAmount,3000);
  const product={activity,productWise:[{productId:'P-1',targetQty:100,discountAmount:500}]};
  assert.equal(evaluateFinalizedPromotion(product,{quantities:{'P-1':250}})[0].earnedAmount,1000);
});
test('product-to-product awards quantities; percentage product rewards preserve finalized percentage',()=>{
  const p={activity,productWise:[{productId:'P-1',targetQty:100,freeProduct:'P-2',freeProductQty:10},{productId:'P-3',targetQty:100,discountPercentage:3}]};
  const rewards=evaluateFinalizedPromotion(p,{quantities:{'P-1':250,'P-3':200}});
  const result=finalizedPromotionDiscount(rewards,1000);
  assert.equal(result.discount,30);assert.equal(result.grants[0].creditedQty,20);assert.equal(result.grants[0].productId,'P-2');assert.equal(result.grants[0].fulfillmentStatus,'PENDING');assert.equal(result.grants[1].claimedCycles,2);
});
test('previous monetary and free-product awards are deducted and small invoices leave monetary credit',()=>{
  const p={activity,amountWise:[{totalAmount:1000,percentageAmount:100}]};
  const rewards=evaluateFinalizedPromotion(p,{amount:3000},{'amountWise:0':{creditedAmount:100}});
  const result=finalizedPromotionDiscount(rewards,50);assert.equal(result.discount,50);
  assert.equal(evaluateFinalizedPromotion(p,{amount:3000},{'amountWise:0':{creditedAmount:150}})[0].availableAmount,150);
  const free={activity,productWise:[{productId:'P-1',targetQty:10,freeProduct:'P-2',freeProductQty:2}]};
  const [r]=evaluateFinalizedPromotion(free,{quantities:{'P-1':20}},{'productWise:0':{creditedQty:4}});assert.equal(finalizedPromotionDiscount([r],500).grants.length,0);
});
test('finalized source validates exact promotion shapes and integrates with invoice discounts',()=>{
  const body={name:'Activity',basis:'TARGET',mode:'VARIABLE',target:{source:'DMS_FINAL'},promotion:{activity,amountWise:[{totalAmount:1000,percentageAmount:50}]}};
  const config=validateDiscountSlabs(body);assert.equal(config.slabs.length,0);assert.equal(config.promotion.amountWise[0].percentageAmount,50);
  assert.throws(()=>validateFinalizedPromotion({activity,productWise:[{productId:'P-1',targetQty:10,discountAmount:50,discountPercentage:1}]}),/one reward/);
  assert.throws(()=>validateFinalizedPromotion({activity:{...activity,ToDate:'2026-02-30'},amountWise:[{totalAmount:1,percentageAmount:1}]}),/valid/);
  const promotions=evaluateFinalizedPromotion(body.promotion,{amount:2000}).map(r=>({...r,ruleCode:'PROMO',ruleName:'Activity',balanceRef:'REF'}));
  const summary=variableDiscountSummary([{...config,code:'PROMO',name:'Activity',mode:'VARIABLE'}],{amount:1000,targetAchievements:{PROMO:{source:'DMS_FINAL',promotions}}});
  assert.equal(summary.discount,100);assert.equal(summary.promotionRewards[0].creditedAmount,100);
});
function store(t){
  const records=new Map();t.mock.method(GenericRecord,'init',async()=>GenericRecord);
  t.mock.method(GenericRecord,'findOneAndUpdate',async(filter,update)=>{
    if(update.$setOnInsert){if(!records.has(filter.reference))records.set(filter.reference,structuredClone(update.$setOnInsert));return records.get(filter.reference)}
    const row=records.get(filter.reference);if(!row)return null;
    for(const field of ['creditedAmount','creditedQty','claimedCycles'])if(row.data[field]!==filter[`data.${field}`])return null;
    for(const field of ['creditedAmount','creditedQty','claimedCycles'])row.data[field]+=update.$inc[`data.${field}`];
    row.data.claims.push(update.$push['data.claims']);return structuredClone(row);
  });
  t.mock.method(GenericRecord,'updateOne',async(filter,update)=>{
    const row=records.get(filter.reference),expected=filter['data.claims'].$elemMatch;
    const claim=row?.data.claims.find(c=>c.claimId===expected.claimId&&c.status===expected.status);if(!claim)return {modifiedCount:0};
    for(const field of ['creditedAmount','creditedQty','claimedCycles'])row.data[field]+=update.$inc[`data.${field}`];claim.status='RELEASED';return {modifiedCount:1};
  });return records;
}
const grant=(balanceRef='REF')=>({balanceRef,ruleCode:'PROMO',ruleName:'Scheme',creditedAmount:100,creditedQty:0,claimedCycles:0,previous:{creditedAmount:0,creditedQty:0,claimedCycles:0}});
test('simultaneous invoices cannot redeem the same earned reward twice',async t=>{
  const records=store(t);const results=await Promise.allSettled([reservePromotionRewards('T-1',[grant()],'U-1'),reservePromotionRewards('T-1',[grant()],'U-2')]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.filter(r=>r.status==='rejected').length,1);assert.equal(records.get('REF').data.creditedAmount,100);
  const awarded=results.find(r=>r.status==='fulfilled').value;await releasePromotionRewards('T-1',awarded);await releasePromotionRewards('T-1',awarded);assert.equal(records.get('REF').data.creditedAmount,0);
});
test('a failed multi-reward reservation restores earlier credits',async t=>{
  const records=store(t);await reservePromotionRewards('T-1',[grant('SECOND')]);
  await assert.rejects(reservePromotionRewards('T-1',[grant('FIRST'),grant('SECOND')]),/another invoice/);
  assert.equal(records.get('FIRST').data.creditedAmount,0);assert.equal(records.get('SECOND').data.creditedAmount,100);
});
test('finalized amount achievements use grand totals and stop at the activity end',async t=>{
  t.mock.method(GenericRecord,'findOne',()=>({lean:async()=>null}));let stages;
  const result=await finalizedPromotionAchievement({tenantKey:'T-1',customerGlobalId:'C-1',date:'2027-04-15',rule:{code:'PROMO',name:'Scheme',promotion:{activity,percentageWise:[{totalAmount:100000,percentageDiscount:2}]}}},{collectionExists:async()=>true,modelsFor:()=>({SalesInvoice:{aggregate:async pipeline=>{stages=pipeline;return [{amount:[{value:250000}],products:[]}]}}})});
  assert.equal(stages[1].$facet.amount[0].$group.value.$sum,'$grandTotal');assert.equal(stages[0].$match.date.$lte.toISOString(),'2027-03-31T23:59:59.999Z');assert.equal(result.promotions[0].earnedAmount,4000);
});
