import test from 'node:test';
import assert from 'node:assert/strict';
import bankRoutes from '../src/routes/banks.js';
import {financialModels} from '../src/services/accountingService.js';
import {postCustodyApprovedReceipt} from '../src/services/salespersonReceiptWorkflowService.js';
import {resolveSuperadminBookSource} from '../src/services/superadminBookSource.js';
import {inspectBankLedgerRows} from '../src/services/bankLedgerIntegrityService.js';
import {BankAccount,CompanyLedger,CustomerLink,GlobalCustomer,User} from '../src/models/index.js';

const tenantKey='BANK_POSTING_INTEGRATION_TEST',financialYear='2026-27';
const banks=[{bankAccountId:'BANK-A',bankName:'Main Bank',ledgerId:'LA',accountType:'CURRENT',financialYear,openingBalance:1000,openingBalanceType:'DR',status:'ACTIVE'},
 {bankAccountId:'BANK-B',bankName:'OD Bank',ledgerId:'LB',accountType:'OD',financialYear,openingBalance:1000,openingBalanceType:'DR',status:'ACTIVE'}];
const valueAt=(row,path)=>path.split('.').reduce((v,key)=>v?.[key],row);
const equal=(a,b)=>a instanceof Date||b instanceof Date?new Date(a).getTime()===new Date(b).getTime():a==null&&b==null||a===b;
function matches(row,filter){return Object.entries(filter).every(([field,condition])=>{
 if(field==='$or')return condition.some(part=>matches(row,part));
 if(field==='$and')return condition.every(part=>matches(row,part));
 const value=valueAt(row,field);
 if(condition instanceof RegExp)return condition.test(String(value||''));
 if(condition&&typeof condition==='object'&&!(condition instanceof Date))return Object.entries(condition).every(([op,v])=>{
  if(op==='$in')return v.some(item=>equal(value,item));if(op==='$nin')return !v.some(item=>equal(value,item));
  if(op==='$ne')return !equal(value,v);if(op==='$exists')return (value!==undefined)===v;
  if(op==='$type')return typeof value===v;if(op==='$gte')return new Date(value)>=new Date(v);if(op==='$lte')return new Date(value)<=new Date(v);
  throw new Error('Unhandled query operation '+op);
 });
 return equal(value,condition);
});}
const query=value=>({lean:async()=>value,select(){return this},sort(){return this},skip(){return this},limit(){return this},session(){return this},
 then(resolve,reject){return Promise.resolve(value).then(resolve,reject)}});
const ledger=(id,transactionType,accountCode,debit,credit,extra={})=>({_id:id,tenantKey,financialYear,transactionId:id,transactionType,
 accountCode,date:new Date('2026-04-03'),debit,credit,status:'POSTED',...extra});
