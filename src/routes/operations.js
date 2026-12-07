import {lookupCustomerGst} from "../services/customerGstLookupService.js";
import express from "express";
import crypto from "node:crypto";
import multer from "multer";
import { Transporter, GlobalTransporterMaster, GlobalTransporterStation, GlobalTransporterLane, Territory, Pincode, CompanyProfile, CustomerLink, User, Employee, Lead } from "../models/index.js";
import { requireAuth } from "../middleware/auth.js";
import { ok, fail, pageMeta } from "../utils/http.js";
import { readRows, resolveColumns, valueFor, cleanText } from "../utils/bulkSpreadsheet.js";
import { matchCustomerTransporters } from "../services/customerTransporterMatchingService.js";

const router=express.Router();router.use(requireAuth);
router.use((req,res,next)=>{if(req.auth?.role==="MASTER"||(req.auth?.apps||[]).includes("dms"))return next();return fail(res,"DMS access required",403);});
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:30*1024*1024}});
const upper=v=>cleanText(v).toUpperCase();

const regexSafe=v=>cleanText(v).replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
const stationIdFor=(globalId,name,pincode)=>`GTS-${crypto.createHash("sha1").update(`${globalId}|${cleanText(name).toLowerCase()}|${cleanText(pincode)}`).digest("hex").slice(0,12).toUpperCase()}`;
const globalKeyFor=(name,mobile="",address="")=>crypto.createHash("sha1").update(`${cleanText(name).toLowerCase()}|${cleanText(mobile)}|${cleanText(address).toLowerCase()}`).digest("hex");
const globalIdFor=key=>`GTR-${key.slice(0,12).toUpperCase()}`;
async function geoFromPincode(pincode){
  const pin=String(pincode||"").replace(/\D/g,"").slice(0,6);if(pin.length!==6)return {pincode:pin};
  const row=await Pincode.findOne({pincode:pin,status:{$ne:"INACTIVE"}}).sort({area:1}).lean();
  return {pincode:pin,area:cleanText(row?.area),city:cleanText(row?.city||row?.area),district:cleanText(row?.district),state:cleanText(row?.state)};
}
async function companyBaseLocation(tenantKey){
  const profile=await CompanyProfile.findOne({tenantKey}).select("pincode city state registeredAddress").lean();
  if(!profile)throw Object.assign(new Error("Company Profile not found"),{statusCode:400});
  const pincode=String(profile.pincode||"").replace(/\D/g,"").slice(0,6);
  if(pincode.length!==6)throw Object.assign(new Error("Set the Superadmin / Company pincode in Company Profile before creating transporters"),{statusCode:400});
  const geo=await geoFromPincode(pincode);
  const city=cleanText(profile.city||geo.city);
  if(!city)throw Object.assign(new Error("Set the Superadmin / Company city in Company Profile before creating transporters"),{statusCode:400});
  return {pincode,city,state:cleanText(profile.state||geo.state),address:cleanText(profile.registeredAddress)};
}
async function transporterPayloadWithCompanyBase(tenantKey,payload={}){
  const base=await companyBaseLocation(tenantKey);
  const supplied=(payload.stations||[])[0]||{};
  const pins=[...new Set((Array.isArray(supplied.servicePincodes)?supplied.servicePincodes:[])
    .map(x=>String(x||"").replace(/\D/g,"").slice(0,6))
    .filter(x=>x.length===6))];
  const geoRows=pins.length?await Pincode.find({pincode:{$in:pins},status:{$ne:"INACTIVE"}}).select("pincode city state area").lean():[];
  const lookup=new Map();for(const row of geoRows){if(!lookup.has(row.pincode))lookup.set(row.pincode,[]);lookup.get(row.pincode).push(row);}
  const serviceAreas=pins.map((pin,index)=>{
    const candidates=lookup.get(pin)||[];
    if(!candidates.length)throw Object.assign(new Error(`Service PIN ${pin} does not exist in Global PIN Master`),{statusCode:400});
    const suppliedCity=cleanText((supplied.serviceCities||[])[index]);
    const suppliedState=cleanText((supplied.serviceStates||[])[index]);
    const match=candidates.find(r=>(!suppliedCity||cleanText(r.city).toLowerCase()===suppliedCity.toLowerCase())&&(!suppliedState||cleanText(r.state).toLowerCase()===suppliedState.toLowerCase()));
    const geo=match||candidates[0];
    return {pincode:pin,city:cleanText(geo.city||geo.area),state:cleanText(geo.state)};
  });
  return {
    ...payload,
    address:cleanText(payload.address), contactPerson:cleanText(payload.contactPerson), mobile:cleanText(payload.mobile),
    baseStation:{...base},
    stations:[{
      name:`${base.city} - ${base.pincode}`,
      type:"BOTH",
      address:base.address,
      pincode:base.pincode,
      city:base.city,
      state:base.state,
      servicePincodes:serviceAreas.map(x=>x.pincode),
      serviceCities:serviceAreas.map(x=>x.city),
      serviceStates:serviceAreas.map(x=>x.state),
      contacts:Array.isArray(supplied.contacts)?supplied.contacts:[],
    }],
  };
}
async function ensureGlobalTransporterFromCompany(payload={}){
  const name=cleanText(payload.name);if(!name)throw Object.assign(new Error("Transporter name is required"),{statusCode:400});
  const firstStation=(payload.stations||[])[0]||{};const firstContact=(firstStation.contacts||[])[0]||{};
  let global=payload.globalTransporterId?await GlobalTransporterMaster.findOne({globalTransporterId:payload.globalTransporterId}):null;
  if(!global){
    const key=globalKeyFor(name,firstContact.phone,firstStation.address);const gid=globalIdFor(key);
    global=await GlobalTransporterMaster.findOne({$or:[{globalTransporterId:gid},{masterKey:key}]});
    if(!global)global=new GlobalTransporterMaster({masterKey:key,globalTransporterId:gid});
  }
  global.name=name;global.address=cleanText(payload.address||firstStation.address||global.address);global.pincode=cleanText(firstStation.pincode||global.pincode);global.contactPerson=cleanText(payload.contactPerson||firstContact.name||global.contactPerson);global.mobile=cleanText(payload.mobile||firstContact.phone||global.mobile);global.email=cleanText(firstContact.email||global.email).toLowerCase();
  const geo=await geoFromPincode(firstStation.pincode);const cat=[cleanText(firstStation.name),geo.city].filter(Boolean);global.categories=[...new Set([...(global.categories||[]),...cat])];global.directoryGroups=[...new Set([...(global.directoryGroups||[]),geo.state].filter(Boolean))];global.sourceName=global.sourceName||"Rupioo DMS";global.status="ACTIVE";await global.save();
  for(const st of payload.stations||[]){
    if(!cleanText(st.name)&&!cleanText(st.pincode))continue;const g=await geoFromPincode(st.pincode);const sid=stationIdFor(global.globalTransporterId,st.name||g.city||name,st.pincode);
    await GlobalTransporterStation.findOneAndUpdate({stationId:sid},{$set:{stationId:sid,globalTransporterId:global.globalTransporterId,name:cleanText(st.name||g.city||name),stationType:upper(st.type||"BOTH"),address:cleanText(st.address),pincode:g.pincode||cleanText(st.pincode),area:g.area||"",city:g.city||cleanText(st.city),district:g.district||"",state:g.state||cleanText(st.state),contacts:Array.isArray(st.contacts)?st.contacts:[],servicePincodes:[...new Set((Array.isArray(st.servicePincodes)?st.servicePincodes:[]).map(x=>String(x).replace(/\D/g,"").slice(0,6)).filter(Boolean))],serviceCities:[...new Set((Array.isArray(st.serviceCities)?st.serviceCities:[]).map(cleanText).filter(Boolean))],serviceStates:[...new Set((Array.isArray(st.serviceStates)?st.serviceStates:[]).map(cleanText).filter(Boolean))],status:"ACTIVE"}},{upsert:true,new:true,setDefaultsOnInsert:true});
  }
  return global;
}

