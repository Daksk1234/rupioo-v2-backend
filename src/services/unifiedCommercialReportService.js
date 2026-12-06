import { financialModels } from './accountingService.js';
import { CompanyProfile, CustomerLink, GenericRecord, Territory, User } from '../models/index.js';
import { resolveSalesReportRange } from './salesAnalysisReportService.js';
import { invoiceQueueFilter } from './orderInvoiceVisibility.js';
import { buildCombinedPartyReport } from './salesCustomerStatusReportService.js';
import { invoiceAmounts, filterRows, totals, FILTER_KEYS } from './unifiedReportMath.js';
const text=v=>String(v??'').trim();
const upper=v=>text(v).toUpperCase();
const mapBy=(rows,key)=>new Map(rows.map(r=>[text(r[key]),r]));
const dateOnly=v=>v?new Date(v).toISOString().slice(0,10):'';
const district=p=>text((p?.addresses||[]).find(a=>['BILLING','BUSINESS','REGISTERED'].includes(upper(a.type)))?.district||p?.ownerDistrict||(p?.addresses||[]).find(a=>a.district)?.district);
function registration(p,gstin){const r=upper(p?.registrationType);return r.includes('UNREG')||upper(p?.localName)==='CASH'?'UNREGISTERED':r&&r!=='UNKNOWN'?r:(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/i.test(text(gstin||p?.displayIdentifier))?'REGULAR':'UNREGISTERED');}
function filterOptions(rows){return Object.fromEntries(FILTER_KEYS.map(k=>[k,[...new Map(rows.filter(r=>text(r[k])).map(r=>[text(r[k]),{value:text(r[k]),label:text(k==='partyKey'?r.partyName:k==='productKey'?r.productName:k==='personKey'?r.personName:r[k])}])).values()].sort((a,b)=>a.label.localeCompare(b.label))]));}
export async function buildUnifiedCommercialReport({tenantKey,financialYear,kind,filters={}}){
  if(kind==='party'){
    const all=await buildCombinedPartyReport({tenantKey});
    const rows=filterRows(all,filters);
    return {rows,options:filterOptions(all),totals:totals(rows,['pendingOrderAmount','currentBalance'])};
  }
  const purchase=kind==='purchase';
  const range=resolveSalesReportRange({financialYear,view:'YEARLY'});
  const models=financialModels(tenantKey,financialYear);
  const query={tenantKey,financialYear,date:{$gte:range.start,$lt:range.end},status:{$in:['POSTED','COMPLETED']},...(purchase?{accountingStatus:{$in:['POSTED',null]}}:{invoiceType:{$ne:'PERFORMA'},...invoiceQueueFilter('FINAL')})};
  const invoices=await (purchase?models.PurchaseInvoice:models.SalesInvoice).find(query).sort({date:1,invoiceNo:1,_id:1}).lean();
  const partyField=purchase?'supplierGlobalId':'customerGlobalId';
  const parties=[...new Set(invoices.map(i=>text(i[partyField])).filter(Boolean))];
  const [partyRows,warehouses,territories,users,company]=await Promise.all([
    CustomerLink.find({tenantKey,globalCustomerId:{$in:parties}}).select('globalCustomerId localName displayIdentifier registrationType partyType paymentType approvedTerms salespersonId territoryId addresses ownerDistrict ownerState').lean(),
    GenericRecord.find({tenantKey,app:'dms',resource:'warehouses'}).select('_id title reference').lean(),
    Territory.find({tenantKey}).select('_id name').lean(),User.find({tenantKey}).select('_id name').lean(),CompanyProfile.findOne({tenantKey}).select('gstin state').lean()
  ]);
  const partyMap=mapBy(partyRows,'globalCustomerId'),warehouseMap=mapBy(warehouses,'_id'),territoryMap=mapBy(territories,'_id'),userMap=mapBy(users,'_id');
  const all=invoices.flatMap(inv=>{
    const p=partyMap.get(text(inv[partyField]));
    const partyName=text(inv[purchase?'supplierNameSnapshot':'customerNameSnapshot']||p?.localName||p?.displayIdentifier)||'UNASSIGNED';
    const personId=text(purchase?inv.createdBy:inv.assignedTo||p?.salespersonId);
    const personName=text((purchase?inv.createdByNameSnapshot:'')||userMap.get(personId)?.name)||'UNASSIGNED';
    const gstin=text(inv[purchase?'supplierGstinSnapshot':'gstinSnapshot']);
    const companyGstin=text(company?.gstin);
    const interstate=upper(inv.gstType)==='IGST'||(!text(inv.gstType)&&/^\d{2}/.test(gstin)&&/^\d{2}/.test(companyGstin)&&gstin.slice(0,2)!==companyGstin.slice(0,2));
    return invoiceAmounts(inv,{purchase,interstate}).map(({item,...amounts},index)=>{
      const wid=text(item.warehouseId||inv.warehouseId);
      return {id:`${inv._id}-${index}`,date:dateOnly(inv.date),number:text(inv.invoiceNo),warehouse:text(item.warehouseNameSnapshot||warehouseMap.get(wid)?.title||warehouseMap.get(wid)?.reference||(!item.warehouseId?inv.warehouseNameSnapshot:''))||'UNASSIGNED',partyName,partyKey:text(inv[partyField])||`NAME:${upper(partyName)}`,partyType:upper(p?.partyType)||(purchase?'SUPPLIER':'CUSTOMER'),registrationType:registration(p,gstin),personName,personKey:personId||'UNASSIGNED',territory:text(territoryMap.get(text(p?.territoryId))?.name)||district(p)||'UNASSIGNED',productName:text(item.nameSnapshot||item.sku)||'UNSPECIFIED',productKey:text(item.productId||item.sku||item.nameSnapshot)||'UNSPECIFIED',hsn:text(item.hsnSnapshot),paymentType:upper(p?.approvedTerms?.paymentType||p?.paymentType)|| (upper(partyName)==='CASH'?'CASH':'UNSPECIFIED'),...amounts};
    });
  });
  const selectedRange=resolveSalesReportRange({financialYear,view:filters.view||'YEARLY',period:filters.period,dateFrom:filters.dateFrom,dateTo:filters.dateTo});
  const rows=filterRows(all,filters).filter(r=>new Date(r.date)>=selectedRange.start&&new Date(r.date)<selectedRange.end);
  return {financialYear,rows,options:filterOptions(all),totals:totals(rows)};
}