function fixture(t,initial={}){
 const models=financialModels(tenantKey,financialYear),state={receipts:[],payments:[],contras:[],transfers:[],statements:[],corrections:[],ledger:[],...initial};
 for(const [Model,key] of [[models.Receipt,'receipts'],[models.Payment,'payments'],[models.ContraVoucher,'contras'],
  [models.BankTransfer,'transfers'],[models.BankStatementRow,'statements'],[models.BookCorrection,'corrections'],[models.LedgerEntry,'ledger']]){
  t.mock.method(Model,'find',filter=>query(state[key].filter(row=>matches(row,filter))));
  t.mock.method(Model,'findOne',filter=>query(state[key].find(row=>matches(row,filter))||null));
 }
 t.mock.method(BankAccount,'find',filter=>query(banks.map(bank=>({...bank,tenantKey})).filter(row=>matches(row,filter))));
 t.mock.method(BankAccount,'findOne',filter=>query(banks.map(bank=>({...bank,tenantKey})).find(row=>matches(row,filter))||null));
 t.mock.method(CustomerLink,'findOne',()=>query({globalCustomerId:'CUSTOMER',accountingProfile:{systemAccountCode:'SYS_SUNDRY_DEBTORS'}}));
 t.mock.method(CustomerLink,'find',()=>query([{globalCustomerId:'CUSTOMER',localName:'Test Customer'}]));
 t.mock.method(GlobalCustomer,'find',()=>query([]));t.mock.method(User,'find',()=>query([]));
 t.mock.method(models.LedgerEntry,'init',async()=>{});
 const session={async withTransaction(fn){const before=structuredClone(state);try{await fn()}catch(error){Object.assign(state,before);throw error}},async endSession(){}};
 t.mock.method(models.LedgerEntry.db,'startSession',async()=>session);
 t.mock.method(models.LedgerEntry,'insertMany',async(rows,options)=>{
  assert.equal(options.session,session);const posted=rows.map((row,index)=>({...row,_id:(state.ledger.length+index+1).toString(16).padStart(24,'0')}));state.ledger.push(...posted);return posted;
 });
 t.mock.method(models.Receipt,'updateOne',async(filter,update,options)=>{
  assert.equal(options.session,session);const receipt=state.receipts.find(row=>matches(row,filter));
  if(!receipt)return {matchedCount:0,modifiedCount:0};if(state.failReceiptUpdate)throw new Error('Simulated receipt update failure');
  Object.assign(receipt,update.$set);return {matchedCount:1,modifiedCount:1};
 });
 return {state,models};
}
async function readBank(bankAccountId='BANK-A',extra={}){
 const handler=bankRoutes.stack.find(layer=>layer.route?.path==='/transactions'&&layer.route.methods.get).route.stack[0].handle;
 const res={status(code){this.statusCode=code;return this},json(payload){this.payload=payload;return this}};
 await handler({auth:{tenantKey,role:'SUPERADMIN',permissions:['*']},query:{financialYear,bankAccountId,...extra}},res);
 assert.equal(res.payload.success,true,JSON.stringify(res.payload));return res.payload.data;
}
const cheque=()=>({_id:'c'.repeat(24),tenantKey,financialYear,receiptNo:'COL-CHQ',date:new Date('2026-04-01'),amount:300,
 mode:'BANK',receiptType:'CHEQUE',status:'POSTED',collectionSource:'SALESPERSON_APP',customerOtpStatus:'VERIFIED',
 customerGlobalId:'CUSTOMER',partyNameSnapshot:'Test Customer',chequeApprovalStatus:'APPROVED',receiptWorkflowStatus:'READY_TO_POST_LEDGER'});
const postCheque=(bankAccountId='BANK-B')=>postCustodyApprovedReceipt({tenantKey,financialYear,receiptId:'c'.repeat(24),channel:'CHEQUE',
 bankAccountId,bankReceivedDate:'2026-05-07',actorId:'accounts'});

const statement=(id,date,debit,credit,extra={})=>({_id:id,tenantKey,financialYear,bankAccountId:'BANK-A',
 transactionId:id,transactionType:credit?'RECEIPT':'PAYMENT',classification:'POSTED',date,debit,credit,rowNo:2,
 runningBalance:999999,...extra});

