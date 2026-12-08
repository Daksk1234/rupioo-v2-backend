import { categoryNameFilter, normalizeSubcategories, publicCategory, ensureCategory } from "../services/categoryMasterService.js";
import { escapeRegex } from "../utils/bulkSpreadsheet.js";
import {calculateProtectedPrice,protectedGradeBasic,minimumBasicSalePrice,regularPriceReserves,PROTECTED_PRICING_STYLE,PRICING_CALCULATION_METHOD,reserveCoverageGaps,highestActiveGrade} from "../services/protectedPriceSetup.js";
import priceListBulkRoutes from './priceListBulk.js';
import {productPricingRevision} from '../services/priceListBulkService.js';
import {priceListMargin,priceListMarginTone} from '../services/priceListPresentation.js';
import {datedProductRates} from "../services/hsnRateHistory.js";
import {commonPricingContext,commonProductPrice,applySavedCommonPrices} from "../services/commonPricingDiscounts.js";
import {normalizeAdjustmentMaster} from "../services/invoiceAdjustmentMasters.js";
import {makeId} from "../utils/ids.js";
import {validateDiscountSlabs} from "../services/variableDiscountService.js";
import {assertPromotionEditable} from '../services/promotionalActivityService.js';
import express from "express";
import multer from "multer";
import { CompanyProfile,CompanyUnit, GenericRecord, ProductCategory, CustomerGrade, CustomerLink, PriceList, PriceListItem, PriceDiscountRule, Product, Unit, InvoiceAdjustmentMaster } from "../models/index.js";
import { requireAuth } from "../middleware/auth.js";
import { ok, fail, pageMeta } from "../utils/http.js";
import { readRows, resolveColumns, valueFor, cleanText } from "../utils/bulkSpreadsheet.js";
import { financialModels } from "../services/accountingService.js";
import { dmsStockSnapshot } from "../services/dmsAvailableStockService.js";
import { resolveFinancialYear } from "../utils/financialYear.js";
import { isAdminAuth } from "../utils/adminAccess.js";
import {
  actualProfitPct,
  costBaseOf,
  getMaxActiveGradeDiscount,
  gradeBasicFromMrp,
  historicalAverageRates,
  mrpBasicExcludingGst,
  priceFromOldDmsLogic,
  purchaseRateOf,
  profitColor,
  recalculateAllProductsForGrades,
  round2,
} from "../services/oldDmsPricingService.js";

const router = express.Router();
router.use(requireAuth);
router.use((req,res,next)=>{if(req.auth?.role==="MASTER"||(req.auth?.apps||[]).includes("dms"))return next();return fail(res,"DMS access required",403);});
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:30*1024*1024}});
const upper=v=>cleanText(v).toUpperCase();
const currentFinancialYear=()=>{const now=new Date(),y=now.getMonth()>=3?now.getFullYear():now.getFullYear()-1;return `${y}-${String((y+1)%100).padStart(2,"0")}`;};
const syncCustomerGradeDiscounts = async (tenantKey) => {
  const grades = await CustomerGrade.find({ tenantKey })
    .select("code discountPct status")
    .lean();
  await CustomerLink.updateMany({tenantKey,gradeCode:{$nin:grades.map(g=>upper(g.code))}},{$set:{gradeDiscountPct:0}});
  if (!grades.length) return;
  await CustomerLink.bulkWrite(
    grades.map((grade) => ({
      updateMany: {
        filter: { tenantKey, gradeCode: upper(grade.code) },
        update: {
          $set: {
            gradeDiscountPct:
              upper(grade.status) === "ACTIVE" ? Number(grade.discountPct || 0) : 0,
          },
        },
      },
    })),
    { ordered: false },
  );
};
const repriceIfGradeChanged=async(resource,tenantKey)=>{
  if(resource==="grades"){
    await syncCustomerGradeDiscounts(tenantKey);
    await recalculateAllProductsForGrades(tenantKey);
  }
};
const cfg={
  units:{Model:CompanyUnit,fields:["code","name","uqc","decimals","status"],required:["name"],search:["name","uqc"]},
  grades:{Model:CustomerGrade,fields:["code","name","discountPct","description","status"],required:["name"],search:["code","name","description"]},
  "price-lists":{Model:PriceList,fields:["code","name","gradeCode","defaultDiscountPct","status"],required:["code","name"],search:["code","name","gradeCode"]}
};

router.get("/master-units",async(_req,res)=>ok(res,await Unit.find({status:"ACTIVE"}).sort({name:1}).lean()));

router.post("/units/import-master",async(req,res)=>{
  const source=await Unit.find({status:"ACTIVE"}).lean();
  if(!source.length)return fail(res,"No MASTER units found",400);
  let inserted=0;
  for(const u of source){const name=cleanText(u.name), code=upper(u.code||u.uqc||name);if(!name||!code)continue;
    const existing=await CompanyUnit.findOne({tenantKey:req.auth.tenantKey,$or:[{code},{name:new RegExp(`^${escapeRegex(name)}$`,"i")}]});
    if(existing)continue;
    try{const r=await CompanyUnit.updateOne({tenantKey:req.auth.tenantKey,code},{$setOnInsert:{tenantKey:req.auth.tenantKey,code,name,uqc:u.uqc,decimals:u.decimals,status:"ACTIVE"}},{upsert:true});inserted+=r.upsertedCount||0;}catch(e){if(e.code!==11000)throw e;}
  }
  ok(res,{inserted},"MASTER units copied into company units");
});