// Global PIN master is the only source of service cities/pincodes.
router.get("/transporters/service-cities",async(req,res)=>{
 try{
  const q=cleanText(req.query.q||"").slice(0,100),tokens=[...new Set(q.split(/[^\p{L}\p{N}]+/u).filter(Boolean))].slice(0,8);
  if(q.length<2||!tokens.length)return ok(res,{items:[]});
  const fields=["pincode","area","city","district","state","country"];
  const search=async(words)=>{
   const match={$and:words.map(word=>({$or:fields.map(field=>({[field]:{$regex:regexSafe(word),$options:"i"}}))})),status:{$ne:"INACTIVE"}};
   const score=(field,weight)=>({$cond:[{$regexMatch:{input:{$ifNull:[`$${field}`,""]},regex:`^${regexSafe(q)}$`,options:"i"}},weight,0]});
   return Pincode.aggregate([
    {$match:match},{$addFields:{rank:{$add:[score("pincode",120),score("city",100),score("area",90),score("district",60),score("state",40),...tokens.flatMap(word=>["city","area","pincode","district","state"].map((field,i)=>({$cond:[{$regexMatch:{input:{$ifNull:[`$${field}`,""]},regex:`^${regexSafe(word)}`,options:"i"}},[12,10,15,6,4][i],0]})))]}}},
    {$sort:{rank:-1,pincode:1,area:1}},{$group:{_id:{city:"$city",district:"$district",state:"$state"},rank:{$max:"$rank"},pins:{$addToSet:"$pincode"},example:{$first:{pincode:"$pincode",area:"$area",city:"$city",district:"$district",state:"$state"}}}},
    {$sort:{rank:-1,"_id.city":1,"_id.state":1}},{$limit:50},{$project:{_id:0,city:"$_id.city",district:"$_id.district",state:"$_id.state",rank:1,count:{$size:"$pins"},example:1}}
   ]).option({maxTimeMS:8000});
  };
  let groups=await search(tokens);
  // Prefix fallback for incomplete or misspelled words; no guessed PIN codes.
  if(!groups.length&&tokens.some(x=>x.length>=5&&!/^\d+$/.test(x)))groups=await search(tokens.map(x=>x.length>=5&&!/^\d+$/.test(x)?x.slice(0,Math.max(3,x.length-2)):x));
  const pinQuery=tokens.some(x=>/^\d{3,6}$/.test(x));
  const items=[];
  for(const g of groups){
   if(!g.city||!g.state)continue;
   const ex=g.example;
   const areaMatch=tokens.some(t=>ex?.area?.toLowerCase().includes(t.toLowerCase())&&!g.city.toLowerCase().includes(t.toLowerCase())&&!g.district?.toLowerCase().includes(t.toLowerCase())&&!g.state.toLowerCase().includes(t.toLowerCase()));
   if((pinQuery||areaMatch)&&ex?.pincode)items.push({...ex,kind:"PIN",count:1,rank:g.rank+1});
   if(!pinQuery)items.push({city:g.city,district:g.district,state:g.state,kind:"CITY",count:g.count,rank:g.rank});
  }
  // For PIN queries, expose all matching individual PINs, not just one per city.
  if(pinQuery){const filter={status:{$ne:"INACTIVE"},$and:tokens.map(word=>({$or:fields.map(field=>({[field]:{$regex:regexSafe(word),$options:"i"}}))}))};const pins=await Pincode.find(filter).select("pincode area city district state").sort({pincode:1,area:1}).limit(150).lean();for(const r of pins)items.push({...r,kind:"PIN",count:1,rank:r.pincode===q?1000:0});}
  const ranked=items.sort((a,b)=>b.rank-a.rank);const seen=new Set();return ok(res,{items:ranked.filter(x=>{const key=x.kind==="PIN"?`PIN:${x.pincode}`:`CITY:${x.city}|${x.district}|${x.state}`;if(seen.has(key))return false;seen.add(key);return true;}).slice(0,50)});
 }catch(e){return fail(res,e.message||"PIN search failed",400);}
});
router.post("/transporters/service-city-pincodes",async(req,res)=>{
  const city=cleanText(req.body?.city),district=cleanText(req.body?.district),state=cleanText(req.body?.state);
  if(!city||!state)return fail(res,"Choose a city and state from the PIN master",400);
  const filter={city:{$regex:`^${regexSafe(city)}$`,$options:"i"},state:{$regex:`^${regexSafe(state)}$`,$options:"i"},status:{$ne:"INACTIVE"}};
  if(district)filter.district={$regex:`^${regexSafe(district)}$`,$options:"i"};
  const rows=await Pincode.find(filter).select("pincode").lean();
  const pincodes=[...new Set(rows.map(r=>String(r.pincode)).filter(pin=>/^\d{6}$/.test(pin)))].sort();
  if(!pincodes.length)return fail(res,"No pincodes found for this city in Global PIN Master",404);
  if(pincodes.length>10000)return fail(res,"City coverage is too large; split by district",400);
  return ok(res,{city,district,state,pincodes,count:pincodes.length});
});