test('CSV upload preview uses opening + credit/receipt - debit/payment in chronological order',async t=>{
 const {state,models}=fixture(t);
 t.mock.method(BankAccount,'findOne',()=>query({...banks[0],tenantKey,openingBalance:314213.35}));
 t.mock.method(CompanyLedger,'find',()=>query([]));
 t.mock.method(CustomerLink,'find',()=>query([]));
 t.mock.method(models.BankStatementImport,'find',()=>query([]));
 t.mock.method(models.BankStatementImport,'create',async row=>row);
 t.mock.method(models.BankStatementRow,'create',async row=>{
  const doc={...row,_id:`draft-${row.rowNo}`,toObject(){const {toObject,...data}=this;return data}};
  state.statements.push(doc);return doc;
 });
 const handler=bankRoutes.stack.find(layer=>layer.route?.path==='/:id/statement-preview').route.stack.at(-1).handle;
 const res={status(code){this.statusCode=code;return this},json(payload){this.payload=payload;return this}};
 await handler({auth:{tenantKey,sub:'accounts'},params:{id:'bank-a'},file:{originalname:'2026-2027.csv',mimetype:'text/csv',
  buffer:Buffer.from('Date,Remarks,Debit,Credit\n02-04-2026,Unidentified credit,,25000\n01-04-2026,Unidentified debit,137600,\n')}},res,error=>{throw error});
 assert.equal(res.payload.success,true,JSON.stringify(res.payload));
 const preview=res.payload.data;
 assert.equal(preview.financialYear,'2026-27');assert.equal(preview.openingBalance,314213.35);
 assert.deepEqual(preview.reviewRows.map(row=>[row.transactionType,row.debit,row.credit,row.runningBalance]),[
  ['PAYMENT',137600,0,176613.35],['RECEIPT',0,25000,201613.35],
 ]);
 assert.equal(preview.closingBalance,201613.35);
});

test('bank bulk upload includes every cash deposit, auto-matches cash and posts one balanced contra per deposit',async t=>{
 const {state,models}=fixture(t);
 t.mock.method(BankAccount,'findOne',()=>query({...banks[0],tenantKey}));
 t.mock.method(CompanyLedger,'find',()=>query([]));
 t.mock.method(CustomerLink,'find',()=>query([]));
 t.mock.method(models.BankStatementImport,'find',()=>query([]));
 const document=row=>({...row,async save(){return this},toObject(){
  return Object.fromEntries(Object.entries(this).filter(([,value])=>typeof value!=='function'));
 }});
 let batch;
 t.mock.method(models.BankStatementImport,'create',async row=>(batch=document(row)));
 t.mock.method(models.BankStatementImport,'findOne',()=>query(batch));
 t.mock.method(models.BankStatementRow,'create',async row=>{
  const doc=document({...row,_id:`cash-draft-${row.rowNo}`});state.statements.push(doc);return doc;
 });
 t.mock.method(models.BankStatementRow,'findOneAndUpdate',async(filter,update)=>{
  const row=state.statements.find(item=>matches(item,filter));if(!row)return null;
  Object.assign(row,update.$set);return row;
 });
 t.mock.method(models.BankStatementRow,'bulkWrite',async operations=>{
  for(const {updateOne} of operations)Object.assign(state.statements.find(row=>matches(row,updateOne.filter)),updateOne.update.$set);
 });
 for(const Model of [models.Receipt,models.Payment,models.BankStatementRow])t.mock.method(Model,'init',async()=>{});
 for(const Model of [models.BankTransfer,models.ContraVoucher,models.LedgerEntry])t.mock.method(Model,'exists',async()=>null);
 for(const Model of [models.Receipt,models.Payment]){
  t.mock.method(Model,'create',async()=>{throw new Error('Cash deposits must not create customer vouchers')});
  t.mock.method(Model,'bulkWrite',async()=>{});
  t.mock.method(Model,'deleteMany',async()=>{});
 }
 t.mock.method(models.LedgerEntry,'deleteMany',async()=>{});
 t.mock.method(models.LedgerEntry,'insertMany',async rows=>{
  const posted=rows.map((row,index)=>({...row,_id:`cash-journal-${state.ledger.length+index}`}));state.ledger.push(...posted);return posted;
 });
 const response=()=>({status(code){this.statusCode=code;return this},json(payload){this.payload=payload;return this}});
 const previewHandler=bankRoutes.stack.find(layer=>layer.route?.path==='/:id/statement-preview').route.stack.at(-1).handle;
 const res=response();
 await previewHandler({auth:{tenantKey,sub:'accounts'},params:{id:'bank-a'},file:{originalname:'cash-deposits.csv',mimetype:'text/csv',
  buffer:Buffer.from('Date,Party Name,Remarks,Mode,Debit,Credit\n01-04-2026,,CASH DEPOSIT/B001,BANK,,5000\n01-04-2026,,CASH DEPOSIT/B001,BANK,,5000\n01-04-2026,,Branch counter,CASH,,2000\n02-04-2026,,CDM/012345,BANK,,3000\n')}},res,error=>{throw error});
 assert.equal(res.payload.success,true,JSON.stringify(res.payload));
 const preview=res.payload.data;
 assert.equal(preview.totalRows,4);assert.equal(preview.autoMatchedRows,4);assert.equal(preview.unmatchedRows,0);
 assert.deepEqual(preview.reviewRows.map(row=>[row.mode,row.matchedPartyGlobalId,row.runningBalance]),[
  ['BANK','CASH:COMPANY',6000],['BANK','CASH:COMPANY',11000],['BANK','CASH:COMPANY',13000],['BANK','CASH:COMPANY',16000],
 ]);
 const submitHandler=bankRoutes.stack.find(layer=>layer.route?.path==='/:id/statement-submit/:importId').route.stack[0].handle;
 const submitted=response();
 await submitHandler({auth:{tenantKey,sub:'accounts'},params:{id:'bank-a',importId:preview.importId},body:{financialYear}},submitted,error=>{throw error});
 assert.equal(submitted.payload.success,true,JSON.stringify(submitted.payload));
 assert.equal(submitted.payload.data.postedRows,4);assert.equal(submitted.payload.data.errorRows,0);
 assert.equal(state.ledger.length,8);assert.equal(state.receipts.length,0);assert.equal(state.payments.length,0);
 assert.ok(state.ledger.every(row=>row.transactionType==='CONTRA'));
 assert.equal(state.ledger.filter(row=>row.accountCode==='SYS_BANK_ACCOUNT').reduce((sum,row)=>sum+row.debit,0),15000);
 assert.equal(state.ledger.filter(row=>row.accountCode==='SYS_CASH').reduce((sum,row)=>sum+row.credit,0),15000);
 const book=await readBank();assert.equal(book.meta.total,4);assert.equal(book.totals.credit,15000);
});

