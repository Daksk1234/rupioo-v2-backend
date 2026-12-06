import express from "express";
import multer from "multer";
import { createHash } from "node:crypto";
import mongoose from "mongoose";
import PDFDocument from "pdfkit";
import XLSX from "xlsx";
import { sendBusinessEmail } from "../services/mailService.js";
import { receiptFields, receiptUploadRows } from "../services/challanReceiptRules.js";
import { challanLedgerRows } from "../services/challanLedgerService.js";
import { buildLedgerPdf } from "../services/simplePdfService.js";
import { CustomerLink, GlobalCustomer, Product, GenericRecord, CompanyProfile, Transporter } from "../models/index.js";
import { requireAuth } from "../middleware/auth.js";
import { canPageAction } from "../config/permissionPageMap.js";
import { protectChallanRequests } from "../services/performaAccessService.js";
import { loadFinancialPartyUsers } from "../services/financialPartyMaster.js";
import { financialModels, financialCollectionExists } from "../services/accountingService.js";
import { resolveFinancialYear, financialYearFromDate } from "../utils/financialYear.js";
import { parseStrictVoucherDate } from "../utils/strictVoucherDate.js";
import { ok, fail, pageMeta } from "../utils/http.js";
import { challanItems, challanNumber, CHALLAN_PURPOSES, roundMoney, resolveChallanWarehouses } from "../services/challanRules.js";

const router = express.Router();
router.use(requireAuth, protectChallanRequests);
const check = action => (req, res, next) => canPageAction(req.auth.permissions, "/dms/sales-invoices", action) ? next() : fail(res, "Permission denied", 403);
const clean = v => String(v ?? "").trim();
const isId = v => mongoose.isValidObjectId(v);
const invalid = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const fyModels = async req => {
  const tenantKey = req.auth.tenantKey;
  const financialYear = await resolveFinancialYear({ tenantKey, requested: req.query.financialYear });
  return Object.assign(financialModels(tenantKey, financialYear), { tenantKey, financialYear });
};
const guard = fn => async (req, res, next) => { try { await fn(req, res); } catch (e) { if (e.statusCode) return fail(res, e.message, e.statusCode); if (/cannot create a new collection|500 collections/i.test(e.message||"")) return fail(res,"MongoDB cluster collection limit reached. Run the collection audit and free capacity or upgrade the cluster. No receipt was silently discarded.",503); if ([20, 263].includes(e.code)) return fail(res, "Challan posting requires MongoDB transaction support (replica set). No partial stock posting is allowed.", 503); return next(e); } };

