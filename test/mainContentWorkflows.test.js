import test from "node:test";
import assert from "node:assert/strict";
import XLSX from "xlsx";
import access from "../src/routes/access.js";
import leads from "../src/routes/leads.js";
import customers from "../src/routes/customers.js";
import catalog from "../src/routes/catalog.js";
import operations from "../src/routes/operations.js";
import {User,Role,Department,BranchOffice,Lead,LeadVisit,CustomerLink,GlobalCustomer,CustomerGrade,Transporter,GlobalTransporterStation,GlobalTransporterMaster,Product,CompanyProfile,Pincode,PincodeAssignment} from "../src/models/index.js";
import {addressCoordinates} from "../src/services/addressCoordinatesService.js";
import {customerRegistryProfile} from "../src/services/customerRegistryProfile.js";

const tenantKey="MAIN_CONTENT_TEST",id="507f1f77bcf86cd799439011",personId="507f1f77bcf86cd799439012",transporterId="507f1f77bcf86cd799439013";
const query=value=>({select(){return this},sort(){return this},skip(){return this},limit(){return this},populate(){return this},lean:async()=>value,then(resolve,reject){return Promise.resolve(value).then(resolve,reject)}});
const handler=(router,path,method)=>router.stack.find(l=>l.route?.path===path&&l.route.methods[method]).route.stack.at(-1).handle;
const req=(body={})=>({auth:{role:"SUPERADMIN",tenantKey,sub:personId,apps:["dms"]},params:{id},query:{},body});
const res=()=>({statusCode:200,status(code){this.statusCode=code;return this},json(data){this.payload=data;return this},setHeader(){},send(data){this.buffer=data;return this}});

test("follow-up retry writes one timeline activity and one app register entry",async t=>{
  const lead={_id:id,leadId:"LEAD-1",tenantKey,stage:"NEW",activities:[]};let visits=0;
  t.mock.method(Lead,"findOne",()=>query(lead));
  t.mock.method(Lead,"updateOne",async(filter,update)=>{
    assert.equal(filter.tenantKey,tenantKey);assert.deepEqual(filter.stage,{$nin:["CUSTOMER","DELETED"]});
    const key=filter.activities.$not.$elemMatch.requestId;
    if(lead.activities.some(a=>a.requestId===key))return {modifiedCount:0};
    lead.activities.push(update.$push.activities);lead.stage=update.$set.stage;return {modifiedCount:1};
  });
  t.mock.method(LeadVisit,"create",async()=>{visits++});
  const request=req({note:"Discussed requirements",requestId:"stable-retry-key"});
  await handler(leads,"/:id/follow-up","post")(request,res());await handler(leads,"/:id/follow-up","post")(request,res());
  assert.equal(lead.stage,"FOLLOW_UP");assert.equal(lead.activities.length,1);assert.equal(visits,1);
});

test("a rejected lead accepts follow-up while a converted lead cannot receive one",async t=>{
  let lead={_id:id,leadId:"LEAD-1",tenantKey,stage:"REJECTED",activities:[]};
  t.mock.method(Lead,"findOne",()=>query(lead));
  t.mock.method(Lead,"updateOne",async(_filter,update)=>{assert.equal(update.$set.stage,"REJECTED");return {modifiedCount:1}});
  t.mock.method(LeadVisit,"create",async()=>({}));
  let response=res();await handler(leads,"/:id/follow-up","post")(req({note:"Revisited discussion"}),response);assert.equal(response.statusCode,200);
  lead.stage="CUSTOMER";response=res();await handler(leads,"/:id/follow-up","post")(req({note:"Should not save"}),response);assert.equal(response.statusCode,409);
});

test("conversion draft is tenant scoped, strips credentials and is returned by prefill",async t=>{
  const lead={_id:id,leadId:"LEAD-1",tenantKey,stage:"CONVERSION_IN_PROGRESS",companyName:"Original",conversion:{draft:{legalName:"Work in progress"}},toObject(){return {...this}}};
  t.mock.method(Lead,"findOne",filter=>{assert.equal(filter.tenantKey,tenantKey);return query(lead)});
  t.mock.method(Lead,"updateOne",async(filter,update)=>{assert.equal(filter.tenantKey,tenantKey);assert.equal(update.$set["conversion.draft"].password,undefined);assert.equal(update.$set["conversion.draft"].tenantKey,undefined);return {modifiedCount:1}});
  await handler(leads,"/:id/conversion-draft","put")(req({legalName:"Saved draft",password:"DoNotStore",tenantKey:"OTHER"}),res());
  const response=res();await handler(leads,"/:id/conversion-prefill","get")(req(),response);assert.equal(response.payload.data.prefill.legalName,"Work in progress");
});