const exactName=value=>new RegExp(`^${escapeRegex(cleanText(value))}$`,"i");
async function catalogDeleteConflict(resource,Model,filter){
  const records=await Model.find(filter).lean();
  if(resource==="units")return Boolean(await Product.exists({tenantKey:filter.tenantKey,$or:["basicUnit","packingUnit","unit"].map(k=>({[k]:{$in:records.flatMap(r=>[r.code,r.name,r.uqc]).filter(Boolean).map(exactName)}}))}));
  if(resource==="grades")return Boolean(await CustomerLink.exists({tenantKey:filter.tenantKey,gradeCode:{$in:records.map(r=>r.code)}}));
  if(resource==="price-lists")return Boolean(await PriceListItem.exists({tenantKey:filter.tenantKey,priceListCode:{$in:records.map(r=>r.code)}}));
  return false;
}
async function categoryInUse(tenantKey,name,sub){
  return Boolean(await Product.exists({tenantKey,category:exactName(name),...(sub?{subCategory:exactName(sub)}:{})}));
}
function rowStatus(v){return upper(v)==="INACTIVE"?"INACTIVE":"ACTIVE";}
// Flat category rows; a blank subcategory denotes the parent category itself.
router.post("/categories/rows",async(req,res)=>{
  try{const tenantKey=req.auth.tenantKey,name=cleanText(req.body.name),sub=cleanText(req.body.subcategory),status=rowStatus(req.body.status);
    if(!name)return fail(res,"Category name is required",400);
    const existing=await ProductCategory.findOne(categoryNameFilter(tenantKey,name));
    if(existing&&(!sub||existing.subcategories.some(x=>cleanText(x.name).toLowerCase()===sub.toLowerCase())))return fail(res,"Category/subcategory already exists",409);
    const {doc}=await ensureCategory(tenantKey,name,sub?[{name:sub,status}]:[],existing?undefined:sub?"ACTIVE":status);
    return ok(res,publicCategory(doc),"Row created",201);
  }catch(e){return fail(res,e.message,400);}
});
router.put("/categories/:id/row",async(req,res)=>{
  try{const tenantKey=req.auth.tenantKey,filter={_id:req.params.id,tenantKey},doc=await ProductCategory.findOne(filter);
    if(!doc)return fail(res,"Category not found",404);
    const name=cleanText(req.body.name),oldSub=cleanText(req.body.oldSubcategory),sub=cleanText(req.body.subcategory),status=rowStatus(req.body.status);
    if(!name|| (oldSub&&!sub))return fail(res,"Category and existing subcategory names cannot be blank",400);
    const rename=name!==doc.name;
    if(rename){if(await ProductCategory.exists({...categoryNameFilter(tenantKey,name),_id:{$ne:doc._id}}))return fail(res,"Category already exists",409);if(await categoryInUse(tenantKey,doc.name))return fail(res,"Category is used by products; rename it only after reassigning those products",409);}
    const subs=normalizeSubcategories(doc.subcategories);
    if(oldSub){const i=subs.findIndex(x=>x.name===oldSub);if(i<0)return fail(res,"Subcategory not found",404);
      if(subs.some((x,j)=>j!==i&&x.name.toLowerCase()===sub.toLowerCase()))return fail(res,"Subcategory already exists",409);
      if(sub!==oldSub&&await categoryInUse(tenantKey,doc.name,oldSub))return fail(res,"Subcategory is used by products",409);
      subs[i]={name:sub,status};
    }else if(sub){if(subs.some(x=>x.name.toLowerCase()===sub.toLowerCase()))return fail(res,"Subcategory already exists",409);subs.push({name:sub,status});}
    const saved=await ProductCategory.findOneAndUpdate({...filter,updatedAt:doc.updatedAt},{$set:{name,nameKey:name.toLowerCase(),subcategories:subs,...(!oldSub&&!sub?{status}:{})}},{new:true,runValidators:true});
    if(!saved)return fail(res,"Category changed. Reload and try again",409);
    return ok(res,publicCategory(saved),"Row updated");
  }catch(e){return fail(res,e.message,400);}
});
router.delete("/categories/:id/row",async(req,res)=>{
  const tenantKey=req.auth.tenantKey,filter={_id:req.params.id,tenantKey},doc=await ProductCategory.findOne(filter).lean();
  if(!doc)return fail(res,"Category not found",404);
  const sub=cleanText(req.query.subcategory);
  if(!sub)return fail(res,"Subcategory name required",400);
  if(!(doc.subcategories||[]).some(x=>x.name===sub))return fail(res,"Subcategory not found",404);
  if(await categoryInUse(tenantKey,doc.name,sub))return fail(res,"Subcategory is used by products",409);
  const result=await ProductCategory.updateOne(filter,{$pull:{subcategories:{name:sub}}});
  return ok(res,{deleted:result.modifiedCount},"Subcategory permanently deleted");
});

for(const [resource,c] of Object.entries(cfg)){
  router.get(`/${resource}`,async(req,res)=>{
    const page=Math.max(1,Number(req.query.page||1)),limit=Math.min(200,Math.max(10,Number(req.query.limit||50))),q=cleanText(req.query.q);
    const f={tenantKey:req.auth.tenantKey};if(req.query.status)f.status=upper(req.query.status);
    if(q)f.$or=c.search.map(k=>({[k]:new RegExp(q,"i")}));
    const[items,total]=await Promise.all([c.Model.find(f).sort({createdAt:-1}).skip((page-1)*limit).limit(limit).lean(),c.Model.countDocuments(f)]);
    ok(res,{items,meta:pageMeta(page,limit,total)});
  });
  router.post(`/${resource}`,async(req,res)=>{
    const body={tenantKey:req.auth.tenantKey};for(const k of c.fields)if(req.body[k]!==undefined)body[k]=req.body[k];
    if(resource==="units"){body.name=cleanText(body.name);if(!body.name)return fail(res,"Unit name is required",400);const duplicate=await CompanyUnit.exists({tenantKey:req.auth.tenantKey,name:new RegExp(`^${escapeRegex(body.name)}$`,"i")});if(duplicate)return fail(res,"Unit already exists",409);body.code=upper(body.uqc||body.name);if(await CompanyUnit.exists({tenantKey:req.auth.tenantKey,code:body.code}))body.code=makeId("UNIT");}
    if(resource==="grades"&&!body.code)body.code=makeId("GRADE");
    if(body.code)body.code=upper(body.code);if(body.gradeCode)body.gradeCode=upper(body.gradeCode);if(body.status)body.status=upper(body.status);
    if(body.discountPct!==undefined)body.discountPct=Number(body.discountPct||0);if(body.defaultDiscountPct!==undefined)body.defaultDiscountPct=Number(body.defaultDiscountPct||0);if(body.decimals!==undefined)body.decimals=Number(body.decimals||0);
    if(resource==="grades"&&(!Number.isFinite(Number(body.discountPct||0))||Number(body.discountPct||0)<0||Number(body.discountPct||0)>=100))return fail(res,"Discount must be between 0 and 99.99%",400);
    for(const k of c.required)if(!cleanText(body[k]))return fail(res,`${k} is required`,400);
    try{const doc=await c.Model.create(body);await repriceIfGradeChanged(resource,req.auth.tenantKey);ok(res,doc,`${resource} created`,201)}catch(e){if(e?.code===11000)return fail(res,"Duplicate code",409);return fail(res,e.message,400)}
  });
  router.put(`/${resource}/:id`,async(req,res)=>{
    const changes={};for(const k of c.fields)if(req.body[k]!==undefined)changes[k]=req.body[k];if(resource==="units"){delete changes.code;if(changes.name!==undefined){changes.name=cleanText(changes.name);if(!changes.name)return fail(res,"Unit name is required",400);if(await CompanyUnit.exists({tenantKey:req.auth.tenantKey,_id:{$ne:req.params.id},name:new RegExp(`^${escapeRegex(changes.name)}$`,"i")}))return fail(res,"Unit already exists",409);}}if(changes.code)changes.code=upper(changes.code);if(changes.gradeCode)changes.gradeCode=upper(changes.gradeCode);if(changes.status)changes.status=upper(changes.status);
    const doc=await c.Model.findOneAndUpdate({_id:req.params.id,tenantKey:req.auth.tenantKey},changes,{new:true,runValidators:true});if(!doc)return fail(res,"Record not found",404);await repriceIfGradeChanged(resource,req.auth.tenantKey);ok(res,doc,"Updated");
  });
  router.delete(`/${resource}/:id`,async(req,res)=>{const filter={_id:req.params.id,tenantKey:req.auth.tenantKey};if(await catalogDeleteConflict(resource,c.Model,filter))return fail(res,"Record is in use and cannot be deleted",409);const doc=await c.Model.findOneAndDelete(filter);if(!doc)return fail(res,"Record not found",404);await repriceIfGradeChanged(resource,req.auth.tenantKey);ok(res,{deleted:1},"Deleted");});
  router.post(`/${resource}/bulk-upload`,upload.single("file"),async(req,res)=>{
    if(!req.file?.buffer)return fail(res,"Excel/CSV file is required",400);let rows;try{rows=readRows(req.file.buffer)}catch{return fail(res,"Unable to read file",400)}if(!rows.length)return fail(res,"No rows found",400);
    const fields=c.fields.filter(k=>resource!=="units"||k!=="code").map(k=>({key:k,label:resource==="grades"?({name:"Grade Name",discountPct:"Grade Discount %",code:"Grade Code"}[k]||k):k,aliases:resource==="units"&&k==="name"?["Unit Name","Unit"]:resource==="grades"?({name:["Name"],discountPct:["Discount","Discount %","discountPct"]}[k]||[]):[],required:c.required.includes(k),type:["discountPct","defaultDiscountPct","decimals"].includes(k)?"number":undefined}));
    const cols=resolveColumns(rows[0],fields);const missing=fields.filter(f=>f.required&&!cols[f.key]).map(f=>f.key);if(missing.length)return fail(res,`Missing column(s): ${missing.join(", ")}`,400);
    const gradeByName=resource==="grades"?new Map((await CustomerGrade.find({tenantKey:req.auth.tenantKey}).select("code name").lean()).map(g=>[g.name.trim().toLowerCase(),g.code])):new Map();
    const unitByName=resource==="units"?new Map((await CompanyUnit.find({tenantKey:req.auth.tenantKey}).lean()).map(u=>[cleanText(u.name).toLowerCase(),u.code])):new Map();
    const errors=[],ops=[];rows.forEach((raw,i)=>{const row={tenantKey:req.auth.tenantKey};for(const f of fields){const v=valueFor(raw,cols[f.key],f.type);if(v!==undefined&&v!=="")row[f.key]=v;}if(resource==="grades"){if(cols.discountPct)row.discountPct=Number(String(valueFor(raw,cols.discountPct)||0).replace(/,/g,""));const name=cleanText(row.name).toLowerCase();row.code=gradeByName.get(name)||makeId("GRADE");gradeByName.set(name,row.code);if(!Number.isFinite(Number(row.discountPct||0))||Number(row.discountPct||0)<0||Number(row.discountPct||0)>=100){errors.push({row:i+2,error:"Discount must be between 0 and 99.99%"});return;}}if(resource==="units"){const name=cleanText(row.name).toLowerCase();row.code=unitByName.get(name)||upper(row.uqc||row.name);if(!unitByName.has(name)&&[...unitByName.values()].includes(row.code))row.code=makeId("UNIT");unitByName.set(name,row.code);}if(row.code)row.code=upper(row.code);if(row.gradeCode)row.gradeCode=upper(row.gradeCode);row.status=upper(row.status||"ACTIVE");if(c.required.some(k=>!cleanText(row[k]))){if(errors.length<100)errors.push({row:i+2,error:"Required value missing"});return;}ops.push({updateOne:{filter:{tenantKey:req.auth.tenantKey,code:row.code},update:{$set:row},upsert:true}})});
    if(!ops.length)return fail(res,"No valid rows",400,{errors});const r=await c.Model.bulkWrite(ops,{ordered:false});await repriceIfGradeChanged(resource,req.auth.tenantKey);ok(res,{received:rows.length,valid:ops.length,inserted:r.upsertedCount||0,updated:r.modifiedCount||0,invalid:rows.length-ops.length,errors},"Bulk upload completed");
  });
  router.post(`/${resource}/bulk-edit`,async(req,res)=>{if(resource==="units")return fail(res,"Bulk edit is disabled",405);const ids=(req.body.selection?.ids||[]).filter(Boolean),changes=req.body.changes||{};if(!ids.length)return fail(res,"Select records",400);const safe={};for(const k of c.fields)if(changes[k]!==undefined&&changes[k]!=="")safe[k]=changes[k];if(!Object.keys(safe).length)return fail(res,"Enter values to change",400);const r=await c.Model.updateMany({_id:{$in:ids},tenantKey:req.auth.tenantKey},{$set:safe},{runValidators:true});await repriceIfGradeChanged(resource,req.auth.tenantKey);ok(res,{updated:r.modifiedCount},`${r.modifiedCount} updated`)});
  router.post(`/${resource}/bulk-delete`,async(req,res)=>{const ids=(req.body.selection?.ids||[]).filter(Boolean);if(!ids.length)return fail(res,"Select records",400);const filter={_id:{$in:ids},tenantKey:req.auth.tenantKey};if(await catalogDeleteConflict(resource,c.Model,filter))return fail(res,"Selected records are in use and cannot be deleted",409);const r=await c.Model.deleteMany(filter);await repriceIfGradeChanged(resource,req.auth.tenantKey);ok(res,{deleted:r.deletedCount},`${r.deletedCount} deleted`)});
}

