import {CompanyProfile,PriceDiscountRule} from '../models/index.js';
import {regularPriceReserves,PRICING_CALCULATION_METHOD} from './protectedPriceSetup.js';

// The saved common structure is authoritative for quantity and customer-target
// discounts. Explicit product/scheme promotions retain their own conditions.
export function commonInvoiceDiscountRules(rules=[],company={}){
  const saved=company?.commonPricingDiscounts?.reserves;
  if(!saved)return rules;
  const reserves=regularPriceReserves(saved);
  const retained=rules.filter(rule=>rule.basis!=='QUANTITY'&&rule.basis!=='YEARLY_TARGET'&&!(rule.basis==='TARGET'&&['YEARLY','MONTHLY'].includes(rule.target?.source)));
  const common=(code,name,basis,slabs,target)=>({code,name,basis,mode:'VARIABLE',status:'ACTIVE',slabMetric:basis==='QUANTITY'?'QUANTITY':'ACHIEVEMENT_PERCENT',slabs,target,calculationMethod:PRICING_CALCULATION_METHOD});
  const added=[];
  if(reserves.quantitySlabs.length)added.push(common('COMMON_QUANTITY','Quantity discount','QUANTITY',reserves.quantitySlabs));
  for(const [key,code,name,basis,source] of [
    ['monthlyTargetPct','COMMON_MONTHLY_TARGET','Monthly target discount','TARGET','MONTHLY'],
    ['yearlyTargetPct','COMMON_YEARLY_TARGET','Yearly target discount','YEARLY_TARGET','YEARLY'],
  ])if(reserves[key]>0)added.push(common(code,name,basis,[{min:100,max:null,discountPct:reserves[key]}],{source}));
  return [...retained,...added];
}

export async function invoiceDiscountRules(tenantKey,{company}={}){
  const rules=await PriceDiscountRule.find({tenantKey,status:'ACTIVE'}).sort({code:1}).lean();
  const firm=company===undefined?await CompanyProfile.findOne({tenantKey}).select('commonPricingDiscounts').lean():company;
  return commonInvoiceDiscountRules(rules,firm);
}
