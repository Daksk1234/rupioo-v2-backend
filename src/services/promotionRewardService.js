import {createHash,randomUUID} from 'node:crypto';
import {GenericRecord,Product} from '../models/index.js';
import {financialModels,financialCollectionExists} from './accountingService.js';
import {evaluateFinalizedPromotion} from './finalizedPromotionRules.js';
export const PROMOTION_BALANCES='invoice-promotion-rewards';
const scope=tenantKey=>({tenantKey,app:'dms',resource:PROMOTION_BALANCES});
export const promotionBalanceReference=(customerGlobalId,code,period,rowKey)=>createHash('sha256').update(JSON.stringify([customerGlobalId,code,period,rowKey])).digest('hex');
export async function finalizedPromotionAchievement({tenantKey,customerGlobalId,date,rule},{modelsFor=financialModels,collectionExists=financialCollectionExists}={}){
  const promotion=rule.promotion,activity=promotion?.activity;
  if(!activity?.FromDate||!activity?.ToDate)return {promotions:[]};
  const day=new Date(date).toISOString().slice(0,10);
  if(day<activity.FromDate)return {promotions:[]};
  const end=day<activity.ToDate?day:activity.ToDate;
  let amount=0;const quantities={};
  const first=Number(activity.FromDate.slice(0,4))-(Number(activity.FromDate.slice(5,7))<4?1:0),last=Number(end.slice(0,4))-(Number(end.slice(5,7))<4?1:0);
  for(let year=first;year<=last;year++){
    const fy=`${year}-${String((year+1)%100).padStart(2,'0')}`;
    if(!await collectionExists(tenantKey,fy,'salesinvoices'))continue;
    const {SalesInvoice}=modelsFor(tenantKey,fy);
    const rows=await SalesInvoice.aggregate([{$match:{tenantKey,financialYear:fy,customerGlobalId,status:'POSTED',invoiceType:{$ne:'PERFORMA'},date:{$gte:new Date(`${activity.FromDate}T00:00:00Z`),$lte:new Date(`${end}T23:59:59.999Z`)}}},{$facet:{amount:[{$group:{_id:null,value:{$sum:'$grandTotal'}}}],products:[{$unwind:'$items'},{$group:{_id:'$items.productId',qty:{$sum:'$items.qty'}}}]}}]);
    amount+=Number(rows[0]?.amount?.[0]?.value||0);
    for(const p of rows[0]?.products||[])quantities[p._id]=(quantities[p._id]||0)+Number(p.qty||0);
  }
  const earned=evaluateFinalizedPromotion(promotion,{amount,quantities});
  const productIds=[...new Set(earned.flatMap(r=>[r.productId,r.targetProductId]).filter(Boolean))];
  const productRows=productIds.length?await Product.find({tenantKey,_id:{$in:productIds}}).select('_id name').lean():[];
  const names=new Map(productRows.map(p=>[String(p._id),p.name]));
  const period=`${activity.FromDate}:${activity.ToDate}`,prior={};
  for(const reward of earned){
    const reference=promotionBalanceReference(customerGlobalId,rule.code,period,reward.rowKey);
    const record=await GenericRecord.findOne({...scope(tenantKey),reference}).lean();
    prior[reward.rowKey]={creditedAmount:Number(record?.data?.creditedAmount||0),creditedQty:Number(record?.data?.creditedQty||0),claimedCycles:Number(record?.data?.claimedCycles||0)};
  }
  return {source:'DMS_FINAL',promotions:evaluateFinalizedPromotion(promotion,{amount,quantities},prior).map(reward=>({...reward,productName:names.get(reward.productId)||'',targetProductName:names.get(reward.targetProductId)||'',balanceRef:promotionBalanceReference(customerGlobalId,rule.code,period,reward.rowKey),ruleCode:rule.code,ruleName:rule.name,period})),amount,quantities};
}
export async function reservePromotionRewards(tenantKey,rewards=[],actorId=''){
  if(!rewards.length)return [];
  await GenericRecord.init();
  const claimId=randomUUID(),reserved=[];
  try{
    for(const reward of rewards){
      const filter={...scope(tenantKey),reference:reward.balanceRef};
      await GenericRecord.findOneAndUpdate(filter,{$setOnInsert:{...filter,title:reward.ruleName||reward.ruleCode,data:{ruleCode:reward.ruleCode,creditedAmount:0,creditedQty:0,claimedCycles:0,claims:[]}}},{upsert:true,new:true});
      const previous=reward.previous||{};
      const row=await GenericRecord.findOneAndUpdate({...filter,'data.creditedAmount':Number(previous.creditedAmount||0),'data.creditedQty':Number(previous.creditedQty||0),'data.claimedCycles':Number(previous.claimedCycles||0)},{$inc:{'data.creditedAmount':reward.creditedAmount,'data.creditedQty':reward.creditedQty,'data.claimedCycles':reward.claimedCycles},$push:{'data.claims':{claimId,status:'ACTIVE',actorId,at:new Date().toISOString(),creditedAmount:reward.creditedAmount,creditedQty:reward.creditedQty,claimedCycles:reward.claimedCycles}}},{new:true});
      if(!row)throw Object.assign(new Error('Promotion reward was used by another invoice. Refresh discount eligibility before invoicing.'),{statusCode:409});
      reserved.push({...reward,claimId});
    }
    return reserved;
  }catch(e){await releasePromotionRewards(tenantKey,reserved);throw e}
}
export async function releasePromotionRewards(tenantKey,rewards=[]){
  for(const reward of rewards){
    if(!reward.claimId)continue;
    await GenericRecord.updateOne({...scope(tenantKey),reference:reward.balanceRef,'data.claims':{$elemMatch:{claimId:reward.claimId,status:'ACTIVE'}}},{$inc:{'data.creditedAmount':-reward.creditedAmount,'data.creditedQty':-reward.creditedQty,'data.claimedCycles':-reward.claimedCycles},$set:{'data.claims.$.status':'RELEASED'}});
  }
}
