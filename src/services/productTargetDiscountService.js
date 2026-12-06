import {Target,Product} from '../models/index.js';
import {financialModels,financialCollectionExists} from './accountingService.js';
import {customerCompanyTargetAllocation,readTargetSales} from './companyTargetService.js';
import {COMPANY_TARGET_SOURCE} from './companyTargetEngine.js';
import {commonPricingContext} from './commonPricingDiscounts.js';
import {priceListDiscountReserves,annualProductReward} from './salesPriceListDiscounts.js';
import mongoose from 'mongoose';

async function allocation(tenantKey,customerGlobalId,financialYear,day){
  return await customerCompanyTargetAllocation({tenantKey,customerGlobalId,date:day})||await Target.findOne({tenantKey,financialYear,level:'CUSTOMER',entityId:customerGlobalId,status:'PUBLISHED',source:{$ne:COMPANY_TARGET_SOURCE}}).sort({updatedAt:-1}).lean();
}
async function actuals({tenantKey,financialYear,customerGlobalId,from,to,excludeInvoiceId}){
  if(!await financialCollectionExists(tenantKey,financialYear,'salesinvoices'))return [];
  const match={tenantKey,financialYear,customerGlobalId,status:{$in:['POSTED','COMPLETED']},invoiceType:{$ne:'PERFORMA'},workflowStatus:{$nin:['CANCELLED','DELETED','PERFORMA']},date:{$gte:new Date(`${from}T00:00:00.000Z`),$lte:new Date(`${to}T23:59:59.999Z`)}};
  if(excludeInvoiceId&&mongoose.isValidObjectId(excludeInvoiceId))match._id={$ne:new mongoose.Types.ObjectId(excludeInvoiceId)};
  return financialModels(tenantKey,financialYear).SalesInvoice.aggregate([{$match:match},{$unwind:'$items'},{$group:{_id:{productId:'$items.productId',month:{$dateToString:{format:'%Y-%m',date:'$date'}}},qty:{$sum:'$items.qty'},basic:{$sum:{$ifNull:['$items.taxable',{$multiply:['$items.qty','$items.basicRate']}]}}}}]);
}
const monthEnd=month=>new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).toISOString().slice(0,10);
export async function monthlyProductAchievements({tenantKey,financialYear,customerGlobalId,date,excludeInvoiceId}){
  const day=new Date(date).toISOString().slice(0,10),month=day.slice(0,7);
  const target=await allocation(tenantKey,customerGlobalId,financialYear,day);
  const row=target?.monthly?.find(r=>r.month===month&&(!r.status||r.status==='PUBLISHED'));
  if(!row)return {};
  // Monthly achievement is based on all posted invoices in this calendar month,
  // including invoices before a target was assigned during the month.
  const actual=await readTargetSales({tenantKey,customerIds:[customerGlobalId],from:`${month}-01`,to:monthEnd(month),excludeInvoiceId});
  const map=new Map(actual.products.map(r=>[String(r.productId),r.qty]));
  return Object.fromEntries((row.productTargets||[]).filter(p=>Number(p.primaryQty)>0).map(p=>[String(p.productId),{targetQty:Number(p.primaryQty),achievedQty:Number(map.get(String(p.productId))||0),achieved:Number(map.get(String(p.productId))||0)+1e-8>=Number(p.primaryQty),unit:p.primaryUnitName||""}]));
}
export async function yearlyProductRewards({tenantKey,customerGlobalId,financialYear}){
  if(!/^\d{4}-\d{2}$/.test(financialYear))throw new Error('Choose a valid financial year');
  const year=Number(financialYear.slice(0,4));
  if(financialYear!==`${year}-${String((year+1)%100).padStart(2,'0')}`)throw new Error('Choose a valid financial year');
  const dueDate=`${year+1}-04-01`,today=new Date(Date.now()+330*60000).toISOString().slice(0,10);
  if(today<dueDate)throw new Error(`Yearly rewards become due on ${dueDate}`);
  const from=`${year}-04-01`,to=`${year+1}-03-31`;
  const actual=await actuals({tenantKey,financialYear,customerGlobalId,from,to});
  const actualMap=new Map(actual.map(r=>[`${r._id.month}:${r._id.productId}`,r]));
  const months=Array.from({length:12},(_,i)=>new Date(Date.UTC(year,3+i,1)).toISOString().slice(0,7));
  const targets=await Promise.all(months.map(m=>allocation(tenantKey,customerGlobalId,financialYear,monthEnd(m))));
  const byProduct=new Map();
  months.forEach((month,i)=>{const row=targets[i]?.monthly?.find(r=>r.month===month&&(!r.status||r.status==='PUBLISHED'));for(const p of row?.productTargets||[]){if(!(Number(p.primaryQty)>0))continue;const id=String(p.productId),a=actualMap.get(`${month}:${id}`)||{};const list=byProduct.get(id)||[];list.push({month,targetQty:Number(p.primaryQty),achievedQty:Number(a.qty||0),basic:Number(a.basic||0)});byProduct.set(id,list);}});
  const [products,context]=await Promise.all([Product.find({tenantKey,_id:{$in:[...byProduct.keys()]}}).lean(),commonPricingContext(tenantKey)]);
  return {financialYear,dueDate,items:products.map(p=>{const months=byProduct.get(String(p._id)),percent=context?.reserves?.yearlyTargetPct??priceListDiscountReserves(p).yearlyTargetPct??0;return {productId:String(p._id),productName:p.name,unit:p.basicUnit||p.unit,packingUnit:p.packingUnit,qtyInBag:Number(p.qtyInBag||1),months,...annualProductReward(months,percent)};})};
}
