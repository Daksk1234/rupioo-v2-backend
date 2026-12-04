// CustomerLink also stores purchase-side suppliers. Only debtors buy from the
// company and participate in customer sales targets. Missing types retain the
// schema's DEBITOR default for older customer records.
export const debtorPartyFilter={partyType:{$in:['DEBITOR','DEBTOR','1','',null]}};
export const isSalesCustomer=party=>['DEBITOR','DEBTOR','1'].includes(String(party?.partyType||'DEBITOR').trim().toUpperCase());
