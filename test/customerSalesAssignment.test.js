import test from "node:test";
import assert from "node:assert/strict";
import access from "../src/routes/access.js";
import { CustomerLink, PincodeAssignment, Role, User } from "../src/models/index.js";
import { autoAssignCustomersByPincode } from "../src/services/customerAssignmentService.js";

const query = value => ({ select(){return this}, sort(){return this}, populate(){return this}, lean:async()=>value });
const handler = (path, method) => access.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route.stack.at(-1).handle;
const request = body => ({ auth:{role:"SUPERADMIN",tenantKey:"CUSTOMER_ASSIGN_TEST",sub:"admin"}, query:{}, body });
const response = () => ({statusCode:200,status(code){this.statusCode=code;return this},json(payload){this.payload=payload;return this}});
const customer = (id, pin) => ({_id:id,globalCustomerId:id,addresses:[{type:"BILLING",pincode:pin}]});
const personA = {_id:"person-a",name:"Alice",status:"ACTIVE",roleId:"sales-role",role:"SALES_PERSON"};
const personB = {_id:"person-b",name:"Bob",status:"ACTIVE",roleId:"sales-role",role:"SALES_PERSON"};

function mockCoverage(t, users = [personA, personB]) {
  t.mock.method(Role,"find",() => query([{_id:"sales-role",code:"SALES_PERSON",hierarchyOrder:1}]));
  t.mock.method(PincodeAssignment,"find",filter => {
    assert.equal(filter.tenantKey,"CUSTOMER_ASSIGN_TEST");
    assert.equal(filter.status,"ACTIVE");
    return query(filter.pincode === "781001" ? [{departmentId:{_id:"sales-dept",status:"ACTIVE"},userIds:users}] : []);
  });
}

test("sales list includes roleId users without a user department and legacy role-only users",async t => {
  const role = {_id:"sales-role",code:"SALES_PERSON",name:"Sales Person",departmentId:"sales-dept"};
  t.mock.method(Role,"find",() => query([role]));
  t.mock.method(User,"find",filter => {
    assert.equal(filter.tenantKey,"CUSTOMER_ASSIGN_TEST");
    assert.equal(filter.departmentId,undefined);
    assert.ok(filter.$or.some(item => item.roleId?.$in.includes("sales-role")));
    assert.ok(filter.$or.some(item => item.role?.$in.includes("SALES_PERSON")));
    return query([{...personA,role:"STAFF"},{...personB,roleId:undefined}]);
  });
  t.mock.method(PincodeAssignment,"find",() => query([{pincode:"781001",userIds:[personA._id,personB._id]}]));
  const res = response();
  await handler("/sales-pincode-users","get")(request({}),res);
  assert.equal(res.statusCode,200);
  assert.deepEqual(res.payload.data.map(row => [row._id,row.roleCode,row.pincodes]),[
    [personA._id,"SALES_PERSON",["781001"]],[personB._id,"SALES_PERSON",["781001"]],
  ]);
});