router.get("/transporters",async(req,res)=>{
  const page=Math.max(1,Number(req.query.page||1)),limit=Math.min(200,Math.max(10,Number(req.query.limit||50))),q=cleanText(req.query.q),filter={tenantKey:req.auth.tenantKey};
  if(req.query.status)filter.status=req.query.status;

  if(q){
    const safe=regexSafe(q);
    filter.$or=[
      {name:new RegExp(safe,"i")},
      {gstin:new RegExp(safe,"i")},
      {pan:new RegExp(safe,"i")},
      {"stations.name":new RegExp(safe,"i")},
      {"stations.pincode":new RegExp(`^${safe}`,"i")},
      {"stations.city":new RegExp(safe,"i")},
      {"stations.servicePincodes":new RegExp(`^${safe}`,"i")},
      {"stations.serviceCities":new RegExp(safe,"i")},
      {"stations.contacts.phone":new RegExp(safe,"i")},
    ];
  }

  const[localItems,total]=await Promise.all([
    Transporter.find(filter).sort({name:1}).skip((page-1)*limit).limit(limit).lean(),
    Transporter.countDocuments(filter),
  ]);
  let listBase=null;
  try{listBase=await companyBaseLocation(req.auth.tenantKey);}catch{listBase=null;}

  // Backward compatibility: transporter rows saved before tenant-local
  // servicePincodes/serviceCities existed kept their coverage in the Global
  // Transporter Station. Borrow only the global station that has the same base
  // pincode as this Superadmin's local station. New/edited rows remain fully
  // tenant-local.
  const legacyRows=localItems.filter(row=>!(row.stations||[]).some(station=>(station.servicePincodes||[]).length||(station.serviceCities||[]).length));
  const legacyGids=[...new Set(legacyRows.map(row=>row.globalTransporterId).filter(Boolean))];
  const legacyGlobalStations=legacyGids.length?await GlobalTransporterStation.find({globalTransporterId:{$in:legacyGids},status:"ACTIVE"}).lean():[];
  for(const row of legacyRows){
    const localBase=(row.stations||[])[0]||{};
    const basePin=String(localBase.pincode||"").replace(/\D/g,"").slice(0,6);
    const candidates=legacyGlobalStations.filter(station=>station.globalTransporterId===row.globalTransporterId);
    const source=candidates.find(station=>String(station.pincode||"").replace(/\D/g,"").slice(0,6)===basePin)||(candidates.length===1?candidates[0]:null);
    if(!source)continue;
    row.stations=[{...localBase,city:cleanText(localBase.city||source.city),state:cleanText(localBase.state||source.state),servicePincodes:Array.isArray(source.servicePincodes)?source.servicePincodes:[],serviceCities:Array.isArray(source.serviceCities)?source.serviceCities:[],serviceStates:Array.isArray(source.serviceStates)?source.serviceStates:[]}];
  }

  const allPins=[...new Set(localItems.flatMap(row=>(row.stations||[]).flatMap(station=>[...(station.servicePincodes||[])]))
    .map(pin=>String(pin||"").replace(/\D/g,"").slice(0,6))
    .filter(pin=>pin.length===6))];
  const geoRows=allPins.length?await Pincode.find({pincode:{$in:allPins},status:{$ne:"INACTIVE"}}).sort({pincode:1,area:1}).lean():[];
  const geoByPin=new Map();
  for(const geo of geoRows){if(!geoByPin.has(geo.pincode))geoByPin.set(geo.pincode,geo);}

  const items=localItems.map(row=>{
    const stations=row.stations||[];
    const primary=stations[0]||{};
    const servicePincodes=[...new Set(stations.flatMap(station=>Array.isArray(station.servicePincodes)?station.servicePincodes:[])
      .map(pin=>String(pin||"").replace(/\D/g,"").slice(0,6))
      .filter(pin=>pin.length===6))];
    const serviceAreas=servicePincodes.map(pincode=>{
      const geo=geoByPin.get(pincode)||{};
      const source=stations.find(station=>(station.servicePincodes||[]).includes(pincode))||{};
      const serviceIndex=(source.servicePincodes||[]).indexOf(pincode);
      return {
        pincode,
        city:cleanText(geo.city||geo.area||(serviceIndex>=0?(source.serviceCities||[])[serviceIndex]:"")),
        state:cleanText(geo.state||(serviceIndex>=0?(source.serviceStates||[])[serviceIndex]:"")),
      };
    });
    return {
      ...row,
      baseStation:[cleanText(listBase?.city||primary.city||primary.name),String(listBase?.pincode||primary.pincode||"").replace(/\D/g,"").slice(0,6)].filter(Boolean).join(" - "),
      baseStationCity:cleanText(listBase?.city||primary.city||primary.name),
      baseStationPincode:String(listBase?.pincode||primary.pincode||"").replace(/\D/g,"").slice(0,6),
      servicePincodes,
      serviceCities:[...new Set(serviceAreas.map(area=>area.city).filter(Boolean))],
      serviceAreas,
    };
  });

  ok(res,{items,meta:pageMeta(page,limit,total)});
});

