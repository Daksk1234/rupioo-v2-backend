import {validateFinalizedPromotion,finalizedPromotionDiscount} from "./finalizedPromotionRules.js";
import {PRICING_CALCULATION_METHOD} from './protectedPriceSetup.js';
export function validateDiscountSlabs(body = {}) {
  if (!body.basis || body.mode === "FIXED") return {basis: undefined, slabs: [], slabMetric: undefined, target: undefined};
  const basis = String(body.basis).toUpperCase();
  if (!["CASH","QUANTITY","TARGET","FESTIVAL","YEARLY_TARGET","SPECIAL"].includes(basis)) throw new Error("Choose a valid discount type.");
  const isTarget=["TARGET","YEARLY_TARGET"].includes(basis);
  if(isTarget&&body.target?.source==="DMS_FINAL"){
    if(basis!=="TARGET")throw new Error("Choose Target for finalized promotions");
    const startsOn=String(body.startsOn||""),endsOn=String(body.endsOn||"");
    if((startsOn&&!validDiscountDate(startsOn))||(endsOn&&!validDiscountDate(endsOn))||(startsOn&&endsOn&&endsOn<startsOn))throw new Error("Enter a valid discount date range");
    return {basis,slabs:[],slabMetric:"ACHIEVEMENT_PERCENT",startsOn,endsOn,gradeCodes:[...new Set((body.gradeCodes||[]).map(v=>String(v).trim().toUpperCase()).filter(Boolean))],target:{source:"DMS_FINAL"},promotion:validateFinalizedPromotion(body.promotion)};
  }
  const slabMetric=basis==="QUANTITY"?"QUANTITY":body.slabMetric || (isTarget?"ACHIEVEMENT_PERCENT":basis==="QUANTITY"?"QUANTITY":"AMOUNT");
  if (!(isTarget?["ACHIEVEMENT_PERCENT"]:["AMOUNT","QUANTITY"]).includes(slabMetric)) throw new Error("Choose a valid slab measurement.");
  const slabs = (Array.isArray(body.slabs) ? body.slabs : []).map(s => ({min:s.min === "" || s.min == null ? NaN : Number(s.min),max:s.max === "" || s.max == null ? null : Number(s.max),discountPct:s.discountPct === "" || s.discountPct == null ? NaN : Number(s.discountPct)})).sort((a,b)=>a.min-b.min);
  if (!slabs.length) throw new Error("Add at least one discount slab.");
  for(let i=0;i<slabs.length;i++) {
    const s=slabs[i],previous=slabs[i-1];
    if(!Number.isFinite(s.min)||s.min<0||(s.max!==null&&(!Number.isFinite(s.max)||s.max<s.min))||!Number.isFinite(s.discountPct)||s.discountPct<0||s.discountPct>=100) throw new Error("Each slab needs a valid minimum, maximum and discount below 100%.");
    if(previous&&(previous.max===null||s.min<=previous.max))throw new Error("Discount slab ranges must not overlap.");
  }
  if(isTarget && slabs.some(s=>s.min<100))throw new Error("Target slabs must start at 100% achievement or above.");
  const startsOn=String(body.startsOn||"").slice(0,10),endsOn=String(body.endsOn||"").slice(0,10);
  if((startsOn&&!validDiscountDate(startsOn))||(endsOn&&!validDiscountDate(endsOn))||(startsOn&&endsOn&&endsOn<startsOn))throw new Error("Enter a valid discount date range.");
  if(basis==="FESTIVAL"&&(!startsOn||!endsOn))throw new Error("Festival discounts require start and end dates.");
  const gradeCodes=[...new Set((body.gradeCodes||[]).map(v=>String(v).trim().toUpperCase()).filter(Boolean))];
  let target;
  if(isTarget){
    const t=body.target||{},source=basis==="YEARLY_TARGET"?"YEARLY":t.source||"SCHEME";
    if(!["YEARLY","SCHEME"].includes(source))throw new Error("Choose a valid target source.");
    target={source};
    if(source==="SCHEME"){
      const metric=t.metric||"AMOUNT",threshold=Number(t.threshold),productId=String(t.productId||"").trim();
      const startDate=String(t.startDate||""),endDate=String(t.endDate||"");
      if(!["AMOUNT","QUANTITY","PRODUCT_QUANTITY","PRODUCT_AMOUNT"].includes(metric)||!Number.isFinite(threshold)||threshold<=0)throw new Error("Enter the scheme target and measurement.");
      if(metric.startsWith("PRODUCT_")&&!productId)throw new Error("Select the target product.");
      if(!validDiscountDate(startDate)||!validDiscountDate(endDate)||endDate<startDate||Number(endDate.slice(0,4))-Number(startDate.slice(0,4))>10)throw new Error("Enter the scheme achievement period.");
      target={source,metric,threshold,productId,startDate,endDate,schemeName:String(t.schemeName||body.name||"").trim().slice(0,90)};
    }
  }
  return {basis,slabs,slabMetric,startsOn,endsOn,gradeCodes,target};
}

export function validDiscountDate(value){
  return /^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(`${value}T00:00:00Z`))&&new Date(`${value}T00:00:00Z`).toISOString().slice(0,10)===value;
}

