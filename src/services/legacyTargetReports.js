import {CompanyTargetPlan} from '../models/companyTargetPlan.js';
import {Product,Target} from '../models/index.js';
import {financialModels,financialCollectionExists} from './accountingService.js';

import {reportMonths,summarizeLegacyReport} from './legacyTargetReportMath.js';

export async function legacyTargetReport({tenantKey,financialYear,mode,period,periodKey,admin,planId,nodeKey}){
  if(!['SALES','TARGET'].includes(mode))throw new Error('Choose a report type');
  let months=reportMonths(financialYear,period,periodKey);let lines=[];
  if(mode==='TARGET'){
    let company;
    if(planId){const plan=await CompanyTargetPlan.findOne({_id:planId,tenantKey,status:'PUBLISHED'}).lean();if(!plan)throw new Error('Target scheme not found');company=await Target.findOne({tenantKey,schemeId:String(plan._id),allocationRevision:plan.activeRevision,nodeKey:nodeKey||'COMPANY',source:'COMPANY_HIERARCHY_V2'}).lean();months=months.filter(month=>(company?.monthly||[]).some(row=>row.month===month));}
    else company=await Target.findOne({tenantKey,financialYear,level:'COMPANY',status:'PUBLISHED',source:{$ne:'COMPANY_HIERARCHY_V2'}}).sort({updatedAt:-1}).lean();
    lines=(company?.monthly||[]).filter(row=>months.includes(row.month)).flatMap(row=>(row.productTargets||[]).map(product=>({productId:product.productId,productName:product.productName,qty:product.primaryQty,amount:product.targetAmount})));
    if(period==='YEARLY'&&!planId&&!company?.monthly?.length)lines=(company?.productTargets||[]).map(product=>({productId:product.productId,productName:product.productName,qty:product.primaryQty,amount:product.targetAmount}));
  }else if(await financialCollectionExists(tenantKey,financialYear,'salesinvoices')){
    const {SalesInvoice}=financialModels(tenantKey,financialYear);
    const ranges=months.map(month=>{const start=new Date(`${month}-01T00:00:00Z`),end=new Date(start);end.setUTCMonth(end.getUTCMonth()+1);return {date:{$gte:start,$lt:end}};});
    lines=await SalesInvoice.aggregate([{$match:{tenantKey,financialYear,status:'POSTED',invoiceType:{$ne:'PERFORMA'},$or:ranges}},{$unwind:'$items'},{$group:{_id:'$items.productId',productName:{$first:'$items.nameSnapshot'},qty:{$sum:'$items.qty'},amount:{$sum:'$items.taxable'},rateSum:{$sum:{$ifNull:['$items.rate',{$ifNull:['$items.basicRate',0]}]}},rateCount:{$sum:1}}},{$project:{_id:0,productId:'$_id',productName:1,qty:1,amount:1,rateSum:1,rateCount:1}}]);
  }
  const ids=[...new Set(lines.map(row=>String(row.productId||'')).filter(id=>/^[a-f0-9]{24}$/i.test(id)))];
  const products=ids.length?await Product.find({tenantKey,_id:{$in:ids}}).select(`name category subCategory${admin?' averagePurchasePrice lastPurchasePrice landedCost':''}`).lean():[];
  return {months,rows:summarizeLegacyReport({lines,products,mode,monthCount:Math.max(1,months.length),admin})};
}
