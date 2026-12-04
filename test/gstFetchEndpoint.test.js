import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import reference from "../src/routes/reference.js";
import registration from "../src/routes/registration.js";
import {GlobalCustomer} from "../src/models/index.js";
import {env} from "../src/config/env.js";

test("GST fetch endpoints save fresh provider details for new and existing identities before responding", async t => {
  const gstin="18AKRPJ2121L2ZX";
  let stored=null, providerCalls=0, saves=0, returnedGstin=gstin;
  const secret=env.gstLookup.keySecret;
  env.gstLookup.keySecret="test-only";
  t.after(()=>{env.gstLookup.keySecret=secret;});
  t.mock.method(GlobalCustomer,"findOne",()=>({select(){return this;},async lean(){return stored;}}));
  t.mock.method(GlobalCustomer,"updateOne",async(filter,update,options)=>{
    assert.equal(filter["gstins.value"],gstin);
    saves++;
    if(!stored){assert.equal(options.upsert,true);stored={_id:"identity",...update.$setOnInsert};}
    for(const [key,value] of Object.entries(update.$set)) {
      if(key.startsWith("gstins.$."))stored.gstins[0][key.slice(9)]=value;
      else if(key.startsWith("gstProfile.")){stored.gstProfile ||= {};stored.gstProfile[key.slice(11)]=value;}
      else stored[key]=value;
    }
    return {matchedCount:filter._id ? 1 : 0};
  });
  const actualFetch=globalThis.fetch;
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    if(String(url).startsWith("http://127.0.0.1:"))return actualFetch(url,options);
    providerCalls++;
    assert.equal(new URL(url).searchParams.get("gstNo"),gstin);
    return new Response(JSON.stringify({taxpayerInfo:{gstin:returnedGstin,lgnm:`Latest legal ${providerCalls}`,tradeNam:`Latest trade ${providerCalls}`,sts:"Active",dty:"Regular",pradr:{addr:{bno:`Building ${providerCalls}`,pncd:"781001",loc:"Guwahati"}}}}),{status:200});
  });
  const app=express();app.use(express.json());app.use("/api/reference",reference);app.use("/api/registration",registration);
  app.use((error,_req,res,_next)=>res.status(error.status||500).json({message:error.message}));
  const server=app.listen(0,"127.0.0.1");
  await new Promise(resolve=>server.once("listening",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}/api`;
  const token=jwt.sign({role:"MASTER",sub:"gst-test"},env.jwtSecret,{expiresIn:"1m"});
  const post=(path,auth=true,body={gstin})=>fetch(`${base}${path}`,{method:"POST",headers:{"Content-Type":"application/json",...(auth?{Authorization:`Bearer ${token}`}:{})},body:JSON.stringify(body)});
  assert.equal((await post("/reference/gst/fetch",false)).status,401);
  let firstId;
  for(const [index,path] of ["/reference/gst/fetch","/reference/gst/fetch","/registration/gst/fetch"].entries()) {
    const res=await post(path,index<2);
    assert.equal(res.status,200);
    const {data}=await res.json();
    assert.equal(data.registrySaved,true);assert.equal(data.verified,true);
    assert.equal(providerCalls,index+1);assert.equal(saves,index+1);
    assert.equal(stored.legalName,`Latest legal ${index+1}`);
    assert.equal(stored.registryDetails.principalAddressRaw.pncd,"781001");
    assert.equal(stored.gstins[0].status,"VERIFIED");
    firstId ||= stored.hiddenId;
    assert.equal(stored.hiddenId,firstId,"Refresh must retain the same registry identity");
  }
  assert.equal((await post("/reference/gst/fetch",true,{gstin:"bad"})).status,400);
  assert.equal(providerCalls,3);assert.equal(saves,3);
  returnedGstin="18AKRPJ2121L1ZY";
  const mismatch=await post("/reference/gst/fetch");
  assert.equal(mismatch.status,502);
  assert.equal(saves,3,"A provider response for another registration must not be saved");
  assert.equal(stored.legalName,"Latest legal 3");
});