router.get("/categories",async(req,res)=>{const page=Math.max(1,Number(req.query.page||1)),limit=Math.min(200,Math.max(10,Number(req.query.limit||50))),q=cleanText(req.query.q);const f={tenantKey:req.auth.tenantKey};if(q)f.$or=[{name:new RegExp(escapeRegex(q),"i")},{"subcategories.name":new RegExp(escapeRegex(q),"i")}];const[items,total]=await Promise.all([ProductCategory.find(f).sort({name:1}).skip((page-1)*limit).limit(limit).lean(),ProductCategory.countDocuments(f)]);ok(res,{items:items.map(publicCategory),meta:pageMeta(page,limit,total)})});
router.post("/categories",async(req,res)=>{try{const name=cleanText(req.body.name);if(!name)return fail(res,"Category name is required",400);if(await ProductCategory.exists(categoryNameFilter(req.auth.tenantKey,name)))return fail(res,"Category already exists",409);const {doc}=await ensureCategory(req.auth.tenantKey,name,req.body.subcategories,upper(req.body.status||"ACTIVE"));ok(res,publicCategory(doc),"Category created",201)}catch(e){return fail(res,e.message,400)}});
router.put("/categories/:id",async(req,res)=>{const name=cleanText(req.body.name);if(!name)return fail(res,"Category name is required",400);if(await ProductCategory.exists({...categoryNameFilter(req.auth.tenantKey,name),_id:{$ne:req.params.id}}))return fail(res,"Category already exists",409);const doc=await ProductCategory.findOneAndUpdate({_id:req.params.id,tenantKey:req.auth.tenantKey},{ $set:{name,nameKey:name.toLowerCase(),subcategories:normalizeSubcategories(req.body.subcategories),status:upper(req.body.status||"ACTIVE")}},{new:true,runValidators:true});if(!doc)return fail(res,"Category not found",404);ok(res,publicCategory(doc),"Category updated")});
router.delete("/categories/:id",async(req,res)=>{const filter={_id:req.params.id,tenantKey:req.auth.tenantKey};const doc=await ProductCategory.findOne(filter).lean();if(!doc)return fail(res,"Category not found",404);if(await categoryInUse(req.auth.tenantKey,doc.name))return fail(res,"Category is used by products",409);await ProductCategory.deleteOne(filter);ok(res,{deleted:1},"Category permanently deleted")});
router.post("/categories/bulk-upload",upload.single("file"),async(req,res)=>{if(!req.file?.buffer)return fail(res,"Excel/CSV file is required",400);let rows;try{rows=readRows(req.file.buffer)}catch{return fail(res,"Unable to read file",400)}if(!rows.length)return fail(res,"No rows found",400);const fields=[{key:"name",label:"Category",aliases:["category name" ]},{key:"subcategories",label:"Sub Categories",aliases:["subcategory","sub category","sub cat","subcategory name","sub category name"]},{key:"status",label:"Status"}],cols=resolveColumns(rows[0],fields);let inserted=0,updated=0;const errors=[];for(let i=0;i<rows.length;i++){const raw=rows[i];try{const name=valueFor(raw,cols.name),status=rowStatus(valueFor(raw,cols.status)),subs=normalizeSubcategories(valueFor(raw,cols.subcategories)).map(x=>({...x,status}));const result=await ensureCategory(req.auth.tenantKey,name,subs,subs.length?undefined:status);for(const sub of subs)await ProductCategory.updateOne({_id:result.doc._id,tenantKey:req.auth.tenantKey,"subcategories.name":exactName(sub.name)},{$set:{"subcategories.$.status":sub.status}});if(result.inserted)inserted++;else updated++;}catch(e){errors.push({row:i+2,error:e.message});}}ok(res,{received:rows.length,valid:inserted+updated,inserted,updated,invalid:errors.length,errors},"Category bulk upload completed")});
router.post("/categories/bulk-delete",async(req,res)=>{const ids=(req.body.selection?.ids||[]).filter(Boolean);if(!ids.length)return fail(res,"Select categories",400);const filter={_id:{$in:ids},tenantKey:req.auth.tenantKey};for(const row of await ProductCategory.find(filter).lean()){if(await categoryInUse(req.auth.tenantKey,row.name))return fail(res,`${row.name} is used by products`,409);}const r=await ProductCategory.deleteMany(filter);ok(res,{deleted:r.deletedCount},`${r.deletedCount} categories permanently deleted`)});


