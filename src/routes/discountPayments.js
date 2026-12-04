import express from 'express';
import { CustomerLink } from '../models/index.js';
import { requireAuth } from '../middleware/auth.js';
import { canPageAction } from '../config/permissionPageMap.js';
import { isAdminAuth } from '../utils/adminAccess.js';
import { ok,fail } from '../utils/http.js';
import { discountTargetAchievements } from '../services/discountTargetService.js';
import { invoiceDiscountRules } from '../services/invoiceDiscountRules.js';
const clean=v=>String(v??'').trim();
const has=(auth,page,action='view')=>isAdminAuth(auth)||canPageAction(auth.permissions||[],page,action);
const canBill=(auth,action='view')=>has(auth,'/dms/sales-invoices',action)||has(auth,'/dms/sales-orders',action);
const safe=fn=>async(req,res)=>{try{await fn(req,res)}catch(e){return fail(res,e.code===11000?'This payment reference or cheque has already been verified for another invoice':e.message,e.code===11000?409:e.statusCode||400)}};
export function createDiscountPaymentRouter(){
  const router=express.Router();router.use(requireAuth);
  router.use((req,res,next)=>(req.auth.apps||[]).includes('dms')?next():fail(res,'DMS access required',403));
  router.get('/customers',safe(async(req,res)=>{
    if(!canBill(req.auth)&&!has(req.auth,'/dms/targets')&&!has(req.auth,'/dms/promotional-activities'))return fail(res,'Invoice, Target or Promotional Activity view permission required',403);
    const q=clean(req.query.q).slice(0,100),filter={tenantKey:req.auth.tenantKey,status:'ACTIVE'};
    if(q)filter.localName=new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'i');
    const items=await CustomerLink.find(filter).select('globalCustomerId localName gradeCode').sort({localName:1}).limit(100).lean();
    return ok(res,{items});
  }));
  router.get('/eligibility' ,safe(async(req,res)=>{
    if(!canBill(req.auth)&&!has(req.auth,'/dms/targets'))return fail(res,'Invoice or Target view permission required',403);
    const rules=await invoiceDiscountRules(req.auth.tenantKey);
    const targetAchievements=req.query.customerGlobalId?await discountTargetAchievements({tenantKey:req.auth.tenantKey,financialYear:clean(req.query.financialYear),customerGlobalId:clean(req.query.customerGlobalId),date:clean(req.query.date),rules}):{};
    const customer=req.query.customerGlobalId?await CustomerLink.findOne({tenantKey:req.auth.tenantKey,globalCustomerId:clean(req.query.customerGlobalId),status:'ACTIVE'}).select('gradeCode').lean():null;
    return ok(res,{rules,targetAchievements,gradeCode:customer?.gradeCode||''});
  }));
  // Keep retired endpoints explicit so older clients cannot create discount drafts.
  router.post('/',(req,res)=>fail(res,'Invoice discounts have been removed',410));
  router.post('/:id/verify',(req,res)=>fail(res,'Invoice discounts have been removed',410));
  router.use((req,res)=>fail(res,'Invoice discounts have been removed',410));
  return router;
}
