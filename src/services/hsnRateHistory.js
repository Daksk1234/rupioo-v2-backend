import {Hsn} from "../models/index.js";

// Effective dates are Indian calendar dates, compared as ISO date-only strings.
export function gstDate(value = new Date()) {
  if(typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value))return value.slice(0,10);
  const date=new Date(value);
  if(Number.isNaN(date.getTime()))throw new Error("A valid effective date is required");
  return new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Kolkata",year:"numeric",month:"2-digit",day:"2-digit"}).format(date);
}
export function validGstDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10)===value;
}
export function hsnRateOnDate(hsn, date) {
  const day=gstDate(date);
  const history=(hsn.rateHistory||[]).filter(row=>validGstDate(row.effectiveFrom)).sort((a,b)=>a.effectiveFrom.localeCompare(b.effectiveFrom));
  const current=history.filter(row=>row.effectiveFrom<=day).at(-1);
  const gstRate=Number(current?.gstRate??hsn.gstRate??0),cessRate=Number(current?.cessRate??hsn.cessRate??0);
  return {...hsn,gstRate,cgstRate:gstRate/2,sgstRate:gstRate/2,igstRate:gstRate,cessRate,
    baseGstRate:Number(hsn.gstRate||0),rateDate:day,rateEffectiveFrom:current?.effectiveFrom||null,
    nextRate:history.find(row=>row.effectiveFrom>day)||null};
}
export async function hsnRecordsForCodes(codes) {
  const unique=[...new Set(codes.map(code=>String(code||"").trim().toUpperCase()).filter(Boolean))];
  if(!unique.length)return new Map();
  const rows=await Hsn.find({code:{$in:unique},status:{$ne:"INACTIVE"}}).lean();
  return new Map(rows.map(row=>[row.code,row]));
}
export async function datedProductRates(products, date) {
  const records=await hsnRecordsForCodes(products.map(product=>product.hsnCode));
  return products.map(product=>{
    const hsn=records.get(product.hsnCode);
    if(!hsn?.rateHistory?.length)return product;
    return {...product,gstRate:hsnRateOnDate(hsn,date).gstRate,gstRateHistory:hsn.rateHistory,gstBaseRate:hsn.gstRate};
  });
}
export function validateRateSchedule(body) {
  const codes=[...new Set((Array.isArray(body.codes)?body.codes:[]).map(code=>String(code).trim().toUpperCase()).filter(Boolean))];
  const gstRate=Number(body.gstRate),cessRate=body.cessRate==null||body.cessRate===""?null:Number(body.cessRate);
  if(!codes.length||codes.length>500||codes.some(code=>!/^\d{2,8}$/.test(code)))throw new Error("Select 1–500 valid HSN codes");
  if(!validGstDate(body.effectiveFrom))throw new Error("Choose a valid effective date");
  if(body.gstRate==null||body.gstRate===""||!Number.isFinite(gstRate)||gstRate<0||gstRate>100||cessRate!=null&&(!Number.isFinite(cessRate)||cessRate<0||cessRate>100))throw new Error("GST and cess must be between 0 and 100");
  return {codes,gstRate,cessRate,effectiveFrom:body.effectiveFrom};
}
