import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import express from "express";
import {once} from "node:events";
import {createCanvas} from "@napi-rs/canvas";
import {CompanyProfile,FileMeta,User,CompanyLedger,BankAccount,CustomerLink,Product,PlatformPayment} from "../src/models/index.js";
import {MailConnection} from "../src/models/mailConnection.model.js";
import profile from "../src/routes/profile.js";
import {env} from "../src/config/env.js";
import {readFile,storageRoots,saveUploadedFile} from "../src/services/storageService.js";
import {normalizeInvoiceImage,updateInvoiceAsset,uploadInvoiceAsset,invoiceAssetBuffer,backupCompanyInvoiceAssets} from "../src/services/invoiceAssetsService.js";

const query=value=>({select(){return this;},sort(){return this;},limit(){return this;},async lean(){return value;},then(resolve,reject){return Promise.resolve(value).then(resolve,reject);}});
const png=async()=>{const canvas=createCanvas(80,40);canvas.getContext("2d").fillRect(0,0,80,40);return canvas.encode("png");};
async function tempFolder(t,base=path.resolve("../tmp")) {
  await fs.mkdir(base,{recursive:true});
  const folder=await fs.mkdtemp(path.join(base,"invoice-assets-test-"));
  t.after(async()=>{const target=path.resolve(folder);assert.ok(target.startsWith(`${path.resolve(base)}${path.sep}`));await fs.rm(target,{recursive:true,force:true});});
  return folder;
}

test("logo/signature saves are independent, validate the saved file, and require explicit removal",async t=>{
  const root=await tempFolder(t),image=await png();await fs.writeFile(path.join(root,"asset.png"),image);
  const original={storageRoot:env.storageRoot,nasRoot:env.nasRoot};env.storageRoot=root;env.nasRoot="";t.after(()=>Object.assign(env,original));
  t.mock.method(FileMeta,"findOne",({fileId})=>query({fileId,tenantKey:fileId==="OTHER"?"OTHER":"COMPANY",storageKey:"asset.png"}));
  t.mock.method(FileMeta,"updateOne",async()=>({acknowledged:true}));
  const company={tenantKey:"COMPANY",logoFileId:"OLD-LOGO",signatureFileId:"OLD-SIGN"};
  t.mock.method(CompanyProfile,"findOne",()=>query(company));
  t.mock.method(CompanyProfile,"findOneAndUpdate",(filter,update)=>{
    assert.deepEqual(filter,{tenantKey:"COMPANY"});assert.equal(Object.keys(update.$set).length,1);
    Object.assign(company,update.$set);return query({...company});
  });
  await updateInvoiceAsset({tenantKey:"COMPANY",field:"logoFileId",fileId:"NEW-LOGO"});
  await updateInvoiceAsset({tenantKey:"COMPANY",field:"signatureFileId",fileId:"NEW-SIGN"});
  assert.equal(company.logoFileId,"NEW-LOGO");assert.equal(company.signatureFileId,"NEW-SIGN");
  await assert.rejects(updateInvoiceAsset({tenantKey:"COMPANY",field:"logoFileId",fileId:""}),/Use Remove/);
  await assert.rejects(updateInvoiceAsset({tenantKey:"COMPANY",field:"logoFileId",fileId:"OTHER"}),error=>error.statusCode===403);
  assert.equal(company.logoFileId,"NEW-LOGO");
  await updateInvoiceAsset({tenantKey:"COMPANY",field:"logoFileId",remove:true});
  assert.equal(company.logoFileId,"");assert.equal(company.signatureFileId,"NEW-SIGN");
});

test("image storage remains readable from another launch folder and finds existing backend storage files",async t=>{
  const base=path.resolve("storage"),folder=await tempFolder(t,base),image=await png();
  await fs.writeFile(path.join(folder,"legacy.png"),image);
  const original={storageRoot:env.storageRoot,nasRoot:env.nasRoot};env.storageRoot="../tmp/missing-asset-root";env.nasRoot="";t.after(()=>Object.assign(env,original));
  const canonical=storageRoots()[0];
  t.mock.method(process,"cwd",()=>path.resolve(base,"unrelated-launch-folder"));
  assert.equal(storageRoots()[0],canonical);
  t.mock.method(FileMeta,"findOne",()=>query({storageKey:path.relative(base,path.join(folder,"legacy.png"))}));
  assert.deepEqual((await readFile("LEGACY")).buffer,image);
});