router.get("/transporters/customer-match",async(req,res)=>{
  try{
    const result=await matchCustomerTransporters({tenantKey:req.auth.tenantKey,pincode:req.query.pincode||"",city:req.query.city||""});
    return ok(res,result);
  }catch(e){return fail(res,e.message||"Unable to match transporters",e.statusCode||400);}
});

router.get("/transporters/global-search",async(req,res)=>{
  const q=cleanText(req.query.q);if(q.length<2)return ok(res,{items:[]});const safe=regexSafe(q);
  const filter={status:"ACTIVE",$or:[{name:new RegExp(safe,"i")},{address:new RegExp(safe,"i")},{contactPerson:new RegExp(safe,"i")},{mobile:new RegExp(safe,"i")},{email:new RegExp(safe,"i")},{directoryGroups:new RegExp(safe,"i")},{categories:new RegExp(safe,"i")}]};
  const items=await GlobalTransporterMaster.find(filter).sort({name:1}).limit(30).lean();ok(res,{items});
});

router.get("/transporters/service-match",async(req,res)=>{
  const pincode=String(req.query.pincode||"").replace(/\D/g,"").slice(0,6),city=cleanText(req.query.city),state=cleanText(req.query.state);
  if(!pincode&&!city&&!state)return ok(res,{items:[]});
  const primaryOr=[];if(pincode){primaryOr.push({pincode},{servicePincodes:pincode});}if(city){const r=new RegExp(`^${regexSafe(city)}$`,"i");primaryOr.push({city:r},{serviceCities:r},{name:r});}
  let stations=primaryOr.length?await GlobalTransporterStation.find({status:"ACTIVE",stationType:{$in:["DELIVERY","BOTH"]},$or:primaryOr}).limit(500).lean():[];
  if(!stations.length&&state){const r=new RegExp(`^${regexSafe(state)}$`,"i");stations=await GlobalTransporterStation.find({status:"ACTIVE",stationType:{$in:["DELIVERY","BOTH"]},$or:[{state:r},{serviceStates:r}]}).limit(250).lean();}
  const byGlobal=new Map();for(const st of stations){let score=0;if(pincode&&st.pincode===pincode)score=100;else if(pincode&&(st.servicePincodes||[]).includes(pincode))score=95;else if(city&&String(st.city||"").toLowerCase()===city.toLowerCase())score=85;else if(city&&(st.serviceCities||[]).some(x=>String(x).toLowerCase()===city.toLowerCase()))score=80;else if(state&&String(st.state||"").toLowerCase()===state.toLowerCase())score=55;else score=40;const arr=byGlobal.get(st.globalTransporterId)||[];arr.push({...st,_score:score});byGlobal.set(st.globalTransporterId,arr);}
  let gids=[...byGlobal.keys()];
  if(!gids.length){
    const fallbackOr=[];if(city){const r=new RegExp(regexSafe(city),"i");fallbackOr.push({categories:r},{directoryGroups:r},{address:r});}if(state){const r=new RegExp(regexSafe(state),"i");fallbackOr.push({directoryGroups:r},{address:r});}if(pincode)fallbackOr.push({pincode});
    const fallback=await GlobalTransporterMaster.find({status:"ACTIVE",$or:fallbackOr}).limit(60).lean();for(const g of fallback){byGlobal.set(g.globalTransporterId,[]);}gids=fallback.map(x=>x.globalTransporterId);
  }
  const [globals,locals,bookingStations]=await Promise.all([
    GlobalTransporterMaster.find({globalTransporterId:{$in:gids},status:"ACTIVE"}).lean(),
    Transporter.find({tenantKey:req.auth.tenantKey,globalTransporterId:{$in:gids},status:{$ne:"INACTIVE"}}).lean(),
    GlobalTransporterStation.find({globalTransporterId:{$in:gids},status:"ACTIVE",stationType:{$in:["BOOKING","BOTH"]}}).lean()
  ]);
  const localMap=new Map(locals.map(x=>[x.globalTransporterId,x]));const bookingMap=new Map();for(const st of bookingStations){const a=bookingMap.get(st.globalTransporterId)||[];a.push(st);bookingMap.set(st.globalTransporterId,a);}
  const items=globals.map(g=>{const delivery=(byGlobal.get(g.globalTransporterId)||[]).sort((a,b)=>b._score-a._score);const score=delivery[0]?._score||35;return {_id:g._id,globalTransporterId:g.globalTransporterId,name:g.name,address:g.address,mobile:g.mobile,email:g.email,score,localTransporterId:localMap.get(g.globalTransporterId)?._id||"",needsImport:!localMap.has(g.globalTransporterId),deliveryStations:delivery.slice(0,20),bookingStations:(bookingMap.get(g.globalTransporterId)||[]).slice(0,20)};}).sort((a,b)=>b.score-a.score||a.name.localeCompare(b.name)).slice(0,80);
  ok(res,{items,destination:{pincode,city,state}});
});

