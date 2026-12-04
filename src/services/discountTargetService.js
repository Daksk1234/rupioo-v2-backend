import {finalizedPromotionAchievement} from "./promotionRewardService.js";
import { Target } from '../models/index.js';
import {validDiscountDate} from './variableDiscountService.js';
import { financialModels,financialCollectionExists } from './accountingService.js';
import {customerCompanyTargetAllocation} from './companyTargetService.js';

// Achievement comes only from posted sales, never browser-supplied totals.
export async function discountTargetAchievements({tenantKey,financialYear,customerGlobalId,date,rules=[],excludeInvoiceId},{modelsFor=financialModels,collectionExists=financialCollectionExists,companyAllocationFor=customerCompanyTargetAllocation}={}){
  const out={};
  if(!rules.some(r=>['TARGET','YEARLY_TARGET'].includes(r.basis)))return out;
  const parsedDate=new Date(date);
  if(Number.isNaN(parsedDate.getTime()))throw new Error('Valid invoice date is required');
  const invoiceDay=parsedDate.toISOString().slice(0,10);
  let assignedLookup;
  if(!/^(19|20)\d{2}-\d{2}$/.test(financialYear)||!validDiscountDate(invoiceDay))throw new Error('Valid financial year and invoice date are required');
  for(const rule of rules.filter(r=>['TARGET','YEARLY_TARGET'].includes(r.basis))){
    const config=rule.target||{source:'YEARLY'};
    if(config.source==='DMS_FINAL'){
      out[rule.code]=await finalizedPromotionAchievement({tenantKey,customerGlobalId,date,rule},{modelsFor,collectionExists});
      continue;
    }
    let threshold=0,achieved=0,startDate,endDate,metric='AMOUNT',productId='';
    if(['YEARLY','MONTHLY'].includes(config.source)||rule.basis==='YEARLY_TARGET'){
      const assigned=await (assignedLookup??=companyAllocationFor({tenantKey,customerGlobalId,date:invoiceDay}));
      const target=assigned||await Target.findOne({tenantKey,financialYear,level:'CUSTOMER',entityId:customerGlobalId,status:'PUBLISHED'}).lean();
      threshold=Number(target?.annual?.sales||0);
      const year=Number(financialYear.slice(0,4));startDate=target?.startsOn||`${year}-04-01`;endDate=target?.endsOn||`${year+1}-03-31`;
      if(config.source==='MONTHLY'){
        const month=Number(invoiceDay.slice(5,7));
        const monthName=new Date(`${invoiceDay}T00:00:00Z`).toLocaleString('en-US',{month:'long',timeZone:'UTC'}).toUpperCase();
        const monthly=target?.monthly?.find(row=>{
          const label=String(row.month||'').trim().toUpperCase();
          return label===invoiceDay.slice(0,7)||label===String(month)||label===String(month).padStart(2,'0')||label===monthName||label===monthName.slice(0,3);
        });
        // Never invent an annual / 12 target: only the customer's assigned
        // monthly sales target can grant a monthly discount.
        threshold=monthly&&(!monthly.status||monthly.status==='PUBLISHED')?Number(monthly.sales||0):0;
        startDate=`${invoiceDay.slice(0,7)}-01`;
        endDate=new Date(Date.UTC(Number(invoiceDay.slice(0,4)),month,0)).toISOString().slice(0,10);
        if(target?.startsOn&&target.startsOn>startDate)startDate=target.startsOn;
        if(target?.endsOn&&target.endsOn<endDate)endDate=target.endsOn;
      }
    }else{
      ({threshold,metric,productId,startDate,endDate}=config);
    }
    if(!(threshold>0)||invoiceDay<startDate||invoiceDay>endDate)continue;
    // Schemes may span financial years. Each year's storage is queried separately.
    const firstYear=Number(startDate.slice(0,4))-(Number(startDate.slice(5,7))<4?1:0);
    const lastYear=Number(invoiceDay.slice(0,4))-(Number(invoiceDay.slice(5,7))<4?1:0);
    for(let year=firstYear;year<=lastYear;year++){
      const fy=`${year}-${String((year+1)%100).padStart(2,'0')}`;
      if(!await collectionExists(tenantKey,fy,'salesinvoices'))continue;
      const {SalesInvoice}=modelsFor(tenantKey,fy);
      const match={tenantKey,financialYear:fy,customerGlobalId,status:'POSTED',invoiceType:{$ne:'PERFORMA'},date:{$gte:new Date(`${startDate}T00:00:00.000Z`),$lte:new Date(`${invoiceDay}T23:59:59.999Z`)}};
      if(excludeInvoiceId&&fy===financialYear)match._id={$ne:excludeInvoiceId};
      const stages=[{$match:match}];
      if(metric==='QUANTITY'||metric.startsWith('PRODUCT_'))stages.push({$unwind:'$items'});
      if(metric.startsWith('PRODUCT_'))stages.push({$match:{'items.productId':productId}});
      stages.push({$group:{_id:null,value:{$sum:['QUANTITY','PRODUCT_QUANTITY'].includes(metric)?'$items.qty':metric==='PRODUCT_AMOUNT'?'$items.taxable':'$subtotal'}}});
      const rows=await SalesInvoice.aggregate(stages);achieved+=Number(rows[0]?.value||0);
    }
    out[rule.code]={threshold:Number(threshold),achieved:Math.round(achieved*100)/100,metric,productId,startDate,endDate,source:config.source};
  }
  return out;
}