test("WebP logo and signature bytes are converted to a PDF-compatible PNG",async()=>{
  const canvas=createCanvas(32,20);canvas.getContext("2d").fillRect(0,0,32,20);
  const normalized=await normalizeInvoiceImage(await canvas.encode("webp"));
  assert.equal(normalized.subarray(1,4).toString(),"PNG");
  await assert.rejects(normalizeInvoiceImage(Buffer.from("not an image")),/PNG, JPEG or WebP/);
});

test("company image bytes survive removal of the local file and stay out of upload JSON",async t=>{
  const root=await tempFolder(t),image=await png();
  const original={storageRoot:env.storageRoot,nasRoot:env.nasRoot};env.storageRoot=root;env.nasRoot="";t.after(()=>Object.assign(env,original));
  let saved;
  t.mock.method(FileMeta,"create",async data=>{saved=new FileMeta(data);return saved;});
  t.mock.method(FileMeta,"findOne",()=>query(saved));
  const meta=await saveUploadedFile({file:{originalname:"logo.png",mimetype:"image/png",size:image.length,buffer:image},tenantKey:"ASSET_TEST",entityType:"COMPANY_PROFILE",module:"DMS"});
  assert.deepEqual(Buffer.from(saved.backupData),image);
  assert.equal(JSON.parse(JSON.stringify(meta)).backupData,undefined);
  await fs.unlink(path.join(root,meta.storageKey));
  assert.deepEqual((await readFile(meta.fileId)).buffer,image);
  const {invoiceAssetBuffer}=await import("../src/services/invoiceAssetsService.js");
  assert.deepEqual(await invoiceAssetBuffer(meta.fileId,{tenantKey:"ASSET_TEST"}),image);
});

test("company image upload remains readable when local storage cannot be written",async t=>{
  const image=await png();let saved;
  t.mock.method(fs,"mkdir",async()=>{throw Object.assign(new Error("Disk unavailable"),{code:"EACCES"});});
  t.mock.method(FileMeta,"create",async data=>{saved=new FileMeta(data);return saved;});
  t.mock.method(FileMeta,"findOne",()=>query(saved));
  const meta=await saveUploadedFile({file:{originalname:"signature.png",buffer:image},tenantKey:"ASSET_TEST",entityType:"COMPANY_PROFILE",module:"DMS"});
  assert.deepEqual((await readFile(meta.fileId)).buffer,image);
  await assert.rejects(saveUploadedFile({file:{originalname:"oversize.png",buffer:Buffer.alloc(5*1024*1024+1)},entityType:"COMPANY_PROFILE"}),error=>error.status===413);
});

test("existing local company images receive a database backup on read",async t=>{
  const root=await tempFolder(t),image=await png();await fs.writeFile(path.join(root,"legacy.png"),image);
  const original={storageRoot:env.storageRoot,nasRoot:env.nasRoot};env.storageRoot=root;env.nasRoot="";t.after(()=>Object.assign(env,original));
  const meta={fileId:"LEGACY",entityType:"COMPANY_PROFILE",storageKey:"legacy.png"};
  t.mock.method(FileMeta,"findOne",()=>query(meta));
  const update=t.mock.method(FileMeta,"updateOne",async(filter,change)=>{assert.deepEqual(filter,{fileId:"LEGACY"});meta.backupData=change.$set.backupData;});
  assert.deepEqual((await readFile("LEGACY")).buffer,image);assert.equal(update.mock.callCount(),1);
  await fs.unlink(path.join(root,"legacy.png"));
  assert.deepEqual((await readFile("LEGACY")).buffer,image);
});

test("unrecoverable company image returns recovery instructions without exposing server paths or changing profile",async t=>{
  t.mock.method(FileMeta,"findOne",()=>query({fileId:"MISSING-ASSET-TEST",entityType:"COMPANY_PROFILE",storageKey:"missing-asset-test/no-image.png"}));
  t.mock.method(CompanyProfile,"findOne",()=>query({tenantKey:"ASSET_TEST"}));
  const update=t.mock.method(CompanyProfile,"findOneAndUpdate",()=>{throw new Error("Must not change the image reference");});
  await assert.rejects(updateInvoiceAsset({tenantKey:"ASSET_TEST",field:"logoFileId",fileId:"MISSING-ASSET-TEST"}),error=>{
    assert.equal(error.status,404);assert.equal(error.code,"FILE_CONTENT_MISSING");
    assert.match(error.message,/re-upload.*Profile/);assert.ok(!error.message.includes("ENOENT"));assert.ok(!error.message.includes(process.cwd()));return true;
  });
  assert.equal(update.mock.callCount(),0);
});

