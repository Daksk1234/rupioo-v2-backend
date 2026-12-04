// This module is mirrored in frontend/src/lib/protectedPriceSetup.js.
export const PROTECTED_PRICING_STYLE = "DISCOUNT_RESERVE_V3";
export const PRICING_CALCULATION_METHOD = "SEQUENTIAL_PERCENT_LOADING_V4";
export function pricingSetupMode(settings={}) {
  return settings?.calculationMethod===PRICING_CALCULATION_METHOD&&settings.mode==="MRP_TO_SALE"?"MRP_TO_SALE":"SALE_TO_MRP";
}
// Price-list rows expose the actual product price separately from an estimate.
export function productLandedPrice(product={}) {
  return Number(product?.productLandedPrice??product?.landedCost??product?.landedPrice??0);
}
export function highestActiveGrade(grades = []) {
  return grades.filter(grade => grade.status !== "INACTIVE").reduce((highest, grade) =>
    !highest || Number(grade.discountPct || 0) > Number(highest.discountPct || 0) ? grade : highest, null);
}
const money = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
export const ceilPrice = value => Math.ceil(Number((Number(value) * 100).toFixed(8))) / 100;
const number = (value, label) => {
  if (value === "" || value == null || !Number.isFinite(Number(value)) || Number(value) < 0) throw new Error(`Enter a valid ${label}`);
  return Number(value);
};
const percent = (value, label) => {
  const result=number(value,label);
  if(result>=100)throw new Error(`${label} must be below 100%`);
  return result;
};
export function normalizePriceReserves(value = {}) {
  const out={};
  for(const key of ["cashPct","monthlyTargetPct","yearlyTargetPct","gradePct","otherPct"])out[key]=percent(value[key]??0,key.replace("Pct"," percentage"));
  if(!Array.isArray(value.quantitySlabs??[]))throw new Error("Quantity slabs must be a list");
  if((value.quantitySlabs||[]).length>50)throw new Error("Use no more than 50 quantity slabs");
  out.quantitySlabs=(value.quantitySlabs||[]).map(row=>({min:number(row.min,"slab minimum"),max:row.max===""||row.max==null?null:number(row.max,"slab maximum"),discountPct:percent(row.discountPct,"quantity discount")})).sort((a,b)=>a.min-b.min);
  out.quantitySlabs.forEach((row,index)=>{
    if(row.max!=null&&row.max<row.min)throw new Error("A quantity slab maximum cannot be below its minimum");
    const prior=out.quantitySlabs[index-1];
    if(prior&&(prior.max==null||row.min<=prior.max))throw new Error("Quantity slabs must not overlap");
  });
  return out;
}
export function regularPriceReserves(value = {}) {
  const {gradePct,...regular}=normalizePriceReserves({...value,otherPct:value.otherPct===""?0:value.otherPct??0,gradePct:0});
  return regular;
}
export function minimumBasicSalePrice(landedCost, minimumProfitPct = 3) {
  const cost=number(landedCost,"landed cost"), margin=number(minimumProfitPct,"minimum profit");
  return ceilPrice(cost*(1+Math.max(3,margin)/100));
}
function calculatePrice({mode="SALE_TO_MRP",salePrice,mrp:inputMrp,landedCost,gstRate=0,reserves={},gradePct,minimumProfitPct=3,gradeFloor=0} = {},previewOnly=false) {
  if(!["SALE_TO_MRP","MRP_TO_SALE"].includes(mode))throw new Error("Choose a valid pricing direction");
  const reverse=mode==="MRP_TO_SALE";
  const productCost=number(landedCost==null||landedCost===""?0:landedCost,"landed cost"), gst=number(gstRate,"GST rate");
  if(gst>100)throw new Error("GST must be between 0 and 100%");
  const regularReserves=regularPriceReserves(reserves);
  // Read the old combined field only for historical callers. Current saved
  // pricing passes the grade independently of every regular discount.
  const gradeDiscountPct=percent(gradePct??reserves.gradePct??0,"customer grade discount");
  const config={...regularReserves,gradePct:gradeDiscountPct};
  if(gradeDiscountPct+1e-8<Number(gradeFloor))throw new Error(`Grade allowance must cover the highest customer grade (${gradeFloor}%)`);
  const quantityPct=Math.max(0,...config.quantitySlabs.map(row=>row.discountPct));
  const regularSteps=[{code:"CASH",name:"Cash discount",percent:config.cashPct},{code:"QUANTITY",name:"Maximum quantity slab",percent:quantityPct},{code:"MONTHLY",name:"Monthly target discount",percent:config.monthlyTargetPct},{code:"YEARLY",name:"Yearly target discount",percent:config.yearlyTargetPct},{code:"OTHER",name:"Other regular discount",percent:config.otherPct}].map(row=>({...row,scope:"REGULAR",loadingMethod:"ADD_PERCENT",buildMultiplier:1+row.percent/100,reverseMultiplier:1/(1+row.percent/100)}));
  const gradeMultiplier=1+gradeDiscountPct/100;
  const gradeStep={code:"GRADE",name:"Grade discount",percent:gradeDiscountPct,scope:"GRADE",loadingMethod:"ADD_PERCENT",buildMultiplier:gradeMultiplier,reverseMultiplier:1/gradeMultiplier};
  const forwardSteps=[...regularSteps,gradeStep];
  const reverseSteps=[...forwardSteps].reverse();
  const regularDiscountFactor=regularSteps.reduce((value,row)=>value*row.reverseMultiplier,1);
  const gradeFactor=1/gradeMultiplier;
  const factor=regularDiscountFactor*gradeFactor;
  if(!(factor>0))throw new Error("These discounts leave no usable selling price");
  const supplied=number(reverse?inputMrp:salePrice,reverse?"MRP":"basic sale price");
  if(supplied<=0||Math.abs(supplied-money(supplied))>1e-8)throw new Error(`Enter a ${reverse?"MRP":"basic sale price"} with no more than two decimal places`);
  // Until a purchase establishes the product's landed price, estimate cost
  // from Basic at a 3% margin. Keep full precision and label its source so it
  // can never masquerade as a purchased cost on subsequent reads.
  const costBasic=reverse?money(supplied/(1+gst/100)*factor):supplied;
  const landedCostEstimated=productCost===0;
  const cost=landedCostEstimated?costBasic/1.03:productCost;
  const minimum=landedCostEstimated?money(costBasic):minimumBasicSalePrice(cost,minimumProfitPct);
  // Keep GST and discounts unrounded. Normally round the final MRP to the
  // nearest paise; raise it only if that would cross the actual minimum margin.
  // Reverse results use financial rounding, never truncation or a fake discount.
  const unroundedMrp=reverse?supplied:supplied/factor*(1+gst/100);
  if(!Number.isFinite(unroundedMrp))throw new Error("These discounts leave no usable selling price");
  const nearestMrp=money(unroundedMrp);
  const minimumMrp=landedCostEstimated?0:ceilPrice(minimum/factor*(1+gst/100));
  const mrp=reverse?supplied:Math.max(nearestMrp,supplied>=minimum?minimumMrp:0);
  if(!Number.isSafeInteger(Math.round(mrp*100)))throw new Error("Calculated MRP is too large");
  const mrpExGst=mrp/(1+gst/100);
  const gstAmountExact=mrp*gst/(100+gst);
  let running=mrpExGst;
  const discountSteps=reverseSteps.filter(row=>row.percent>0).map(row=>{
    const before=running;running*=row.reverseMultiplier;
    return {...row,before:money(before),amount:money(money(before)-money(running)),after:money(running),beforeExact:before,amountExact:before-running,afterExact:running};
  });
  const basicExact=running;
  const basic=reverse?money(basicExact):supplied;
  const belowMinimum=!landedCostEstimated&&(reverse?basicExact:basic)+1e-8<minimum;
  const validationError=belowMinimum?`Basic sale price must be at least ${minimum.toFixed(2)} (landed cost + ${Math.max(3,Number(minimumProfitPct))}%)`:"";
  if(belowMinimum&&!previewOnly)throw new Error(validationError);
  const finalBasic=money(basicExact), profitPct=((landedCostEstimated?costBasic:basicExact)-cost)/cost*100;
  let buildRunning=reverse?basicExact:supplied;
  const buildSteps=forwardSteps.filter(row=>row.percent>0).map(row=>{
    const before=buildRunning;buildRunning*=row.buildMultiplier;
    return {...row,beforeExact:before,amountExact:buildRunning-before,afterExact:buildRunning};
  });
  const buildExGstExact=buildRunning,buildGstExact=buildExGstExact*gst/100;
  const buildBasic=reverse?basicExact:supplied;
  const afterRegularExact=buildSteps.filter(step=>step.scope==="REGULAR").at(-1)?.afterExact??buildBasic;
  const regularDiscountLoadingExact=afterRegularExact-buildBasic;
  const gradeLoadingExact=buildSteps.find(step=>step.scope==="GRADE")?.amountExact??0;
  const beforeOtherExact=buildSteps.find(step=>step.code==="OTHER")?.beforeExact??afterRegularExact;
  const otherAllowanceLoadingExact=buildSteps.find(step=>step.code==="OTHER")?.amountExact??0;
  const quantityScenarios=config.quantitySlabs.map(row=>{
    const scenarioFactor=forwardSteps.reduce((value,item)=>value*(item.code==="QUANTITY"?1/(1+row.discountPct/100):item.reverseMultiplier),1);
    const netExact=mrpExGst*scenarioFactor;
    return {...row,netBasic:money(netExact),netBasicExact:netExact,profitPct:cost>0?money((netExact-cost)/cost*100):null};
  });
  return {pricingStyle:PROTECTED_PRICING_STYLE,calculationMethod:PRICING_CALCULATION_METHOD,mode,salePrice:basic,minimumSalePrice:minimum,
    landedCost:cost,productLandedPrice:productCost,landedCostEstimated,landedCostSource:landedCostEstimated?"BASIC_ESTIMATE":"PRODUCT",gstRate:gst,mrp,mrpExGst:money(mrpExGst),saleIncludingGst:money(basic*(1+gst/100)),
    finalBasic,basicExact,mrpExGstExact:mrpExGst,gstAmountExact,unroundedMrp,mrpRounding:mrp-unroundedMrp,mrpRoundingReason:!reverse&&supplied>=minimum&&minimumMrp>nearestMrp?"MINIMUM_MARGIN":"NEAREST_PAISE",
    reverseBasic:finalBasic,roundTripDifference:money(finalBasic-basic),profitPct:money(profitPct),canSave:!validationError,validationError,costKnown:productCost>0,discountFactor:factor,regularDiscountFactor,gradeFactor,gradeMultiplier,gradeDiscountPct,regularReserves,
    afterRegularExact,beforeOtherExact,otherAllowanceLoadingExact,regularDiscountLoadingExact,gradeLoadingExact,discountSteps,buildSteps,buildExGstExact,buildGstExact,quantityPct,quantityScenarios,
    totalDiscount:money(money(mrpExGst)-money(running)),totalGst:money(gstAmountExact),reserves:regularReserves};
}

