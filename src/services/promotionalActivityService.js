import {GenericRecord,Product,PriceDiscountRule} from '../models/index.js';
import {validDiscountDate} from './variableDiscountService.js';
import {validateFinalizedPromotion} from './finalizedPromotionRules.js';
export const ACTIVITY_RESOURCE='promotional-activities';
export const activityScope=tenantKey=>({tenantKey,app:'dms',resource:ACTIVITY_RESOURCE});
const activityStatus=value=>{const status=String(value||'ACTIVE').trim().toUpperCase();return ['DEACTIVE','DEACTIVATED'].includes(status)?'INACTIVE':status;};
export function normalizePromotionalActivity(body={}){
  const ActivityName=String(body.ActivityName||body.name||'').trim().slice(0,120),ActivityType=String(body.ActivityType||'').trim().slice(0,80);
  const FromDate=String(body.FromDate||''),ToDate=String(body.ToDate||''),status=activityStatus(body.status);
  if(!ActivityName||!validDiscountDate(FromDate)||!validDiscountDate(ToDate)||ToDate<FromDate)throw new Error('Enter an activity name and a valid start and end date');
  if(!['ACTIVE','INACTIVE'].includes(status))throw new Error('Choose an activity status');
  return {title:ActivityName,status,date:new Date(`${FromDate}T00:00:00Z`),data:{ActivityName,ActivityType,FromDate,ToDate,NoOfDays:Math.round((Date.parse(ToDate)-Date.parse(FromDate))/86400000)+1}};
}
export async function promotionSetup(tenantKey,body,activity){
  const name=String(body.name||activity.title||'').trim().slice(0,90),status=activityStatus(body.status);
  if(!name||!['ACTIVE','INACTIVE'].includes(status))throw new Error('Enter a promotion name and status');
  const promotion=validateFinalizedPromotion({...body.promotion,activity:activity.data});
  const ids=[...new Set((promotion.productWise||[]).flatMap(row=>[row.productId,row.freeProduct]).filter(Boolean))];
  if(ids.length&&await Product.countDocuments({tenantKey,_id:{$in:ids},status:'ACTIVE'})!==ids.length)throw new Error('Select active products belonging to this company');
  return {name,status,activityId:String(activity._id),mode:'VARIABLE',basis:'TARGET',target:{source:'DMS_FINAL'},slabMetric:'ACHIEVEMENT_PERCENT',slabs:[],promotion,
    gradeCodes:[...new Set((body.gradeCodes||[]).map(code=>String(code).trim().toUpperCase()).filter(Boolean))]};
}
export async function assertPromotionEditable(tenantKey,rule,promotion){
  const signature=value=>JSON.stringify({...value,activity:{FromDate:value?.activity?.FromDate,ToDate:value?.activity?.ToDate}});
  if(!rule||signature(rule.promotion)===signature(promotion))return;
  const used=await GenericRecord.exists({tenantKey,app:'dms',resource:'invoice-promotion-rewards',$or:[{'data.ruleCode':rule.code},{title:rule.name}],'data.claims.status':'ACTIVE'});
  if(used)throw Object.assign(new Error('This promotion already has awarded rewards. Create a new promotion to change its targets, rewards or activity period.'),{statusCode:409});
}
export async function activityPromotionRules(tenantKey){
  const [activities,rules]=await Promise.all([
    GenericRecord.find(activityScope(tenantKey)).sort({createdAt:-1}).lean(),
    PriceDiscountRule.find({tenantKey,'target.source':'DMS_FINAL'}).sort({code:1}).lean(),
  ]);
  return {activities,rules};
}