test('identical bank lines and repeated uploads can be reviewed and posted independently, with every entry retained in reports',async t=>{
 const {state,models}=fixture(t),batches=[];
 t.mock.method(BankAccount,'findOne',()=>query({...banks[0],tenantKey}));t.mock.method(CompanyLedger,'find',()=>query([]));
 const document=row=>({...row,async save(){return this;},toObject(){return Object.fromEntries(Object.entries(this).filter(([,value])=>typeof value!=='function'));}});
 t.mock.method(models.BankStatementImport,'find',filter=>query(batches.filter(row=>matches(row,filter))));
 t.mock.method(models.BankStatementImport,'findOne',filter=>query(batches.find(row=>matches(row,filter))||null));
 t.mock.method(models.BankStatementImport,'create',async row=>{const doc=document(row);batches.push(doc);return doc;});
 t.mock.method(models.BankStatementRow,'create',async row=>{
  assert.ok(!state.statements.some(saved=>saved.fingerprint===row.fingerprint));const doc=document({...row,_id:`repeat-row-${state.statements.length}`});state.statements.push(doc);return doc;
 });
 t.mock.method(models.BankStatementRow,'findOneAndUpdate',async(filter,update)=>{
  const row=state.statements.find(item=>matches(item,filter));if(!row)return null;
  assert.ok(!state.statements.some(item=>item!==row&&item.postingFingerprint===update.$set.postingFingerprint));Object.assign(row,update.$set);return row;
 });
 for(const [Model,key] of [[models.BankStatementRow,'statements'],[models.Receipt,'receipts'],[models.Payment,'payments']]){
  t.mock.method(Model,'init',async()=>{});
  t.mock.method(Model,'bulkWrite',async operations=>{for(const {updateOne} of operations)Object.assign(state[key].find(row=>matches(row,updateOne.filter)),updateOne.update.$set);});
 }
 for(const [Model,key] of [[models.Receipt,'receipts'],[models.Payment,'payments']])t.mock.method(Model,'create',async row=>{const doc=document({...row,_id:`${key}-${state[key].length}`});state[key].push(doc);return doc;});
 for(const Model of [models.BankTransfer,models.ContraVoucher,models.LedgerEntry])t.mock.method(Model,'exists',()=>assert.fail('Bulk upload must not compare transactions with previous bank movements'));
 t.mock.method(models.LedgerEntry,'insertMany',async rows=>{const posted=rows.map((row,index)=>({...row,_id:`repeat-journal-${state.ledger.length+index}`}));state.ledger.push(...posted);return posted;});
 const response=()=>({status(code){this.statusCode=code;return this;},json(payload){this.payload=payload;return this;}});
 const handler=path=>bankRoutes.stack.find(layer=>layer.route?.path===path).route.stack.at(-1).handle;
 const file={originalname:'repeat.csv',mimetype:'text/csv',buffer:Buffer.from('Date,Remarks,Debit,Credit\n01-04-2026,Test Customer NEFT,,100\n01-04-2026,Test Customer NEFT,,100\n01-04-2026,Test Customer transfer,50,\n')};
 for(let upload=0;upload<2;upload++){
  const preview=response();await handler('/:id/statement-preview')({auth:{tenantKey,sub:'accounts'},params:{id:'bank-a'},file},preview,error=>{throw error;});
  assert.equal(preview.payload.success,true,JSON.stringify(preview.payload));assert.equal(preview.payload.data.totalRows,3);
  const importId=preview.payload.data.importId;
  const review=response();await handler('/:id/statement-review/:importId')({auth:{tenantKey,sub:'accounts'},params:{id:'bank-a',importId},body:{financialYear,rows:preview.payload.data.reviewRows.map(row=>({rowNo:row.rowNo,remarks:row.remarks}))}},review,error=>{throw error;});
  assert.equal(review.payload.success,true,JSON.stringify(review.payload));assert.equal(review.payload.data.reviewRows.length,3);
  const posted=response();await handler('/:id/statement-submit/:importId')({auth:{tenantKey,sub:'accounts'},params:{id:'bank-a',importId},body:{financialYear}},posted,error=>{throw error;});
  assert.equal(posted.payload.success,true,JSON.stringify(posted.payload));assert.equal(posted.payload.data.postedRows,3);assert.equal(posted.payload.data.errorRows,0);
 }
 assert.equal(state.statements.length,6);assert.equal(state.receipts.length,4);assert.equal(state.payments.length,2);
 assert.equal(new Set(state.statements.map(row=>row.postingFingerprint)).size,6);
 const checked=await inspectBankLedgerRows({tenantKey,financialYear,rows:state.ledger});assert.equal(checked.rows.length,12);assert.deepEqual(checked.duplicateIds,[]);
 const book=await readBank();assert.equal(book.meta.total,6);assert.equal(book.totals.credit,400);assert.equal(book.totals.debit,100);
 assert.equal(book.items.at(-1).runningBalance,1300);
});