router.get("/masters", guard(async (req,res) => {
  const tenantKey = req.auth.tenantKey;
  const [links, products, warehouses] = await Promise.all([
    CustomerLink.find({ tenantKey, status: "ACTIVE", systemManaged: { $ne: true }, systemKey: { $ne: "CASH" } }).select("globalCustomerId localName displayIdentifier addresses").sort({ localName: 1 }).lean(),
    Product.find({ tenantKey, status: "ACTIVE" }).select("sku name basicUnit unit packingUnit qtyInBag warehouseId salePrice").sort({ name: 1 }).lean(),
    GenericRecord.find({ tenantKey, app: "dms", resource: "warehouses", status: "ACTIVE" }).select("title").sort({ title: 1 }).lean(),
  ]);
  const globals = await GlobalCustomer.find({ hiddenId: { $in: links.map(x=>x.globalCustomerId) } }).select("hiddenId legalName tradeName registeredAddress").lean();
  const map = new Map(globals.map(x=>[x.hiddenId,x]));
  const customers = links.map(x=>{ const g=map.get(x.globalCustomerId);return { id:x.globalCustomerId,name:x.localName||g?.tradeName||g?.legalName||x.displayIdentifier,address:x.addresses?.find(a=>a.type==="BILLING")?.address||x.addresses?.[0]?.address||g?.registeredAddress||"" }; });
  return ok(res,{ customers,products,warehouses,purposes:CHALLAN_PURPOSES });
}));
// All ledger routes inherit the same live Superadmin + challan grant check.
// Same posting-party master used by the cashbook, but no self-cash/bank transfer.
async function partyDirectory(tenantKey) {
  const [customers,users,transporters]=await Promise.all([
    CustomerLink.find({tenantKey,systemManaged:{$ne:true},systemKey:{$ne:"CASH"},"accountingProfile.systemAccountCode":{$ne:"SYS_CASH"}}).select("globalCustomerId localName displayIdentifier partyType status").lean(),
    loadFinancialPartyUsers(tenantKey,"_id name employeeId role ledgerNodeKind tallyAccountTypeCode accountingMappings"),
    Transporter.find({tenantKey,status:"ACTIVE"}).select("_id name gstin pan").lean(),
  ]);
  return [...customers.map(p=>({entityType:"PARTY",entityId:p.globalCustomerId,name:p.localName||p.displayIdentifier,identifier:p.displayIdentifier,accountType:p.partyType||"CUSTOMER",type:"CUSTOMER",active:p.status==="ACTIVE"})),
    ...users.filter(p=>p.tallyAccountTypeCode!=="SYS_CASH"&&!(p.accountingMappings||[]).some(m=>m.systemAccountCode==="SYS_CASH"&&m.status!=="INACTIVE")).map(p=>({entityType:"USER",entityId:`USER:${p._id}`,name:p.name,identifier:p.employeeId||String(p._id),accountType:p.role==="LEDGER_ACCOUNT"?"LEDGER ACCOUNT":"USER",type:"USER",ledgerAccount:p.role==="LEDGER_ACCOUNT",active:true})),
    ...transporters.map(p=>({entityType:"TRANSPORTER",entityId:`TRANSPORTER:${p._id}`,name:p.name,identifier:p.gstin||p.pan||String(p._id),accountType:"TRANSPORTER",type:"TRANSPORTER",active:true}))].filter(p=>p.entityId&&p.name&&clean(p.name).toUpperCase()!=="CASH").sort((a,b)=>a.name.localeCompare(b.name));
}
router.get("/ledger/options",check("view"),guard(async(req,res)=>ok(res,{items:await partyDirectory(req.auth.tenantKey)})));
router.get("/receipts/parties",check("create"),guard(async(req,res)=>ok(res,{items:(await partyDirectory(req.auth.tenantKey)).filter(p=>p.active)})));
async function ledgerStatement(req,query=req.query){
  const models=await fyModels({auth:req.auth,query}),{tenantKey,financialYear}=models;
  const id=clean(query.entityId);
  if(!["PARTY","USER","TRANSPORTER"].includes(query.entityType)||!id)throw invalid("Select a party");
  const startFY=`${financialYear.slice(0,4)}-04-01`,endFY=`${Number(financialYear.slice(0,4))+1}-03-31`;
  const start=(query.startDate?parseStrictVoucherDate(query.startDate):new Date(startFY)).toISOString().slice(0,10);
  const end=(query.endDate?parseStrictVoucherDate(query.endDate):new Date(endFY)).toISOString().slice(0,10);
  if(start<startFY||end>endFY||start>end)throw invalid("Select a valid date range within the financial year");
  const [party,company,docs,receipts]=await Promise.all([
    partyDirectory(tenantKey).then(items=>items.find(p=>p.entityId===id&&p.entityType===query.entityType)),
    CompanyProfile.findOne({tenantKey}).select("companyName tradeName registeredAddress email mobile").lean(),
    financialCollectionExists(tenantKey,financialYear,"challans").then(exists=>exists?models.Challan.find({tenantKey,financialYear,customerGlobalId:id,status:"POSTED",date:{$lt:new Date(new Date(end).getTime()+86400000)}}).sort({date:1,serial:1}).lean():[]),
    financialCollectionExists(tenantKey,financialYear,"challanreceipts").then(exists=>exists?models.ChallanReceipt.find({tenantKey,financialYear,customerGlobalId:id,status:"POSTED",date:{$lt:new Date(new Date(end).getTime()+86400000)}}).sort({date:1,_id:1}).lean():[]),
  ]);
  if(!party)throw invalid("Party not found",404);
  return {financialYear,company:company||{},entity:{name:party.name},...challanLedgerRows(docs,start,end,receipts)};
}
router.get("/ledger/statement",check("view"),guard(async(req,res)=>ok(res,await ledgerStatement(req))));
router.get("/ledger/export.xlsx",check("download"),guard(async(req,res)=>{
  const d=await ledgerStatement(req),s=d.summary;
  const rows=[["CHALLAN LEDGER — OPERATIONAL SETTLEMENT REGISTER (NOT GENERAL LEDGER)"],[d.company.companyName||""],[d.entity.name,d.financialYear],["Date","Particular","Voucher Type","Voucher No","Debit","Credit","Balance"],["","Opening Balance","","",s.openingDebit,s.openingCredit,`${s.openingDebit||s.openingCredit} ${s.openingDebit?"DR":s.openingCredit?"CR":""}`],...d.rows.map(r=>[new Date(r.date).toISOString().slice(0,10),r.particular,r.voucherType,r.voucherNo,r.debit,r.credit,`${r.runningBalance} ${r.runningBalanceType}`]),["","Closing Balance","","","","",`${s.actualClosingBalance} ${s.actualClosingType}`],["","Total for Period","","",s.totalDebit,s.totalCredit,""]];
  const wb=XLSX.utils.book_new(),ws=XLSX.utils.aoa_to_sheet(rows);ws["!cols"]=[{wch:14},{wch:36},{wch:16},{wch:24},{wch:18},{wch:16},{wch:18}];XLSX.utils.book_append_sheet(wb,ws,"Challan Ledger");
  res.set("Content-Type","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");res.set("Content-Disposition",`attachment; filename="Challan_Ledger_${d.financialYear}.xlsx"`);return res.send(XLSX.write(wb,{type:"buffer",bookType:"xlsx"}));
}));
router.get("/ledger/pdf",check("download"),guard(async(req,res)=>{
  const d=await ledgerStatement(req);const pdf=await buildLedgerPdf({company:d.company,customer:{localName:d.entity.name},financialYear:d.financialYear,entries:d.rows,summary:d.summary,challan:true});
  res.set("Content-Type","application/pdf");res.set("Content-Disposition",`inline; filename="Challan_Ledger_${d.financialYear}.pdf"`);return res.send(pdf);
}));
router.post("/ledger/email",check("download"),guard(async(req,res)=>{
  if(req.body?.entityType!=="PARTY")throw invalid("Only customer/supplier ledgers can be sent to a registered party email");
  const d=await ledgerStatement(req,req.body||{});
  const party=await CustomerLink.findOne({tenantKey:req.auth.tenantKey,globalCustomerId:clean(req.body?.entityId)}).select("contacts").lean();
  const contacts=party?.contacts||[],to=clean(contacts.find(c=>c.primary&&c.email)?.email||contacts.find(c=>c.email)?.email);
  if(!to||!/^\S+@[^\s@]+\.[^\s@]+$/.test(to)||/[;,]/.test(to))throw invalid("Selected party has no valid registered email");
  const pdf=await buildLedgerPdf({company:d.company,customer:{localName:d.entity.name},financialYear:d.financialYear,entries:d.rows,summary:d.summary,challan:true});
  await sendBusinessEmail({to,subject:`Challan Ledger - ${d.financialYear}`,text:`Please find attached the operational challan and settlement statement for ${d.entity.name}. This is not a tax invoice or an accounting statement.`,attachments:[{filename:`Challan_Ledger_${d.financialYear}.pdf`,content:pdf,contentType:"application/pdf"}]});
  return ok(res,{to},"Challan ledger emailed");
}));
// All receipt endpoints inherit requireAuth + protectChallanRequests.
// No accounting, cashbook, bank, invoice or stock posting is performed here.
async function receiptInput(req, financialYear, body=req.body||{}, parties=null) {
  const date=parseStrictVoucherDate(body.date);
  if(financialYearFromDate(date.toISOString())!==financialYear)throw invalid("Date must be within the selected financial year");
  const id=clean(body.customerGlobalId);
  const party=(parties||await partyDirectory(req.auth.tenantKey)).find(p=>p.entityId===id&&p.active);
  if(!party)throw invalid("Select a valid active party");
  return {date,customerGlobalId:id,customerNameSnapshot:party.name,...receiptFields(body)};
}
router.get("/receipts",check("view"),guard(async(req,res)=>{
  const models=await fyModels(req),{tenantKey,financialYear}=models;
  const page=Math.max(1,Math.min(100000,Math.floor(Number(req.query.page)||1))),limit=Math.max(1,Math.min(200,Math.floor(Number(req.query.limit)||100)));
  if(!await financialCollectionExists(tenantKey,financialYear,"challanreceipts"))return ok(res,{items:[],meta:pageMeta(page,limit,0)});
  const {ChallanReceipt}=models,filter={tenantKey,financialYear,status:"POSTED"};
  const [items,total]=await Promise.all([ChallanReceipt.find(filter).sort({date:-1,_id:-1}).skip((page-1)*limit).limit(limit).lean(),ChallanReceipt.countDocuments(filter)]);
  return ok(res,{items,meta:pageMeta(page,limit,total)});
}));
async function saveReceipt(req,models,body,parties){
  const {tenantKey,financialYear}=models,input=await receiptInput(req,financialYear,body,parties);
  const requestId=clean(body.requestId);
  if(!/^[a-zA-Z0-9-]{16,100}$/.test(requestId))throw invalid("Invalid request identity");
  const {ChallanReceipt}=models;
  await ChallanReceipt.init();
  let saved;
  try{saved=await ChallanReceipt.create({tenantKey,financialYear,requestId,...input,status:"POSTED",createdBy:req.auth.sub});}
  catch(e){if(e.code!==11000)throw e;saved=await ChallanReceipt.findOne({tenantKey,requestId}).lean();if(!saved||saved.status!=="POSTED"||saved.customerGlobalId!==input.customerGlobalId||saved.type!==input.type||saved.amount!==input.amount||saved.remarks!==input.remarks||new Date(saved.date).getTime()!==input.date.getTime())throw invalid("Request identity already used",409);}
  return saved;
}
router.post("/receipts",check("create"),guard(async(req,res)=>{
  const models=await fyModels(req);return ok(res,await saveReceipt(req,models,req.body||{}),"Challan receipt saved",201);
}));
router.post("/receipts/batch",check("create"),guard(async(req,res)=>{
  const models=await fyModels(req),rows=req.body?.rows;
  if(!Array.isArray(rows)||!rows.length||rows.length>500)throw invalid("Submit 1 to 500 receipt rows");
  const parties=await partyDirectory(models.tenantKey),results=[];
  for(const [index,row] of rows.entries()){
    try{const saved=await saveReceipt(req,models,row||{},parties);results.push({index,requestId:row.requestId,id:String(saved._id),saved:true});}
    catch(e){results.push({index,requestId:row?.requestId,saved:false,error:/cannot create a new collection|500 collections/i.test(e.message||"")?"MongoDB cluster collection limit reached. Run collection audit.":e.statusCode?e.message:"Receipt could not be saved; retry safely."});}
  }
  return ok(res,{results});
}));
const receiptUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1}});
router.post("/receipts/bulk-preview",check("create"),receiptUpload.single("file"),guard(async(req,res)=>{
  if(!req.file||! /\.(csv|xls|xlsx)$/i.test(req.file.originalname))throw invalid("Choose CSV, XLS or XLSX file");
  const {tenantKey,financialYear}=await fyModels(req);
  let table;try{const wb=XLSX.read(req.file.buffer,{type:"buffer",cellDates:true,raw:true,sheetRows:502});table=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1,defval:"",raw:true});}catch{throw invalid("Unable to read spreadsheet");}
  const rows=receiptUploadRows(table,financialYear,await partyDirectory(tenantKey),createHash("sha256").update(req.file.buffer).digest("hex"));
  return ok(res,{items:rows});
}));
router.put("/receipts/:id",check("edit"),guard(async(req,res)=>{
  const {tenantKey,financialYear,ChallanReceipt}=await fyModels(req),input=await receiptInput(req,financialYear);
  if(!isId(req.params.id))throw invalid("Invalid transaction ID");
  const filter={_id:req.params.id,tenantKey,financialYear,status:"POSTED"};
  const old=await ChallanReceipt.findOne(filter).lean();
  if(!old)throw invalid("Transaction not found",404);
  if(old.type!=="RECEIPT")throw invalid("Historical payment is read-only; use audited cancellation if necessary",409);
  if(String(req.body.updatedAt||"")!==new Date(old.updatedAt).toISOString())throw invalid("Transaction changed; refresh before editing",409);
  const saved=await ChallanReceipt.findOneAndUpdate({...filter,updatedAt:old.updatedAt},{$set:{...input,lastEditedBy:req.auth.sub},$push:{editHistory:{date:old.date,customerGlobalId:old.customerGlobalId,customerNameSnapshot:old.customerNameSnapshot,type:old.type,amount:old.amount,remarks:old.remarks,editedBy:req.auth.sub,editedAt:new Date()}}},{new:true,runValidators:true}).lean();
  if(!saved)throw invalid("Transaction changed; refresh before editing",409);
  return ok(res,saved,"Challan transaction updated");
}));
router.post("/receipts/:id/cancel",check("delete"),guard(async(req,res)=>{
  const {tenantKey,financialYear,ChallanReceipt}=await fyModels(req),reason=clean(req.body?.reason);
  if(!isId(req.params.id)||!reason||reason.length>1000)throw invalid("Valid transaction and cancellation reason required");
  const saved=await ChallanReceipt.findOneAndUpdate({_id:req.params.id,tenantKey,financialYear,status:"POSTED"},{$set:{status:"CANCELLED",cancelledBy:req.auth.sub,cancelledAt:new Date(),cancellationReason:reason}},{new:true}).lean();
  if(!saved)throw invalid("Transaction not found or already cancelled",404);
  return ok(res,saved,"Challan transaction cancelled");
}));
router.get("/next-number", guard(async(req,res)=>{
  const models=await fyModels(req),{tenantKey,financialYear}=models;
  const counter=await financialCollectionExists(tenantKey,financialYear,"challancounters")?await models.ChallanCounter.findById("CHALLAN").lean():null;
  return ok(res,{challanNo:challanNumber(financialYear,Number(counter?.next||0)+1)});
}));
router.get("/", guard(async(req,res)=>{
  const models=await fyModels(req),{tenantKey,financialYear}=models;
  const page=Math.max(1,Math.min(100000,Math.floor(Number(req.query.page)||1))),limit=Math.max(1,Math.min(100,Math.floor(Number(req.query.limit)||50)));
  if(!await financialCollectionExists(tenantKey,financialYear,"challans"))return ok(res,{items:[],meta:pageMeta(page,limit,0)});
  const {Challan}=models,filter={tenantKey,financialYear};
  const search=clean(req.query.search).slice(0,100);
  if(search){const re=new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"),"i");filter.$or=[{challanNo:re},{customerNameSnapshot:re},{"items.nameSnapshot":re}];}
  const [items,total]=await Promise.all([Challan.find(filter).sort({date:-1,serial:-1}).skip((page-1)*limit).limit(limit).lean(),Challan.countDocuments(filter)]);
  return ok(res,{items,meta:pageMeta(page,limit,total)});
}));
router.post("/",check("create"),guard(async(req,res)=>{
  const tenantKey=req.auth.tenantKey,b=req.body||{},date=parseStrictVoucherDate(b.date),financialYear=financialYearFromDate(date.toISOString());
  const {Challan,ChallanCounter,StockMovement}=financialModels(tenantKey,financialYear);
  const requestId=clean(b.requestId); if(!/^[A-Za-z0-9-]{16,80}$/.test(requestId))throw invalid("Invalid save request ID");
  const prior=await Challan.findOne({tenantKey,requestId}).lean();if(prior)return ok(res,prior,"Challan already saved");
  // The simplified form confirms a non-sale movement without requiring a purpose field.
  // Keep compatibility with the previous explicit-purpose form; do not invent a purpose.
  const explicitPurpose=clean(b.purpose).toUpperCase();
  const purpose=explicitPurpose || "OTHER NON-SALE MOVEMENT";
  if(!CHALLAN_PURPOSES.includes(purpose)||(!explicitPurpose&&b.nonSaleConfirmed!==true))throw invalid("Confirm a non-sale stock movement");
  const remarks=clean(b.remarks).slice(0,1000);
  if(explicitPurpose==="OTHER NON-SALE MOVEMENT"&&!remarks)throw invalid("Describe the non-sale movement");
  if(!Array.isArray(b.items)||!b.items.length||b.items.length>200||b.items.some(x=>!isId(x?.productId)))throw invalid("Select valid products");
  if(b.warehouseId&&!isId(b.warehouseId))throw invalid("Invalid warehouse");
  const [link,warehouses,productRows,company]=await Promise.all([
    CustomerLink.findOne({tenantKey,globalCustomerId:clean(b.customerGlobalId),status:"ACTIVE",systemManaged:{$ne:true},systemKey:{$ne:"CASH"}}).lean(),
    GenericRecord.find({tenantKey,app:"dms",resource:"warehouses",status:"ACTIVE"}).select("title").lean(),
    Product.find({tenantKey,_id:{$in:b.items.map(x=>x.productId)},status:"ACTIVE"}).lean(),
    CompanyProfile.findOne({tenantKey}).select("companyName").lean(),
  ]);
  if(!link)throw invalid("Select an active customer");
  const g=await GlobalCustomer.findOne({hiddenId:link.globalCustomerId}).select("legalName tradeName registeredAddress").lean();
  const productsById=new Map(productRows.map(p=>[String(p._id),p]));
  const items=challanItems(b.items,productsById);
  const routing=resolveChallanWarehouses(items,productsById,new Map(warehouses.map(w=>[String(w._id),w])),b.warehouseId);
  await Promise.all([Challan.init(),ChallanCounter.init(),StockMovement.init()]);
  const session=await Challan.db.startSession();let result;
  try{
    await session.withTransaction(async()=>{
      const existing=await Challan.findOne({tenantKey,requestId}).session(session).lean(); if(existing){result=existing;return;}
      const counter=await ChallanCounter.findOneAndUpdate({_id:"CHALLAN"},{$inc:{next:1}},{upsert:true,new:true,session,setDefaultsOnInsert:false});
      const serial=counter.next,challanNo=challanNumber(financialYear,serial);
      for(const item of items){
        const changed=await Product.updateOne({_id:item.productId,tenantKey,status:"ACTIVE",warehouseId:item.warehouseId,$expr:{$gte:[{$subtract:[{$ifNull:["$currentStock",0]},{$ifNull:["$reservedStock",0]}]},item.qty]}},{$inc:{currentStock:-item.qty}},{session});
        if(changed.matchedCount!==1)throw invalid(`Insufficient unreserved stock for ${item.nameSnapshot}`,409);
      }
      const [doc]=await Challan.create([{tenantKey,financialYear,challanNo,serial,requestId,date,customerGlobalId:link.globalCustomerId,customerNameSnapshot:link.localName||g?.tradeName||g?.legalName||link.displayIdentifier,addressSnapshot:link.addresses?.find(a=>a.type==="BILLING")?.address||link.addresses?.[0]?.address||g?.registeredAddress||"",warehouseId:routing.warehouseId,warehouseNameSnapshot:routing.warehouseNameSnapshot,companyNameSnapshot:company?.companyName||"",purpose,remarks,items,basicTotal:roundMoney(items.reduce((a,x)=>a+x.basicTotal,0)),status:"POSTED",createdBy:String(req.auth.sub)}],{session});
      await StockMovement.insertMany(items.map(item=>({tenantKey,financialYear,date,productId:item.productId,warehouseId:item.warehouseId,type:"CHALLAN_OUT",qtyIn:0,qtyOut:item.qty,referenceId:challanNo})),{session});
      result=doc.toObject();
    });
  }catch(e){if(e.code===11000){const existing=await Challan.findOne({tenantKey,requestId}).lean();if(existing)return ok(res,existing,"Challan already saved");}throw e;}finally{await session.endSession();}
  return ok(res,result,"Challan created",201);
}));
// Editing a posted challan is a stock correction, not an additional outward.
router.put("/:id",check("edit"),guard(async(req,res)=>{
  const {tenantKey,financialYear,Challan,StockMovement}=await fyModels(req),body=req.body||{};
  if(!isId(req.params.id))throw invalid("Invalid challan ID");
  const date=parseStrictVoucherDate(body.date);
  if(financialYearFromDate(date.toISOString())!==financialYear)throw invalid("Challan date must remain in its original financial year");
  if(body.nonSaleConfirmed!==true)throw invalid("Confirm a non-sale stock movement");
  if(!Array.isArray(body.items)||!body.items.length||body.items.length>200||body.items.some(x=>!isId(x?.productId)))throw invalid("Select valid products");
  const expected=new Date(body.updatedAt);if(!body.updatedAt||!Number.isFinite(expected.getTime()))throw invalid("Reload the challan before editing");
  const session=await Challan.db.startSession();let saved;
  try{await session.withTransaction(async()=>{
    const old=await Challan.findOne({_id:req.params.id,tenantKey,financialYear,status:"POSTED",updatedAt:expected}).session(session).lean();
    if(!old)throw invalid("Challan changed or was cancelled. Refresh and try again",409);
    const link=await CustomerLink.findOne({tenantKey,globalCustomerId:clean(body.customerGlobalId),status:"ACTIVE",systemManaged:{$ne:true},systemKey:{$ne:"CASH"}}).session(session).lean();
    if(!link)throw invalid("Select an active customer");
    const global=await GlobalCustomer.findOne({hiddenId:link.globalCustomerId}).session(session).lean();
    const products=await Product.find({tenantKey,_id:{$in:body.items.map(x=>x.productId)},status:"ACTIVE"}).session(session).lean();
    const warehouses=await GenericRecord.find({tenantKey,app:"dms",resource:"warehouses",status:"ACTIVE"}).session(session).lean();
    const pm=new Map(products.map(p=>[String(p._id),p]));
    const items=challanItems(body.items,pm);
    const routing=resolveChallanWarehouses(items,pm,new Map(warehouses.map(w=>[String(w._id),w])));
    for(const row of old.items){const r=await Product.updateOne({_id:row.productId,tenantKey},{$inc:{currentStock:row.qty}},{session});if(r.matchedCount!==1)throw invalid("Original product no longer exists",409);}
    for(const row of items){const r=await Product.updateOne({_id:row.productId,tenantKey,status:"ACTIVE",warehouseId:row.warehouseId,$expr:{$gte:[{$subtract:[{$ifNull:["$currentStock",0]},{$ifNull:["$reservedStock",0]}]},row.qty]}},{$inc:{currentStock:-row.qty}},{session});if(r.matchedCount!==1)throw invalid(`Insufficient unreserved stock for ${row.nameSnapshot}`,409);}
    await StockMovement.deleteMany({tenantKey,financialYear,type:"CHALLAN_OUT",referenceId:old.challanNo},{session});
    await StockMovement.insertMany(items.map(row=>({tenantKey,financialYear,date,productId:row.productId,warehouseId:row.warehouseId,type:"CHALLAN_OUT",qtyIn:0,qtyOut:row.qty,referenceId:old.challanNo})),{session});
    saved=await Challan.findOneAndUpdate({_id:old._id,tenantKey,status:"POSTED",updatedAt:expected},{$set:{date,customerGlobalId:link.globalCustomerId,customerNameSnapshot:link.localName||global?.tradeName||global?.legalName||link.displayIdentifier,addressSnapshot:link.addresses?.find(a=>a.type==="BILLING")?.address||link.addresses?.[0]?.address||global?.registeredAddress||"",...routing,items,basicTotal:roundMoney(items.reduce((sum,row)=>sum+row.basicTotal,0)),lastEditedBy:String(req.auth.sub),lastEditedAt:new Date()},$push:{editHistory:{editedAt:new Date(),editedBy:String(req.auth.sub),previousDate:old.date,previousParty:old.customerGlobalId,previousItems:old.items,previousBasicTotal:old.basicTotal}}},{session,new:true}).lean();
    if(!saved)throw invalid("Challan changed. Refresh and try again",409);
  });}finally{await session.endSession();}
  return ok(res,saved,"Challan updated; stock corrected");
}));
router.post("/:id/cancel",check("delete"),guard(async(req,res)=>{
  const {tenantKey,financialYear,Challan,StockMovement}=await fyModels(req);if(!isId(req.params.id))throw invalid("Invalid challan ID");
  const reason=clean(req.body?.reason).slice(0,1000);if(!reason)throw invalid("Cancellation reason is required");
  const session=await Challan.db.startSession();
  try{await session.withTransaction(async()=>{
    const doc=await Challan.findOneAndUpdate({_id:req.params.id,tenantKey,financialYear,status:"POSTED"},{$set:{status:"CANCELLED",cancelledAt:new Date(),cancelledBy:String(req.auth.sub),cancellationReason:reason}},{session,new:true});
    if(!doc)throw invalid("Active challan not found",404);
    for(const item of doc.items){const result=await Product.updateOne({_id:item.productId,tenantKey},{$inc:{currentStock:item.qty}},{session});if(result.matchedCount!==1)throw invalid("Product no longer exists; stock cancellation cannot be completed",409);}
    await StockMovement.deleteMany({tenantKey,financialYear,type:"CHALLAN_OUT",referenceId:doc.challanNo},{session});
  });}finally{await session.endSession();}
  return ok(res,{},"Challan cancelled and stock restored");
}));
router.get("/:id/pdf",(req,res,next)=>check(req.query.download==="1"?"download":"print")(req,res,next),guard(async(req,res)=>{
  const {tenantKey,financialYear,Challan}=await fyModels(req);if(!isId(req.params.id))throw invalid("Invalid challan ID");
  const c=await Challan.findOne({_id:req.params.id,tenantKey,financialYear}).lean();if(!c)throw invalid("Challan not found",404);
  const doc=new PDFDocument({size:"A4",margin:42,bufferPages:true});
  res.set("Content-Type","application/pdf");res.set("Content-Disposition",`${req.query.download==="1"?"attachment":"inline"}; filename="${c.challanNo.replace(/[^A-Za-z0-9-]/g,"-")}.pdf"`);doc.pipe(res);
  doc.fontSize(16).text(c.companyNameSnapshot||"",{align:"center"});doc.fontSize(20).text("STOCK CHALLAN",{align:"center"});doc.fontSize(10).text("INTERNAL STOCK MOVEMENT - NOT A TAX INVOICE",{align:"center"});doc.moveDown();
  if(c.status==="CANCELLED")doc.fontSize(16).text("CANCELLED");
  doc.fontSize(11).text(`DATE: ${new Date(c.date).toISOString().slice(0,10)}`).text(`PARTY NAME: ${c.customerNameSnapshot}`).text(`CHALLAN NO: ${c.challanNo}`).moveDown();
  const widths=[34,177,67,67,75,90], left=42, bottom=790;
  let y=doc.y;
  const drawRow=(cells,head=false)=>{
    doc.font(head?"Helvetica-Bold":"Helvetica").fontSize(9);
    const h=Math.max(26,...cells.map((v,i)=>doc.heightOfString(String(v),{width:widths[i]-10})+10));
    let x=left;
    for(let i=0;i<cells.length;i++){if(head)doc.rect(x,y,widths[i],h).fillAndStroke("#eef1f6","#dce1e9");else doc.rect(x,y,widths[i],h).stroke("#dce1e9");doc.fillColor("#111827").text(String(cells[i]),x+5,y+5,{width:widths[i]-10,align:i===1?"left":"center",lineBreak:true});x+=widths[i];}
    y+=h;doc.y=y;
  };
  const headings=["SL NO","PRODUCT NAME","GROSS QTY","NET QTY","SALE PRICE","PRODUCT TOTAL"];
  drawRow(headings,true);
  for(const [i,item] of c.items.entries()){
    const cells=[i+1,item.nameSnapshot||"",item.grossQty??(Number(item.qty)/(Number(item.qtyInBag)||1)),item.qty,Number(item.basicRate).toFixed(2),Number(item.basicTotal).toFixed(2)];
    doc.font("Helvetica").fontSize(9);
    const height=Math.max(26,...cells.map((v,j)=>doc.heightOfString(String(v),{width:widths[j]-10})+10));
    if(y+height>bottom){doc.addPage();y=42;drawRow(headings,true);}
    drawRow(cells);
  }
  if(y+36>bottom){doc.addPage();y=42;}
  doc.font("Helvetica-Bold").fontSize(12).fillColor("#111827").text(`GRAND TOTAL: INR ${Number(c.basicTotal).toFixed(2)}`,left,y+12,{width:510,align:"right"});
  doc.end();
}));
export default router;