test("auto assignment balances covered customers and reports missing or invalid pincodes",async t => {
  mockCoverage(t);
  const records = [customer("c1","781001"),customer("c2","781001"),customer("c3","781002"),customer("c4","")];
  t.mock.method(CustomerLink,"find",filter => {
    assert.equal(filter.tenantKey,"CUSTOMER_ASSIGN_TEST");
    assert.deepEqual(filter.globalCustomerId,{$in:["c1","c2","c3","c4","already-assigned"]});
    assert.deepEqual(filter.salespersonId,{$in:["",null]});
    assert.deepEqual(filter.partyType,{$ne:"CREDITOR"});
    assert.deepEqual(filter.systemManaged,{$ne:true});
    assert.deepEqual(filter.systemKey,{$ne:"CASH"});
    assert.deepEqual(filter.status,{$nin:["DEACTIVATED","DELETED"]});
    return query(records);
  });
  t.mock.method(CustomerLink,"aggregate",async pipeline => {
    assert.equal(pipeline[0].$match.tenantKey,"CUSTOMER_ASSIGN_TEST");
    return [{_id:personA._id,count:1},{_id:personB._id,count:0}];
  });
  t.mock.method(CustomerLink,"bulkWrite",async operations => {
    assert.equal(operations.length,2);
    assert.deepEqual(operations.map(op => op.updateOne.update.$set.salespersonId),[personB._id,personA._id]);
    for (const [index,{updateOne:op}] of operations.entries()) {
      assert.equal(op.filter.tenantKey,"CUSTOMER_ASSIGN_TEST");
      assert.deepEqual(op.filter.salespersonId,{$in:["",null]});
      assert.deepEqual(op.filter.addresses,records[index].addresses);
      assert.equal(op.update.$push.approvalHistory.by,"admin");
      assert.equal(op.update.$push.approvalHistory.changes.mode,"AUTO_PINCODE");
    }
    return {modifiedCount:2};
  });
  const res = response();
  await handler("/sales-auto-assign","post")(request({ids:[...records.map(row => row._id),"already-assigned"]}),res);
  assert.deepEqual(res.payload.data,{updated:2,noCoverage:1,invalidPincodes:1,skipped:1});
});

test("inactive salespeople cannot receive automatic assignments",async t => {
  mockCoverage(t,[{...personA,status:"INACTIVE"}]);
  t.mock.method(CustomerLink,"find",() => query([customer("c1","781001")]));
  t.mock.method(CustomerLink,"aggregate",() => assert.fail("No eligible salesperson"));
  t.mock.method(CustomerLink,"bulkWrite",() => assert.fail("Must not assign inactive salespeople"));
  assert.deepEqual(await autoAssignCustomersByPincode({tenantKey:"CUSTOMER_ASSIGN_TEST",ids:["c1"],actorId:"admin"}),
    {updated:0,noCoverage:1,invalidPincodes:0,skipped:0});
});

test("auto assignment reports concurrent ownership edits as skipped",async t => {
  mockCoverage(t,[personA]);
  t.mock.method(CustomerLink,"find",() => query([customer("c1","781001")]));
  t.mock.method(CustomerLink,"aggregate",async() => []);
  t.mock.method(CustomerLink,"bulkWrite",async() => ({modifiedCount:0}));
  const result = await autoAssignCustomersByPincode({tenantKey:"CUSTOMER_ASSIGN_TEST",ids:["c1"],actorId:"admin"});
  assert.deepEqual(result,{updated:0,noCoverage:0,invalidPincodes:0,skipped:1});
});

test("auto assignment uses the billing pincode ahead of a different shipping pincode",async t => {
  mockCoverage(t,[personA]);
  t.mock.method(CustomerLink,"find",() => query([{_id:"c1",addresses:[{type:"SHIPPING",pincode:"781002"},{type:"billing",pincode:781001}]}]));
  t.mock.method(CustomerLink,"aggregate",async() => []);
  t.mock.method(CustomerLink,"bulkWrite",async operations => {
    assert.equal(operations[0].updateOne.update.$push.approvalHistory.changes.pincode,"781001");
    return {modifiedCount:1};
  });
  const result = await autoAssignCustomersByPincode({tenantKey:"CUSTOMER_ASSIGN_TEST",ids:["c1"],actorId:"admin"});
  assert.equal(result.updated,1);
});

test("auto assignment requires assignment permissions and a bounded selection",async t => {
  t.mock.method(CustomerLink,"find",() => assert.fail("Rejected requests must not load customers"));
  const forbidden = response();
  await handler("/sales-auto-assign","post")({...request({ids:["c1"]}),auth:{role:"SALES_PERSON",permissions:[]}},forbidden);
  assert.equal(forbidden.statusCode,403);
  for (const ids of [undefined,[],"c1",[null],[""],Array(2001).fill("c1")]) {
    const res = response();
    await handler("/sales-auto-assign","post")(request({ids}),res);
    assert.equal(res.statusCode,400);
  }
});