test("a stale general profile save cannot clear or restore earlier invoice image references",async t=>{
  const company={_id:"COMPANY",tenantKey:"ASSET_PROFILE_TEST",gstin:"18ABCDE1234F1Z5",financialYears:["2026-27"],financialYear:"2026-27",logoFileId:"CURRENT-LOGO",signatureFileId:"CURRENT-SIGN",async save(){}};
  const user={_id:"USER",email:"owner@example.test",async save(){}};
  t.mock.method(CompanyProfile,"findOne",()=>query(company));t.mock.method(CompanyProfile,"findById",()=>query(company));
  t.mock.method(User,"findById",()=>query(user));t.mock.method(User,"exists",async()=>false);
  for(const Model of [CompanyLedger,User,BankAccount,CustomerLink,Product,PlatformPayment])t.mock.method(Model,"find",()=>query([]));
  t.mock.method(MailConnection,"findOne",()=>query(null));
  const route=profile.stack.find(layer=>layer.route?.path==="/"&&layer.route.methods.put).route.stack.at(-1).handle;
  const res={statusCode:200,status(value){this.statusCode=value;return this;},json(value){this.payload=value;return this;}};
  await route({auth:{role:"SUPERADMIN",sub:"USER",tenantKey:company.tenantKey},body:{companyName:"Updated Name",logoFileId:"",signatureFileId:"OLD-SIGN"}},res);
  assert.equal(res.statusCode,200,JSON.stringify(res.payload));
  assert.equal(company.companyName,"Updated Name");assert.equal(company.logoFileId,"CURRENT-LOGO");assert.equal(company.signatureFileId,"CURRENT-SIGN");
});

test("the database image takes priority over a damaged local copy",async t=>{
  const image=await png();
  t.mock.method(FileMeta,"findOne",()=>query({backupData:image,storageKey:"damaged.png"}));
  const disk=t.mock.method(fs,"readFile",async()=>{throw new Error("Local storage must not be needed");});
  assert.deepEqual((await readFile("SAVED")).buffer,image);
  assert.equal(disk.mock.callCount(),0);
});

test("legacy invoice images with empty backups are protected even without company-upload metadata",async t=>{
  const image=await png(),meta={fileId:"LEGACY",tenantKey:"PREVIOUS",entityType:"FILES",storageKey:"legacy.png",backupData:Buffer.alloc(0)};
  t.mock.method(FileMeta,"findOne",()=>query(meta));
  t.mock.method(fs,"readFile",async()=>image);
  t.mock.method(FileMeta,"updateOne",async(filter,update)=>{meta.backupData=update.$set.backupData;});
  assert.deepEqual(await invoiceAssetBuffer("LEGACY",{tenantKey:"CURRENT",previousTenantKeys:["PREVIOUS"]}),image);
  t.mock.method(fs,"readFile",async()=>{throw Object.assign(new Error("Disk removed"),{code:"ENOENT"});});
  assert.deepEqual(await invoiceAssetBuffer("LEGACY",{tenantKey:"CURRENT",previousTenantKeys:["PREVIOUS"]}),image);
});

test("startup protects linked legacy images and continues past missing images",async t=>{
  const image=await png(),meta={fileId:"LOGO",tenantKey:"COMPANY",entityType:"FILES",storageKey:"logo.png",backupData:null};
  const company={tenantKey:"COMPANY",logoFileId:"LOGO",signatureFileId:"MISSING"};
  t.mock.method(CompanyProfile,"find",()=>({select(){return this;},async *cursor(){yield company;}}));
  t.mock.method(FileMeta,"findOne",({fileId})=>query(fileId==="LOGO"?meta:null));
  t.mock.method(fs,"readFile",async()=>image);
  t.mock.method(FileMeta,"updateOne",async(filter,update)=>{meta.backupData=update.$set.backupData;});
  assert.deepEqual(await backupCompanyInvoiceAssets(),{checked:2,unavailable:1});
  assert.deepEqual(meta.backupData,image);
  assert.equal(company.signatureFileId,"MISSING");
});

