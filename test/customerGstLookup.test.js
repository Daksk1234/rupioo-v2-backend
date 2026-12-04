import test from "node:test";
import assert from "node:assert/strict";
import {GlobalCustomer,CustomerLink} from "../src/models/index.js";
import {lookupCustomerGst} from "../src/services/customerGstLookupService.js";

const gstin="18AKRPJ2121L2ZX";
const query = value => ({select(){return this;},async lean(){return value;}});

test("GST lookup uses the global registry first and skips the provider on a match", async t => {
  t.mock.method(GlobalCustomer,"findOne",filter=>{
    assert.deepEqual(filter,{"gstins.value":gstin});
    return query({hiddenId:"GC-1",legalName:"Registered Company",tradeName:"Trade Name",pan:"AKRPJ2121L",registeredAddress:"Registry Address",gstins:[{value:gstin,status:"VERIFIED"}],gstProfile:{taxpayerType:"Regular",constitution:"Proprietorship"},registryDetails:{ownerName:"Public Owner",principalAddressRaw:{pncd:"781001"}},emails:[{value:"office@example.test",primary:true}],mobiles:[]});
  });
  t.mock.method(CustomerLink,"findOne",filter=>{
    assert.equal(filter.tenantKey,"COMPANY-A");assert.equal(filter.globalCustomerId,"GC-1");
    return query({localName:"Company Local Name",ownerName:"Owner",ownerMobile:"9000000000",addresses:[{type:"BILLING",address:"Billing address",pincode:"781001",city:"Guwahati",district:"Kamrup",state:"Assam"}]});
  });
  const result=await lookupCustomerGst(gstin.toLowerCase(),{tenantKey:"COMPANY-A",lookupTaxpayer:()=>assert.fail("The GST provider must not be called for registered customers")});
  assert.equal(result.source,"GLOBAL_CUSTOMER_REGISTRY");assert.equal(result.verified,true);
  assert.equal(result.businessName,"Trade Name");assert.equal(result.principalAddress,"Registry Address");
  assert.equal(result.principalAddressRaw.pncd,"781001");assert.equal(result.ownerName,"Public Owner");assert.equal(result.email,undefined);assert.equal(result.ownerMobile,undefined);
});

test("only a missing customer triggers the GST API, after checking the registry", async t => {
  const calls=[];
  t.mock.method(GlobalCustomer,"findOne",()=>{calls.push("registry");return query(null);});
  t.mock.method(CustomerLink,"findOne",()=>assert.fail("No company data should be read without a registry match"));
  t.mock.method(GlobalCustomer,"updateOne",async(filter,update,options)=>{assert.equal(filter["gstins.value"],gstin);assert.equal(update.$set.legalName,"Provider company");assert.equal(options.upsert,true);});
  const taxpayer={source:"APPYFLOW",gstin,legalName:"Provider company"};
  const result=await lookupCustomerGst(gstin,{tenantKey:"COMPANY-A",lookupTaxpayer:async value=>{calls.push("api");assert.equal(value,gstin);return taxpayer;}});
  assert.deepEqual(calls,["registry","api"]);assert.equal(result.legalName,taxpayer.legalName);
  assert.equal(result.registrySaved,true);assert.equal(result.verified,true);assert.ok(result.registrySavedAt instanceof Date);
});

test("an empty registry identity falls back to GST without exposing company details", async t => {
  t.mock.method(GlobalCustomer,"findOne",()=>query({hiddenId:"GC-EMPTY",gstins:[{value:gstin}]}));
  t.mock.method(CustomerLink,"findOne",()=>assert.fail("No company lookup for an empty registry identity"));
  t.mock.method(GlobalCustomer,"updateOne",async()=>({modifiedCount:1}));
  const result=await lookupCustomerGst(gstin,{lookupTaxpayer:async()=>({source:"APPYFLOW"})});
  assert.equal(result.source,"APPYFLOW");
});

test("registry-only results do not borrow another company's private fields or mark unverified GST as verified", async t => {
  t.mock.method(GlobalCustomer,"findOne",()=>query({hiddenId:"GC-2",legalName:"Shared Company",gstins:[{value:gstin,status:"UNVERIFIED"}],registeredAddress:"Shared registered address"}));
  t.mock.method(CustomerLink,"findOne",filter=>{assert.equal(filter.tenantKey,"COMPANY-B");return query(null);});
  const result=await lookupCustomerGst(gstin,{tenantKey:"COMPANY-B",lookupTaxpayer:()=>assert.fail("Registry match must skip GST API")});
  assert.equal(result.verified,false);assert.equal(result.ownerName,"");assert.equal(result.ownerMobile,undefined);
  assert.equal(result.principalAddress,"Shared registered address");assert.equal(result.bankDetails,undefined);assert.equal(result.password,undefined);
});

test("explicit refresh replaces the registry profile and the next lookup reuses it without contacts",async t=>{
  let stored={_id:"global-id",hiddenId:"GC-REFRESH",legalName:"Old name",gstins:[{value:gstin,status:"VERIFIED"}],registryDetails:{principalAddressRaw:{pncd:"781001"}}};
  t.mock.method(GlobalCustomer,"findOne",()=>query(stored));
  t.mock.method(GlobalCustomer,"updateOne",async(filter,update)=>{assert.equal(filter._id,"global-id");stored={...stored,...update.$set};return {modifiedCount:1};});
  const fresh={source:"APPYFLOW",gstin,legalName:"New legal name",tradeName:"New trade name",principalAddress:"New address",principalAddressRaw:{pncd:"781002"},additionalAddress:"Second address",ownerName:"Public owner",email:"private@example.test",ownerMobile:"9000000000"};
  await lookupCustomerGst(gstin,{refresh:true,lookupTaxpayer:async()=>fresh});
  const cached=await lookupCustomerGst(gstin,{lookupTaxpayer:()=>assert.fail("The refreshed registry should be reused")});
  assert.equal(cached.legalName,"New legal name");assert.equal(cached.additionalAddress,"Second address");assert.equal(cached.principalAddressRaw.pncd,"781002");
  assert.equal(cached.email,undefined);assert.equal(cached.ownerMobile,undefined);assert.equal(stored.registryDetails.email,undefined);
});