test('1 April 2026: bank master DR opening 314213.35 less payment 137600 leaves 176613.35',async t=>{
 fixture(t,{statements:[statement('april-payment','2026-04-01',137600,0)]});
 t.mock.method(BankAccount,'findOne',()=>query({...banks[0],tenantKey,
  openingBalances:[{financialYear,amount:314213.35,type:'DR',source:'MANUAL'}]}));
 const book=await readBank('BANK-A',{groupByMonth:'1'});
 assert.equal(book.items[0].runningBalance,176613.35);
 assert.equal(book.monthlySummaries[0].openingBalance,314213.35);
 assert.equal(book.monthlySummaries[0].closingBalance,176613.35);
});

test('bank account API sends the same signed opening used by statement balances and exports',async t=>{
 fixture(t,{statements:[statement('april-payment','2026-04-01',137600,0)]});
 t.mock.method(BankAccount,'find',()=>query([{...banks[0],_id:'bank-a',tenantKey,
  openingBalances:[{financialYear,amount:314213.35,type:'DR',source:'MANUAL'}]}]));
 t.mock.method(BankAccount,'countDocuments',async()=>1);
 const handler=bankRoutes.stack.find(layer=>layer.route?.path==='/'&&layer.route.methods.get).route.stack[0].handle;
 const res={status(code){this.statusCode=code;return this},json(payload){this.payload=payload;return this}};
 await handler({auth:{tenantKey},query:{financialYear}},res);
 assert.equal(res.payload.success,true,JSON.stringify(res.payload));
 const bank=res.payload.data.items[0];
 assert.equal(bank.fyOpeningSignedBalance,314213.35);assert.equal(bank.fyClosingBalance,176613.35);
});