async function validatePromotionProducts(tenantKey,config){
  if(config.target?.source!=="DMS_FINAL")return;
  const ids=[...new Set((config.promotion?.productWise||[]).flatMap(r=>[r.productId,r.freeProduct]).filter(Boolean))];
  if(ids.length&&await Product.countDocuments({tenantKey,_id:{$in:ids},status:"ACTIVE"})!==ids.length)throw new Error("Promotion products must belong to this company and be active");
}

router.get("/invoice-adjustments",async(req,res)=>{
  const items=await InvoiceAdjustmentMaster.find({tenantKey:req.auth.tenantKey}).sort({type:1,title:1}).lean();return ok(res,{items});
});
router.post("/invoice-adjustments",async(req,res)=>{
  if(!isAdminAuth(req.auth))return fail(res,"Superadmin access required",403);
  try{const doc=await InvoiceAdjustmentMaster.create({...normalizeAdjustmentMaster(req.body),tenantKey:req.auth.tenantKey});return ok(res,doc,"Adjustment created",201);}catch(e){return fail(res,e.message,400);}
});
router.put("/invoice-adjustments/:id",async(req,res)=>{
  if(!isAdminAuth(req.auth))return fail(res,"Superadmin access required",403);
  try{const doc=await InvoiceAdjustmentMaster.findOneAndUpdate({_id:req.params.id,tenantKey:req.auth.tenantKey},{$set:normalizeAdjustmentMaster(req.body)},{new:true,runValidators:true});if(!doc)return fail(res,"Adjustment not found",404);return ok(res,doc);}catch(e){return fail(res,e.message,400);}
});
router.delete("/invoice-adjustments/:id",async(req,res)=>{
  if(!isAdminAuth(req.auth))return fail(res,"Superadmin access required",403);
  const doc=await InvoiceAdjustmentMaster.findOneAndDelete({_id:req.params.id,tenantKey:req.auth.tenantKey});if(!doc)return fail(res,"Adjustment not found",404);return ok(res,doc);
});
router.delete("/price-discount-rules/:id",async(req,res)=>{
  if(!isAdminAuth(req.auth))return fail(res,"Superadmin access required",403);
  const filter={_id:req.params.id,tenantKey:req.auth.tenantKey};const doc=await PriceDiscountRule.findOne(filter);if(!doc)return fail(res,"Discount not found",404);if(await GenericRecord.exists({tenantKey:req.auth.tenantKey,app:"dms",resource:"invoice-promotion-rewards","data.ruleCode":doc.code}))return fail(res,"Discount has reward history and cannot be deleted",409);await doc.deleteOne();return ok(res,{deleted:true});
});

/* Tenant-owned discounts are listed on both Grade Discounts and Price List. */
router.get("/price-discount-rules", async (req,res) => {
  const items = await PriceDiscountRule.find({tenantKey:req.auth.tenantKey}).sort({mode:1,defaultPct:1,code:1}).lean();
  return ok(res,{items});
});
router.post("/price-discount-rules", async (req,res) => {
  if (!["MASTER","SUPERADMIN"].includes(upper(req.auth.role))) return fail(res,"Superadmin access required",403);
  const code=upper(req.body?.code || makeId("DISC")).replace(/[^A-Z0-9_-]/g,"").slice(0,32);
  const name=cleanText(req.body?.name).slice(0,90);
  const mode=upper(req.body?.mode||"VARIABLE");
  const defaultPct=Number(req.body?.defaultPct ?? 0);
  if (!code || !name || !["FIXED","VARIABLE"].includes(mode) || !Number.isFinite(defaultPct) || defaultPct<0 || defaultPct>=100) return fail(res,"Valid code, name, FIXED/VARIABLE and discount 0–99.99% are required",400);
  let config;try{config=validateDiscountSlabs(req.body);await validatePromotionProducts(req.auth.tenantKey,config);}catch(e){return fail(res,e.message,400);}
  try { const result=await PriceDiscountRule.create({tenantKey:req.auth.tenantKey,code,name,mode,defaultPct,...config}); return ok(res,result,"Discount created",201); }
  catch(e){return fail(res,e?.code===11000?"Discount code already exists":e.message,400);}
});
router.put("/price-discount-rules/:id",async(req,res)=>{
  if (!["MASTER","SUPERADMIN"].includes(upper(req.auth.role))) return fail(res,"Superadmin access required",403);
  const prior=await PriceDiscountRule.findOne({_id:req.params.id,tenantKey:req.auth.tenantKey}).lean();
  if(!prior)return fail(res,"Discount not found",404);
  const changes={};
  try{Object.assign(changes,validateDiscountSlabs({...prior,...req.body}));await validatePromotionProducts(req.auth.tenantKey,changes);if(prior.target?.source==='DMS_FINAL')await assertPromotionEditable(req.auth.tenantKey,prior,changes.promotion);}catch(e){return fail(res,e.message,e.statusCode||400);}
  if(req.body.name!==undefined)changes.name=cleanText(req.body.name).slice(0,90);
  if(req.body.defaultPct!==undefined){const pct=Number(req.body.defaultPct);if(!Number.isFinite(pct)||pct<0||pct>=100)return fail(res,"Discount must be below 100%",400);changes.defaultPct=pct;}
  if(req.body.mode!==undefined){const mode=upper(req.body.mode);if(!["FIXED","VARIABLE"].includes(mode))return fail(res,"Invalid discount mode",400);changes.mode=mode;}
  if(req.body.status!==undefined){if(!["ACTIVE","INACTIVE"].includes(upper(req.body.status)))return fail(res,"Invalid status",400);changes.status=upper(req.body.status);}
  const result=await PriceDiscountRule.findOneAndUpdate({_id:req.params.id,tenantKey:req.auth.tenantKey},{$set:changes},{new:true,runValidators:true});
  if(!result)return fail(res,"Discount not found",404);
  return ok(res,result,"Discount updated");
});

