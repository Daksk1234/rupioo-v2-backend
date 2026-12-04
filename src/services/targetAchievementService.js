import {Target,CustomerLink,User,CustomerVisit} from '../models/index.js';
import {financialModels,financialCollectionExists} from './accountingService.js';
import {targetMonths,targetMonthKey,targetRound,targetHierarchy,TARGET_METRICS} from './targetPlanning.js';
import {weightedAchievement} from './targetService.js';
import {debtorPartyFilter} from '../utils/salesCustomer.js';

export async function postedTargetAchievement({tenantKey,financialYear,asOf},{modelsFor=financialModels,collectionExists=financialCollectionExists}={}){
  const months=targetMonths(financialYear),start=`${months[0].month}-01`,end=`${Number(financialYear.slice(0,4))+1}-03-31`;
  const cutoff=asOf||end;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(cutoff)||Number.isNaN(Date.parse(`${cutoff}T00:00:00Z`)))throw new Error('Choose a valid achievement date');
  const date={$gte:new Date(`${start}T00:00:00Z`),$lte:new Date(`${cutoff<end?cutoff:end}T23:59:59.999Z`)};
  const models=modelsFor(tenantKey,financialYear),match={tenantKey,financialYear,status:'POSTED',date};
  const month={$dateToString:{format:'%Y-%m',date:'$date',timezone:'UTC'}};
  const [sales,collections,visits]=await Promise.all([
    (async()=>{
      if(!await collectionExists(tenantKey,financialYear,'salesinvoices'))return {totals:[],products:[]};
      const rows=await models.SalesInvoice.aggregate([{$match:{...match,invoiceType:{$ne:'PERFORMA'}}},{$facet:{
        totals:[{$group:{_id:{customer:'$customerGlobalId',month},sales:{$sum:'$subtotal'},grossProfit:{$sum:'$grossProfit'},invoices:{$sum:1}}}],
        products:[{$unwind:'$items'},{$group:{_id:{customer:'$customerGlobalId',month,product:'$items.productId'},qty:{$sum:'$items.qty'},amount:{$sum:'$items.taxable'}}}],
      }}]);
      return rows[0]||{totals:[],products:[]};
    })(),
    (async()=>await collectionExists(tenantKey,financialYear,'receipts')?models.Receipt.aggregate([{$match:match},{$group:{_id:{customer:'$customerGlobalId',month},collection:{$sum:'$amount'}}}]):[])(),
    CustomerVisit.aggregate([{$match:{tenantKey,financialYear,status:'COMPLETED',startedAt:date}},{$group:{_id:{customer:'$customerGlobalId',month:{$dateToString:{format:'%Y-%m',date:'$startedAt',timezone:'UTC'}}},visits:{$sum:1}}}]),
  ]);
  return {sales:sales.totals||[],products:sales.products||[],collections,visits,asOf:cutoff};
}

export function enrichTargetAchievements(targets,{sales=[],products=[],collections=[],visits=[],asOf}={},customers=[],users=[]){
  const customerMap=new Map(customers.map(customer=>[customer.globalCustomerId,customer]));
  const hierarchy=new Map(targetHierarchy(customers,users).map(group=>[`${group.level}:${group.entityId}`,group]));
  const names=new Map(users.map(user=>[String(user._id),user.name]));
  return targets.map(target=>{
    const ids=target.level==='CUSTOMER'?[target.entityId]:['USER','MANAGER'].includes(target.level)?hierarchy.get(`${target.level}:${target.entityId}`)?.customerIds||target.customerIds||[]:null;
    const accepts=(row,month)=>(!ids||ids.includes(String(row._id.customer)))&&(!month||row._id.month===month);
    const actual=month=>{
      const out=Object.fromEntries(TARGET_METRICS.map(key=>[key,0]));
      for(const rows of [sales,collections,visits])for(const row of rows)if(accepts(row,month))for(const key of TARGET_METRICS)out[key]+=Number(row[key]||0);
      out.newCustomers=customers.filter(customer=>(!ids||ids.includes(customer.globalCustomerId))&&customer.createdAt&&(!month||new Date(customer.createdAt).toISOString().slice(0,7)===month)&&new Date(customer.createdAt)>=new Date(`${target.financialYear.slice(0,4)}-04-01T00:00:00Z`)&&new Date(customer.createdAt)<=new Date(`${asOf||`${Number(target.financialYear.slice(0,4))+1}-03-31`}T23:59:59Z`)).length;
      for(const key of TARGET_METRICS)out[key]=targetRound(out[key]);
      return out;
    };
    const attachProducts=(rows,month)=>rows.map(row=>{
      const matches=products.filter(item=>String(item._id.product)===row.productId&&accepts(item,month));
      const achievedQty=targetRound(matches.reduce((sum,item)=>sum+Number(item.qty||0),0));
      return {...row,achievedQty,achievedAmount:targetRound(matches.reduce((sum,item)=>sum+Number(item.amount||0),0)),pendingQty:targetRound(Math.max(0,Number(row.primaryQty||0)-achievedQty)),achievementPct:row.primaryQty>0?targetRound(achievedQty/row.primaryQty*100):0};
    });
    const achievement=actual();
    achievement.overallScore=weightedAchievement({...Object.fromEntries(TARGET_METRICS.map(key=>[key,target.annual?.[key]>0?achievement[key]/target.annual[key]*100:0])),leadsVisits:target.annual?.visits>0?achievement.visits/target.annual.visits*100:0},target.weights||{});
    const achievementPct=target.annual?.sales>0?targetRound(achievement.sales/target.annual.sales*100):0;
    return {...target,entityName:target.entityName||(target.level==='CUSTOMER'?customerMap.get(target.entityId)?.localName:target.level==='COMPANY'?'Company':names.get(target.entityId))||target.entityId,
      customerIds:ids||customers.map(customer=>customer.globalCustomerId),achievement,achievementPct,pendingSales:targetRound(Math.max(0,Number(target.annual?.sales||0)-achievement.sales)),
      productTargets:attachProducts(target.productTargets||[]),
      monthly:(target.monthly||[]).map(row=>{const month=targetMonthKey(row.month,target.financialYear),achievement=actual(month);return {...row,month,achievement,achievementPct:row.sales>0?targetRound(achievement.sales/row.sales*100):0,productTargets:attachProducts(row.productTargets||[],month)};}),
    };
  });
}

export async function targetWorkspace({tenantKey,financialYear,asOf}){
  const [targets,customers,users,actual]=await Promise.all([
    Target.find({tenantKey,financialYear,status:{$ne:'CANCELLED'},source:{$ne:'COMPANY_HIERARCHY_V2'}}).sort({level:1,createdAt:-1}).lean(),
    CustomerLink.find({tenantKey,...debtorPartyFilter}).select('globalCustomerId localName salespersonId partyType status createdAt').lean(),
    User.find({tenantKey}).select('_id name assignedToUserId reportsTo status').lean(),
    postedTargetAchievement({tenantKey,financialYear,asOf}),
  ]);
  const debtorIds=new Set(customers.map(customer=>customer.globalCustomerId));
  return {targets:enrichTargetAchievements(targets.filter(target=>target.level!=='CUSTOMER'||debtorIds.has(target.entityId)),actual,customers,users),customers,users};
}
