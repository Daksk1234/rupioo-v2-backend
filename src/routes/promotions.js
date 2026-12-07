import express from 'express';
import {GenericRecord,PriceDiscountRule,CustomerLink} from '../models/index.js';
import {requireAuth} from '../middleware/auth.js';
import {ok,fail} from '../utils/http.js';
import {makeId} from '../utils/ids.js';
import {isAdminAuth} from '../utils/adminAccess.js';
import {canPageAction} from '../config/permissionPageMap.js';
import {discountTargetAchievements} from '../services/discountTargetService.js';
import {validDiscountDate} from '../services/variableDiscountService.js';
import {normalizePromotionalActivity,promotionSetup,activityScope,activityPromotionRules,assertPromotionEditable} from '../services/promotionalActivityService.js';
const router=express.Router();router.use(requireAuth);
router.use((req,res,next)=>req.auth?.role==='MASTER'||(req.auth?.apps||[]).includes('dms')?next():fail(res,'DMS access required',403));
const safe=fn=>async(req,res)=>{try{await fn(req,res);}catch(error){return fail(res,error.message,error.statusCode||400);}};
const access=(req,res,action)=>isAdminAuth(req.auth)||canPageAction(req.auth.permissions||[],'/dms/promotional-activities',action)||(fail(res,`${action} permission required for promotional activities`,403),false);
router.get('/',safe(async(req,res)=>{
  if(!access(req,res,'view'))return;
  return ok(res,await activityPromotionRules(req.auth.tenantKey));
}));
router.post('/activities',safe(async(req,res)=>{
  if(!access(req,res,'create'))return;
  const row=await GenericRecord.create({...activityScope(req.auth.tenantKey),...normalizePromotionalActivity(req.body),reference:makeId('ACT'),createdBy:req.auth.sub});
  return ok(res,row,'Promotional activity created',201);
}));
router.put('/activities/:id',safe(async(req,res)=>{
  if(!access(req,res,'edit'))return;
  const filter={...activityScope(req.auth.tenantKey),_id:req.params.id},prior=await GenericRecord.findOne(filter).lean();
  if(!prior)return fail(res,'Activity not found',404);
  const changes=normalizePromotionalActivity(req.body);
  const rules=await PriceDiscountRule.find({tenantKey:req.auth.tenantKey,activityId:String(prior._id)}).lean();
  const promotions=rules.map(rule=>({...rule.promotion,activity:{ActivityName:changes.data.ActivityName,FromDate:changes.data.FromDate,ToDate:changes.data.ToDate}}));
  for(let i=0;i<rules.length;i++)await assertPromotionEditable(req.auth.tenantKey,rules[i],promotions[i]);
  const row=await GenericRecord.findOneAndUpdate(filter,{$set:{...changes,updatedBy:req.auth.sub}},{new:true,runValidators:true});
  if(rules.length)await PriceDiscountRule.bulkWrite(rules.map((rule,index)=>({updateOne:{filter:{_id:rule._id,tenantKey:req.auth.tenantKey},update:{$set:{promotion:promotions[index],...(changes.status==='INACTIVE'?{status:'INACTIVE'}:{})}}}})));
  return ok(res,row,'Activity updated');
}));
router.delete('/activities/:id',safe(async(req,res)=>{
  if(!access(req,res,'delete'))return;
  const tenantKey=req.auth.tenantKey,filter={...activityScope(tenantKey),_id:req.params.id};
  const row=await GenericRecord.findOne(filter);if(!row)return fail(res,'Activity not found',404);
  const rules=await PriceDiscountRule.find({tenantKey,activityId:String(row._id)}).lean();
  if(await GenericRecord.exists({tenantKey,app:'dms',resource:'invoice-promotion-rewards','data.ruleCode':{$in:rules.map(r=>r.code)}}))return fail(res,'Activity has reward history and cannot be permanently deleted',409);
  await PriceDiscountRule.deleteMany({tenantKey,activityId:String(row._id)});
  await row.deleteOne();return ok(res,{deleted:true},'Activity and its promotions permanently deleted');
}));
router.post('/',safe(async(req,res)=>{
  if(!access(req,res,'create'))return;
  const activity=await GenericRecord.findOne({...activityScope(req.auth.tenantKey),_id:req.body.activityId,status:'ACTIVE'}).lean();
  if(!activity)return fail(res,'Select an active activity',400);
  const setup=await promotionSetup(req.auth.tenantKey,req.body,activity);
  const row=await PriceDiscountRule.create({tenantKey:req.auth.tenantKey,code:makeId('PROMO'),...setup});
  return ok(res,row,'Promotion created',201);
}));
router.put('/:id',safe(async(req,res)=>{
  if(!access(req,res,'edit'))return;
  const filter={_id:req.params.id,tenantKey:req.auth.tenantKey,'target.source':'DMS_FINAL',activityId:{$exists:true,$nin:['',null]}},prior=await PriceDiscountRule.findOne(filter).lean();
  if(!prior)return fail(res,'Promotion not found',404);
  const activity=await GenericRecord.findOne({...activityScope(req.auth.tenantKey),_id:req.body.activityId||prior.activityId}).lean();
  if(!activity)return fail(res,'Select an activity',400);
  const setup=await promotionSetup(req.auth.tenantKey,req.body,activity);
  if(activity.status!=='ACTIVE'&&setup.status==='ACTIVE')return fail(res,'Activate the activity before its promotion',409);
  await assertPromotionEditable(req.auth.tenantKey,prior,setup.promotion);
  const row=await PriceDiscountRule.findOneAndUpdate(filter,{$set:setup},{new:true,runValidators:true});
  return ok(res,row,'Promotion updated');
}));
router.delete('/:id',safe(async(req,res)=>{
  if(!access(req,res,'delete'))return;
  const tenantKey=req.auth.tenantKey,filter={_id:req.params.id,tenantKey,'target.source':'DMS_FINAL',activityId:{$exists:true,$nin:['',null]}};
  const row=await PriceDiscountRule.findOne(filter);if(!row)return fail(res,'Promotion not found',404);
  if(await GenericRecord.exists({tenantKey,app:'dms',resource:'invoice-promotion-rewards','data.ruleCode':row.code}))return fail(res,'Promotion has reward history and cannot be permanently deleted',409);
  await row.deleteOne();return ok(res,{deleted:true},'Promotion permanently deleted');
}));
router.get('/achievement',safe(async(req,res)=>{
  if(!access(req,res,'view'))return;
  const date=String(req.query.date||''),customerGlobalId=String(req.query.customerGlobalId||'');
  if(!validDiscountDate(date))return fail(res,'Choose an achievement date',400);
  const customer=await CustomerLink.findOne({tenantKey:req.auth.tenantKey,globalCustomerId:customerGlobalId,status:'ACTIVE'}).select('gradeCode localName').lean();
  if(!customer)return fail(res,'Select an active customer',400);
  const {rules}=await activityPromotionRules(req.auth.tenantKey);
  const eligible=rules.filter(rule=>rule.status==='ACTIVE'&&(!rule.gradeCodes?.length||rule.gradeCodes.includes(customer.gradeCode)));
  const targetAchievements=await discountTargetAchievements({tenantKey:req.auth.tenantKey,financialYear:req.query.financialYear,customerGlobalId,date,rules:eligible});
  return ok(res,{rules:eligible,targetAchievements,customerName:customer.localName});
}));
export default router;