test("invalid images and failed database writes cannot replace the saved company image",async t=>{
  const company={_id:"COMPANY",tenantKey:"COMPANY",logoFileId:"OLD",signatureFileId:"SIGN"};
  t.mock.method(CompanyProfile,"findOne",()=>query(company));
  const update=t.mock.method(CompanyProfile,"findOneAndUpdate",()=>{throw new Error("Must not link an unsaved file");});
  const create=t.mock.method(FileMeta,"create",async()=>{throw new Error("Database unavailable");});
  t.mock.method(fs,"mkdir",async()=>{throw new Error("No local volume");});
  await assert.rejects(uploadInvoiceAsset({tenantKey:"COMPANY",field:"logoFileId",file:{buffer:Buffer.from("broken PNG")}}),/PNG, JPEG or WebP/);
  assert.equal(create.mock.callCount(),0);
  await assert.rejects(uploadInvoiceAsset({tenantKey:"COMPANY",field:"logoFileId",file:{buffer:await png()}}),/Database unavailable/);
  assert.equal(update.mock.callCount(),0);
  assert.equal(company.logoFileId,"OLD");assert.equal(company.signatureFileId,"SIGN");
});

test("one multipart request saves and links either image, survives disk loss, and enforces validation and role",async t=>{
  const image=await png(),company={_id:"COMPANY",tenantKey:"COMPANY",logoFileId:"OLD",signatureFileId:"SIGN"},saved=new Map();
  t.mock.method(CompanyProfile,"findOne",()=>query(company));
  t.mock.method(CompanyProfile,"findOneAndUpdate",(filter,update)=>{Object.assign(company,update.$set);return query({...company});});
  t.mock.method(FileMeta,"create",async data=>{const meta=new FileMeta(data);saved.set(meta.fileId,meta);return meta;});
  t.mock.method(FileMeta,"findOne",({fileId})=>query(saved.get(fileId)));
  t.mock.method(fs,"mkdir",async()=>{throw new Error("No local volume");});
  t.mock.method(fs,"readFile",async()=>{throw new Error("No local volume");});
  const app=express();let role="SUPERADMIN";
  const handlers=profile.stack.find(layer=>layer.route?.path==="/invoice-assets"&&layer.route.methods.post).route.stack.map(layer=>layer.handle);
  app.post("/invoice-assets",(req,res,next)=>{req.auth={role,tenantKey:"COMPANY",sub:"OWNER"};next();},...handlers);
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())));
  const send=async(field,bytes=image)=>{
    const body=new FormData();body.append("field",field);body.append("file",new Blob([bytes],{type:"image/png"}),"image.png");
    return fetch(`http://127.0.0.1:${server.address().port}/invoice-assets`,{method:"POST",body});
  };
  for (const field of ["logoFileId","signatureFileId"]) {
    const previous={...company},response=await send(field),payload=await response.json();
    assert.equal(response.status,201,JSON.stringify(payload));
    assert.equal(payload.data.company[field],company[field]);assert.notEqual(company[field],previous[field]);
    const other=field==="logoFileId"?"signatureFileId":"logoFileId";assert.equal(company[other],previous[other]);
    const meta=saved.get(company[field]);assert.equal(meta.entityType,"COMPANY_PROFILE");assert.equal(meta.access,"PRIVATE");
    assert.deepEqual(Buffer.from(meta.backupData),image);
    assert.ok(!JSON.stringify(payload).includes("backupData"));
    assert.deepEqual(await invoiceAssetBuffer(company[field],company),image);
  }
  const selected={logoFileId:company.logoFileId,signatureFileId:company.signatureFileId};
  assert.equal((await send("logoFileId",Buffer.from("invalid"))).status,400);
  assert.equal((await send("unrelatedField")).status,400);
  assert.equal((await send("logoFileId",Buffer.alloc(5*1024*1024+1))).status,413);
  role="ADMIN";assert.equal((await send("logoFileId")).status,403);
  assert.equal(saved.size,2);assert.deepEqual({logoFileId:company.logoFileId,signatureFileId:company.signatureFileId},selected);
});