/* -------------------------------------------------------------------------- */
/* OLD-DMS PRICE LIST LOGIC                                                    */
/* Product master itself is the price list. Highest active customer grade      */
/* discount builds the MRP; a customer's own grade reverses that loading.      */
/* -------------------------------------------------------------------------- */
router.use('/old-dms-price-list',priceListBulkRoutes);
router.get("/sales-stock", async (req, res) => {
  try {
    const tenantKey = req.auth.tenantKey;
    const financialYear = await resolveFinancialYear({ tenantKey, requested: req.query.financialYear });
    const snapshot = await dmsStockSnapshot({ tenantKey, financialYear });
    // Only quantities required for sales entry; no costing or accounting data.
    res.set("Cache-Control", "no-store");
    return ok(res, { financialYear, rows: snapshot.rows.map(({productId, closingQty}) => ({productId, closingQty})) });
  } catch (error) { return fail(res, error.message, error.statusCode || error.status || 500); }
});
router.get("/sales-stock/diagnostic", async (req, res) => {
  if (!isAdminAuth(req.auth)) return fail(res, "Admin access required", 403);
  try {
    const tenantKey = req.auth.tenantKey;
    const financialYear = await resolveFinancialYear({ tenantKey, requested: req.query.financialYear });
    const productIds = req.query.productId ? [String(req.query.productId)] : undefined;
    res.set("Cache-Control", "no-store");
    return ok(res, await dmsStockSnapshot({ tenantKey, financialYear, productIds }));
  } catch (error) { return fail(res, error.message, error.statusCode || error.status || 500); }
});
router.get("/old-dms-price-list/products", async (req, res) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const limit = Math.min(200, Math.max(10, Number(req.query.limit || 50)));
  const q = cleanText(req.query.q);
  const financialYear = cleanText(req.query.financialYear) || currentFinancialYear();
  const filter = { tenantKey: req.auth.tenantKey, status: "ACTIVE" };
  if (q) filter.$or = [
    { sku: new RegExp(q, "i") },
    { name: new RegExp(q, "i") },
    { category: new RegExp(q, "i") },
    { subCategory: new RegExp(q, "i") },
    { hsnCode: new RegExp(q, "i") },
  ];

  const [maxDiscount, products, total, activeGrades, discountRules] = await Promise.all([
    getMaxActiveGradeDiscount(req.auth.tenantKey),
    Product.find(filter).sort({ name: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    Product.countDocuments(filter),
    CustomerGrade.find({ tenantKey: req.auth.tenantKey, status: "ACTIVE" })
      .sort({ discountPct: 1, code: 1 })
      .select("code name discountPct")
      .lean(),
    PriceDiscountRule.find({tenantKey:req.auth.tenantKey,status:"ACTIVE"}).sort({mode:1,defaultPct:1,code:1}).lean(),
  ]);

  const packingCodes = Array.from(new Set(products.map((product) => upper(product.packingUnit)).filter(Boolean)));
  const companyUnits = packingCodes.length
    ? await CompanyUnit.find({ tenantKey: req.auth.tenantKey, code: { $in: packingCodes } }).select("code name").lean()
    : [];
  const packingUnitNames = new Map(companyUnits.map((unit) => [upper(unit.code), cleanText(unit.name) || unit.code]));
  const missingPackingCodes = packingCodes.filter((code) => !packingUnitNames.has(code));
  if (missingPackingCodes.length) {
    const masterUnits = await Unit.find({ code: { $in: missingPackingCodes } }).select("code name").lean();
    for (const unit of masterUnits) packingUnitNames.set(upper(unit.code), cleanText(unit.name) || unit.code);
  }

  let history = { sales: new Map(), purchases: new Map() };
  try {
    history = await historicalAverageRates({
      tenantKey: req.auth.tenantKey,
      financialYear,
      productIds: products.map((product) => String(product._id)),
    });
  } catch (error) {
    console.error("price list average-rate lookup failed:", error?.message || error);
  }

  const effectiveProducts=await datedProductRates(products);
  const commonDiscounts=await commonPricingContext(req.auth.tenantKey,{grades:activeGrades,rules:discountRules});
  const items = effectiveProducts.map((product) => {
    const id = String(product._id);
    const saleHistory = history.sales.get(id);
    const purchaseHistory = history.purchases.get(id);

    // MARKET SALE PRICE:
    // Simple arithmetic mean of this product's effective selling rate across
    // posted Sales Invoice lines in the selected financial year.
    const marketSalePrice = Number(saleHistory?.averageRate || 0);

    // Keep the existing Average Purchase value exactly as before. It remains a
    // separate Price List column and is not used as Market Sale Price.
    const averagePurchaseRate = Number(purchaseHistory?.averageRate || 0);
    const fallbackPurchase = purchaseRateOf(product);
    const purchaseRate = averagePurchaseRate > 0 ? averagePurchaseRate : fallbackPurchase;

    // Only the product's landed price represents an actual purchase cost.
    // Missing cost is estimated by the pricing calculator from its Basic.
    const landedPrice = Number(product.landedCost || 0);

    // PROFIT %:
    // ((Market Sale Price - Landed Price) / Landed Price) * 100
    // Minimum allowed automatic profit = 3%.
    // Keep the exact percentage for pricing and truncate only the displayed
    // percentage to 2 decimals so 1400 vs 1200 displays as 16.66%.
    const rawMarketProfitPct = landedPrice > 0 && marketSalePrice > 0
      ? ((marketSalePrice - landedPrice) / landedPrice) * 100
      : 3;
    const exactProfitPercentage = Math.max(3, rawMarketProfitPct);
    const profitPercentage = Math.floor((exactProfitPercentage + Number.EPSILON) * 100) / 100;

    // MINIMUM SALE PRICE:
    // Landed Price + the automatically calculated profit percentage.
    // Use the exact (unrounded) percentage internally so the example
    // Market=1400 and Landed=1200 produces exactly 1400.00.
    const minimumSalePrice = landedPrice > 0
      ? round2(landedPrice * (1 + exactProfitPercentage / 100))
      : 0;

    const actualProfit = landedPrice > 0 && minimumSalePrice > 0
      ? actualProfitPct({ cost: landedPrice, saleRate: minimumSalePrice })
      : 0;

    // Existing MRP / grade logic remains unchanged; Minimum Sale Price now
    // becomes its sale-rate input.
    const priced = priceFromOldDmsLogic(
      { ...product, salePrice: minimumSalePrice, profitPercentage: exactProfitPercentage },
      maxDiscount,
      {
        costOverride: landedPrice,
        saleRateOverride: minimumSalePrice,
        profitOverride: exactProfitPercentage,
      },
    );

    const commonProduct=commonProductPrice(product,commonDiscounts,{landedCost:landedPrice,defaultSalePrice:minimumSalePrice});
    const settings=commonProduct.priceListSettings,manualPrice=commonProduct.commonPrice;
    return {
      ...product,
      pricingRevision:productPricingRevision(product,commonDiscounts),
      priceListSettings:settings,
      commonPricingError:commonProduct.commonPricingError,
      ...(manualPrice ? {
        mrp:manualPrice.mrp, mrpBasicExGst:manualPrice.mrpExGst,
        calculatedSalePrice:manualPrice.salePrice, saleIncludingGst:manualPrice.saleIncludingGst,
        discountSteps:manualPrice.discountSteps,
      } : {}),
      packingUnitName: product.packingUnit ? packingUnitNames.get(upper(product.packingUnit)) || product.packingUnit : "",

      // Existing fields retained for backward compatibility.
      purchaseRate,
      priceCostBase: manualPrice?.landedCost??landedPrice,
      averagePurchaseRate: round2(purchaseRate),
      averageSaleRate: round2(marketSalePrice),
      saleRateIncludingProfit: round2(minimumSalePrice),

      // New names used by the Price List page.
      landedPrice: round2(manualPrice?.landedCost??landedPrice),
      productLandedPrice: landedPrice,
      landedCostSource: manualPrice?.landedCostSource??"PRODUCT",
      marketSalePrice: round2(marketSalePrice),
      minimumSalePrice: settings?.minimumSalePrice ?? round2(minimumSalePrice),

      purchaseObservations: Number(purchaseHistory?.observations || 0),
      saleObservations: Number(saleHistory?.observations || 0),
      profitPercentage: manualPrice?.profitPct??round2(profitPercentage),
      actualProfitPercentage: manualPrice?.profitPct??round2(actualProfit),

      // Keep salePrice aligned with the new Minimum Sale Price for consumers of
      // this Price List endpoint. MRP remains the authoritative grade-price base.
      salePrice: manualPrice?.salePrice??round2(minimumSalePrice),

      maxGradeDiscountPct: priced.maxGradeDiscountPct,
      gradeLoading: manualPrice?round2(manualPrice.gradeLoadingExact):priced.gradeLoading,
      regularDiscountLoading: manualPrice?round2(manualPrice.regularDiscountLoadingExact):0,
      gstRate: priced.gstRate,
      mrp: manualPrice?.mrp ?? 0,
      mrpBasicExGst: manualPrice?.mrpExGst ?? 0,
      gradePrices: activeGrades.map((grade) => ({
        code: grade.code,
        name: grade.name,
        discountPct: Number(grade.discountPct || 0),
        basicRate: manualPrice?protectedGradeBasic(manualPrice,grade.discountPct):0,
        saleIncludingGst: manualPrice?round2(protectedGradeBasic(manualPrice,grade.discountPct)*(1+product.gstRate/100)):0,
      })),
      lossStatus: minimumSalePrice > 0 && landedPrice > 0 && minimumSalePrice < landedPrice,
      belowMinimum: (manualPrice?.profitPct??profitPercentage) < 3,
      profitColorCode: priceListMarginTone(priceListMargin(manualPrice)).toUpperCase(),
      pricingSource: marketSalePrice > 0 ? "SALES_INVOICE_AVERAGE" : "PRODUCT_MASTER",
    };
  });

  const admin = isAdminAuth(req.auth);
  const safeItems = admin
    ? items
    : items.map(({ actualProfitPercentage, profitColorCode, lossStatus, belowMinimum, ...item }) => item);
  return ok(res, {
    items: safeItems,
    commonDiscounts,
    maxDiscount,
    discountRules: discountRules.map(({code,name,mode,defaultPct,status,basis,slabMetric,slabs,target,gradeCodes,startsOn,endsOn})=>({code,name,mode,defaultPct,status,basis,slabMetric,slabs,target,gradeCodes,startsOn,endsOn})),
    grades: activeGrades.map((grade) => ({
      code: grade.code,
      name: grade.name,
      discountPct: Number(grade.discountPct || 0),
    })),
    financialYear,
    meta: pageMeta(page, limit, total),
    ...(admin ? {
      formula: "Profit % = max(3%, ((Market Sale Price - Landed Price) ÷ Landed Price) × 100). Minimum Sale Price = Landed Price × (1 + Profit %). MRP is reverse-loaded for the highest active grade and customer grade pricing continues from MRP.",
      averageMethod: "Market Sale Price is the simple arithmetic mean of posted Sales Invoice line effective rates for the selected FY. Average Purchase remains the simple arithmetic mean of posted Purchase Invoice line effective rates.",
    } : {}),
  });
});

router.get("/old-dms-price-list/common-discounts",async(req,res)=>{
  try{return ok(res,await commonPricingContext(req.auth.tenantKey));}
  catch(error){return fail(res,error.message,400);}
});

router.put("/old-dms-price-list/common-discounts",async(req,res)=>{
  if(!isAdminAuth(req.auth))return fail(res,"Superadmin access required to edit common discounts",403);
  if(!req.body.reserves||typeof req.body.reserves!=="object"||Array.isArray(req.body.reserves))return fail(res,"Enter the common discount settings",400);
  try{
    const tenantKey=req.auth.tenantKey;
    const [grades,rules,company,products]=await Promise.all([
      CustomerGrade.find({tenantKey,status:"ACTIVE"}).lean(),PriceDiscountRule.find({tenantKey,status:"ACTIVE"}).lean(),
      CompanyProfile.findOne({tenantKey}).select("commonPricingDiscounts").lean(),Product.find({tenantKey,status:"ACTIVE"}).lean(),
    ]);
    if(!company)return fail(res,"Company profile not found",404);
    const version=Number(company.commonPricingDiscounts?.version)||0;
    if(Number(req.body.expectedVersion)!==version)return fail(res,"Common discounts changed. Refresh before saving.",409);
    const highest=highestActiveGrade(grades);
    // Validate percentages, slab overlaps and coverage before changing any data.
    const regular=regularPriceReserves(req.body.reserves);
    const gaps=reserveCoverageGaps(regular,rules,[]);
    if(gaps.length)return fail(res,gaps.join(". "),400);
    const financialYear=cleanText(req.body.financialYear)||currentFinancialYear();
    const history=products.length?await historicalAverageRates({tenantKey,financialYear,productIds:products.map(p=>String(p._id))}):{sales:new Map(),purchases:new Map()};
    const effective=await datedProductRates(products);
    const context={configured:true,version:version+1,reserves:regular,quantitySlabMetric:"AMOUNT",gradeDiscount:{code:highest?.code||"",percent:Number(highest?.discountPct)||0},highestGradeCode:highest?.code||"",updatedAt:new Date()};
    const calculated=effective.map(product=>{
      const id=String(product._id),landed=Number(product.landedCost||0);
      const minimum=minimumBasicSalePrice(landed,product.minimumProfitPct||3);
      return commonProductPrice(product,context,{landedCost:landed,defaultSalePrice:Math.max(minimum,Number(history.sales.get(id)?.averageRate)||0),anchorBasic:true});
    });
    const filter={tenantKey,...(version?{"commonPricingDiscounts.version":version}:{$or:[{"commonPricingDiscounts.version":0},{"commonPricingDiscounts.version":{$exists:false}}]})};
    const saved=await CompanyProfile.findOneAndUpdate(filter,{$set:{commonPricingDiscounts:{version:context.version,reserves:context.reserves,quantitySlabMetric:"AMOUNT",updatedBy:String(req.auth.sub||""),updatedAt:context.updatedAt}}},{new:true,runValidators:true});
    if(!saved)return fail(res,"Common discounts changed. Refresh before saving.",409);
    let cacheWarning="";
    if(calculated.length)try{await Product.bulkWrite(calculated.map(product=>({updateOne:{filter:{_id:product._id,tenantKey},update:{$set:{mrp:product.mrp,priceListSettings:product.priceListSettings,...(product.commonPrice?{salePrice:product.commonPrice.salePrice,profitPercentage:product.commonPrice.profitPct}:{} )}}}})),{ordered:false});}
    catch(error){cacheWarning="Common discounts saved. Some stored prices will refresh on their next read.";}
    const needsPricing=calculated.filter(product=>product.commonPricingError).map(product=>({id:String(product._id),name:product.name,reason:product.commonPricingError}));
    return ok(res,{...context,updated:calculated.length-needsPricing.length,needsPricing,cacheWarning},"Common discounts saved for all products");
  }catch(error){return fail(res,error.message,400);}
});

router.post("/old-dms-price-list/products/:id/pricing-setup",async(req,res)=>{
  if(!isAdminAuth(req.auth))return fail(res,"Superadmin access required to create pricing",403);
  try{
    const product=await Product.findOne({_id:req.params.id,tenantKey:req.auth.tenantKey,status:"ACTIVE"});
    if(!product)return fail(res,"Product not found",404);
    const name=cleanText(req.body.name).slice(0,90);
    if(!name)return fail(res,"Enter a pricing setup name",400);
    const [grades,rules]=await Promise.all([CustomerGrade.find({tenantKey:req.auth.tenantKey,status:"ACTIVE"}).lean(),PriceDiscountRule.find({tenantKey:req.auth.tenantKey,status:"ACTIVE"}).lean()]);
    const common=await commonPricingContext(req.auth.tenantKey,{grades,rules});
    if(req.body.expectedCommonVersion!==undefined&&Number(req.body.expectedCommonVersion)!==common.version)return fail(res,"Common discounts changed. Refresh the pricing setup.",409);
    const landedCost=Number(product.landedCost||0);
    const [effectiveProduct]=await datedProductRates([product.toObject()]);
    const gstRate=Number(effectiveProduct.gstRate||0);
    if(Number(req.body.expectedLandedCost)!==round2(landedCost)||Number(req.body.expectedGstRate)!==gstRate)return fail(res,"Landed cost or GST changed. Refresh the pricing setup before saving.",409);
    const highest=highestActiveGrade(grades);
    const gradeFloor=Number(highest?.discountPct)||0;
    const result=calculateProtectedPrice({mode:req.body.mode||"SALE_TO_MRP",salePrice:req.body.salePrice,mrp:req.body.mrp,landedCost,gstRate,reserves:common.reserves,gradePct:gradeFloor,minimumProfitPct:Math.max(3,Number(product.minimumProfitPct)||3),gradeFloor});
    const gaps=reserveCoverageGaps({...result.regularReserves,gradePct:result.gradeDiscountPct},rules,grades);
    if(gaps.length)return fail(res,gaps.join(". "),400);
    product.priceListSettings={enabled:true,name,landedCostSnapshot:result.landedCost,landedCostSource:result.landedCostSource,pricingStyle:PROTECTED_PRICING_STYLE,calculationMethod:PRICING_CALCULATION_METHOD,commonDiscounts:true,commonDiscountVersion:common.version,mode:result.mode,salePrice:result.salePrice,minimumSalePrice:result.salePrice,mrp:result.mrp,discountReserves:result.regularReserves,gradeDiscountPct:result.gradeDiscountPct,targetGradeCode:highest?.code||"",minimumProfitPct:Math.max(3,Number(product.minimumProfitPct)||3),updatedBy:String(req.auth.sub||""),updatedAt:new Date()};
    product.salePrice=result.salePrice;product.mrp=result.mrp;product.gstRate=gstRate;
    product.profitPercentage=result.profitPct;
    await product.save();
    return ok(res,{id:String(product._id),settings:product.priceListSettings,price:result},"Pricing setup saved",201);
  }catch(error){return fail(res,error.message,400);}
});

router.put("/old-dms-price-list/products/:id/manual",async(req,res)=>{
  if(!isAdminAuth(req.auth))return fail(res,"Superadmin access required to edit the Price List",403);
  const product=await Product.findOne({_id:req.params.id,tenantKey:req.auth.tenantKey,status:"ACTIVE"});
  if(!product)return fail(res,"Product not found",404);
  const body=req.body||{};
  if(Object.keys(body.discountOverrides||{}).length)return fail(res,"Discounts are common to all products. Edit Common discounts instead.",409);
  if(product.priceListSettings?.pricingStyle===PROTECTED_PRICING_STYLE)return fail(res,"Use Configure pricing to edit this protected setup",409);
  const mode=upper(body.mode||"SALE_TO_MRP");
  if(!["SALE_TO_MRP","MRP_TO_SALE"].includes(mode))return fail(res,"Choose a valid pricing direction",400);
  const gstRate=Number(body.gstRate??product.gstRate??0);
  const salePrice=Number(mode === "SALE_TO_MRP" ? (body.minimumSalePrice ?? body.salePrice ?? product.salePrice ?? 0) : (body.salePrice ?? product.salePrice ?? 0));
  const mrp=Number(body.mrp ?? product.mrp ?? 0);
  const landedCost=Number(product.landedCost??0);
  const manualMin=Number(body.minimumSalePrice??0);
  if(![gstRate,salePrice,mrp,landedCost,manualMin].every(n=>Number.isFinite(n)&&n>=0))return fail(res,"Prices and GST must be valid non-negative numbers",400);
  if(!Number.isFinite(gstRate)||gstRate>100)return fail(res,"GST must be 0–100%",400);
  const [grades,rules]=await Promise.all([
    CustomerGrade.find({tenantKey:req.auth.tenantKey,status:"ACTIVE"}).lean(),
    PriceDiscountRule.find({tenantKey:req.auth.tenantKey,status:"ACTIVE"}).lean(),
  ]);
  const selected=highestActiveGrade(grades);
  const common=await commonPricingContext(req.auth.tenantKey,{grades,rules});
  let result;
  try{result=calculateProtectedPrice({mode,salePrice,mrp,gstRate,landedCost,reserves:common.reserves,gradePct:Number(selected?.discountPct)||0,minimumProfitPct:product.minimumProfitPct||3});}
  catch(e){return fail(res,e.message,400);}
  const minimum=minimumBasicSalePrice(landedCost,Math.max(3,Number(product.minimumProfitPct)||3));
  const actualBasic=result.mrp/(1+gstRate/100)*result.discountFactor;
  if(Math.min(result.salePrice,actualBasic)+1e-8<minimum)return fail(res,`Basic sale price must be at least ${minimum.toFixed(2)} after GST and discounts (landed cost + minimum profit)`,400);
  if(result.salePrice===0&&result.mrp===0)return fail(res,"Enter a sale price or MRP greater than zero",400);
  product.gstRate=gstRate;
  product.landedCost=landedCost;
  product.mrp=result.mrp;
  product.salePrice=result.salePrice;
  if(body.name!==undefined){const name=cleanText(body.name);if(!name)return fail(res,"Product name required",400);product.name=name;}
  if(body.sku!==undefined){const sku=cleanText(body.sku);if(!sku)return fail(res,"SKU required",400);product.sku=sku;}
  product.priceListSettings={enabled:true,mode,pricingStyle:PROTECTED_PRICING_STYLE,calculationMethod:PRICING_CALCULATION_METHOD,commonDiscounts:true,commonDiscountVersion:common.version,discountReserves:result.regularReserves,gradeDiscountPct:result.gradeDiscountPct,landedCostSnapshot:result.landedCost,landedCostSource:result.landedCostSource,salePrice:result.salePrice,mrp:result.mrp,
    targetGradeCode:selected?.code||"",
    minimumSalePrice:result.salePrice,updatedBy:String(req.auth.sub||""),updatedAt:new Date()};
  try{await product.save();}catch(e){return fail(res,e?.code===11000?"SKU already exists":e.message,400);}
  return ok(res,{id:product._id,price:result},"Price List updated");
});

router.put("/old-dms-price-list/products", async (req, res) => {
  const rows = Array.isArray(req.body?.Products) ? req.body.Products : [];
  if (!rows.length) return fail(res, "Products are required", 400);
  const maxDiscount = await getMaxActiveGradeDiscount(req.auth.tenantKey);
  const financialYear = cleanText(req.body?.financialYear) || currentFinancialYear();
  const ids = rows.map((row) => row?.id).filter(Boolean);
  const products = await Product.find({ tenantKey: req.auth.tenantKey, _id: { $in: ids } }).lean();
  const map = new Map(products.map((p) => [String(p._id), p]));
  let purchaseHistory = new Map();
  let saleHistory = new Map();
  try {
    const history = await historicalAverageRates({
      tenantKey: req.auth.tenantKey,
      financialYear,
      productIds: products.map((product) => String(product._id)),
    });
    purchaseHistory = history.purchases;
    saleHistory = history.sales;
  } catch (error) {
    console.error("price list profit update average-rate lookup failed:", error?.message || error);
  }
  const ops = [];

  for (const row of rows) {
    const product = map.get(String(row?.id || ""));
    if (!product) continue;
    const historicalPurchase = Number(purchaseHistory.get(String(product._id))?.averageRate || 0);
    const historicalSale = Number(saleHistory.get(String(product._id))?.averageRate || 0);
    const cost = historicalPurchase > 0 ? historicalPurchase : costBaseOf(product);
    let profitPercentage = Number(row.profitPercentage);
    let baseSaleRate = Number(row.salePrice ?? row.SalesRate);
    let updateBaseSaleRate = false;

    if (row.changedField === "salePrice" && Number.isFinite(baseSaleRate) && baseSaleRate > 0) {
      updateBaseSaleRate = true;
      profitPercentage = Math.max(3, Number(product.profitPercentage || product.minimumProfitPct || 3));
    } else {
      // Profit % edits never replace the base Sale Rate.
      // Prefer the selected FY historical Sale Rate; otherwise use Product.salePrice.
      baseSaleRate = historicalSale > 0 ? historicalSale : Number(product.salePrice || 0);
      profitPercentage = Number.isFinite(profitPercentage) && row.profitPercentage !== ""
        ? Math.max(3, profitPercentage)
        : Math.max(3, Number(product.profitPercentage || product.minimumProfitPct || 3));
    }

    const saleRateIncludingProfit = baseSaleRate > 0
      ? round2(baseSaleRate + (baseSaleRate * profitPercentage / 100))
      : 0;

    const priced = priceFromOldDmsLogic(
      { ...product, salePrice: saleRateIncludingProfit, profitPercentage },
      maxDiscount,
      { costOverride: cost, saleRateOverride: saleRateIncludingProfit, profitOverride: profitPercentage },
    );
    const setValues = {
      profitPercentage: priced.profitPercentage,
      mrp: priced.mrp,
      maxGradeDiscountPct: priced.maxGradeDiscountPct,
      profitColorCode: profitColor(priced.profitPercentage),
    };
    if (updateBaseSaleRate) setValues.salePrice = round2(baseSaleRate);
    ops.push({
      updateOne: {
        filter: { _id: product._id, tenantKey: req.auth.tenantKey },
        update: { $set: setValues },
      },
    });
  }

  if (!ops.length) return fail(res, "No valid products found", 404);
  const result = await Product.bulkWrite(ops, { ordered: false });
  return ok(res, { updated: result.modifiedCount || 0, maxDiscount }, "Product prices updated");
});

router.post("/old-dms-price-list/apply-profit", async (req, res) => {
  const threshold = Math.max(3, Number(req.body?.profitPercentage || 0));
  if (!Number.isFinite(threshold)) return fail(res, "Valid profit percentage is required", 400);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : [];
  const filter = { tenantKey: req.auth.tenantKey, status: "ACTIVE" };
  if (ids.length) filter._id = { $in: ids };
  const maxDiscount = await getMaxActiveGradeDiscount(req.auth.tenantKey);
  const products = await Product.find(filter).lean();
  const ops = [];
  for (const product of products) {
    const current = Number(product.profitPercentage || product.minimumProfitPct || 3);
    if (current > threshold) continue;
    const cost = costBaseOf(product);
    const baseSaleRate = Number(product.salePrice || 0);
    const saleRateIncludingProfit = baseSaleRate > 0
      ? round2(baseSaleRate + (baseSaleRate * threshold / 100))
      : 0;
    const priced = priceFromOldDmsLogic(
      { ...product, salePrice: saleRateIncludingProfit, profitPercentage: threshold },
      maxDiscount,
      { costOverride: cost, saleRateOverride: saleRateIncludingProfit, profitOverride: threshold },
    );
    ops.push({ updateOne: { filter: { _id: product._id, tenantKey: req.auth.tenantKey }, update: { $set: {
      profitPercentage: priced.profitPercentage, mrp: priced.mrp,
      maxGradeDiscountPct: priced.maxGradeDiscountPct, profitColorCode: profitColor(priced.profitPercentage),
    } } } });
  }
  if (!ops.length) return ok(res, { updated: 0, maxDiscount }, "No products matched the profit threshold");
  const result = await Product.bulkWrite(ops, { ordered: false });
  return ok(res, { updated: result.modifiedCount || 0, maxDiscount }, "Profit percentage applied");
});

router.post("/old-dms-price-list/recalculate", async (req, res) => {
  const result = await recalculateAllProductsForGrades(req.auth.tenantKey);
  return ok(res, result, "Old-DMS price list recalculated");
});

router.get("/price-lists/:code/products",async(req,res)=>{
  const priceList=await PriceList.findOne({tenantKey:req.auth.tenantKey,code:upper(req.params.code),status:"ACTIVE"}).lean();if(!priceList)return fail(res,"Price list not found",404);
  const page=Math.max(1,Number(req.query.page||1)),limit=Math.min(200,Math.max(10,Number(req.query.limit||50))),q=cleanText(req.query.q),f={tenantKey:req.auth.tenantKey,status:"ACTIVE"};if(q)f.$or=[{sku:new RegExp(q,"i")},{name:new RegExp(q,"i")},{category:new RegExp(q,"i")}];
  const[products,total]=await Promise.all([Product.find(f).sort({name:1}).skip((page-1)*limit).limit(limit).lean(),Product.countDocuments(f)]);const overrides=await PriceListItem.find({tenantKey:req.auth.tenantKey,priceListCode:priceList.code,productId:{$in:products.map(p=>String(p._id))}}).lean();const om=new Map(overrides.map(o=>[o.productId,o]));
  const effectiveProducts=await applySavedCommonPrices(await datedProductRates(products),req.auth.tenantKey);
  const items=effectiveProducts.map(p=>{
    const o=om.get(String(p._id));
    const discount=Number(o?.overrideDiscountPct??priceList.defaultDiscountPct??0);
    const autoPrice=gradeBasicFromMrp(Number(p.mrp||0),Number(p.gstRate||0),discount,p.priceListSettings?.calculationMethod);
    return {...p,priceListCode:priceList.code,gradeCode:priceList.gradeCode,discountPct:discount,price:Number(o?.overridePrice??autoPrice),manualOverride:o?.overridePrice!=null};
  });
  ok(res,{priceList,items,meta:pageMeta(page,limit,total)});
});
router.put("/price-lists/:code/products/:productId",async(req,res)=>{const code=upper(req.params.code);const doc=await PriceListItem.findOneAndUpdate({tenantKey:req.auth.tenantKey,priceListCode:code,productId:req.params.productId},{$set:{overridePrice:req.body.overridePrice===""?undefined:Number(req.body.overridePrice),overrideDiscountPct:req.body.overrideDiscountPct===""?undefined:Number(req.body.overrideDiscountPct)}},{new:true,upsert:true,setDefaultsOnInsert:true});ok(res,doc,"Price override saved")});

export default router;
