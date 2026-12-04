import express from 'express';
import XLSX from 'xlsx';
import PDFDocument from 'pdfkit';
import companyTargets from './companyTargets.js';
import {debtorPartyFilter} from '../utils/salesCustomer.js';
import {Target,CustomerLink,Product} from '../models/index.js';
import {ok,fail} from '../utils/http.js';
import {requireAuth} from '../middleware/auth.js';
import {isAdminAuth} from '../utils/adminAccess.js';
import {canPageAction} from '../config/permissionPageMap.js';
import {resolveFinancialYear} from '../utils/financialYear.js';
import {buildTargetPlan,splitTargetPlan,editTargetMonth,targetMonthKey,splitTargetValue,targetRound} from '../services/targetPlanning.js';
import {targetWorkspace,postedTargetAchievement} from '../services/targetAchievementService.js';
import {legacyTargetReport} from '../services/legacyTargetReports.js';
import {currentTargetMonth} from '../services/targetDepartmentRules.js';
import {syncTargetRollups} from '../services/targetAllocationService.js';
const router=express.Router();router.use(requireAuth);
router.use((req,res,next)=>req.auth?.role==='MASTER'||(req.auth?.apps||[]).includes('dms')?next():fail(res,'DMS access required',403));
router.use('/plans',companyTargets);
const safe=fn=>async(req,res)=>{try{await fn(req,res);}catch(error){return fail(res,error.message,error.statusCode||400);}};
const access=(req,res,action)=>isAdminAuth(req.auth)||canPageAction(req.auth.permissions||[],'/dms/targets',action)||(fail(res,`${action} permission required for targets`,403),false);
const fyOf=req=>resolveFinancialYear({tenantKey:req.auth.tenantKey,requested:req.body?.financialYear||req.query?.financialYear});
const scoped=(req,id)=>({_id:id,tenantKey:req.auth.tenantKey,status:{$ne:'CANCELLED'},source:{$ne:'COMPANY_HIERARCHY_V2'}});
const productMap=async(tenantKey,rows)=>new Map((rows?.length?await Product.find({tenantKey,_id:{$in:rows.map(row=>row.productId)},status:'ACTIVE'}).select('name category subCategory color basicUnit packingUnit packingUnitName qtyInBag salePrice').lean():[]).map(product=>[String(product._id),product]));
const publicTarget=(target,admin)=>{
  if(admin)return target;
  const out={...target,annual:{...target.annual},achievement:{...target.achievement},weights:{...target.weights},monthly:(target.monthly||[]).map(row=>{const next={...row,achievement:{...row.achievement}};delete next.grossProfit;delete next.achievement.grossProfit;return next;})};
  delete out.annual.grossProfit;delete out.achievement.grossProfit;delete out.weights.grossProfit;delete out.weights.marginQuality;
  return out;
};
router.get('/',safe(async(req,res)=>{
  if(!access(req,res,'view'))return;
  const financialYear=await fyOf(req),workspace=await targetWorkspace({tenantKey:req.auth.tenantKey,financialYear,asOf:req.query.asOf});
  return ok(res,workspace.targets.map(target=>publicTarget(target,isAdminAuth(req.auth))));
}));
router.get('/report',safe(async(req,res)=>{
  if(!access(req,res,'view'))return;
  const mode=String(req.query.mode||'TARGET'),admin=isAdminAuth(req.auth);
  return ok(res,await legacyTargetReport({tenantKey:req.auth.tenantKey,financialYear:await fyOf(req),mode,period:String(req.query.period||'YEARLY'),periodKey:String(req.query.periodKey||''),admin,planId:req.query.planId,nodeKey:admin?undefined:`USER:${req.auth.sub}`}));
}));
router.post('/report/export',safe(async(req,res)=>{
  if(!access(req,res,'view')||!access(req,res,'download'))return;
  const mode=String(req.body.mode||'TARGET'),admin=isAdminAuth(req.auth),financialYear=await fyOf(req),format=String(req.body.format||'xlsx');
  if(!['xlsx','pdf'].includes(format))return fail(res,'Choose XLSX or PDF',400);
  const {rows}=await legacyTargetReport({tenantKey:req.auth.tenantKey,financialYear,mode,period:String(req.body.period||'YEARLY'),periodKey:String(req.body.periodKey||''),admin,planId:req.body.planId,nodeKey:admin?undefined:`USER:${req.auth.sub}`});
  const allowed={productName:'Product',qty:mode==='SALES'?'Sale qty':'Target qty',avgQty:'Avg monthly target qty',avgSaleRate:'Avg sale rate',amount:mode==='SALES'?'Sale amount':'Target amount',...(admin?{avgPurchaseRate:'Avg purchase rate',purchaseAmount:'Purchase amount',profit:'Profit',profitPercent:'Profit %',profitBand:'Profit band'}:{})};
  const columns=[...new Set(Array.isArray(req.body.columns)?req.body.columns:[])].filter(key=>Object.hasOwn(allowed,key));
  if(!columns.length||!Array.isArray(req.body.productIds))return fail(res,'Select report columns and rows',400);
  if(req.body.productIds.length>10000)return fail(res,'Export up to 10,000 products at a time',400);
  const byId=new Map(rows.map(row=>[row.productId,row])),selected=[...new Set(req.body.productIds.map(String))].map(id=>byId.get(id)).filter(Boolean),headers=columns.map(key=>allowed[key]),data=selected.map(row=>columns.map(key=>row[key]??'')),filename=`${mode.toLowerCase()}-profit-${financialYear}.${format}`;
  if(format==='xlsx'){
    const wb=XLSX.utils.book_new(),sheet=XLSX.utils.aoa_to_sheet([headers,...data]);sheet['!cols']=columns.map(key=>({wch:key==='productName'?35:18}));XLSX.utils.book_append_sheet(wb,sheet,'Product report');
    const buffer=XLSX.write(wb,{type:'buffer',bookType:'xlsx'});res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.setHeader('Content-Disposition',`attachment; filename="${filename}"`);return res.send(buffer);
  }
  const doc=new PDFDocument({size:'A4',layout:'landscape',margin:28}),left=28,width=doc.page.width-56,weights=columns.map(key=>key==='productName'?2:1),totalWeight=weights.reduce((a,b)=>a+b,0),widths=weights.map(w=>w/totalWeight*width);
  res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition',`attachment; filename="${filename}"`);doc.pipe(res);
  let y=28;const render=(values,header=false)=>{doc.font(header?'Helvetica-Bold':'Helvetica').fontSize(8);const texts=values.map(v=>typeof v==='number'?v.toFixed(2):String(v)),height=Math.max(20,...texts.map((v,i)=>doc.heightOfString(v,{width:widths[i]-8})+10));let x=left;for(let i=0;i<texts.length;i++){doc.rect(x,y,widths[i],height).strokeColor('#CBD5E1').stroke();doc.fillColor('#111827').text(texts[i],x+4,y+5,{width:widths[i]-8,height:height-8});x+=widths[i];}y+=height;};
  const pageHeader=()=>{y=28;doc.font('Helvetica-Bold').fontSize(13).text(`${mode==='SALES'?'Auto company target':'Profit wise report'} | FY ${financialYear}`,left,y);y=doc.y+10;render(headers,true);};pageHeader();
  for(const row of data){doc.font('Helvetica').fontSize(8);const h=Math.max(20,...row.map((v,i)=>doc.heightOfString(typeof v==='number'?v.toFixed(2):String(v),{width:widths[i]-8})+10));if(y+h>doc.page.height-28){doc.addPage();pageHeader();}render(row);}
  doc.end();
}));
router.post('/yearly',safe(async(req,res)=>{
  if(!isAdminAuth(req.auth)&&!['create','edit'].some(action=>canPageAction(req.auth.permissions||[],'/dms/targets',action)))return fail(res,'Create or edit permission required for targets',403);
  const tenantKey=req.auth.tenantKey,financialYear=await fyOf(req);
  const prior=await Target.findOne({tenantKey,financialYear,level:'COMPANY',entityId:tenantKey,source:{$ne:'COMPANY_HIERARCHY_V2'}}).lean();
  if(!access(req,res,prior&&prior.status!=='CANCELLED'?'edit':'create'))return;
  if(prior&&req.body.expectedVersion!==undefined&&Number(req.body.expectedVersion)!==Number(prior.version))return fail(res,'Target changed. Refresh before editing.',409);
  if(await Target.exists({tenantKey,financialYear,level:'CUSTOMER',status:'PUBLISHED',source:{$ne:'COMPANY_HIERARCHY_V2'}}))return fail(res,'Customer allocation is locked. Edit customer targets so salesperson, manager and company totals roll up together.',409);
  if(prior?.monthly?.some(row=>row.month<currentTargetMonth()))return fail(res,'Edit current or upcoming months to preserve completed allocations',409);
  const annual={...req.body.annual};
  if(!isAdminAuth(req.auth))annual.grossProfit=prior?.annual?.grossProfit||0;
  const plan=buildTargetPlan({...req.body,annual,financialYear,startMonth:currentTargetMonth()},await productMap(tenantKey,req.body.productTargets));
  const company=await Target.findOneAndUpdate({tenantKey,financialYear,level:'COMPANY',entityId:tenantKey,source:{$ne:'COMPANY_HIERARCHY_V2'}},{$set:{...plan,source:'LEGACY_DMS',status:'PUBLISHED'},$inc:{version:1}},{upsert:true,new:true,setDefaultsOnInsert:true});
  return ok(res,{company:publicTarget(company.toObject?company.toObject():company,isAdminAuth(req.auth))},'Yearly target published. Generate customer allocations to assign the target.');
}));
router.post('/distribute',safe(async(req,res)=>{
  if(!access(req,res,'create'))return;
  const tenantKey=req.auth.tenantKey,financialYear=await fyOf(req);
  const company=await Target.findOne({tenantKey,financialYear,level:'COMPANY',entityId:tenantKey,status:'PUBLISHED',source:{$ne:'COMPANY_HIERARCHY_V2'}}).lean();
  if(!company)return fail(res,'Publish the yearly company target first',409);
  if(await Target.exists({tenantKey,financialYear,level:'CUSTOMER',status:'PUBLISHED',source:{$ne:'COMPANY_HIERARCHY_V2'}}))return fail(res,'Customer targets already exist. Edit their monthly allocations instead of replacing assigned targets.',409);
  const customers=await CustomerLink.find({tenantKey,status:'ACTIVE',systemKey:{$ne:'CASH'},...debtorPartyFilter}).select('globalCustomerId localName salespersonId partyType').sort({globalCustomerId:1}).lean();
  if(!customers.length)return fail(res,'No active debtor customers are available for allocation',400);
  const source=company.monthly?.length?company:buildTargetPlan({financialYear,startMonth:currentTargetMonth(),annual:company.annual,productTargets:company.productTargets||[],targetName:company.targetName});
  const plans=splitTargetPlan(source,customers.length,financialYear);
  await Target.bulkWrite(customers.map((customer,index)=>({updateOne:{filter:{tenantKey,financialYear,level:'CUSTOMER',entityId:customer.globalCustomerId,source:{$ne:'COMPANY_HIERARCHY_V2'}},update:{$set:{...plans[index],entityName:customer.localName,source:'LEGACY_DMS',status:'PUBLISHED',allocationEdited:false},$inc:{version:1}},upsert:true}})));
  await syncTargetRollups(tenantKey,financialYear);
  return ok(res,{customersDistributed:customers.length},'Customer, salesperson and manager targets generated');
}));
router.post('/generate-monthly',safe(async(req,res)=>{
  if(!access(req,res,'edit'))return;
  const tenantKey=req.auth.tenantKey,financialYear=await fyOf(req);
  const targets=await Target.find({tenantKey,financialYear,status:'PUBLISHED',source:{$ne:'COMPANY_HIERARCHY_V2'},level:{$in:['COMPANY','CUSTOMER']}}).lean();
  const ops=targets.filter(target=>!target.monthly?.length).map(target=>{
    const plan=buildTargetPlan({financialYear,startMonth:currentTargetMonth(),targetName:target.targetName,annual:target.annual,productTargets:target.productTargets||[]});
    return {updateOne:{filter:{_id:target._id,tenantKey,version:target.version},update:{$set:{...plan,source:'LEGACY_DMS'},$inc:{version:1}}}};
  });
  if(ops.length)await Target.bulkWrite(ops);
  await syncTargetRollups(tenantKey,financialYear,{updateCompany:false});
  return ok(res,{generated:ops.length},'Monthly plans generated from the existing assigned yearly targets');
}));
router.put('/:id/month',safe(async(req,res)=>{
  if(!access(req,res,'edit'))return;
  const target=await Target.findOne(scoped(req,req.params.id)).lean();
  if(!target)return fail(res,'Target not found',404);
  if(req.body.expectedVersion!==undefined&&Number(req.body.expectedVersion)!==Number(target.version))return fail(res,'Target changed. Refresh before editing it again.',409);
  if(!['COMPANY','CUSTOMER'].includes(target.level))return fail(res,'Edit customer allocations to update hierarchy targets',409);
  if(target.level==='COMPANY'&&await Target.exists({tenantKey:target.tenantKey,financialYear:target.financialYear,level:'CUSTOMER',status:'PUBLISHED',source:{$ne:'COMPANY_HIERARCHY_V2'}}))return fail(res,'Customer allocation is locked. Edit the customer monthly target.',409);
  const base=target.monthly?.length?target:{...target,...buildTargetPlan({financialYear:target.financialYear,startMonth:currentTargetMonth(),annual:target.annual,productTargets:target.productTargets||[]})};
  const body={...req.body,annual:{...req.body.annual}};
  if(!isAdminAuth(req.auth))delete body.annual.grossProfit;
  const changes=editTargetMonth(base,body,await productMap(req.auth.tenantKey,body.productTargets));
  const saved=await Target.findOneAndUpdate({...scoped(req,target._id),version:target.version},{$set:{...changes,source:'LEGACY_DMS',allocationEdited:true},$inc:{version:1}},{new:true,runValidators:true});
  if(!saved)return fail(res,'Target changed. Refresh before editing it again.',409);
  await syncTargetRollups(req.auth.tenantKey,target.financialYear,{updateCompany:target.level==='CUSTOMER'});
  return ok(res,publicTarget(saved.toObject?saved.toObject():saved,isAdminAuth(req.auth)),'Monthly target updated and hierarchy totals recalculated');
}));
router.post('/:id/recalculate',safe(async(req,res)=>{
  if(!access(req,res,'edit'))return;
  const target=await Target.findOne(scoped(req,req.params.id)).lean();
  if(!target)return fail(res,'Target not found',404);
  if(!['COMPANY','CUSTOMER'].includes(target.level))return fail(res,'Recalculate the customer allocations instead',409);
  if(target.level==='COMPANY'&&await Target.exists({tenantKey:target.tenantKey,financialYear:target.financialYear,level:'CUSTOMER',status:'PUBLISHED',source:{$ne:'COMPANY_HIERARCHY_V2'}}))return fail(res,'Customer allocation is locked. Recalculate customer targets.',409);
  const fromMonth=targetMonthKey(req.body.fromMonth,target.financialYear);
  if(!fromMonth||fromMonth<new Date().toISOString().slice(0,7))return fail(res,'Choose the current or an upcoming month',400);
  const plan=target.monthly?.length?target:{...target,...buildTargetPlan({financialYear:target.financialYear,startMonth:currentTargetMonth(),annual:target.annual,productTargets:target.productTargets||[]})};
  const cutoff=new Date(`${fromMonth}-01T00:00:00Z`);cutoff.setUTCDate(0);
  const actual=await postedTargetAchievement({tenantKey:target.tenantKey,financialYear:target.financialYear,asOf:cutoff.toISOString().slice(0,10)});
  const accepts=row=>target.level==='COMPANY'||row._id.customer===target.entityId;
  const achieved=actual.sales.filter(accepts).reduce((sum,row)=>sum+Number(row.sales||0),0),future=plan.monthly.filter(row=>row.month>=fromMonth);
  if(!future.length)return fail(res,'No remaining months in this financial year',400);
  const remaining=Math.max(0,Number(plan.annual.sales||0)-achieved),values=splitTargetValue(remaining,future.length);
  const productAmounts=new Map(),productQty=new Map();
  for(const row of actual.products.filter(accepts)){productAmounts.set(row._id.product,(productAmounts.get(row._id.product)||0)+Number(row.amount||0));productQty.set(row._id.product,(productQty.get(row._id.product)||0)+Number(row.qty||0));}
  const productSplits=(plan.productTargets||[]).map(row=>({row,qty:splitTargetValue(Math.max(0,row.primaryQty-(productQty.get(row.productId)||0)),future.length),amount:splitTargetValue(Math.max(0,row.targetAmount-(productAmounts.get(row.productId)||0)),future.length)}));
  let index=0;
  const monthly=plan.monthly.map(row=>{
    if(row.month<fromMonth)return row;
    const i=index++,productTargets=productSplits.map(({row,qty,amount})=>({...row,primaryQty:qty[i],secondaryQty:targetRound(qty[i]/row.secondarySize),targetAmount:amount[i]}));
    return {...row,sales:productTargets.length?targetRound(productTargets.reduce((sum,product)=>sum+product.targetAmount,0)):values[i],productTargets,isEdited:true};
  });
  const saved=await Target.findOneAndUpdate({...scoped(req,target._id),version:target.version},{$set:{monthly,allocationEdited:true},$inc:{version:1}},{new:true});
  if(!saved)return fail(res,'Target changed. Refresh before recalculating.',409);
  await syncTargetRollups(req.auth.tenantKey,target.financialYear,{updateCompany:false});
  return ok(res,{achieved,remaining},'Remaining target redistributed across upcoming months');
}));
router.put('/:id',safe(async(req,res)=>{
  if(!access(req,res,'edit'))return;
  const target=await Target.findOne(scoped(req,req.params.id)).lean();
  if(!target)return fail(res,'Target not found',404);
  if(req.body.expectedVersion!==undefined&&Number(req.body.expectedVersion)!==Number(target.version))return fail(res,'Target changed. Refresh before editing it again.',409);
  if(!['COMPANY','CUSTOMER'].includes(target.level))return fail(res,'Edit customer targets to update hierarchy totals',409);
  if(target.level==='COMPANY'&&await Target.exists({tenantKey:target.tenantKey,financialYear:target.financialYear,level:'CUSTOMER',status:'PUBLISHED',source:{$ne:'COMPANY_HIERARCHY_V2'}}))return fail(res,'Edit customer allocations after targets have been distributed',409);
  const annual={...target.annual,...req.body.annual};if(!isAdminAuth(req.auth))annual.grossProfit=target.annual?.grossProfit||0;
  const changes=buildTargetPlan({financialYear:target.financialYear,startMonth:currentTargetMonth(),targetName:req.body.targetName||target.targetName,annual,productTargets:req.body.productTargets??target.productTargets??[]},await productMap(req.auth.tenantKey,req.body.productTargets??target.productTargets));
  if((target.monthly||[]).some(row=>row.month<new Date().toISOString().slice(0,7)))return fail(res,'Edit the current or upcoming monthly target to preserve completed months',409);
  const saved=await Target.findOneAndUpdate({...scoped(req,target._id),version:target.version},{$set:{...changes,source:'LEGACY_DMS',allocationEdited:true},$inc:{version:1}},{new:true,runValidators:true});
  if(!saved)return fail(res,'Target changed. Refresh before editing.',409);
  await syncTargetRollups(req.auth.tenantKey,target.financialYear,{updateCompany:target.level==='CUSTOMER'});
  return ok(res,publicTarget(saved.toObject?saved.toObject():saved,isAdminAuth(req.auth)),'Target updated');
}));
router.delete('/:id',safe(async(req,res)=>{
  if(!access(req,res,'delete'))return;
  const target=await Target.findOne(scoped(req,req.params.id)).lean();
  if(!target)return fail(res,'Target not found',404);
  if(target.level!=='COMPANY')return fail(res,'Edit customer allocations; delete only the complete yearly plan',409);
  await Target.updateMany({tenantKey:req.auth.tenantKey,financialYear:target.financialYear,source:{$ne:'COMPANY_HIERARCHY_V2'},level:{$in:['COMPANY','CUSTOMER','USER','MANAGER']}},{$set:{status:'CANCELLED'},$inc:{version:1}});
  return ok(res,{deleted:true},'Yearly target and its allocations cancelled');
}));
export default router;