export function variableDiscountSummary(rules = [], {amount = 0,quantity = 0,cashVerified=false,cashDiscountCodes=[],date="",gradeCode="",targetAchievements={},respectSavedMetrics=false} = {}) {
  const base=Math.max(0,Number(amount)||0);
  let remaining=base;
  const applied=[],promotionRewards=[];
  for(const rule of rules) {
    if(rule.status==="INACTIVE"||!["FIXED","VARIABLE"].includes(rule.mode))continue;
    if(rule.gradeCodes?.length&&!rule.gradeCodes.includes(gradeCode))continue;
    if((rule.startsOn&&(!date||String(date).slice(0,10)<String(rule.startsOn).slice(0,10)))||(rule.endsOn&&(!date||String(date).slice(0,10)>String(rule.endsOn).slice(0,10))))continue;
    // Normal pricing discounts have no slab basis. They use their own saved
    // rate, after the same date/grade eligibility checks as conditional rules.
    if(!rule.basis){
      const pct=Number(rule.defaultPct??rule.discountPct??0);
      if(!Number.isFinite(pct)||pct<=0||pct>=100)continue;
      const beforeAmount=remaining,discount=Math.round(remaining*pct)/100;
      remaining=Math.round((remaining-discount)*100)/100;
      applied.push({code:rule.code,name:rule.name,mode:rule.mode,defaultPct:pct,discountPct:pct,startsOn:rule.startsOn,endsOn:rule.endsOn,gradeCodes:rule.gradeCodes,amount:discount,beforeAmount,afterAmount:remaining});
      continue;
    }
    if(rule.mode!=="VARIABLE")continue;
    if(rule.basis==="CASH"&&(!cashVerified||!cashDiscountCodes.includes(rule.code)))continue;
    const target=targetAchievements[rule.code],isTarget=["TARGET","YEARLY_TARGET"].includes(rule.basis);
    if(rule.target?.source==="DMS_FINAL"){
      const result=finalizedPromotionDiscount(target?.promotions||[],remaining);
      if(result.grants.length){
        promotionRewards.push(...result.grants);
        applied.push({code:rule.code,name:rule.name,mode:"VARIABLE",basis:rule.basis,slabs:[],startsOn:rule.startsOn,endsOn:rule.endsOn,gradeCodes:rule.gradeCodes,target:rule.target,promotion:rule.promotion,discountPct:remaining>0?Math.round(result.discount/remaining*10000)/100:0,amount:result.discount,achievement:target,beforeAmount:remaining,afterAmount:Math.round((remaining-result.discount)*100)/100});
        remaining=Math.round((remaining-result.discount)*100)/100;
      }
      continue;
    }
    if(isTarget&&!(target?.threshold>0&&target.achieved>=target.threshold))continue;
    const metric=rule.basis==="QUANTITY"&&!respectSavedMetrics?"QUANTITY":rule.slabMetric||(rule.basis==="QUANTITY"?"QUANTITY":"AMOUNT");
    const value=isTarget?target.achieved/target.threshold*100:metric==="QUANTITY"?Number(quantity):base;
    const slab=(rule.slabs||[]).find(s=>value>=s.min&&(s.max==null||value<=s.max));
    if(!slab)continue;
    const beforeAmount=remaining,pct=Number(slab.discountPct);
    const discount=rule.calculationMethod===PRICING_CALCULATION_METHOD
      ?Math.round((remaining-remaining/(1+pct/100))*100)/100
      :Math.round(remaining*pct)/100;
    remaining=Math.round((remaining-discount)*100)/100;
    applied.push({code:rule.code,name:rule.name,mode:"VARIABLE",basis:rule.basis,slabMetric:metric,slabs:rule.slabs,startsOn:rule.startsOn,endsOn:rule.endsOn,gradeCodes:rule.gradeCodes,target:rule.target,calculationMethod:rule.calculationMethod,discountPct:pct,amount:discount,beforeAmount,afterAmount:remaining,...(target?{achievement:target}:{})});
  }
  return {discount:Math.round((base-remaining)*100)/100,applied,promotionRewards};
}

export function applyVariableDiscountsToOrder(items = [],rules = [],context = {}) {
  const round = value=>Math.round((value+Number.EPSILON)*100)/100;
  const base=round(items.reduce((sum,item)=>sum+Number(item.taxable||0),0));
  const summary=variableDiscountSummary(rules,{...context,cashVerified:false,amount:base,quantity:items.reduce((sum,item)=>sum+Number(item.qty||0),0)});
  const discountCents=Math.round(summary.discount*100);
  const allocation=items.map((item,index)=>{
    const exact=base>0?discountCents*Number(item.taxable||0)/base:0;
    return {index,cents:Math.floor(exact),remainder:exact-Math.floor(exact)};
  });
  let remaining=discountCents-allocation.reduce((sum,row)=>sum+row.cents,0);
  for(const row of [...allocation].sort((a,b)=>b.remainder-a.remainder||a.index-b.index)){
    if(remaining>0&&row.cents<Math.round(Number(items[row.index].taxable||0)*100)){row.cents++;remaining--;}
  }
  const priced=items.map((item,index)=>{
    const share=allocation[index].cents/100;
    const taxable=round(Math.max(0,Number(item.taxable||0)-share)),tax=round(taxable*Number(item.gstRateSnapshot||0)/100);
    return {...item,taxable,tax,lineTotal:round(taxable+tax),variableDiscountShare:share};
  });
  return {items:priced,variableDiscountTotal:summary.discount,appliedVariableDiscounts:summary.applied,
    taxTotal:round(priced.reduce((s,i)=>s+i.tax,0)),grandTotal:round(priced.reduce((s,i)=>s+i.lineTotal,0))};
}
