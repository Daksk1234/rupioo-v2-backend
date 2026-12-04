import {CompanyTargetPlan} from '../models/companyTargetPlan.js';
import {Product} from '../models/index.js';
import {financialYearFromDate} from '../utils/financialYear.js';
import {planMonths} from './companyTargetEngine.js';
const clean=value=>String(value??'').trim();
const conflict=()=>Object.assign(new Error('This draft changed or was published. Refresh before saving again.'),{statusCode:409});
export function normalizeTargetDraft(body={}){
  const targetName=clean(body.targetName).slice(0,120),targetType=clean(body.targetType||'PRODUCT'),startsOn=clean(body.startsOn),endsOn=clean(body.endsOn);
  if(!targetName)throw new Error('Enter a target name before saving');
  if(!['PRODUCT','AMOUNT','PERCENTAGE'].includes(targetType))throw new Error('Choose a valid target type');
  planMonths(startsOn,endsOn);
  if(!Array.isArray(body.productTargets||[])||(body.productTargets||[]).length>5000)throw new Error('Use up to 5000 product target rows');
  const keys=['targetPeriod','amount','growthPct','baselineFrom','baselineTo','historyFrom','historyTo','allocationMode'];
  const form={targetName,targetType,startsOn,endsOn,...Object.fromEntries(keys.filter(key=>body[key]!==undefined).map(key=>[key,body[key]])),capacityWeights:body.capacityWeights||{},productTargets:(body.productTargets||[]).map(row=>Object.fromEntries(['productId','productName','category','subCategory','color','primaryQty','secondaryQty','basicPrice','secondarySize','primaryUnitName','secondaryUnitName'].filter(key=>row[key]!==undefined).map(key=>[key,row[key]])))};
  if(body.customerIds)form.customerIds=body.customerIds;
  return form;
}
export async function saveCompanyTargetDraft({tenantKey,actorId,draftId,expectedVersion,body}){
  const config=normalizeTargetDraft(body),values={targetName:config.targetName,targetType:config.targetType,startsOn:config.startsOn,endsOn:config.endsOn,financialYear:financialYearFromDate(config.startsOn),allocationMode:config.allocationMode||'HISTORY',config,updatedBy:actorId};
  if(!draftId){const draft=await CompanyTargetPlan.create({...values,tenantKey,status:'DRAFT',createdBy:actorId});return draft.toObject?draft.toObject():draft;}
  if(!Number.isInteger(Number(expectedVersion))||expectedVersion===null||expectedVersion===undefined)throw conflict();
  const saved=await CompanyTargetPlan.findOneAndUpdate({_id:draftId,tenantKey,status:'DRAFT',version:Number(expectedVersion)},{$set:values,$inc:{version:1}},{new:true,runValidators:true}).lean();
  if(!saved)throw conflict();return saved;
}
export async function targetProductCatalog(tenantKey,query={}){
  const page=Math.max(1,Math.floor(Number(query.page)||1)),limit=Math.min(500,Math.max(1,Math.floor(Number(query.limit)||500))),filter={tenantKey,status:'ACTIVE'};
  const [items,total]=await Promise.all([Product.find(filter).select('name sku category subCategory color basicUnit packingUnit packingUnitName qtyInBag salePrice').sort({category:1,subCategory:1,name:1,_id:1}).skip((page-1)*limit).limit(limit).lean(),Product.countDocuments(filter)]);
  return {items,meta:{page,limit,total,pages:Math.ceil(total/limit)}};
}
