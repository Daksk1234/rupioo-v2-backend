import test from 'node:test';
import assert from 'node:assert/strict';
import {foldEffectiveLedgerRows,loadEffectiveLedgerRows} from '../src/services/effectiveLedgerRows.js';
const day='2026-04-06',nextDay='2026-05-06';
const party=(id='A')=>({accountCode:'SYS_SUNDRY_DEBTORS',partyGlobalId:id});
const cash={accountCode:'SYS_CASH'};
const entry=(id,type,account,debit,credit,date=day)=>({_id:`${id}:${account.partyGlobalId||account.bankAccountId||account.accountCode}:${debit}:${credit}:${date}`,transactionId:id,transactionType:type,date,createdAt:day,narration:'Original',...account,debit,credit,status:'POSTED'});
const original=(account,debit,credit,date=day)=>entry('R1','RECEIPT',account,debit,credit,date);
const adj=(id,account,debit,credit,date=day)=>entry(id,'SUPERADMIN_BOOK_ADJUSTMENT',account,debit,credit,date);
const correction=(ids,overrides={})=>({originalSnapshot:{transactionId:'R1',transactionType:'RECEIPT'},activeJournalTransactionIds:ids,date:day,credit:80,debit:0,remarks:'Corrected receipt',...overrides});
const net=rows=>Math.round(rows.reduce((n,r)=>n+r.debit-r.credit,0)*100);
const compare=(raw,edits)=>{const result=foldEffectiveLedgerRows(raw,edits);assert.equal(net(result),net(raw));assert.ok(result.every(r=>r.transactionType!=='SUPERADMIN_BOOK_ADJUSTMENT'));return result;};
test('amount reduction is a single receipt with corrected amount and original voucher number',()=>{
 const rows=compare([original(party(),0,100),adj('A1',party(),20,0)],[correction(['A1'])]);
 assert.equal(rows.length,1);assert.equal(rows[0].credit,80);assert.equal(rows[0].debit,0);assert.equal(rows[0].transactionId,'R1');assert.equal(rows[0].narration,'Corrected receipt');
});
test('amount increase and repeat correction use active IDs, not archived history',()=>{
 const rows=compare([original(party(),0,100),adj('latest',party(),0,20)],[correction(['latest'],{credit:120})]);
 assert.equal(rows.length,1);assert.equal(rows[0].credit,120);
});
test('deletion cancels the original without affecting unrelated same-day vouchers',()=>{
 const other=entry('R2','RECEIPT',party(),0,100);
 const rows=compare([original(party(),0,100),adj('A1',party(),100,0),other],[correction(['A1'],{deleted:true,credit:0})]);
 assert.deepEqual(rows,[other]);
});
test('party reassignment removes old party and gives the new party one receipt',()=>{
 const edit=correction(['A1']);
 assert.deepEqual(compare([original(party('A'),0,100),adj('A1',party('A'),100,0)],[edit]),[]);
 const rows=compare([adj('A1',party('B'),0,80)],[edit]);
 assert.equal(rows.length,1);assert.equal(rows[0].partyGlobalId,'B');assert.equal(rows[0].transactionId,'R1');assert.equal(rows[0].credit,80);
});
test('moving a date cancels old period and posts corrected amount in new period',()=>{
 const rows=compare([original(party(),0,100),adj('A1',party(),100,0),adj('A2',party(),0,80,nextDay)],[correction(['A1','A2'],{date:nextDay})]);
 assert.equal(rows.length,1);assert.equal(rows[0].date,nextDay);assert.equal(rows[0].credit,80);
});
test('direction switch shows a payment instead of a receipt',()=>{
 const rows=compare([original(party(),0,100),adj('A1',party(),180,0)],[correction(['A1'],{credit:0,debit:80,remarks:'Payment'})]);
 assert.equal(rows.length,1);assert.equal(rows[0].transactionType,'PAYMENT');assert.equal(rows[0].debit,80);
});
test('cash and bank movement use their own account identities even with original party snapshot',()=>{
 const cashWithParty={...cash,partyGlobalId:'A'};
 const bank={accountCode:'SYS_BANK_ACCOUNT',ledgerId:'L1',bankAccountId:'B1'};
 const legacyBank={accountCode:'SYS_BANK_ACCOUNT',ledgerId:'L1',partyGlobalId:'A'};
 for(const [oldAccount,newAccount] of [[cashWithParty,cash],[legacyBank,bank]]){
  const rows=compare([original(oldAccount,100,0),adj('A1',newAccount,0,20)],[correction(['A1'])]);
  assert.equal(rows.length,1);assert.equal(rows[0].debit,80);
 }
});
test('remarks-only change preserves amount and corrects original narration',()=>{
 const rows=compare([original(party(),0,100)],[correction([],{credit:100,remarks:'New narration'})]);
 assert.equal(rows[0].narration,'New narration');assert.equal(rows[0].credit,100);
});
test('bank statement transaction types resolve to the same original receipt',()=>{
 const rows=compare([entry('R1','BANK_STATEMENT_RECEIPT',party(),0,100),adj('A1',party(),20,0)],[correction(['A1'])]);
 assert.equal(rows.length,1);assert.equal(rows[0].transactionType,'RECEIPT');assert.equal(rows[0].credit,80);
});
test('complex invoice retains statutory party lines and presents unmatched movement as journal',()=>{
 const invoice=entry('I1','SALES_INVOICE',party(),0,100), suspense={accountCode:'SYS_SUSPENSE'};
 const raw=[invoice,adj('A1',suspense,20,0)];
 const result=compare(raw,[correction(['A1'],{originalSnapshot:{transactionId:'I1',transactionType:'SALES_INVOICE'}})]);
 assert.ok(result.some(r=>r.transactionType==='SALES_INVOICE'&&r.credit===100));assert.ok(result.some(r=>r.transactionType==='JOURNAL'&&r.debit===20&&r.transactionId==='I1'));
});
test('unlinked historical adjustment retains its balance and warns rather than disappearing',()=>{
 const rows=compare([adj('orphan',party(),20,0)],[]);assert.equal(rows[0].transactionType,'JOURNAL');assert.match(rows[0].narration,/reconciliation required/);
});
test('query is scoped to tenant and financial year',async()=>{
 let filter;const model={find(q){filter=q;return {select(){return {lean:async()=>[correction(['A1'])]}}}}};
 const rows=await loadEffectiveLedgerRows({BookCorrection:model,tenantKey:'T',financialYear:'2026-27',rows:[original(party(),0,100),adj('A1',party(),20,0)]});
 assert.deepEqual(filter,{tenantKey:'T',financialYear:'2026-27'});assert.equal(rows[0].credit,80);
});