test('rebuilding existing uploaded statements repairs the stored payment balance using the master opening',async t=>{
 const {state,models}=fixture(t,{statements:[statement('april-payment','2026-04-01',137600,0)],
  payments:[{tenantKey,financialYear,paymentNo:'april-payment',statementImportId:'upload',runningBalance:-451813.35}]});
 t.mock.method(BankAccount,'findOne',()=>query({...banks[0],tenantKey,openingBalance:314213.35}));
 for(const [Model,key] of [[models.BankStatementRow,'statements'],[models.Payment,'payments']]){
  t.mock.method(Model,'bulkWrite',async operations=>{
   for(const {updateOne} of operations){
    const row=state[key].find(item=>matches(item,updateOne.filter));
    assert.ok(row);Object.assign(row,updateOne.update.$set);
   }
  });
 }
 const handler=bankRoutes.stack.find(layer=>layer.route?.path==='/transactions/rebuild-running').route.stack[0].handle;
 const res={status(code){this.statusCode=code;return this},json(payload){this.payload=payload;return this}};
 await handler({auth:{tenantKey,role:'SUPERADMIN'},body:{financialYear,bankAccountId:'BANK-A'}},res);
 assert.equal(res.payload.success,true,JSON.stringify(res.payload));
 assert.equal(res.payload.data.closingBalance,176613.35);
 assert.equal(state.statements[0].runningBalance,176613.35);assert.equal(state.payments[0].runningBalance,176613.35);
});

test('expanded FY 2026-27 month reads forward: debit subtracts and credit adds, including prior months',async t=>{
 fixture(t,{statements:[
  statement('may-credit','2026-05-20',0,250),
  statement('may-debit','2026-05-04',300,0),
  statement('april-credit','2026-04-30',0,500),
 ]});
 const book=await readBank('BANK-A',{groupByMonth:'1',fromDate:'2026-05-01',toDate:'2026-05-31'});
 assert.deepEqual(book.items.map(row=>[row.transactionId,row.runningBalance]),[
  ['may-debit',1200],['may-credit',1450],
 ]);
 assert.equal(book.monthlySummaries[1].debit,300);assert.equal(book.monthlySummaries[1].credit,250);
});

test('same-day statements from separate uploads and manual vouchers follow their running-balance order',async t=>{
 fixture(t,{statements:[
  statement('later-upload','2026-05-04',0,200,{createdAt:'2026-05-07',rowNo:2}),
  statement('first-upload-row-3','2026-05-04',50,0,{createdAt:'2026-05-05',rowNo:3}),
  statement('first-upload-row-2','2026-05-04',100,0,{createdAt:'2026-05-05',rowNo:2}),
 ],payments:[{_id:'manual-payment',tenantKey,financialYear,bankAccountId:'BANK-A',paymentNo:'manual-payment',
  date:'2026-05-04',createdAt:'2026-05-06',amount:25,mode:'BANK',status:'POSTED'}]});
 const book=await readBank('BANK-A',{fromDate:'2026-05-01',toDate:'2026-05-31'});
 assert.deepEqual(book.items.map(row=>[row.transactionId,row.runningBalance]),[
  ['first-upload-row-2',900],['first-upload-row-3',850],['manual-payment',825],['later-upload',1025],
 ]);
});

