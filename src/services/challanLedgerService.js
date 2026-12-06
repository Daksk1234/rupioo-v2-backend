import { roundMoney } from "./challanRules.js";
import { receiptNo } from "./challanReceiptRules.js";
// Operational subledger: never feeds the general ledger, bank or cashbook.
export function challanLedgerRows(documents, startDate, endDate, receipts=[]) {
 const start=String(startDate).slice(0,10),end=String(endDate).slice(0,10);
 const day=d=>new Date(d.date).toISOString().slice(0,10);
 const sign=n=>n<0?"CR":n>0?"DR":"";
 const rowsOf=[...documents.filter(d=>d.status==="POSTED").map(d=>({id:`CHALLAN:${d._id}`,date:d.date,particular:d.customerNameSnapshot,voucherType:"CHALLAN",voucherNo:d.challanNo,debit:roundMoney(Number(d.basicTotal||0)),credit:0,sourceDocumentType:"CHALLAN",sourceDocumentId:String(d._id)})),...receipts.filter(d=>d.status==="POSTED").map(d=>({id:`CHALLAN_RECEIPT:${d._id}`,date:d.date,particular:d.remarks||d.customerNameSnapshot,voucherType:d.type==="PAYMENT"?"CHALLAN PAYMENT":"CHALLAN RECEIPT",voucherNo:receiptNo(d),debit:d.type==="PAYMENT"?roundMoney(Number(d.amount)):0,credit:d.type==="RECEIPT"?roundMoney(Number(d.amount)):0,sourceDocumentType:"CHALLAN_RECEIPT",sourceDocumentId:String(d._id)}))].sort((a,b)=>new Date(a.date)-new Date(b.date)||a.voucherNo.localeCompare(b.voucherNo)||a.id.localeCompare(b.id));
 let opening=0; for(const r of rowsOf)if(day(r)<start)opening=roundMoney(opening+r.debit-r.credit);
 let running=opening,debit=0,credit=0;
 const rows=rowsOf.filter(r=>day(r)>=start&&day(r)<=end).map(r=>{debit=roundMoney(debit+r.debit);credit=roundMoney(credit+r.credit);running=roundMoney(running+r.debit-r.credit);return {...r,runningBalance:Math.abs(running),runningBalanceType:sign(running)};});
 return {rows,summary:{openingDebit:Math.max(0,opening),openingCredit:Math.max(0,-opening),actualClosingBalance:Math.abs(running),actualClosingType:sign(running),closingDiff:0,showOnDebit:false,showOnCredit:false,balancedTotal:Math.abs(running),totalDebit:debit,totalCredit:credit}};
}