router.get("/transporters/:globalId/stations",async(req,res)=>{
  const items=await GlobalTransporterStation.find({globalTransporterId:req.params.globalId,status:"ACTIVE"}).sort({state:1,city:1,name:1}).lean();ok(res,{items});
});

router.post("/transporters/import-global/:id",async(req,res)=>{
  const g=await GlobalTransporterMaster.findOne({_id:req.params.id,status:"ACTIVE"}).lean();if(!g)return fail(res,"Global transporter not found",404);
  const gst=await GlobalTransporterStation.find({globalTransporterId:g.globalTransporterId,status:"ACTIVE"}).lean();
  const stations=gst.map(st=>({name:st.name,type:st.stationType,address:st.address,pincode:st.pincode,latitude:st.latitude,longitude:st.longitude,contacts:st.contacts||[]}));
  if(!stations.length&&((g.categories||[]).length||g.address||g.pincode))stations.push({name:(g.categories||[])[0]||g.address||g.name,type:"BOTH",address:g.address||"",pincode:g.pincode||"",contacts:(g.contactPerson||g.mobile||g.email)?[{name:g.contactPerson||"",designation:"",phone:g.mobile||g.landline||"",email:g.email||"",active:true}]:[]});
  const set={tenantKey:req.auth.tenantKey,globalTransporterId:g.globalTransporterId,name:g.name,stations,status:"ACTIVE"};
  let t=await Transporter.findOne({tenantKey:req.auth.tenantKey,globalTransporterId:g.globalTransporterId});if(t){t.set(set);await t.save();return ok(res,t,"Global transporter refreshed in company list");}
  t=await Transporter.create({...set,paymentTerms:"",freightNotes:""});return ok(res,t,"Global transporter added to company list",201);
});

