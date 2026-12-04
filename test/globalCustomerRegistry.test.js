import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import master from "../src/routes/master.js";
import {GlobalCustomer, GenericRecord} from "../src/models/index.js";
import {env} from "../src/config/env.js";

const handler = master.stack.find(layer => layer.route?.path === "/customers" && layer.route.methods.get).route.stack.at(-1).handle;
const response = () => ({status(code) {this.code=code;return this;}, json(payload) {this.payload=payload;return this;}});

test("global registry reads shared identities with a matching count and stable pagination", async t => {
  const rows = [{_id:"id", hiddenId:"GC-1", legalName:"Registry Customer", gstins:[{value:"18AKRPJ2121L2ZX"}], mobiles:[{value:"9000000000"}], globalHealth:{score:84}}];
  let filter, projection;
  t.mock.method(GenericRecord, "find", () => assert.fail("The registry must never read generic records"));
  t.mock.method(GlobalCustomer, "find", value => {
    filter=value;
    return {
      select(fields) {projection=fields;return this;},
      sort(value) {assert.deepEqual(value,{updatedAt:-1,_id:-1});return this;},
      skip(value) {assert.equal(value,50);return this;},
      limit(value) {assert.equal(value,50);return this;},
      async lean() {return rows;},
    };
  });
  t.mock.method(GlobalCustomer, "countDocuments", async value => {assert.deepEqual(value,filter);return 51;});
  const res=response();
  await handler({query:{page:"2",limit:"50"},auth:{tenantKey:"MASTER"}},res);
  assert.deepEqual(filter,{});
  assert.deepEqual(res.payload.data,{items:rows,meta:{page:2,limit:50,total:51,pages:2}});
  assert.ok(projection.includes("aadhaarMasked"));
  assert.ok(!projection.includes("aadhaarHash"));
  assert.ok(!projection.includes("registryDetails"));
});

test("registry search treats special characters literally across identity and contact fields", async t => {
  let filter;
  t.mock.method(GlobalCustomer,"find",value => {
    filter=value;
    return {select(){return this;},sort(){return this;},skip(){return this;},limit(){return this;},async lean(){return [];}};
  });
  t.mock.method(GlobalCustomer,"countDocuments",async value => {assert.deepEqual(value,filter);return 0;});
  const res=response();
  await handler({query:{q:"  A+B [Trade].  "}},res);
  const fields=filter.$or.flatMap(Object.keys);
  for (const field of ["legalName","tradeName","pan","gstins.value","mobiles.value","emails.value"]) assert.ok(fields.includes(field));
  const regex=filter.$or[0].hiddenId;
  assert.equal(regex.test("a+b [trade]."),true);
  assert.equal(regex.test("AAAB TradeX"),false);
  assert.deepEqual(res.payload.data.meta,{page:1,limit:50,total:0,pages:1});
});

test("invalid registry pagination uses defaults and limits are capped", async t => {
  let skipped, limited;
  t.mock.method(GlobalCustomer,"find",() => ({select(){return this;},sort(){return this;},skip(value){skipped=value;return this;},limit(value){limited=value;return this;},async lean(){return [];}}));
  t.mock.method(GlobalCustomer,"countDocuments",async()=>0);
  for (const query of [{page:"bad",limit:"bad"},{page:"-2",limit:"Infinity"},{page:"1.5",limit:"-1"}]) {
    const res=response();await handler({query},res);
    assert.equal(skipped,0);assert.equal(limited,50);
  }
  await handler({query:{limit:"9999"}},response());assert.equal(limited,200);
});

test("registry HTTP endpoint requires a signed MASTER session and returns the standard envelope", async t => {
  t.mock.method(GlobalCustomer,"find",() => ({select(){return this;},sort(){return this;},skip(){return this;},limit(){return this;},async lean(){return [{hiddenId:"GC-HTTP",legalName:"HTTP Customer"}];}}));
  t.mock.method(GlobalCustomer,"countDocuments",async()=>1);
  const app=express();app.use("/api/master",master);
  const server=app.listen(0,"127.0.0.1");
  await new Promise(resolve => server.once("listening",resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url=`http://127.0.0.1:${server.address().port}/api/master/customers`;
  assert.equal((await fetch(url)).status,401);
  const token=role => jwt.sign({role,sub:"registry-test"},env.jwtSecret,{expiresIn:"1m"});
  assert.equal((await fetch(url,{headers:{Authorization:`Bearer ${token("SUPERADMIN")}`}})).status,403);
  const res=await fetch(url,{headers:{Authorization:`Bearer ${token("MASTER")}`}});
  assert.equal(res.status,200);
  const payload=await res.json();
  assert.equal(payload.success,true);
  assert.equal(payload.data.items[0].legalName,"HTTP Customer");
  assert.equal(payload.data.meta.total,1);
});