export function calculateProtectedPrice(options={}) {
  return calculatePrice(options,false);
}

// Preview accepts below-margin input. Saving enforces the margin against a real
// product cost; absent product cost is estimated from Basic in both paths.
export function calculatePricingPreview(options={}) {
  return calculatePrice(options,true);
}

export function protectedGradeBasic(price, gradePct) {
  const grade=percent(gradePct,"grade discount");
  // The customer gets their assigned grade only. Regular discounts have their
  // own invoice eligibility; reserving them in MRP must not pre-apply them here.
  return money(price.mrp/(1+price.gstRate/100)/(1+grade/100));
}

export function reserveCoverageGaps(reserves, rules=[], grades=[]) {
  const current=normalizePriceReserves(reserves),required=defaultPriceReserves(rules,grades);
  const quantity=value=>Math.max(0,...value.quantitySlabs.map(row=>Number(row.discountPct)));
  const gaps=[];
  for(const [key,label] of [["cashPct","Cash"],["monthlyTargetPct","Monthly target"],["yearlyTargetPct","Yearly target"],["gradePct","Grade"],["otherPct","Other discounts"]])if(current[key]+1e-8<required[key])gaps.push(`${label} allowance must cover the configured ${required[key]}%`);
  if(quantity(current)+1e-8<quantity(required))gaps.push(`Quantity allowance must cover the configured ${quantity(required)}%`);
  return gaps;
}

