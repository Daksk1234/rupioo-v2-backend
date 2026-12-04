const words = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
const cashDeposit = /\b(?:CASH\s+(?:DEPOSIT(?:ED|E|S)?|DEP)|(?:DEPOSIT|DEP)\s+(?:BY\s+)?CASH|CDM)\b/;

/** Explicit cash deposits are bank inflows with company cash as the other side. */
export function isBankStatementCashDeposit(row = {}) {
  if (!(Number(row.credit) > 0) || Number(row.debit || 0) !== 0) return false;
  const remarks = words(row.remarks);
  // A refund/reversal or a fee mentioning a cash deposit is a separate movement.
  if (/\b(?:REVERSAL|REVERSED|REFUND|REFUNDED|CHARGES?|FEES?)\b/.test(remarks)) return false;
  const mode = words(row.sourceMode || row.mode);
  const party = words(row.sourcePartyName || row.partyHint || row.partyName);
  return mode === 'CASH' || cashDeposit.test(mode)
    || cashDeposit.test(words(row.sourceType))
    || party === 'CASH' || party === 'COMPANY CASH IN HAND'
    || cashDeposit.test(party) || cashDeposit.test(remarks);
}
