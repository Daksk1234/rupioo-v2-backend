// Read-only cluster audit. Run from backend directory: node src/scripts/auditCollectionUsage.js
// Does not import any DMS models, create indexes, or delete any collections.
import mongoose from "mongoose";
import { env } from "../config/env.js";
try {
  await mongoose.connect(env.mongoUri,{autoCreate:false,autoIndex:false,serverSelectionTimeoutMS:10000});
  const client=mongoose.connection.getClient();
  const {databases}=await client.db("admin").admin().listDatabases({nameOnly:true,authorizedDatabases:true});
  let total=0,uninspected=0;const summary=[],empty=[];
  for(const {name} of databases){
    try{
      const db=client.db(name),collections=await db.listCollections({},{nameOnly:true}).toArray();
      const actual=collections.filter(c=>c.type!=="view");total+=actual.length;
      summary.push({database:name,collections:actual.length,views:collections.length-actual.length});
      if(/^rupioo_.+_\d{4}-\d{2}$/.test(name))for(const c of actual){
        if(c.type!=="collection"||c.name.startsWith("system."))continue;
        try{if(!await db.collection(c.name).findOne({},{projection:{_id:1}}))empty.push({database:name,collection:c.name});}catch{uninspected++;}
      }
    }catch(e){uninspected++;console.warn(`Unable to inspect ${name}: ${e.message}`);}
  }
  console.table(summary);console.log(`Visible collections across accessible databases: ${total}`);
  console.log(`Empty FY collections (review candidates only): ${empty.length}`);console.table(empty);
  console.log("No data or collections were changed. Verify Atlas cluster-wide totals; restricted credentials may hide databases. Back up and review empty collections before any manual cleanup, with all writers stopped.");
  if(uninspected)console.warn(`${uninspected} inspections incomplete; counts may be partial.`);
}catch(e){console.error(`Collection audit failed: ${e.message}`);process.exitCode=1;}finally{await mongoose.disconnect();}