test("deleting a normal user deactivates it and retains its identity",async t=>{
  const user={_id:id,tenantKey,name:"Office User",role:"OFFICE",status:"ACTIVE",loginEnabled:true,async save(){}};
  t.mock.method(User,"findOne",()=>query(user));t.mock.method(User,"deleteOne",()=>assert.fail("User identity must remain"));
  t.mock.method(CustomerLink,"updateMany",async()=>({}));t.mock.method(User,"updateMany",async()=>({}));
  t.mock.method((await import("../src/models/index.js")).PincodeAssignment,"updateMany",async()=>({}));
  const response=res();await handler(access,"/users/:id","delete")(req(),response);
  assert.equal(response.statusCode,200);assert.equal(user.status,"INACTIVE");assert.equal(user.loginEnabled,false);
});

test("superadmin and system CASH users cannot be deleted or changed by import",async t=>{
  let user={_id:id,tenantKey,name:"CASH",role:"LEDGER_ACCOUNT",systemManaged:true,systemKey:"CASH"};
  t.mock.method(User,"findOne",()=>query(user));
  let response=res();await handler(access,"/users/:id","delete")(req(),response);assert.equal(response.statusCode,409);
  user={...user,name:"Administrator",role:"SUPERADMIN",systemManaged:false};response=res();await handler(access,"/users/:id","delete")(req(),response);assert.equal(response.statusCode,409);
  for(const Model of [Role,Department,BranchOffice])t.mock.method(Model,"find",()=>query([]));
  t.mock.method(User,"find",()=>query([user]));t.mock.method(User,"findById",()=>assert.fail("Protected user must not reach update"));
  response=res();await handler(access,"/users/bulk-commit","post")(req({rows:[{Name:"Administrator"}]}),response);
  assert.equal(response.payload.data.invalid,1);assert.match(response.payload.data.errors[0].error,/System-created/);
});

test("customer workbook exports names instead of reference IDs and excludes price list",async t=>{
  t.mock.method(CustomerLink,"find",()=>query([{_id:id,tenantKey,globalCustomerId:"GC-1",localName:"ABC Traders",salespersonId:personId,assignedTransport:transporterId,gradeCode:"INTERNAL-GRADE",addresses:[],contacts:[]}]));
  t.mock.method(CustomerLink,"countDocuments",async()=>1);
  t.mock.method(GlobalCustomer,"find",()=>query([{hiddenId:"GC-1",legalName:"ABC Traders",gstins:[]}]));
  t.mock.method(Transporter,"find",()=>query([{_id:transporterId,name:"ABC Transport"}]));
  t.mock.method(GlobalTransporterStation,"find",()=>query([]));
  t.mock.method(User,"find",()=>query([{_id:personId,name:"Sales Person"}]));
  t.mock.method(CustomerGrade,"find",()=>query([{code:"INTERNAL-GRADE",name:"Premium",status:"ACTIVE",discountPct:5}]));
  const response=res();await handler(customers,"/export-data.xlsx","get")(req(),response);
  assert.ok(response.buffer);const wb=XLSX.read(response.buffer,{type:"buffer"}),rows=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{defval:""});
  assert.equal(rows[0].Salesperson,"Sales Person");assert.equal(rows[0]["Assigned Transport"],"ABC Transport");assert.equal(rows[0]["Customer Grade"],"Premium");
  assert.ok(!Object.keys(rows[0]).some(key=>/\bid\b|Price List/i.test(key)));
});

test("assignment list download exports only requested unassigned customers as a real Excel workbook",async t=>{
  t.mock.method(CustomerLink,"find",filter=>{
    assert.equal(filter.tenantKey,tenantKey);
    assert.deepEqual(filter.globalCustomerId,{$in:["GC-1"]});
    assert.deepEqual(filter.salespersonId,{$in:["",null]});
    assert.deepEqual(filter.status,{$ne:"DEACTIVATED"});
    return query([{globalCustomerId:"GC-1",localName:"=ABC Traders",addresses:[{type:"SHIPPING",pincode:"999999"},{type:"billing",pincode:"012345",area:"Market",city:"Guwahati",district:"Kamrup",state:"Assam"}]}]);
  });
  t.mock.method(CustomerLink,"countDocuments",async()=>1);
  t.mock.method(GlobalCustomer,"find",()=>query([]));
  t.mock.method(GlobalTransporterStation,"find",()=>query([]));
  t.mock.method(User,"find",()=>query([]));
  const response=res(),headers={};response.setHeader=(key,value)=>headers[key]=value;
  await handler(customers,"/assignment-list.xlsx","post")(req({ids:["GC-1","GC-1"]}),response);
  assert.equal(response.statusCode,200);
  assert.match(headers["Content-Type"],/spreadsheetml/);
  assert.match(headers["Content-Disposition"],/unassigned-customers-.*\.xlsx/);
  const workbook=XLSX.read(response.buffer,{type:"buffer",cellNF:true}),sheet=workbook.Sheets[workbook.SheetNames[0]];
  assert.deepEqual(XLSX.utils.sheet_to_json(sheet,{defval:""}),[{
    Customer:"=ABC Traders",Pincode:"012345",Location:"Market, Guwahati, Kamrup, Assam","Current Salesperson":"",
  }]);
  assert.equal(sheet.B2.t,"s");assert.equal(sheet.B2.z,"@");
  assert.equal(sheet.A2.f,undefined);
});

