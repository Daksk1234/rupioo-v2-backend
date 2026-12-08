import test from "node:test";
import assert from "node:assert/strict";
import { dmsStockSnapshot, dmsAvailableStockMap, ownPostedDirectQuantities } from "../src/services/dmsAvailableStockService.js";

const report = async options => {
  assert.equal(options.reportType,"CLOSING");
  assert.equal(options.financialYear,"2026-27");
  assert.equal(options.tenantKey,"T1");
  return {financialYear:"2026-27",rows:[{id:"P1",productName:"PRODUCT",openingQty:5001,inwardQty:0,pendingQty:0,outwardQty:0,closingQty:5001,cachedCurrentStock:201,cachedReservedStock:0}]};
};
const options = {tenantKey:"T1",financialYear:"2026-27",productIds:["P1"],buildReport:report};

test("5001 Closing Stock, not 201 cached stock; diagnostic exposes 4800", async()=>{
  assert.equal((await dmsAvailableStockMap(options)).get("P1"),5001);
  const result = await dmsStockSnapshot(options);
  assert.equal(result.rows[0].cachedCurrentStock,201);
  assert.equal(result.rows[0].physicalDifference,4800);
});

test("only own posted direct invoice is credited on edit, duplicate lines aggregated",()=>{
  const invoice = {status:"POSTED",invoiceType:"INVOICE",items:[{productId:"P1",qty:3},{productId:"P1",qty:4}]};
  assert.equal(ownPostedDirectQuantities(invoice).get("P1"),7);
  for(const extra of [{invoiceType:"PERFORMA"},{status:"CANCELLED"},{sourceOrderId:"O1"},{billingMode:"ORDER"}]) assert.equal(ownPostedDirectQuantities({...invoice,...extra}).size,0);
});
