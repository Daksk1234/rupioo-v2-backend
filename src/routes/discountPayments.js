import express from 'express';
import {monthlyProductAchievements,yearlyProductRewards} from '../services/productTargetDiscountService.js';
import { CustomerLink,GenericRecord } from '../models/index.js';
import {createHash} from 'node:crypto';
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
  router.get('/product-achievement',safe(async(req,res)=>{
    res.set('Cache-Control','no-store');
    if(!canBill(req.auth))return fail(res,'Invoice view permission required',403);
    const tenantKey=req.auth.tenantKey,customerGlobalId=clean(req.query.customerGlobalId),financialYear=clean(req.query.financialYear),date=clean(req.query.date);
    if(!/^\d{4}-\d{2}$/.test(financialYear)||!/^\d{4}-\d{2}-\d{2}$/.test(date))return fail(res,'Valid date and financial year required',400);
    const y=Number(date.slice(0,4))-(Number(date.slice(5,7))<4?1:0);
    if(financialYear!==`${y}-${String((y+1)%100).padStart(2,'0')}`)return fail(res,'Date and financial year must match',400);
    const customer=await CustomerLink.exists({tenantKey,globalCustomerId:customerGlobalId,status:'ACTIVE'});
    if(!customer)return fail(res,'Active customer required',400);
    return ok(res,{achievements:await monthlyProductAchievements({tenantKey,customerGlobalId,financialYear,date,excludeInvoiceId:clean(req.query.excludeInvoiceId)})});
  }));
  router.get('/yearly-product-rewards',safe(async(req,res)=>{
    if(!isAdminAuth(req.auth))return fail(res,'Superadmin access required',403);
    const tenantKey=req.auth.tenantKey,customerGlobalId=clean(req.query.customerGlobalId),financialYear=clean(req.query.financialYear);
    if(!await CustomerLink.exists({tenantKey,globalCustomerId:customerGlobalId}))return fail(res,'Customer not found',404);
    const result=await yearlyProductRewards({tenantKey,customerGlobalId,financialYear});
    const saved=await GenericRecord.find({tenantKey,app:'dms',resource:'yearly-product-rewards','data.customerGlobalId':customerGlobalId,'data.financialYear':financialYear}).lean();
    const approvals=new Map(saved.map(r=>[r.data.productId,{reference:r.reference,status:r.status,mode:r.data.mode,amount:r.amount,quantity:r.quantity}]));
    return ok(res,{...result,items:result.items.map(row=>({...row,approval:approvals.get(row.productId)||null}))});
  }));
  router.post('/yearly-product-rewards/approve',safe(async(req,res)=>{
    if(!isAdminAuth(req.auth))return fail(res,'Superadmin access required',403);
    const tenantKey=req.auth.tenantKey,customerGlobalId=clean(req.body.customerGlobalId),financialYear=clean(req.body.financialYear),productId=clean(req.body.productId),mode=clean(req.body.mode);
    if(!['MONEY','GOODS'].includes(mode))return fail(res,'Choose money or goods',400);
    if(!await CustomerLink.exists({tenantKey,globalCustomerId:customerGlobalId}))return fail(res,'Customer not found',404);
    const result=await yearlyProductRewards({tenantKey,customerGlobalId,financialYear});
    const reward=result.items.find(r=>r.productId===productId);
    if(!reward?.eligible||!(reward.percent>0)||(mode==='MONEY'?reward.rewardAmount<=0:reward.rewardQty<=0))return fail(res,'Product reward is not eligible',409);
    const id=createHash('sha256').update(JSON.stringify([tenantKey,financialYear,customerGlobalId,productId,'yearly-product-rewards'])).digest('hex').slice(0,24);
    try{
      const record=await GenericRecord.create({_id:id,tenantKey,app:'dms',resource:'yearly-product-rewards',reference:`YTR-${id.toUpperCase()}`,title:`Yearly reward: ${reward.productName}`,status:'APPROVED_PENDING_FULFILMENT',date:new Date(),amount:mode==='MONEY'?reward.rewardAmount:0,quantity:mode==='GOODS'?reward.rewardQty:0,createdBy:req.auth.sub,data:{...reward,mode,customerGlobalId,financialYear,dueDate:result.dueDate}});
      return ok(res,{reference:record.reference,status:record.status});
    }catch(e){if(e.code===11000)return fail(res,'This product reward was already approved for this customer and FY',409);throw e;}
  }));
  // Keep retired endpoints explicit so older clients cannot create discount drafts.
  router.post('/',(req,res)=>fail(res,'Invoice discounts have been removed',410));
  router.post('/:id/verify',(req,res)=>fail(res,'Invoice discounts have been removed',410));
  router.use((req,res)=>fail(res,'Invoice discounts have been removed',410));
  return router;
}