test("assignment list download includes every page and salesperson names when assigned customers are included",async t=>{
  const records=Array.from({length:201},(_,index)=>({globalCustomerId:`GC-${index}`,localName:`Customer ${index}`,salespersonId:personId,addresses:[]}));
  const offsets=[];
  t.mock.method(CustomerLink,"find",filter=>{
    assert.equal(filter.salespersonId,undefined);
    let offset=0,limit=200;
    return {sort(){return this},skip(value){offset=value;offsets.push(value);return this},limit(value){limit=value;return this},lean:async()=>records.slice(offset,offset+limit)};
  });
  t.mock.method(CustomerLink,"countDocuments",async()=>records.length);
  t.mock.method(GlobalCustomer,"find",()=>query([]));
  t.mock.method(GlobalTransporterStation,"find",()=>query([]));
  t.mock.method(User,"find",()=>query([{_id:personId,name:"Sales Person"}]));
  const response=res();
  await handler(customers,"/assignment-list.xlsx","post")(req({ids:records.map(row=>row.globalCustomerId),includeAssigned:true}),response);
  assert.equal(response.statusCode,200);
  const workbook=XLSX.read(response.buffer,{type:"buffer"}),rows=XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
  assert.equal(rows.length,201);assert.deepEqual(offsets,[0,200]);
  assert.equal(rows[200].Customer,"Customer 200");assert.equal(rows[200]["Current Salesperson"],"Sales Person");
});

test("assignment list download enforces hierarchy visibility and rejects malformed selections",async t=>{
  t.mock.method(User,"findOne",()=>query(null));
  t.mock.method(CustomerLink,"find",filter=>{
    assert.deepEqual(filter.$or,[{systemKey:"CASH"},{salespersonId:{$in:[]}}]);
    return query([]);
  });
  t.mock.method(CustomerLink,"countDocuments",async()=>0);
  t.mock.method(GlobalCustomer,"find",()=>query([]));
  t.mock.method(User,"find",()=>query([]));
  const request=req({ids:["OUTSIDE-HIERARCHY"],includeAssigned:true});request.auth.role="SALES_PERSON";
  const response=res();await handler(customers,"/assignment-list.xlsx","post")(request,response);
  assert.equal(response.statusCode,200);
  const workbook=XLSX.read(response.buffer,{type:"buffer"});
  assert.deepEqual(XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]),[]);
  for(const ids of [undefined,[],"GC-1",[null],[{}],[" "]]){
    const invalid=res();await handler(customers,"/assignment-list.xlsx","post")(req({ids}),invalid);
    assert.equal(invalid.statusCode,400);
  }
});

test("grade import accepts the public template with no grade code",async t=>{
  t.mock.method(CustomerGrade,"findOne",()=>query(null));
  t.mock.method(CustomerGrade,"find",()=>query([]));
  t.mock.method(Product,"find",()=>query([]));t.mock.method((await import("../src/models/index.js")).PriceDiscountRule,"find",()=>query([]));
  let operations=[];t.mock.method(CustomerGrade,"bulkWrite",async ops=>{operations=ops;return {upsertedCount:1}});
  const request=req();request.file={buffer:Buffer.from('Name,Grade Discount %,Description,Status\nPremium,5,Preferred,ACTIVE\n')};
  const response=res();await handler(catalog,"/grades/bulk-upload","post")(request,response);
  assert.equal(response.statusCode,200,JSON.stringify(response.payload));assert.equal(operations[0].updateOne.update.$set.name,"Premium");assert.match(operations[0].updateOne.update.$set.code,/GRADE/);
});

test("shared business profile includes public address metadata and excludes contacts",()=>{
  const profile=customerRegistryProfile({partyType:"DEBITOR",ownerName:"Owner",ownerMobile:"9000000000",email:"private@example.test",addresses:[{type:"BILLING",address:"Address",pincode:"781001",latitude:0,longitude:1}],bankDetails:[{accountNumber:"private"}]});
  assert.equal(profile.ownerName,"Owner");assert.equal(profile.principalAddressRaw.pncd,"781001");assert.equal(profile.principalGeo.latitude,0);assert.equal(profile.email,undefined);assert.equal(profile.ownerMobile,undefined);assert.equal(profile.bankDetails,undefined);
});

