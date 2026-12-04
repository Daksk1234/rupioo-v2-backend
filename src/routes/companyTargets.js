import express from 'express';
import {Target} from '../models/index.js';
import {resolveFinancialYear} from '../utils/financialYear.js';
import {ok,fail} from '../utils/http.js';
import {isAdminAuth} from '../utils/adminAccess.js';
import {canPageAction} from '../config/permissionPageMap.js';
import {saveCompanyTargetDraft,targetProductCatalog} from '../services/companyTargetDraftService.js';
import {CompanyTargetPlan,previewCompanyTarget,publishCompanyTarget,companyTargetWorkspace,reviseCompanyTarget,rebuildCompanyTargetHierarchy,activeTargetNodes,targetSalesDepartment,importLegacyCompanyTarget} from '../services/companyTargetService.js';
const router=express.Router();
const safe=fn=>async(req,res)=>{try{await fn(req,res);}catch(error){return fail(res,error.message,error.statusCode||400);}};
router.use((req,res,next)=>isAdminAuth(req.auth)||canPageAction(req.auth?.permissions||[],'/dms/targets','view')?next():fail(res,'Target view permission required',403));
router.use((req,res,next)=>req.method==='GET'||isAdminAuth(req.auth)?next():fail(res,'Super Admin access is required to set capacities or change company targets',403));
const findPlan=req=>CompanyTargetPlan.findOne({_id:req.params.planId,tenantKey:req.auth.tenantKey,status:'PUBLISHED'}).lean();
router.get('/roles',safe(async(req,res)=>ok(res,await targetSalesDepartment(req.auth.tenantKey))));
router.get('/catalog',safe(async(req,res)=>ok(res,await targetProductCatalog(req.auth.tenantKey,req.query))));
function requireDraftAdmin(req,res,next){return isAdminAuth(req.auth)?next():fail(res,'Super Admin access is required to view target drafts',403);}
router.use('/drafts',requireDraftAdmin);
router.get('/drafts',safe(async(req,res)=>{
  const items=await CompanyTargetPlan.find({tenantKey:req.auth.tenantKey,status:'DRAFT'}).select('targetName targetType startsOn endsOn financialYear version updatedAt').sort({updatedAt:-1}).lean();
  return ok(res,{items:items.map(row=>({...row,id:String(row._id)}))});
}));
router.get('/drafts/:draftId',safe(async(req,res)=>{
  const draft=await CompanyTargetPlan.findOne({_id:req.params.draftId,tenantKey:req.auth.tenantKey,status:'DRAFT'}).lean();
  if(!draft)return fail(res,'Target draft not found',404);
  return ok(res,{id:String(draft._id),version:draft.version,form:draft.config});
}));
const saveDraft=safe(async(req,res)=>{
  const saved=await saveCompanyTargetDraft({tenantKey:req.auth.tenantKey,actorId:req.auth.sub,draftId:req.params.draftId,expectedVersion:req.body.expectedVersion,body:req.body});
  return ok(res,{id:String(saved._id),version:saved.version,updatedAt:saved.updatedAt},'Target draft saved');
});
router.post('/drafts',saveDraft);router.put('/drafts/:draftId',saveDraft);
router.get('/',safe(async(req,res)=>{
  const financialYear=String(req.query.financialYear||''),year=Number(financialYear.slice(0,4));
  const items=await CompanyTargetPlan.find({tenantKey:req.auth.tenantKey,status:'PUBLISHED',...(year?{startsOn:{$lte:`${year+1}-03-31`},endsOn:{$gte:`${year}-04-01`}}:{})}).select('targetName targetType startsOn endsOn financialYear allocationMode version activeRevision').sort({startsOn:-1,createdAt:-1}).lean();
  const legacy=await Target.findOne({tenantKey:req.auth.tenantKey,financialYear,level:'COMPANY',status:'PUBLISHED',source:{$ne:'COMPANY_HIERARCHY_V2'}}).select('_id').lean();
  const legacyAvailable=Boolean(legacy&&!await CompanyTargetPlan.exists({tenantKey:req.auth.tenantKey,status:'PUBLISHED','config.importedLegacyId':String(legacy._id)}));
  return ok(res,{items:items.map(plan=>({...plan,id:String(plan._id)})),legacyAvailable});
}));
router.post('/import-legacy',safe(async(req,res)=>{const financialYear=await resolveFinancialYear({tenantKey:req.auth.tenantKey,requested:req.body.financialYear});const plan=await importLegacyCompanyTarget(req.auth.tenantKey,financialYear,req.auth.sub);return ok(res,{id:String(plan._id),version:plan.version});}));
router.post('/preview',safe(async(req,res)=>ok(res,await previewCompanyTarget(req.auth.tenantKey,req.body))));
router.post('/',safe(async(req,res)=>{
  const preview=await previewCompanyTarget(req.auth.tenantKey,req.body),config=preview.config;
  let draft;
  if(req.body.draftId){
    draft=await CompanyTargetPlan.findOne({_id:req.body.draftId,tenantKey:req.auth.tenantKey,status:'DRAFT'}).lean();
    if(!draft||req.body.expectedVersion===undefined||Number(draft.version)!==Number(req.body.expectedVersion))return fail(res,'This draft changed or was published. Reload it before publishing.',409);
  }else draft=await CompanyTargetPlan.create({tenantKey:req.auth.tenantKey,targetName:config.targetName,targetType:config.targetType,startsOn:config.startsOn,endsOn:config.endsOn,config,createdBy:req.auth.sub});
  const plan=await publishCompanyTarget(draft.toObject?draft.toObject():draft,config,preview.nodes,{actorId:req.auth.sub});
  return ok(res,{id:String(plan._id),version:plan.version},'Company target allocated through the reporting hierarchy',201);
}));
router.get('/:planId',safe(async(req,res)=>{
  const plan=await findPlan(req);if(!plan)return fail(res,'Company target not found',404);
  return ok(res,await companyTargetWorkspace(plan,req.query,isAdminAuth(req.auth)?{}:{nodeKey:`USER:${req.auth.sub}`}));
}));
router.put('/:planId/node',safe(async(req,res)=>{
  const plan=await findPlan(req);if(!plan)return fail(res,'Company target not found',404);
  const saved=await reviseCompanyTarget(plan,String(req.body.nodeKey||''),req.body,req.auth.sub);
  return ok(res,{id:String(saved._id),version:saved.version},'Branch targets redistributed and connected hierarchy totals updated');
}));
router.post('/:planId/sync-hierarchy',safe(async(req,res)=>{
  const plan=await findPlan(req);if(!plan)return fail(res,'Company target not found',404);
  if(Number(req.body.expectedVersion)!==Number(plan.version))return fail(res,'Target changed. Refresh before syncing the hierarchy.',409);
  const saved=await rebuildCompanyTargetHierarchy(plan,req.auth.sub);
  return ok(res,{id:String(saved._id),version:saved.version},'Hierarchy updated while preserving existing customer targets');
}));
router.delete('/:planId',safe(async(req,res)=>{
  const plan=await CompanyTargetPlan.findOneAndUpdate({_id:req.params.planId,tenantKey:req.auth.tenantKey,status:'PUBLISHED'},{$set:{status:'CANCELLED',updatedBy:req.auth.sub},$inc:{version:1}},{new:true}).lean();
  if(!plan)return fail(res,'Company target not found',404);
  return ok(res,{id:String(plan._id)},'Target scheme archived');
}));
export default router;