// Initial allowances use the highest configured slab in each family. Different
// simultaneously applicable rules compound; alternatives within one slab do not.
export function defaultPriceReserves(rules=[],grades=[]) {
  const remaining={cashPct:1,monthlyTargetPct:1,yearlyTargetPct:1,otherPct:1};
  const quantity=[];
  for(const rule of rules.filter(row=>row.status!=="INACTIVE")){
    const maximum=Math.max(Number(rule.defaultPct)||0,...(rule.slabs||[]).map(row=>Number(row.discountPct)||0));
    if(rule.basis==="QUANTITY"){quantity.push(rule);continue;}
    const key=rule.basis==="CASH"?"cashPct":rule.basis==="YEARLY_TARGET"||rule.target?.source==="YEARLY"?"yearlyTargetPct":rule.basis==="TARGET"?"monthlyTargetPct":null;
    // Other is opt-in: unrelated discount masters must never populate it.
    if(!key)continue;
    if(rule.basis==="CASH")remaining[key]=Math.max(remaining[key],1+maximum/100);
    else remaining[key]*=1+maximum/100;
  }
  const quantityMax=ceilPrice((quantity.reduce((factor,rule)=>factor*(1+Math.max(0,...(rule.slabs||[]).map(row=>Number(row.discountPct)||0))/100),1)-1)*100);
  return {...Object.fromEntries(Object.entries(remaining).map(([key,factor])=>[key,ceilPrice((factor-1)*100)])),
    gradePct:Number(highestActiveGrade(grades)?.discountPct)||0,
    quantitySlabs:quantity.length===1&&quantity[0].slabMetric!=="AMOUNT"?(quantity[0].slabs||[]).map(row=>({...row})) : quantityMax>0?[{min:0,max:null,discountPct:quantityMax}]:[]};
}
