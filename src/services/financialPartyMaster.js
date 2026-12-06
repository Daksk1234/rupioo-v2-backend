import { User } from '../models/index.js';
export const postingLedgerFilter = { role: 'LEDGER_ACCOUNT', ledgerNodeKind: { $ne: 'GROUP' }, status: { $in: ['ACTIVE', '', null] } };
export const partyUserFilter = { systemKey: { $ne: 'CASH' }, ledgerNodeKind: { $ne: 'GROUP' }, $or: [postingLedgerFilter, {role: {$ne:'LEDGER_ACCOUNT'},status:'ACTIVE',systemManaged:{$ne:true}}] };
export async function loadFinancialPartyUsers(tenantKey, fields, {includeGroups=false}={}) {
  // Use the same master collection/role as Access > Bulk Ledger Accounts.
  // Do not use loginEnabled, apps, hierarchy assignment or employee filters.
  const [individuals, ledgerAccounts] = await Promise.all([
    User.find({tenantKey,role:{$ne:'LEDGER_ACCOUNT'},status:'ACTIVE',systemManaged:{$ne:true},systemKey:{$ne:'CASH'}}).select(fields).lean(),
    User.find({tenantKey,role:'LEDGER_ACCOUNT',status:{$in:['ACTIVE','',null]},systemKey:{$ne:'CASH'},...(includeGroups?{}:{ledgerNodeKind:{$ne:'GROUP'}})}).select(fields).lean(),
  ]);
  return [...new Map([...individuals,...ledgerAccounts].map(row=>[String(row._id),row])).values()];
}
