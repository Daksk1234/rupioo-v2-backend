import mongoose from "mongoose";
import { env } from "./env.js";

export async function connectDb() {
  mongoose.set("strictQuery", true);
  await mongoose.connect(env.mongoUri, {
    maxPoolSize: 30,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 8000
  });

  // v18.1 migration: MongoDB cannot maintain one compound multikey index
  // when BOTH directoryGroups and categories are arrays. Older v18 builds
  // created { directoryGroups: 1, categories: 1 }, which causes
  // "cannot index parallel arrays" during transporter import/update.
  // Drop only that obsolete compound index; the schema now creates two
  // independent indexes instead. This is safe to run on every startup.
  try {
    const db = mongoose.connection.db;
    const collectionName = "globaltransportermasters";
    const exists = await db.listCollections({ name: collectionName }, { nameOnly: true }).hasNext();
    if (exists) {
      const collection = db.collection(collectionName);
      const indexes = await collection.indexes();
      for (const idx of indexes) {
        const keys = idx?.key || {};
        const names = Object.keys(keys);
        if (names.length === 2 && keys.directoryGroups === 1 && keys.categories === 1) {
          await collection.dropIndex(idx.name);
          console.log(`[DB migration] Dropped invalid Global Transporter index: ${idx.name}`);
        }
      }
      // Safe multikey indexes: one array field per index.
      await collection.createIndex({ directoryGroups: 1 }, { name: "directoryGroups_1" });
      await collection.createIndex({ categories: 1 }, { name: "categories_1" });
    }
  } catch (error) {
    // Do not stop the whole application for a non-critical index migration.
    console.warn("[DB migration] Global Transporter index repair warning:", error?.message || error);
  }

  // Category masters now use their names; remove the obsolete category-code index
  // before accepting writes. Existing category IDs and names are preserved.
  const db = mongoose.connection.db;
  if (await db.listCollections({name:"productcategories"},{nameOnly:true}).hasNext()) {
    const collection=db.collection("productcategories");
    for(const idx of await collection.indexes()){
      const keys=Object.keys(idx.key||{});
      if(keys.length===2&&idx.key.tenantKey===1&&idx.key.code===1 || keys.length===1&&idx.key.code===1){
        try{await collection.dropIndex(idx.name);}catch(error){if(error.code!==27)throw error;}
      }
    }
    // Preserve existing products that stored the old category/subcategory code.
    const products=db.collection("products");
    const categories=await collection.find({$or:[{code:{$exists:true}},{"subcategories.code":{$exists:true}}]}).toArray();
    for(const category of categories){
      const oldCode=String(category.code||"");
      if(oldCode&&oldCode!==category.name){
        const ambiguous=await collection.findOne({tenantKey:category.tenantKey,name:oldCode,_id:{$ne:category._id}});
        if(!ambiguous)await products.updateMany({tenantKey:category.tenantKey,category:oldCode},{$set:{category:category.name}});
      }
      for(const sub of category.subcategories||[]){if(sub.code&&sub.code!==sub.name&&!(category.subcategories||[]).some(other=>other!==sub&&other.name===sub.code))await products.updateMany({tenantKey:category.tenantKey,category:category.name,subCategory:sub.code},{$set:{subCategory:sub.name}});}
    }
    await collection.updateMany({code:{$exists:true}},{$unset:{code:""}});
    await collection.updateMany({"subcategories.code":{$exists:true}},{$unset:{"subcategories.$[].code":""}});
    // Backfill unique keys for the canonical name; retain any duplicate legacy
    // records by ID rather than deleting or merging their data automatically.
    await collection.createIndex({tenantKey:1,nameKey:1},{unique:true,partialFilterExpression:{nameKey:{$type:"string"}},name:"category_name_key_unique"});
    for await(const category of collection.find({nameKey:{$exists:false}}).sort({_id:1})){
      const nameKey=String(category.name||"").trim().replace(/\s+/g," ").toLowerCase();if(!nameKey)continue;
      try{await collection.updateOne({_id:category._id},{$set:{nameKey}});}catch(error){if(error.code!==11000)throw error;}
    }
  }
  if(await db.listCollections({name:"genericrecords"},{nameOnly:true}).hasNext()){
    await db.collection("genericrecords").updateMany({app:"dms",resource:"warehouses",$or:[{reference:{$exists:true}},{"data.warehouseCode":{$exists:true}},{"data.code":{$exists:true}},{"data.reference":{$exists:true}}]},{$unset:{reference:"","data.warehouseCode":"","data.code":"","data.reference":""}});
  }
  return mongoose.connection;
}

export function getTenantDbName(tenantKey) {
  return `rupioo_${String(tenantKey || "demo").toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
}

export function getFinancialYearDbName(tenantKey, financialYear) {
  const now = new Date();
  const start = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const fallback = `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
  const fy = String(financialYear || fallback).replace(/[^0-9-]/g, "");
  return `${getTenantDbName(tenantKey)}_${fy}`;
}

const connectionCache = new Map();
export function useDatabase(dbName) {
  if (!connectionCache.has(dbName)) {
    connectionCache.set(dbName, mongoose.connection.useDb(dbName, { useCache: true }));
  }
  return connectionCache.get(dbName);
}