test('month pagination starts with the first entry and continues the balance on the next page',async t=>{
 fixture(t,{statements:Array.from({length:12},(_,index)=>{
  const day=12-index;
  return statement(`entry-${day}`,`2026-05-${String(day).padStart(2,'0')}`,10,0);
 })});
 const scope={fromDate:'2026-05-01',toDate:'2026-05-31',limit:10};
 const first=await readBank('BANK-A',{...scope,page:1});
 const second=await readBank('BANK-A',{...scope,page:2});
 assert.deepEqual(first.items.map(row=>row.transactionId),Array.from({length:10},(_,index)=>`entry-${index+1}`));
 assert.deepEqual(second.items.map(row=>[row.transactionId,row.runningBalance]),[['entry-11',890],['entry-12',880]]);
 assert.equal(first.meta.total,12);assert.equal(first.meta.pages,2);
});

test('cash-bank vouchers appear on the opposite bank side with accurate balances and no duplicate contra rows',async t=>{
 const {state}=fixture(t,{payments:[{tenantKey,financialYear,paymentNo:'CASH-PAY',mode:'CASH',status:'POSTED',amount:50}],
 receipts:[{tenantKey,financialYear,receiptNo:'CASH-RCT',mode:'CASH',status:'POSTED',amount:100}],
 contras:[{_id:'contra-in',tenantKey,financialYear,contraNo:'CONTRA-IN',status:'POSTED',bankAccountId:'BANK-A',date:'2026-04-03',direction:'DEPOSIT',amount:200},
  {_id:'contra-out',tenantKey,financialYear,contraNo:'CONTRA-OUT',status:'POSTED',bankAccountId:'BANK-A',date:'2026-04-03',direction:'WITHDRAWAL',amount:20}],
 ledger:[ledger('CASH-PAY','PAYMENT','SYS_BANK_ACCOUNT',50,0,{ledgerId:'LA'}),ledger('cash-pay-leg','PAYMENT','SYS_CASH',0,50,{transactionId:'CASH-PAY'}),
  ledger('CASH-RCT','RECEIPT','SYS_BANK_ACCOUNT',0,100,{bankAccountId:'BANK-A'}),ledger('cash-rct-leg','RECEIPT','SYS_CASH',100,0,{transactionId:'CASH-RCT'}),
  ledger('CONTRA-IN','CONTRA','SYS_BANK_ACCOUNT',200,0,{bankAccountId:'BANK-A'}),ledger('CONTRA-OUT','CONTRA','SYS_BANK_ACCOUNT',0,20,{bankAccountId:'BANK-A'})]});
 const book=await readBank('BANK-A',{groupByMonth:'1'});
 assert.equal(book.meta.total,4);assert.equal(book.totals.credit,250);assert.equal(book.totals.debit,120);
 assert.equal(book.monthlySummaries[0].closingBalance,1130);assert.equal(book.monthlySummaries[1].openingBalance,1130);
 assert.equal(book.items.find(row=>row.transactionId==='CASH-PAY').credit,50);
 assert.equal(book.items.find(row=>row.transactionId==='CASH-RCT').debit,100);
 const source=await resolveSuperadminBookSource({tenantKey,financialYear,book:'BANK',sourceKey:book.items.find(row=>row.transactionId==='CASH-PAY')._listId});
 assert.equal(source.originalCredit,50);assert.equal(source.bankAccountId,'BANK-A');assert.equal(state.ledger.length,6);
});

