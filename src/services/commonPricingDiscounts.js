import {CompanyProfile,CustomerGrade,PriceDiscountRule,Product} from "../models/index.js";
import {calculateProtectedPrice,defaultPriceReserves,highestActiveGrade,minimumBasicSalePrice,regularPriceReserves,PROTECTED_PRICING_STYLE,PRICING_CALCULATION_METHOD} from "./protectedPriceSetup.js";

export async function commonPricingContext(tenantKey,{grades,rules,company,defaults=true}={}){
  const firm=company===undefined?await CompanyProfile.findOne({tenantKey}).select("commonPricingDiscounts").lean():company;
  const saved=firm?.commonPricingDiscounts;
  if(!saved?.reserves&&!defaults)return null;
  const [activeGrades,activeRules]=await Promise.all([
    grades??CustomerGrade.find({tenantKey,status:"ACTIVE"}).lean(),
    rules??PriceDiscountRule.find({tenantKey,status:"ACTIVE"}).lean(),
  ]);
  const grade=highestActiveGrade(activeGrades),required=defaultPriceReserves(activeRules,activeGrades);
  let seed=saved?.reserves;
  if(!seed){
    const latest=await Product.findOne({tenantKey,status:"ACTIVE","priceListSettings.enabled":true,"priceListSettings.pricingStyle":PROTECTED_PRICING_STYLE}).sort({"priceListSettings.updatedAt":-1,_id:1}).select("priceListSettings.discountReserves").lean();
    seed=latest?.priceListSettings?.discountReserves||required;
    seed={...seed};
    for(const key of ["cashPct","monthlyTargetPct","yearlyTargetPct"])seed[key]=Math.max(Number(seed[key])||0,required[key]);
    // A historical product's automatic/combined allowance is not an explicit
    // company-wide choice. Other begins at zero until the shared field is saved.
    seed.otherPct=0;
    if(Math.max(0,...(seed.quantitySlabs||[]).map(s=>Number(s.discountPct)||0))<Math.max(0,...required.quantitySlabs.map(s=>Number(s.discountPct)||0)))seed.quantitySlabs=required.quantitySlabs;
  }
  const reserves=regularPriceReserves(seed);
  return {configured:Boolean(saved?.reserves),version:Number(saved?.version)||0,reserves,
    gradeDiscount:{code:grade?.code||"",percent:Number(grade?.discountPct)||0},highestGradeCode:grade?.code||"",updatedAt:saved?.updatedAt||null};
}

export function commonProductPrice(product,context,{landedCost,defaultSalePrice,anchorBasic=false}={}){
  const original=typeof product.toObject==="function"?product.toObject():product;
  const prior=original.priceListSettings?.enabled?original.priceListSettings:{};
  const cost=landedCost??Number(original.landedCost??0);
  const minimum=minimumBasicSalePrice(cost,original.minimumProfitPct||3);
  const basic=prior.salePrice??prior.minimumSalePrice??(Number(defaultSalePrice)>0?defaultSalePrice:original.salePrice)??minimum;
  // Old reverse setups used a different percentage basis. Preserve their
  // entered basic and rebuild MRP rather than reinterpreting that old MRP.
  const mode=!anchorBasic&&prior.calculationMethod===PRICING_CALCULATION_METHOD&&(prior.commonDiscountVersion===context.version||!context.configured)?prior.mode||"SALE_TO_MRP":"SALE_TO_MRP";
  const gradePct=Number(context.gradeDiscount?.percent??context.reserves.gradePct)||0;
  const regular=regularPriceReserves(context.reserves);
  const settings={...prior,enabled:true,pricingStyle:PROTECTED_PRICING_STYLE,calculationMethod:PRICING_CALCULATION_METHOD,commonDiscounts:true,commonDiscountVersion:context.version,discountReserves:regular,gradeDiscountPct:gradePct,targetGradeCode:context.highestGradeCode,landedCostSnapshot:cost,landedCostSource:cost>0?"PRODUCT":"BASIC_ESTIMATE",minimumProfitPct:Math.max(3,Number(original.minimumProfitPct)||3),mode};
  try{
    const price=calculateProtectedPrice({mode,salePrice:prior.enabled||original.priceListSettings?.enabled?basic:Math.max(Number(basic)||0,minimum),mrp:prior.mrp??original.mrp,landedCost:cost,gstRate:original.gstRate||0,reserves:regular,gradePct,minimumProfitPct:settings.minimumProfitPct});
    return {...original,mrp:price.mrp,salePrice:price.salePrice,priceListSettings:{...settings,landedCostSnapshot:price.landedCost,landedCostSource:price.landedCostSource,salePrice:price.salePrice,minimumSalePrice:price.salePrice,mrp:price.mrp,commonPricingError:undefined},commonPrice:price};
  }catch(error){return {...original,mrp:0,priceListSettings:{...settings,salePrice:Number(basic)||0,minimumSalePrice:Number(basic)||0,mrp:0,commonPricingError:error.message},commonPricingError:error.message};}
}

// Product and invoice reads use the policy directly; stored MRPs are only a
// compatibility cache. A failed cache refresh cannot restore product overrides.
export async function applySavedCommonPrices(products,tenantKey,{company}={}){
  const context=await commonPricingContext(tenantKey,{company,defaults:false});
  return context?products.map(product=>{const {commonPrice,...effective}=commonProductPrice(product,context);return effective;}):products;
}
