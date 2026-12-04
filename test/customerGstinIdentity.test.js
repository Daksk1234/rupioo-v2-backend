import test from "node:test";
import assert from "node:assert/strict";
import customers from "../src/routes/customers.js";
import {GlobalCustomer,CustomerLink,LegacyMigrationItem,User} from "../src/models/index.js";
import {customerGstin,customerGlobalProfile,customerIdentityFilter} from "../src/utils/customerGstin.js";
import {lookupCustomerGst} from "../src/services/customerGstLookupService.js";

const parti="18AKRPJ2121L1ZY", packaging="18AKRPJ2121L2ZX";
const query=value=>({select(){return this;},async lean(){return value;},then(resolve,reject){return Promise.resolve(value).then(resolve,reject);}});
const handler=(path,method)=>customers.stack.find(layer=>layer.route?.path===path&&layer.route.methods[method]).route.stack.at(-1).handle;
const response=()=>({status(code){this.statusCode=code;return this;},json(payload){this.payload=payload;return this;}});

test("full GSTIN takes precedence over the common PAN and other identity fields",async t=>{
  assert.deepEqual(customerIdentityFilter({gstin:parti,pan:"AKRPJ2121L",aadhaarHash:"same-person"}),{"gstins.value":parti});
  t.mock.method(GlobalCustomer,"findOne",filter=>{
    assert.deepEqual(filter,{"gstins.value":parti});
    return query({hiddenId:"PARTI",gstins:[{value:parti}],tradeName:"PARTI ENTERPRISE"});
  });
  const res=response();await handler("/resolve","post")({body:{gstin:parti,pan:"AKRPJ2121L"}},res);
  assert.equal(res.payload.data.customer.hiddenId,"PARTI");
});

test("party-specific GST survives legacy imports, reopen and shared registry array order",()=>{
  const global={gstins:[{value:packaging,status:"VERIFIED"},{value:parti,status:"UNVERIFIED"}]};
  for(const customer of [{gstin:parti},{displayIdentifier:parti},{displayIdentifier:"OLD-PARTY-CODE",migration:{sourceData:{"GST No.":parti}}}]) assert.equal(customerGstin(customer,global),parti);
  assert.equal(customerGstin({},global),"","An ambiguous registry must never guess its first GSTIN");
});

test("alternating fetches retain separate profiles for PARTI and HD Packaging under one legacy identity",async t=>{
  const global={_id:"legacy",hiddenId:"SHARED",legalName:"HD PACKAGING",tradeName:"HD PACKAGING",gstins:[{value:packaging},{value:parti}],registryDetails:{ownerName:"Wrong cached owner"}};
  t.mock.method(GlobalCustomer,"findOne",()=>query(global));
  t.mock.method(GlobalCustomer,"updateOne",async(filter,update)=>{
    const row=global.gstins.find(row=>row.value===filter["gstins.value"]);
    for(const [key,value] of Object.entries(update.$set)) {
      if(key.startsWith("gstins.$."))row[key.slice(9)]=value;
      else global[key]=value;
    }
    return {matchedCount:1};
  });
  for(const gstin of [parti,packaging]) await lookupCustomerGst(gstin,{refresh:true,lookupTaxpayer:async()=>({gstin,tradeName:gstin===parti?"PARTI ENTERPRISE":"HD PACKAGING",legalName:"Owner",principalAddress:"Address"})});
  for(const [gstin,name] of [[parti,"PARTI ENTERPRISE"],[packaging,"HD PACKAGING"]]) {
    const result=await lookupCustomerGst(gstin,{lookupTaxpayer:()=>assert.fail("Use only the matching registration snapshot")});
    assert.equal(result.gstin,gstin);assert.equal(result.tradeName,name);
    assert.equal(customerGlobalProfile({gstin},global).tradeName,name);
  }
  assert.equal(global.tradeName,"HD PACKAGING","Fetching PARTI must not replace the first registration profile");
});

test("a mismatched provider GSTIN is rejected before any registry write",async t=>{
  t.mock.method(GlobalCustomer,"findOne",()=>query(null));
  t.mock.method(GlobalCustomer,"updateOne",()=>assert.fail("Do not save HD details under PARTI GSTIN"));
  await assert.rejects(lookupCustomerGst(parti,{refresh:true,lookupTaxpayer:async()=>({gstin:packaging,tradeName:"HD PACKAGING"})}),error=>error.status===502&&error.details.code==="GSTIN_MISMATCH");
});

test("editing and reopening PARTI keeps its selected GSTIN and name without replacing the fetched profile",async t=>{
  const global={_id:"global-id",hiddenId:"SHARED",legalName:"HD PACKAGING",tradeName:"HD PACKAGING",gstins:[{value:packaging},{value:parti,profile:{gstin:parti,legalName:"Legal owner",tradeName:"PARTI ENTERPRISE",registryDetails:{}}}],async save(){}};
  const link={_id:"link-id",tenantKey:"TEST",globalCustomerId:"SHARED",localName:"PARTI ENTERPRISE",displayIdentifier:"OLD-CODE",migration:{legacyId:"old",sourceData:{gstNo:parti}},partyType:"CREDITOR",addresses:[],contacts:[],approvalHistory:[],async save(){},toObject(){return {...this};}};
  t.mock.method(GlobalCustomer,"findOne",()=>query(global));
  t.mock.method(CustomerLink,"findOne",()=>query(link));
  t.mock.method(LegacyMigrationItem,"updateMany",async()=>({}));
  t.mock.method(User,"findById",()=>query(null));
  const req={auth:{role:"SUPERADMIN",tenantKey:"TEST",sub:"admin"},params:{globalId:"SHARED"},body:{gstin:parti,legalName:"PARTI ENTERPRISE",tradeName:"PARTI ENTERPRISE",partyType:"CREDITOR"},query:{}};
  await handler("/:globalId","put")(req,response());
  assert.equal(link.gstin,parti);assert.equal(link.displayIdentifier,parti);assert.equal(link.localName,"PARTI ENTERPRISE");
  assert.equal(global.tradeName,"HD PACKAGING");
  const res=response();await handler("/:globalId","get")(req,res);
  assert.equal(res.payload.data.company.gstin,parti);
  assert.equal(res.payload.data.global.tradeName,"PARTI ENTERPRISE");
});