test("address coordinates use shared GST coordinates without sending another provider request",async t=>{
  t.mock.method(GlobalCustomer,"findOne",()=>query({registryDetails:{principalAddress:"Address",principalGeo:{latitude:26.1,longitude:91.7}}}));
  const result=await addressCoordinates({address:"Address",pincode:"781001"},{fetchCoordinates:()=>assert.fail("No provider lookup for known coordinates")});
  assert.deepEqual(result,{latitude:26.1,longitude:91.7,found:true,source:"GST_REGISTRY",approximate:false});
});

test("bulk customer assignment saves only records covered by the selected salesperson",async t=>{
  const person={_id:personId,name:"Sales Person",role:"SALES_PERSON"};
  t.mock.method(User,"findOne",()=>query(person));t.mock.method(User,"find",()=>query([person]));
  t.mock.method(Role,"findOne",()=>query({_id:"role",departmentId:"department",code:"SALES_PERSON"}));
  t.mock.method(Department,"findOne",()=>query({_id:"department"}));
  t.mock.method(PincodeAssignment,"find",()=>query([{pincode:"781001",userIds:[personId]}]));
  t.mock.method(Lead,"aggregate",async()=>[]);
  t.mock.method(CustomerLink,"find",()=>query([{_id:id,globalCustomerId:"GC-1",addresses:[{type:"BILLING",pincode:"781001"}]},{_id:transporterId,globalCustomerId:"GC-2",addresses:[{type:"BILLING",pincode:"781002"}]}]));
  t.mock.method(CustomerLink,"bulkWrite",async ops=>{assert.equal(ops.length,1);assert.equal(ops[0].updateOne.filter.tenantKey,tenantKey);assert.equal(ops[0].updateOne.filter._id,id);assert.equal(ops[0].updateOne.update.$set.salespersonId,personId);return {modifiedCount:1}});
  const response=res();await handler(access,"/sales-bulk-assign","post")(req({resource:"customers",salespersonId:personId,ids:["GC-1","GC-2"]}),response);
  assert.equal(response.payload.data.updated,1);assert.equal(response.payload.data.invalid,1);
});

test("transporter template accepts multiple service pincodes in one cell and retains contacts",async t=>{
  t.mock.method(CompanyProfile,"findOne",()=>query({pincode:"781001",city:"Guwahati",state:"Assam"}));
  t.mock.method(Pincode,"find",()=>query([{pincode:"781001",city:"Guwahati",state:"Assam"},{pincode:"781002",city:"Guwahati",state:"Assam"}]));
  t.mock.method(Pincode,"findOne",()=>query({pincode:"781001",city:"Guwahati",state:"Assam"}));
  t.mock.method(GlobalTransporterMaster,"findOne",async()=>({globalTransporterId:"GTR-TEST",async save(){}}));
  t.mock.method(GlobalTransporterStation,"findOneAndUpdate",async()=>({}));
  t.mock.method(Transporter,"updateOne",async(filter,update)=>{assert.equal(filter.tenantKey,tenantKey);assert.deepEqual(update.$set.stations[0].servicePincodes,["781001","781002"]);assert.equal(update.$set.contactPerson,"Contact");assert.equal(update.$set.mobile,"9000000000");return {upsertedCount:1}});
  const request=req();request.file={buffer:Buffer.from('Transporter Name,GST No.,Address,Contact Person,Contact No.,Pincode\nABC Transport,,Office,Contact,9000000000,781001;781002\n')};
  const response=res();await handler(operations,"/transporters/bulk-upload","post")(request,response);assert.equal(response.payload.data.inserted,1,JSON.stringify(response.payload));
});

test("user workbook resolves role, department, reporting user, branch and account head to names",async t=>{
  t.mock.method(User,"find",filter=>{assert.deepEqual(filter.role,{$ne:"LEDGER_ACCOUNT"});return query([{name:"Test User",roleId:{_id:"role",name:"Office"},departmentId:{_id:"dep",name:"Operations"},assignedToUserId:{_id:personId,name:"Manager"},branchId:{_id:"branch",name:"Main Office"},tallyAccountTypeCode:"SYS-INDIRECTEXPENSES"}])});
  const response=res();await handler(access,"/users/export-data.xlsx","get")(req(),response);
  const wb=XLSX.read(response.buffer,{type:"buffer"}),rows=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{defval:""});
  assert.equal(rows[0].Role,"Office");assert.equal(rows[0].Department,"Operations");assert.equal(rows[0]["Assigned To"],"Manager");assert.equal(rows[0].Branch,"Main Office");assert.equal(rows[0]["Account Type"],"Indirect Expenses");assert.ok(!Object.keys(rows[0]).some(key=>/\bid\b/i.test(key)));
});