router.post("/transporters",async(req,res)=>{
  if(!req.body.name)return fail(res,"Transporter name is required");
  try{const payload=await transporterPayloadWithCompanyBase(req.auth.tenantKey,req.body);const global=await ensureGlobalTransporterFromCompany(payload);const t=await Transporter.create({...payload,globalTransporterId:global.globalTransporterId,tenantKey:req.auth.tenantKey});ok(res,t,"Transporter created and added to Global MASTER",201);}catch(e){return fail(res,e.message||"Unable to create transporter",e.statusCode||400);}
});

router.post("/transporters/bulk-upload",upload.single("file"),async(req,res)=>{
 if(!req.file?.buffer)return fail(res,"Excel/CSV file is required",400);
 let rows;try{rows=readRows(req.file.buffer,{preserveText:true})}catch{return fail(res,"Unable to read file",400)}
 if(!rows.length)return fail(res,"No rows found",400);
 const fields=[{key:"name",label:"Transporter Name"},{key:"gstin",label:"GST No.",aliases:["GSTIN","GST Number"]},{key:"address",label:"Address",aliases:["Station Address"]},{key:"contactPerson",label:"Contact Person",aliases:["contactName"]},{key:"mobile",label:"Contact No.",aliases:["phone","mobile","Contact Number"]},{key:"pincodes",label:"Pincode",aliases:["Pincodes","Service Pincodes"]}],cols=resolveColumns(rows[0],fields);
 let inserted=0,updated=0;const errors=[];
 // A small concurrency limit keeps provider requests and database writes bounded.
 const processRow=async(raw,index)=>{try{
   const row=Object.fromEntries(fields.map(f=>[f.key,valueFor(raw,cols[f.key])||""]));
   if(!row.name)throw new Error("Transporter Name is required");
   const pins=[...new Set(row.pincodes.split(/[,;\s]+/).filter(Boolean))];
   if(!pins.length||pins.some(p=>!/^\d{6}$/.test(p)))throw new Error("Enter six-digit pincodes separated by commas or semicolons");
   if(row.gstin){const gst=await lookupCustomerGst(row.gstin);row.address=row.address||gst.principalAddress||"";}
   const payload=await transporterPayloadWithCompanyBase(req.auth.tenantKey,{name:row.name,gstin:upper(row.gstin),address:row.address,contactPerson:row.contactPerson,mobile:row.mobile,status:"ACTIVE",stations:[{servicePincodes:pins}]});
   const global=await ensureGlobalTransporterFromCompany(payload);
   const result=await Transporter.updateOne({tenantKey:req.auth.tenantKey,...(row.gstin?{gstin:upper(row.gstin)}:{name:row.name})},{$set:{...payload,globalTransporterId:global.globalTransporterId},$setOnInsert:{tenantKey:req.auth.tenantKey}},{upsert:true,runValidators:true});
   if(result.upsertedCount)inserted++;else updated++;
 }catch(e){errors.push({row:index+2,error:e.message})}};
 for(let index=0;index<rows.length;index+=4)await Promise.all(rows.slice(index,index+4).map((row,offset)=>processRow(row,index+offset)));
 return ok(res,{received:rows.length,valid:inserted+updated,inserted,updated,invalid:errors.length,errors},"Transporter upload completed");
});
router.post("/transporters/bulk-edit",async(req,res)=>{const ids=(req.body.selection?.ids||[]).filter(Boolean);if(!ids.length)return fail(res,"Select at least one transporter",400);const allowed=["paymentTerms","freightNotes","status"];const changes={};for(const k of allowed)if(req.body.changes?.[k]!==undefined&&req.body.changes[k]!=="")changes[k]=k==="status"?upper(req.body.changes[k]):req.body.changes[k];if(!Object.keys(changes).length)return fail(res,"Enter at least one value to change",400);const result=await Transporter.updateMany({_id:{$in:ids},tenantKey:req.auth.tenantKey},{$set:changes});ok(res,{matched:result.matchedCount,updated:result.modifiedCount},`${result.modifiedCount} transporter(s) updated`);});
async function hardDeleteLocalTransporters(tenantKey, ids = []) {
  const rows = await Transporter.find({ _id: { $in: ids }, tenantKey }).lean();
  if (!rows.length) return { deleted: 0 };

  const localIds = rows.map((row) => String(row._id));

  // Remove only tenant-local customer mapping references. Global transporter
  // identity/stations and historical invoice snapshots are intentionally kept.
  const affectedCustomers = await CustomerLink.find({
    tenantKey,
    $or: [
      { "assignedTransporters.transporterId": { $in: localIds } },
      { assignedTransport: { $in: localIds } },
    ],
  }).lean();

  if (affectedCustomers.length) {
    const deletedSet = new Set(localIds);
    await CustomerLink.bulkWrite(
      affectedCustomers.map((customer) => {
        const remaining = (customer.assignedTransporters || []).filter(
          (item) => !deletedSet.has(cleanText(item?.transporterId)),
        );
        const first = remaining[0] || null;
        return {
          updateOne: {
            filter: { _id: customer._id, tenantKey },
            update: {
              $set: {
                assignedTransporters: remaining,
                transporterMatchType: remaining.length
                  ? cleanText(customer.transporterMatchType || first?.matchType || "CITY")
                  : "NONE",
                transporterMappedAt: new Date(),
                assignedTransport: cleanText(first?.transporterId),
                assignedTransportGlobalId: cleanText(first?.globalTransporterId),
                assignedTransportBookingStationId: cleanText(first?.stationId),
                assignedTransportDeliveryStationId: "",
              },
            },
          },
        };
      }),
    );
  }

  const result = await Transporter.deleteMany({ _id: { $in: ids }, tenantKey });
  return { deleted: result.deletedCount || 0 };
}

