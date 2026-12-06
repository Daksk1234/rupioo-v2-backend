// Ledger presentation only. Never drop a posted amount: fold linked correction
// lines into their source voucher, per account and accounting date. The source
// documents and balanced internal journal remain the authority for posting.
const text = v => String(v ?? '').trim();
const upper = v => text(v).toUpperCase();
const adjustment = 'SUPERADMIN_BOOK_ADJUSTMENT';
const canonical = v => ({BANK_STATEMENT_RECEIPT:'RECEIPT',BANK_STATEMENT_PAYMENT:'PAYMENT'}[upper(v)] || upper(v));
const ordinary = v => ['RECEIPT','PAYMENT'].includes(canonical(v));
const day = v => {
  if(!v)return '';
  const d=new Date(v);return Number.isFinite(d.getTime())?d.toISOString().slice(0,10):'';
};
const cents = v => Math.round(Number(v || 0)*100);
const net = r => cents(r.debit)-cents(r.credit);
const voucher = (type,id) => JSON.stringify([canonical(type),text(id)]);
const bankCodes = new Set(['SYS_BANK_ACCOUNT','SYS_BANK_OD']);
const account = (r,bankAliases) => {
  const code=text(r.accountCode), ledger=text(r.ledgerId), party=text(r.partyGlobalId), bank=text(r.bankAccountId);
  if(bankCodes.has(code)){
    const aliases=bankAliases.get(JSON.stringify([code,ledger]));
    return JSON.stringify([code,bank || (aliases?.size===1?[...aliases][0]:`ledger:${ledger}`)]);
  }
  if(code==='SYS_CASH')return JSON.stringify([code]);
  return JSON.stringify([code,party?`party:${party}`:`ledger:${ledger}`]);
};
const chronological=(a,b)=>new Date(a.date)-new Date(b.date)||new Date(a.createdAt||0)-new Date(b.createdAt||0)||text(a._id).localeCompare(text(b._id));

export function foldEffectiveLedgerRows(rows=[],corrections=[]){
  const byAdjustment=new Map(), byVoucher=new Map(), bankAliases=new Map();
  for(const r of rows){
    if(!bankCodes.has(text(r.accountCode))||!text(r.ledgerId)||!text(r.bankAccountId))continue;
    const key=JSON.stringify([text(r.accountCode),text(r.ledgerId)]);
    const set=bankAliases.get(key)||new Set();set.add(text(r.bankAccountId));bankAliases.set(key,set);
  }
  for(const c of corrections){
    const snapshot=c.originalSnapshot||{}, id=text(snapshot.transactionId), type=canonical(snapshot.transactionType);
    if(!id||!type||type===adjustment)continue;
    const key=voucher(type,id), linked={...c,id,type,key};
    const list=byVoucher.get(key)||[];list.push(linked);byVoucher.set(key,list);
    for(const journalId of c.activeJournalTransactionIds||[]){
      const ref=text(journalId);if(!ref)continue;
      // Ambiguous historical linkage must not be silently attributed to a voucher.
      byAdjustment.set(ref,byAdjustment.has(ref)?null:linked);
    }
  }
  const buckets=new Map(), untouched=[];
  const add=(r,key,c,isAdjustment)=>{
    // Malformed legacy dates must not collapse distinct undated entries.
    const date=day(r.date)||`undated:${text(r._id)}`;
    const k=JSON.stringify([key,account(r,bankAliases),date]);
    const b=buckets.get(k)||{original:[],changes:[],corrections:[],key};
    (isAdjustment?b.changes:b.original).push(r);
    if(c&&!b.corrections.includes(c))b.corrections.push(c);
    buckets.set(k,b);
  };
  for(const r of rows){
    if(upper(r.transactionType)===adjustment){
      const c=byAdjustment.get(text(r.transactionId));
      if(!c){
        // Preserve unmatched historical amounts and surface the data problem.
        untouched.push({...r,transactionType:'JOURNAL',narration:'Unlinked book correction — reconciliation required'});
        continue;
      }
      add(r,c.key,c,true);
    }else{
      const key=voucher(r.transactionType,r.transactionId);
      if(!byVoucher.has(key)){untouched.push(r);continue;}
      add(r,key,null,false);
    }
  }
  for(const b of buckets.values()){
    if(!b.changes.length){
      // Only a remarks-only change on an ordinary voucher may replace the
      // original narration without a journal delta. Do not touch tax/invoice lines.
      const edits=(byVoucher.get(b.key)||[]).filter(c=>!(c.activeJournalTransactionIds||[]).length&&!c.deleted&&ordinary(c.type));
      const edit=edits.length===1?edits[0]:null;
      for(const r of b.original)untouched.push(edit?{...r,narration:text(edit.remarks)}:r);
      continue;
    }
    const lines=[...b.original,...b.changes];
    const signed=lines.reduce((sum,r)=>sum+net(r),0);
    if(signed===0)continue;
    const base=b.original[0]||b.changes[0];
    const c=b.corrections.length===1?b.corrections[0]:null;
    const [sourceType,sourceId]=JSON.parse(b.key);
    const isOrdinary=ordinary(sourceType);
    // A book-only correction against suspense for a complex source is NOT a
    // statutory invoice amendment; show it as a normal journal movement.
    const type=isOrdinary
      ? (c&&!c.deleted&&day(c.date)&&day(c.date)===day(base.date)?(Number(c.credit||0)>0?'RECEIPT':'PAYMENT'):sourceType)
      : (b.original.length?sourceType:'JOURNAL');
    const narration=isOrdinary&&c&&!c.deleted&&day(c.date)&&day(c.date)===day(base.date)
      ? text(c.remarks) : b.original.length?text(base.narration)
      : `Book movement linked to ${sourceType.replaceAll('_',' ')} ${sourceId}`;
    untouched.push({...base,transactionType:type,transactionId:sourceId,narration,
      debit:Math.max(0,signed)/100,credit:Math.max(0,-signed)/100});
  }
  return untouched.sort(chronological);
}

// Inject the model so the folding logic can be tested without a database.
export async function loadEffectiveLedgerRows({BookCorrection,tenantKey,financialYear,rows}){
  if(!rows.length)return rows;
  const corrections=await BookCorrection.find({tenantKey,financialYear})
    .select('originalSnapshot activeJournalTransactionIds date debit credit remarks deleted').lean();
  return foldEffectiveLedgerRows(rows,corrections);
}