test("malformed GSTIN never reaches the database or provider", async t => {
  t.mock.method(GlobalCustomer,"findOne",()=>assert.fail("Do not query malformed GSTIN"));
  await assert.rejects(lookupCustomerGst("invalid",{lookupTaxpayer:()=>assert.fail("Do not call API")}),error=>error.status===400);
});

test("registry errors propagate and do not cause an unintended provider request", async t => {
  t.mock.method(GlobalCustomer,"findOne",()=>({select(){return this;},async lean(){throw new Error("Registry unavailable");}}));
  await assert.rejects(lookupCustomerGst(gstin,{lookupTaxpayer:()=>assert.fail("Database errors are not registry misses")}),/Registry unavailable/);
});

test("each explicit fetch replaces existing details and preserves other GST registrations", async t => {
  const other={value:"27AKRPJ2121L1ZA",status:"ACTIVE"};
  const stored={_id:"existing",hiddenId:"GC-SAME",legalName:"Old",gstins:[{value:gstin,status:"UNVERIFIED"},other],registryDetails:{partyType:"CREDITOR",principalAddress:"Old address"}};
  t.mock.method(GlobalCustomer,"findOne",()=>query(stored));
  let revision=0;
  t.mock.method(GlobalCustomer,"updateOne",async(filter,update)=>{
    assert.deepEqual(filter,{_id:"existing","gstins.value":gstin});
    assert.equal(update.$set.gstins,undefined,"Do not replace the entire registrations array");
    assert.equal(update.$set["gstins.$.status"],"VERIFIED");
    assert.ok(update.$set["gstins.$.verifiedAt"] instanceof Date);
    assert.equal(update.$set.registryDetails.principalAddress,`Address ${revision}`);
    assert.equal(update.$set.registryDetails.partyType,undefined,"Do not copy a shared customer's unscoped profile into another registration");
    assert.equal(update.$set.registryDetails.email,undefined);
    stored.legalName=update.$set.legalName;stored.registryDetails=update.$set.registryDetails;
    return {matchedCount:1};
  });
  for (revision=1;revision<=2;revision++) {
    const result=await lookupCustomerGst(gstin,{refresh:true,lookupTaxpayer:async()=>({source:"APPYFLOW",legalName:`Latest ${revision}`,principalAddress:`Address ${revision}`,email:"private"})});
    assert.equal(result.legalName,`Latest ${revision}`);assert.equal(result.registrySaved,true);
    assert.equal(stored.legalName,result.legalName);
  }
  assert.equal(stored.hiddenId,"GC-SAME");assert.deepEqual(stored.gstins[1],other);
});

test("a concurrent insert is reused and refreshed with the latest response and verification", async t => {
  t.mock.method(GlobalCustomer,"findOne",()=>query(null));
  const writes=[];
  t.mock.method(GlobalCustomer,"updateOne",async(filter,update)=>{
    writes.push({filter,update});
    if(writes.length===1)throw Object.assign(new Error("Concurrent insert"),{code:11000});
    return {matchedCount:1};
  });
  const result=await lookupCustomerGst(gstin,{refresh:true,lookupTaxpayer:async()=>({legalName:"Latest",principalAddress:"Fresh address"})});
  assert.equal(writes.length,2);
  assert.equal(writes[1].update.$set.legalName,"Latest");
  assert.equal(writes[1].update.$set["gstins.$.status"],"VERIFIED");
  assert.equal(result.registrySaved,true);
});

test("a matching upsert also refreshes verification metadata", async t => {
  t.mock.method(GlobalCustomer,"findOne",()=>query(null));
  let writes=0;
  t.mock.method(GlobalCustomer,"updateOne",async(_filter,update)=>{
    if(++writes===2)assert.equal(update.$set["gstins.$.status"],"VERIFIED");
    return {matchedCount:1};
  });
  await lookupCustomerGst(gstin,{refresh:true,lookupTaxpayer:async()=>({legalName:"Latest"})});
  assert.equal(writes,2);
});

test("fetch does not report success when saving fails and a provider failure leaves saved details intact", async t => {
  t.mock.method(GlobalCustomer,"findOne",()=>query({_id:"existing",legalName:"Previous valid name",gstins:[{value:gstin}]}));
  t.mock.method(GlobalCustomer,"updateOne",async()=>{throw new Error("Save unavailable");});
  await assert.rejects(lookupCustomerGst(gstin,{refresh:true,lookupTaxpayer:async()=>({legalName:"Latest"})}),/Save unavailable/);
  t.mock.method(GlobalCustomer,"updateOne",()=>assert.fail("Failed fetch must not write to the registry"));
  await assert.rejects(lookupCustomerGst(gstin,{refresh:true,lookupTaxpayer:async()=>{throw new Error("Provider unavailable");}}),/Provider unavailable/);
});