router.post("/transporters/bulk-delete",async(req,res)=>{
  const ids=(req.body.selection?.ids||[]).filter(Boolean);
  if(!ids.length)return fail(res,"Select at least one transporter",400);
  try{
    const result=await hardDeleteLocalTransporters(req.auth.tenantKey,ids);
    return ok(res,{deleted:result.deleted,hard:true},`${result.deleted} transporter(s) permanently deleted`);
  }catch(e){return fail(res,e.message||"Unable to delete transporters",e.statusCode||400);}
});
router.put("/transporters/:id",async(req,res)=>{const current=await Transporter.findOne({_id:req.params.id,tenantKey:req.auth.tenantKey});if(!current)return fail(res,"Transporter not found",404);try{const payload=await transporterPayloadWithCompanyBase(req.auth.tenantKey,{...req.body,globalTransporterId:req.body.globalTransporterId||current.globalTransporterId});const global=await ensureGlobalTransporterFromCompany(payload);current.set({...payload,globalTransporterId:global.globalTransporterId});await current.save();ok(res,current,"Transporter updated and Global MASTER stations synced");}catch(e){return fail(res,e.message||"Unable to update transporter",e.statusCode||400);}});
router.delete("/transporters/:id",async(req,res)=>{
  try{
    const result=await hardDeleteLocalTransporters(req.auth.tenantKey,[req.params.id]);
    if(!result.deleted)return fail(res,"Transporter not found",404);
    return ok(res,{deleted:true,hard:true},"Transporter permanently deleted");
  }catch(e){return fail(res,e.message||"Unable to delete transporter",e.statusCode||400);}
});

