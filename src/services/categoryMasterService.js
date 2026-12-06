import { ProductCategory } from "../models/index.js";
import { cleanText, escapeRegex } from "../utils/bulkSpreadsheet.js";
const exact = value => new RegExp(`^${escapeRegex(cleanText(value))}$`, "i");
export const categoryNameFilter = (tenantKey, name) => ({tenantKey, $or:[{nameKey:cleanText(name).toLowerCase()},{name:exact(name)}]});
export function normalizeSubcategories(input) {
  const source=Array.isArray(input)?input:String(input||"").split(/[,;|]/);
  const seen=new Set();
  return source.flatMap(raw=>{const name=cleanText(typeof raw==="object"?raw?.name:raw);const key=name.toLowerCase();if(!name||seen.has(key))return [];seen.add(key);return [{name,status:String(raw?.status||"ACTIVE").toUpperCase()==="INACTIVE"?"INACTIVE":"ACTIVE"}];});
}
export function publicCategory(row) {const obj=row?.toObject?row.toObject():{...row};delete obj.nameKey;delete obj.code;obj.subcategories=normalizeSubcategories(obj.subcategories);return obj;}
export async function ensureCategory(tenantKey, name, subcategories=[], status) {
  name=cleanText(name);if(!name)throw new Error("Category name is required");
  const incoming=normalizeSubcategories(subcategories);
  let doc=await ProductCategory.findOne(categoryNameFilter(tenantKey,name));
  if(!doc){try{doc=await ProductCategory.create({tenantKey,name,nameKey:name.toLowerCase(),subcategories:incoming,status:status||"ACTIVE"});return {doc,inserted:true};}catch(e){if(e.code!==11000)throw e;doc=await ProductCategory.findOne(categoryNameFilter(tenantKey,name));if(!doc)throw e;}}
  for(const sub of incoming)await ProductCategory.updateOne({_id:doc._id,tenantKey,"subcategories.name":{$not:exact(sub.name)}},{$push:{subcategories:sub}});
  if(status&&doc.status!==status)await ProductCategory.updateOne({_id:doc._id,tenantKey},{$set:{status}});
  doc=await ProductCategory.findOne({_id:doc._id,tenantKey});
  return {doc,inserted:false};
}
