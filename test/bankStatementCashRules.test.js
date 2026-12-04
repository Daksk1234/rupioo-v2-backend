import test from 'node:test';
import assert from 'node:assert/strict';
import {isBankStatementCashDeposit} from '../src/services/bankStatementCashRules.js';

test('explicit bank cash deposits match by narration, upload mode, party, or amount direction',()=>{
  for(const hint of [
    {remarks:'CASH DEPOSIT branch 101'}, {remarks:'CASH DEP/1234'},
    {remarks:'Cash deposited at branch'}, {remarks:'DEP CASH'},
    {remarks:'CDM/1234567890'}, {sourceMode:'CASH'},
    {sourcePartyName:'CASH'}, {sourceType:'Cash Deposit'},
    {remarks:'Cash deposite'},
  ]) assert.equal(isBankStatementCashDeposit({credit:5000,debit:0,...hint}),true,JSON.stringify(hint));
});

test('payments, cash-deposit fees/reversals and ordinary customer receipts are not cash deposits',()=>{
  for(const row of [
    {debit:5000,credit:0,remarks:'CASH DEPOSIT'},
    {credit:5000,debit:1,remarks:'CASH DEPOSIT'},
    {credit:50,remarks:'CASH DEPOSIT CHARGES REFUND'},
    {credit:5000,remarks:'CDM REVERSAL'},
    {credit:5000,remarks:'NEFT FROM CUSTOMER'},
    {credit:5000,remarks:'Payment for cash invoice'},
    {credit:0,sourceMode:'CASH'},
  ]) assert.equal(isBankStatementCashDeposit(row),false,JSON.stringify(row));
});