router.get("/territories",async(req,res)=>{
  const page=Math.max(1,Number(req.query.page||1)),limit=Math.min(200,Math.max(10,Number(req.query.limit||50))),q=cleanText(req.query.q),filter={tenantKey:req.auth.tenantKey};if(req.query.status)filter.status=req.query.status;if(q)filter.$or=[{name:new RegExp(q,"i")},{pincodes:new RegExp(q,"i")}];
  const[items,total]=await Promise.all([Territory.find(filter).sort({name:1}).skip((page-1)*limit).limit(limit).lean(),Territory.countDocuments(filter)]);ok(res,{items,meta:pageMeta(page,limit,total)});
});
router.post("/territories",async(req,res)=>{if(!req.body.name)return fail(res,"Territory name is required");const t=await Territory.create({...req.body,tenantKey:req.auth.tenantKey,pincodes:(req.body.pincodes||[]).map(String)});ok(res,t,"Territory created",201);});
router.post("/territories/bulk-upload",upload.single("file"),async(req,res)=>{
  if(!req.file?.buffer)return fail(res,"Excel/CSV file is required",400);let rows;try{rows=readRows(req.file.buffer);}catch{return fail(res,"Unable to read Excel/CSV file",400);}if(!rows.length)return fail(res,"Uploaded file has no rows",400);
  const fields=[{key:"name",label:"Territory Name",required:true},{key:"pincodes",label:"Pincodes"},{key:"userId",label:"Primary Salesperson ID"},{key:"managerId",label:"Manager ID"},{key:"status",label:"Status"}];const cols=resolveColumns(rows[0],fields);if(!cols.name)return fail(res,"Missing column: Territory Name",400);const errors=[],ops=[];
  for(let i=0;i<rows.length;i++){
    const r={};for(const f of fields){const v=valueFor(rows[i],cols[f.key],f.type);if(v!==undefined&&v!=="")r[f.key]=v;}if(!r.name){if(errors.length<100)errors.push({row:i+2,error:"Territory Name is required"});continue;}const pins=String(r.pincodes||"").split(/[,;\s]+/).map(x=>x.trim()).filter(Boolean);if(pins.length){const count=await Pincode.countDocuments({pincode:{$in:pins}});if(count===0){if(errors.length<100)errors.push({row:i+2,error:"None of the supplied pincodes exist in MASTER"});continue;}}
    ops.push({updateOne:{filter:{tenantKey:req.auth.tenantKey,name:r.name},update:{$set:{tenantKey:req.auth.tenantKey,name:r.name,pincodes:pins,userId:r.userId||"",managerId:r.managerId||"",status:upper(r.status||"ACTIVE"),updatedAt:new Date()},$setOnInsert:{createdAt:new Date()}},upsert:true}});
  }
  let inserted=0,updated=0;for(let i=0;i<ops.length;i+=500){const r=await Territory.bulkWrite(ops.slice(i,i+500),{ordered:false});inserted+=r.upsertedCount||0;updated+=r.modifiedCount||0;}ok(res,{received:rows.length,valid:ops.length,inserted,updated,invalid:errors.length,errors},"Territory bulk upload completed");
});
router.post("/territories/bulk-edit",async(req,res)=>{const ids=(req.body.selection?.ids||[]).filter(Boolean);if(!ids.length)return fail(res,"Select at least one territory",400);const allowed=["userId","managerId","status"];const changes={};for(const k of allowed)if(req.body.changes?.[k]!==undefined&&req.body.changes[k]!=="")changes[k]=k==="status"?upper(req.body.changes[k]):req.body.changes[k];if(!Object.keys(changes).length)return fail(res,"Enter at least one value to change",400);const result=await Territory.updateMany({_id:{$in:ids},tenantKey:req.auth.tenantKey},{$set:changes});ok(res,{matched:result.matchedCount,updated:result.modifiedCount},`${result.modifiedCount} territory(s) updated`);});
async function territoryDeleteConflict(tenantKey,ids){return (await Promise.all([CustomerLink,User,Employee,Lead].map(Model=>Model.exists({tenantKey,territoryId:{$in:ids.map(String)}})))).some(Boolean);}
router.post("/territories/bulk-delete",async(req,res)=>{const ids=(req.body.selection?.ids||[]).filter(Boolean);if(!ids.length)return fail(res,"Select at least one territory",400);if(await territoryDeleteConflict(req.auth.tenantKey,ids))return fail(res,"Selected territory is assigned to a record",409);const result=await Territory.deleteMany({_id:{$in:ids},tenantKey:req.auth.tenantKey});ok(res,{deleted:result.deletedCount},`${result.deletedCount} territory(s) permanently deleted`);});
router.put("/territories/:id",async(req,res)=>{const payload={...req.body};if(payload.pincodes)payload.pincodes=payload.pincodes.map(String);const t=await Territory.findOneAndUpdate({_id:req.params.id,tenantKey:req.auth.tenantKey},payload,{new:true,runValidators:true});if(!t)return fail(res,"Territory not found",404);ok(res,t,"Territory updated");});
router.delete("/territories/:id",async(req,res)=>{if(await territoryDeleteConflict(req.auth.tenantKey,[req.params.id]))return fail(res,"Territory is assigned to a record",409);const t=await Territory.findOneAndDelete({_id:req.params.id,tenantKey:req.auth.tenantKey});if(!t)return fail(res,"Territory not found",404);ok(res,{deleted:true},"Territory permanently deleted");});
export default router;
