import express from 'express';
import multer from 'multer';
import jwt from 'jsonwebtoken';
import XLSX from 'xlsx';
import {CompanyProfile,CustomerGrade,PriceDiscountRule,Product} from '../models/index.js';
import {env} from '../config/env.js';
import {isAdminAuth} from '../utils/adminAccess.js';
import {ok,fail} from '../utils/http.js';
import {indexPriceListProducts,searchPriceList} from '../services/priceListSearch.js';
import {datedProductRates} from '../services/hsnRateHistory.js';
import {commonPricingContext} from '../services/commonPricingDiscounts.js';
import {priceListProductType} from '../services/priceListPresentation.js';
import {readPriceListUpload,buildPriceListPlan,publicPriceListPlan,pricingDigest,createPriceListWorkbook,productPricingRevision,pricingSnapshotFilter} from '../services/priceListBulkService.js';

const router=express.Router();
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1}});
const receive=(req,res,next)=>upload.single('file')(req,res,error=>error?fail(res,error.code==='LIMIT_FILE_SIZE'?'Use a file smaller than 5 MB.':error.message,400):next());
const admin=(req,res,next)=>isAdminAuth(req.auth)?next():fail(res,'Superadmin access required to manage bulk pricing',403);

async function pricingData(tenantKey,{filter={}}={}){
  const [products,grades,rules,company]=await Promise.all([
    Product.find({tenantKey,status:'ACTIVE',...filter}).sort({name:1,_id:1}).lean(),
    CustomerGrade.find({tenantKey,status:'ACTIVE'}).lean(),PriceDiscountRule.find({tenantKey,status:'ACTIVE'}).lean(),CompanyProfile.findOne({tenantKey}).select('commonPricingDiscounts').lean(),
  ]);
  const context=await commonPricingContext(tenantKey,{grades,rules,company});
  return {products:await datedProductRates(products),context};
}
async function uploadedPlan(req){
  if(!req.file?.buffer)throw new Error('Choose an Excel or CSV pricing file.');
  if(!/\.(xlsx|xls|csv)$/i.test(req.file.originalname||''))throw new Error('Use an .xlsx, .xls or .csv file.');
  const rows=readPriceListUpload(req.file.buffer);
  const {products,context}=await pricingData(req.auth.tenantKey);
  return buildPriceListPlan(rows,products,context);
}
const scopeFor=req=>({scope:'PRICE_LIST_BULK',tenantKey:req.auth.tenantKey,actor:String(req.auth.sub||''),financialYear:String(req.body.financialYear||'')});

router.get('/export',admin,async(req,res)=>{
  try{
    const q=String(req.query.q||'').trim();
    const {products,context}=await pricingData(req.auth.tenantKey);
    const matches=searchPriceList(indexPriceListProducts(products),q);
    const type=String(req.query.productType||'ALL');
    const selected=['SCHEME','NON_SCHEME'].includes(type)?matches.filter(product=>priceListProductType(product)===type):matches;
    const template=req.query.template==='1';
    const book=createPriceListWorkbook(selected,context,{template,financialYear:String(req.query.financialYear||'')});
    res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition',`attachment; filename="price-list-${template?'template':'export'}.xlsx"`);
    return res.send(XLSX.write(book,{type:'buffer',bookType:'xlsx',compression:true}));
  }catch(error){return fail(res,error.message,400);}
});

router.post('/bulk-preview',admin,receive,async(req,res)=>{
  try{
    const plan=await uploadedPlan(req);
    const previewToken=jwt.sign({...scopeFor(req),digest:pricingDigest(plan)},env.jwtSecret,{expiresIn:'15m',algorithm:'HS256'});
    return ok(res,{...publicPriceListPlan(plan),previewToken},'Review pricing changes before applying');
  }catch(error){return fail(res,error.message,400);}
});

router.post('/bulk-apply',admin,receive,async(req,res)=>{
  let claim;
  try{claim=jwt.verify(String(req.body.previewToken||''),env.jwtSecret,{algorithms:['HS256']});}
  catch{return fail(res,'Preview expired or missing. Preview the file again.',409);}
  if(Object.entries(scopeFor(req)).some(([key,value])=>claim[key]!==value))return fail(res,'This preview belongs to another session or financial year. Preview again.',409);
  try{
    const plan=await uploadedPlan(req);
    if(claim.digest!==pricingDigest(plan))return fail(res,'The file, product prices, landed costs, GST or common discounts changed. Preview again before applying.',409);
    const results=[];
    const ready=plan.entries.filter(row=>row.status==='READY');
    // Bounded batches return an outcome for every row, including a product
    // changed between validation and its conditional write. Never retry writes.
    for(let start=0;start<ready.length;start+=20){
      const batch=await Promise.all(ready.slice(start,start+20).map(async row=>{
        try{
          const update={...row.update};
          if(update.priceListSettings)update.priceListSettings={...update.priceListSettings,updatedAt:new Date(),updatedBy:String(req.auth.sub||'')};
          const result=await Product.updateOne({...row.filter,tenantKey:req.auth.tenantKey},{$set:update},{runValidators:true});
          return {row:row.row,id:row.id,sku:row.sku,name:row.name,status:result.matchedCount===1?'APPLIED':'CONFLICT',error:result.matchedCount===1?'':'Product changed during upload. Preview this row again.'};
        }catch(error){return {row:row.row,id:row.id,sku:row.sku,name:row.name,status:'ERROR',error:error.message};}
      }));
      results.push(...batch);
    }
    results.push(...plan.entries.filter(row=>row.status!=='READY').map(({row,id,sku,name,status,error})=>({row,id,sku,name,status,error})));
    results.sort((a,b)=>a.row-b.row);
    return ok(res,{total:plan.total,applied:results.filter(row=>row.status==='APPLIED').length,unchanged:plan.unchanged,failed:results.filter(row=>['ERROR','CONFLICT'].includes(row.status)).length,entries:results},'Bulk pricing completed');
  }catch(error){return fail(res,error.message,400);}
});

router.patch('/products/:id/classification',admin,async(req,res)=>{
  try{
    const type=req.body.productType;
    if(!['SCHEME','NON_SCHEME'].includes(type))return fail(res,'Choose Scheme or Non-scheme',400);
    const {products,context}=await pricingData(req.auth.tenantKey,{filter:{_id:req.params.id}});
    const product=products[0];
    if(!product)return fail(res,'Product not found',404);
    // Labels do not rewrite any pricing fields. Compare the label the user
    // saw so unrelated Basic edits cannot make a classification action stale.
    const stale=req.body.expectedProductType!==undefined
      ?req.body.expectedProductType!==priceListProductType(product)
      :req.body.expectedRevision!==productPricingRevision(product,context);
    if(stale)return fail(res,'Product type changed. Refresh before changing its type.',409);
    const pricingScheme=type==='SCHEME'?'SCHEME':'STANDARD';
    const result=await Product.updateOne(pricingSnapshotFilter(product,req.auth.tenantKey),{$set:{pricingScheme}},{runValidators:true});
    if(result.matchedCount!==1)return fail(res,'Product changed. Refresh and try again.',409);
    return ok(res,{productType:type},'Product type saved');
  }catch(error){return fail(res,error.message,400);}
});
export default router;
