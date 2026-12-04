import test from "node:test";
import assert from "node:assert/strict";
import {invoicePrintContext} from "../src/routes/transactions.js";
import {CompanyProfile,BankAccount,Branding,User,Transporter} from "../src/models/index.js";
import {financialModels} from "../src/services/accountingService.js";

const query=value=>({select(){return this;},sort(){return this;},async lean(){return value;}});
test("invoice ledger balance includes opening balance, previous FY carry-forward and current postings",async t=>{
  const tenantKey="INVOICE_LEDGER_TEST",customer={globalCustomerId:"CUSTOMER",accountingProfile:{financialYear:"2025-26",openingBalance:500,openingBalanceType:"DR"}};
  t.mock.method(CompanyProfile,"findOne",()=>query({tenantKey}));
  t.mock.method(BankAccount,"findOne",()=>query(null));t.mock.method(BankAccount,"countDocuments",async()=>0);
  t.mock.method(Branding,"findOne",()=>query(null));
  for(const fy of ["2025-26","2026-27"]) {
    const models=financialModels(tenantKey,fy);
    t.mock.method(models.SalesInvoice,"aggregate",async()=>[{total:60000000}]);
    const rows=fy==="2025-26" ? [{transactionType:"SALES_INVOICE",transactionId:"PRIOR",date:"2025-06-01",debit:200,credit:0}] : [{transactionType:"SALES_INVOICE",transactionId:"CURRENT",date:"2026-06-01",debit:1000,credit:0},{transactionType:"SALES_CREDIT_NOTE",transactionId:"CREDIT",date:"2026-06-02",debit:0,credit:250}];
    t.mock.method(models.LedgerEntry,"find",()=>query(rows));
    for(const model of [models.SalesInvoice,models.Receipt,models.CreditNote])t.mock.method(model,"find",()=>query([]));
    t.mock.method(models.Receipt,"findOne",()=>query(null));
  }
  const result=await invoicePrintContext({tenantKey,financialYear:"2026-27",customer,invoice:{customerGlobalId:"CUSTOMER"}});
  assert.equal(result.ledgerSigned,1450);
  assert.equal(result.companySalesValue,60000000);
});

test("print context resolves tenant-local salesperson and outside carrier details without changing customer turnover",async t=>{
  const tenantKey="INVOICE_CONTACT_TEST",financialYear="2026-27";
  const salespersonId="507f1f77bcf86cd799439011",transporterId="507f191e810c19729de860ea";
  const customer={globalCustomerId:"CUSTOMER",salespersonId,annualTurnover:60000000};
  t.mock.method(CompanyProfile,"findOne",()=>query({tenantKey}));
  t.mock.method(BankAccount,"findOne",()=>query(null));t.mock.method(BankAccount,"countDocuments",async()=>0);
  t.mock.method(Branding,"findOne",()=>query(null));
  t.mock.method(User,"findOne",filter=>{assert.deepEqual(filter,{_id:salespersonId,tenantKey});return query({name:"Assigned Salesperson"});});
  const carrier=t.mock.method(Transporter,"findOne",filter=>{assert.deepEqual(filter,{_id:transporterId,tenantKey});return query({name:"Existing Carrier",address:"Carrier Office",mobile:"9876543210"});});
  const models=financialModels(tenantKey,financialYear);
  t.mock.method(models.SalesInvoice,"aggregate",async pipeline=>{
    assert.deepEqual(pipeline[0].$match,{tenantKey,financialYear,status:{$in:["POSTED","COMPLETED"]},invoiceType:{$ne:"PERFORMA"}});
    return [{total:1000}];
  });
  for(const model of [models.LedgerEntry,models.SalesInvoice,models.Receipt,models.CreditNote])t.mock.method(model,"find",()=>query([]));
  t.mock.method(models.Receipt,"findOne",()=>query(null));
  const invoice={customerGlobalId:"CUSTOMER",transportAssignment:{mode:"OUTSIDE",transporterId}};
  const result=await invoicePrintContext({tenantKey,financialYear,customer,invoice});
  assert.equal(result.salespersonName,"Assigned Salesperson");
  assert.equal(result.transporter.mobile,"9876543210");
  assert.equal(result.customer.annualTurnover,60000000);
  assert.equal(result.companySalesValue,1000);
  const local=await invoicePrintContext({tenantKey,financialYear,customer,invoice:{...invoice,transportAssignment:{mode:"LOCAL",transporterId}}});
  assert.equal(local.transporter,null);assert.equal(carrier.mock.callCount(),1);
});
