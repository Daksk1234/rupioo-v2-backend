import {roundMoney} from "./challanRules.js";
import {parseStrictVoucherDate} from "../utils/strictVoucherDate.js";
import {createHash} from "node:crypto";
export function receiptFields(body={}) {
 const type=String(body.type||"RECEIPT").trim().toUpperCase(),amount=Number(body.amount),remarks=String(body.remarks??"").trim();
 if(type!=="RECEIPT"||!Number.isFinite(amount)||amount<=0||amount>1e12||Math.abs(amount-roundMoney(amount))>0.00001||remarks.length>1000) throw Object.assign(new Error("Receipts only. Enter a positive amount with at most two decimal places and remarks up to 1000 characters."),{statusCode:400});
 return {type,amount:roundMoney(amount),remarks};
}
// Preserve voucher labels for existing historical payments.
export const receiptNo=d=>`${d.type==="PAYMENT"?"CP":"CR"}-${String(d._id).toUpperCase()}`;
const norm=v=>String(v??"").trim().toUpperCase();
const column=v=>norm(v).replace(/[^A-Z0-9]/g,"");
const fyOf=d=>{const y=d.getUTCFullYear()-(d.getUTCMonth()<3?1:0);return `${y}-${String((y+1)%100).padStart(2,"0")}`;};
export function receiptUploadRows(table,fy,parties,fileHash){
 const fail=m=>{throw Object.assign(new Error(m),{statusCode:400});};
 if(!Array.isArray(table)||table.length<2||table.length>501)fail("Spreadsheet must have a header and 1 to 500 rows");
 const headers=table[0].map(column),find=(...aliases)=>headers.findIndex(x=>aliases.includes(x));
 const date=find("DATE"),party=find("PARTYNAME","PARTY"),amount=find("RECEIPTAMOUNT","AMOUNT","CREDIT","CREDITRECEIVED"),remarks=find("REMARKS","PARTICULARS"),debit=find("DEBIT","DEBITPAID"),mode=find("MODE","TYPE");
 if([date,party,amount].some(i=>i<0))fail("Required columns: DATE, PARTY NAME, RECEIPT AMOUNT (or CREDIT), REMARKS");
 const result=[];
 for(const [i,cells] of table.slice(1).entries()){
  if(!cells.some(v=>v!==""&&v!==null&&v!==undefined))continue;
  const rawDate=cells[date],rawParty=String(cells[party]??"").trim(),rawAmount=String(cells[amount]??"").trim().replace(/,/g,""),notes=String(cells[remarks]??"");
  const row={rowNo:i+2,requestId:createHash("sha256").update(`${fileHash}:${i+2}`).digest("hex"),date:rawDate instanceof Date?rawDate.toISOString().slice(0,10):String(rawDate??""),customerGlobalId:"",partyName:rawParty,amount:rawAmount,remarks:notes,type:"RECEIPT",error:"",blocked:false};
  try{
   if(debit>=0&&String(cells[debit]??"").trim()!==""&&Number(String(cells[debit]).replace(/,/g,""))!==0){row.blocked=true;fail("Payment/debit rows are not allowed");}
   if(mode>=0&&!["","CASH","RECEIPT"].includes(norm(cells[mode]))){row.blocked=true;fail("Only receipt rows are allowed");}
   const parsed=parseStrictVoucherDate(row.date);row.date=parsed.toISOString().slice(0,10);if(fyOf(parsed)!==fy)fail("Date is outside the selected financial year");
   receiptFields(row);
   const matches=parties.filter(p=>p.active&&(norm(p.name)===norm(rawParty)||norm(p.entityId)===norm(rawParty)||(p.identifier&&norm(p.identifier)===norm(rawParty))));
   if(matches.length!==1)fail(matches.length?"Ambiguous party — select the correct account":"Party not found — select the correct account");
   row.customerGlobalId=matches[0].entityId;
  }catch(e){row.error=e.message;}
  result.push(row);
 }
 if(!result.length)fail("No receipt rows found");return result;
}
