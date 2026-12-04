// Adapted from dms-old yearlyTarget.controller.js and targetRollupUtils.js.
// Keep monetary/quantity remainders so monthly and customer splits reconcile.
import {isSalesCustomer} from '../utils/salesCustomer.js';
export const TARGET_METRICS=['sales','grossProfit','collection','visits','newCustomers'];
export const FY_MONTHS=['April','May','June','July','August','September','October','November','December','January','February','March'];
export const targetRound=value=>Math.round((Number(value)+Number.EPSILON)*100)/100;
const positive=(value,label)=>{
  const n=Number(value);
  if(value===''||value==null||!Number.isFinite(n)||n<0)throw new Error(`Enter a valid ${label}`);
  return targetRound(n);
};
export function targetMonths(financialYear){
  const match=/^(20\d{2})-(\d{2})$/.exec(String(financialYear));
  if(!match||Number(match[2])!==(Number(match[1])+1)%100)throw new Error('Choose a valid financial year');
  return FY_MONTHS.map((name,index)=>({name,month:`${Number(match[1])+(index>=9?1:0)}-${String((index+3)%12+1).padStart(2,'0')}`}));
}
export function targetMonthKey(value,financialYear){
  const months=targetMonths(financialYear),label=String(value||'').trim().toLowerCase();
  return months.find(row=>row.month===label||row.name.toLowerCase()===label||row.name.slice(0,3).toLowerCase()===label)?.month||'';
}
export function splitTargetValue(value,count){
  if(!Number.isInteger(count)||count<1)throw new Error('Choose at least one allocation');
  const cents=Math.round(positive(value,'target')*100),base=Math.floor(cents/count),remainder=cents-base*count;
  return Array.from({length:count},(_,index)=>(base+(index<remainder?1:0))/100);
}
export function normalizeTargetProducts(rows=[],products){
  if(!Array.isArray(rows)||rows.length>5000)throw new Error('Use up to 5000 product targets');
  const seen=new Set();
  return rows.map(row=>{
    const productId=String(row.productId||'').trim(),product=products?.get(productId);
    if(!productId||seen.has(productId))throw new Error('Select each target product once');
    if(products&&!product)throw new Error('Target products must be active products of this company');
    seen.add(productId);
    const secondarySize=positive(product?.qtyInBag||row.secondarySize||1,'packing conversion');
    if(!secondarySize)throw new Error('Packing conversion must be positive');
    const secondaryQty=Number(row.secondaryQty??0);
    if(!Number.isFinite(secondaryQty)||secondaryQty<0)throw new Error('Enter a valid secondary quantity');
    const primaryQty=positive(row.primaryQty??row.qty??secondaryQty*secondarySize,'primary quantity');
    const basicPrice=positive(row.basicPrice??row.saleRate??product?.salePrice??0,'target basic price');
    return {productId,productName:product?.name||String(row.productName||''),category:product?.category||row.category||'',subCategory:product?.subCategory||row.subCategory||'',color:product?.color||row.color||'',primaryUnitName:product?.basicUnit||row.primaryUnitName||'PCS',secondaryUnitName:product?(product.packingUnitName||product.packingUnit||''):(row.secondaryUnitName||''),secondarySize,secondaryQty:targetRound(primaryQty/secondarySize),primaryQty,basicPrice,targetAmount:targetRound(primaryQty*basicPrice)};
  });
}
// Customer allocations use complete secondary packs; primary-only products
// retain fractional quantities. Calculate from primary rather than a rounded
// display value, so even a small positive fraction rounds to one pack.
export function hasSecondaryPacking(row){
  const size=Number(row.secondarySize),unit=String(row.secondaryUnitName||'').trim().toUpperCase(),primaryUnit=String(row.primaryUnitName||'').trim().toUpperCase();
  return size>0&&(size!==1||Boolean(unit&&unit!==primaryUnit));
}
export function roundCustomerProduct(row){
  const size=Number(row.secondarySize),primary=Number(row.primaryQty||0);
  if(!hasSecondaryPacking(row))return {...row};
  if(primary===0)return {...row,secondaryQty:0,primaryQty:0,targetAmount:0};
  const exact=primary/size,nearest=Math.round(exact);
  const packs=nearest>0&&Math.abs(exact-nearest)<=Number.EPSILON*Math.max(1,exact)*8?nearest:Math.ceil(exact);
  const primaryQty=targetRound(packs*size);
  return {...row,secondaryQty:packs,primaryQty,targetAmount:targetRound(primaryQty*Number(row.basicPrice||0))};
}
const sumMetrics=rows=>Object.fromEntries(TARGET_METRICS.map(key=>[key,targetRound(rows.reduce((sum,row)=>sum+Number(row?.[key]||0),0))]));
export function sumTargetProducts(plans=[]){
  const products=new Map();
  for(const plan of plans)for(const product of plan.productTargets||[]){
    const prior=products.get(product.productId)||{...product,primaryQty:0,secondaryQty:0,targetAmount:0};
    for(const key of ['primaryQty','secondaryQty','targetAmount'])prior[key]=targetRound(prior[key]+Number(product[key]||0));
    products.set(product.productId,prior);
  }
  return [...products.values()];
}
export function buildTargetPlan({financialYear,annual={},productTargets=[],targetName='',startMonth=''},products){
  const rows=normalizeTargetProducts(productTargets,products);
  const metrics=Object.fromEntries(TARGET_METRICS.map(key=>[key,positive(annual[key]??0,`${key} target`)]));
  if(rows.length)metrics.sales=targetRound(rows.reduce((sum,row)=>sum+row.targetAmount,0));
  const months=targetMonths(financialYear).filter(row=>!startMonth||row.month>=startMonth);
  if(!months.length)throw new Error('The financial year has no remaining target months');
  const splits=Object.fromEntries(TARGET_METRICS.map(key=>[key,splitTargetValue(metrics[key],months.length)]));
  const productSplits=rows.map(row=>Object.fromEntries(['primaryQty','secondaryQty','targetAmount'].map(key=>[key,splitTargetValue(row[key],months.length)])));
  const monthly=months.map(({month},index)=>{
    const productTargets=rows.map((row,i)=>({...row,...Object.fromEntries(['primaryQty','secondaryQty','targetAmount'].map(key=>[key,productSplits[i][key][index]]))}));
    return {month,status:'PUBLISHED',...Object.fromEntries(TARGET_METRICS.map(key=>[key,splits[key][index]])),...(rows.length?{sales:targetRound(productTargets.reduce((sum,row)=>sum+row.targetAmount,0))}:{}),productTargets};
  });
  return {targetName:String(targetName||`Yearly Target ${financialYear}`).trim().slice(0,120),annual:metrics,productTargets:rows,monthly};
}
export function aggregateTargetPlans(plans=[],financialYear){
  return {annual:sumMetrics(plans.map(plan=>plan.annual)),productTargets:sumTargetProducts(plans),monthly:targetMonths(financialYear).filter(({month})=>plans.some(plan=>(plan.monthly||[]).some(row=>targetMonthKey(row.month,financialYear)===month))).map(({month})=>{
    const matching=plans.flatMap(plan=>(plan.monthly||[]).filter(row=>targetMonthKey(row.month,financialYear)===month));
    return {month,status:'PUBLISHED',...sumMetrics(matching),productTargets:sumTargetProducts(matching)};
  })};
}
export function splitTargetPlan(plan,count,financialYear){
  const result=Array.from({length:count},()=>({targetName:plan.targetName,monthly:[]}));
  for(const {month} of targetMonths(financialYear).filter(({month})=>(plan.monthly||[]).some(row=>targetMonthKey(row.month,financialYear)===month))){
    const saved=(plan.monthly||[]).find(row=>targetMonthKey(row.month,financialYear)===month)||{};
    const values=Object.fromEntries(TARGET_METRICS.map(key=>[key,splitTargetValue(saved[key]||0,count)]));
    const productSplits=(saved.productTargets||[]).map(row=>Object.fromEntries(['primaryQty','secondaryQty','targetAmount'].map(key=>[key,splitTargetValue(row[key]||0,count)])));
    result.forEach((target,index)=>{
      const productTargets=(saved.productTargets||[]).map((row,i)=>({...row,...Object.fromEntries(['primaryQty','secondaryQty','targetAmount'].map(key=>[key,productSplits[i][key][index]]))}));
      target.monthly.push({month,status:'PUBLISHED',...Object.fromEntries(TARGET_METRICS.map(key=>[key,values[key][index]])),...(productTargets.length?{sales:targetRound(productTargets.reduce((sum,row)=>sum+row.targetAmount,0))}:{}),productTargets});
    });
  }
  return result.map(target=>({...target,annual:sumMetrics(target.monthly),productTargets:sumTargetProducts(target.monthly)}));
}
export function editTargetMonth(target,{month,annual={},productTargets,applyFuture=false},products,now=new Date()){
  const key=targetMonthKey(month,target.financialYear);
  if(!key||!target.monthly.some(row=>targetMonthKey(row.month,target.financialYear)===key))throw new Error('Choose an existing target month');
  const currentMonth=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit'}).format(now);
  if(key<currentMonth)throw new Error('Completed month targets cannot be edited');
  const normalized=productTargets===undefined?null:normalizeTargetProducts(productTargets,products).map(row=>target.level==='CUSTOMER'?roundCustomerProduct(row):row);
  const changes=Object.fromEntries(TARGET_METRICS.filter(metric=>annual[metric]!==undefined).map(metric=>[metric,positive(annual[metric],`${metric} target`)]));
  if(normalized){changes.productTargets=normalized;if(normalized.length)changes.sales=targetRound(normalized.reduce((sum,row)=>sum+row.targetAmount,0));}
  const monthly=target.monthly.map(saved=>{const row={...saved,month:targetMonthKey(saved.month,target.financialYear)};return row.month===key||(applyFuture||target.level==='CUSTOMER')&&row.month>key?{...row,...changes,isEdited:true,status:'PUBLISHED'}:row;});
  return {monthly,annual:sumMetrics(monthly),productTargets:sumTargetProducts(monthly)};
}

// Match the old Customer -> Sales Person -> Sales Manager roll-up using V2's
// persisted customer owner and user reporting hierarchy, including ancestors.
export function targetHierarchy(customers=[],users=[]){
  const userMap=new Map(users.map(user=>[String(user._id),user])),groups=new Map();
  for(const customer of customers.filter(isSalesCustomer)){
    const owner=String(customer.salespersonId||'');
    let id=owner;const seen=new Set();
    while(id&&!seen.has(id)){
      seen.add(id);const user=userMap.get(id);if(!user)break;
      const level=id===owner?'USER':'MANAGER',key=`${level}:${id}`;
      if(!groups.has(key))groups.set(key,{level,entityId:id,entityName:user.name,customerIds:[]});
      const ids=groups.get(key).customerIds;if(!ids.includes(customer.globalCustomerId))ids.push(customer.globalCustomerId);
      id=String(user.assignedToUserId||user.reportsTo||'');
    }
  }
  for(const group of groups.values())if(group.level==='MANAGER'){
    const own=groups.get(`USER:${group.entityId}`);
    if(own)group.customerIds=[...new Set([...group.customerIds,...own.customerIds])];
  }
  return [...groups.values()];
}