test('cheque Post to Ledger atomically credits its selected bank on the bank receipt date and retries once',async t=>{
 const {state}=fixture(t,{receipts:[cheque()]});
 assert.equal((await readBank('BANK-B')).meta.total,0);
 const result=await postCheque();assert.equal(result.alreadyPosted,false);assert.equal(state.ledger.length,2);
 assert.equal(state.ledger.find(line=>line.accountCode==='SYS_BANK_OD').debit,300);
 const book=await readBank('BANK-B',{groupByMonth:'1',fromDate:'2026-05-01',toDate:'2026-05-31'});
 assert.equal(book.meta.total,1);assert.equal(book.items[0].credit,300);assert.equal(new Date(book.items[0].date).toISOString().slice(0,10),'2026-05-07');
 assert.equal(book.items[0].runningBalance,1300);assert.equal(book.monthlySummaries[1].credit,300);
 assert.equal((await postCheque()).alreadyPosted,true);assert.equal(state.ledger.length,2);
 await assert.rejects(postCheque('BANK-A'),/another bank|another company bank/);assert.equal(state.ledger.length,2);
});

test('failed cheque receipt update rolls the bank journal back; retry posts exactly once',async t=>{
 const {state}=fixture(t,{receipts:[cheque()],failReceiptUpdate:true});
 await assert.rejects(postCheque(),/Simulated receipt update failure/);assert.equal(state.ledger.length,0);
 assert.equal(state.receipts[0].ledgerPostedAt,undefined);assert.equal((await readBank('BANK-B')).meta.total,0);
 state.failReceiptUpdate=false;await postCheque();assert.equal(state.ledger.length,2);assert.equal((await readBank('BANK-B')).meta.total,1);
});

test('a legacy suspense cheque moves to bank without crediting the customer twice or duplicating statement rows',async t=>{
 const receipt={...cheque(),ledgerPostedAt:new Date('2026-04-01')};
 const {state}=fixture(t,{receipts:[receipt],ledger:[ledger('old-suspense','RECEIPT','SYS_SUSPENSE',300,0,{transactionId:receipt.receiptNo,partyGlobalId:'CUSTOMER'}),
  ledger('old-customer','RECEIPT','SYS_SUNDRY_DEBTORS',0,300,{transactionId:receipt.receiptNo,partyGlobalId:'CUSTOMER'})]});
 await postCheque();await postCheque();
 assert.equal(state.ledger.length,4);assert.equal(state.ledger.filter(line=>line.accountCode==='SYS_SUNDRY_DEBTORS'&&line.credit===300).length,1);
 const book=await readBank('BANK-B');assert.equal(book.meta.total,1);assert.equal(book.items[0].credit,300);
 assert.equal(book.items[0].transactionId,'CHQ-BANK-COL-CHQ');assert.equal(book.items[0].runningBalance,1300);
});

test('existing cheque-clearing bank journals appear even without a separate bank receipt display record',async t=>{
 fixture(t,{ledger:[ledger('CHQ-CLEAR','CHEQUE_CLEARING','SYS_BANK_ACCOUNT',300,0,{bankAccountId:'BANK-A',partyGlobalId:'CUSTOMER'})]});
 const book=await readBank('BANK-A');assert.equal(book.meta.total,1);assert.equal(book.items[0].credit,300);assert.equal(book.items[0].runningBalance,1300);
});

test('unposted collector receipts and orphaned or voided cash journals never reappear as bank movements',async t=>{
 fixture(t,{receipts:[{...cheque(),bankAccountId:'BANK-A'}],
  payments:[{tenantKey,financialYear,paymentNo:'VOID-CASH',mode:'CASH',status:'VOID'}],
  ledger:[ledger('VOID-CASH','PAYMENT','SYS_BANK_ACCOUNT',300,0,{bankAccountId:'BANK-A'}),
   ledger('ORPHAN','RECEIPT','SYS_BANK_ACCOUNT',300,0,{bankAccountId:'BANK-A'})]});
 assert.equal((await readBank('BANK-A')).meta.total,0);
});
