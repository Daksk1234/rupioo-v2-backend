export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const normalizeGstin = value => String(value || "").trim().toUpperCase();

// A full GSTIN identifies the registration. PAN/phone matches must not merge
// separate registrations (including two businesses owned by the same person).
export function customerIdentityFilter({gstin, pan, aadhaarHash} = {}) {
  const value = normalizeGstin(gstin);
  if (value) {
    if (!GSTIN_RE.test(value)) throw Object.assign(new Error("Enter a valid 15-character GSTIN."), {status:400,statusCode:400});
    return {"gstins.value":value};
  }
  const clauses = [];
  if (pan) clauses.push({pan:normalizeGstin(pan)});
  if (aadhaarHash) clauses.push({aadhaarHash});
  return {$or:clauses};
}

export function customerGstin(customer = {}, global = customer.global || {}) {
  const source = customer.migration?.sourceData || {};
  const sourceValues = Object.entries(source).filter(([key]) => ["gstin","gstno","gstnumber","customergstin"].includes(key.toLowerCase().replace(/[^a-z0-9]/g,""))).map(([,value]) => value);
  for (const raw of [customer.gstin,customer.gstNumber,customer.displayIdentifier,...sourceValues]) {
    const value = normalizeGstin(raw);
    if (GSTIN_RE.test(value)) return value;
  }
  const registrations = (global.gstins || []).filter(row => GSTIN_RE.test(normalizeGstin(row.value)));
  // An old shared registry entry is ambiguous without a customer-specific ID.
  return registrations.length === 1 ? normalizeGstin(registrations[0].value) : "";
}

export function customerGlobalProfile(customer, global) {
  if (!global) return null;
  const value = customerGstin(customer, global);
  const snapshot = (global.gstins || []).find(row => normalizeGstin(row.value) === value)?.profile;
  if (!snapshot || normalizeGstin(snapshot.gstin) !== value) {
    if ((global.gstins || []).length <= 1) return global;
    const billing = (customer.addresses || []).find(row => row.type === "BILLING") || {};
    return {...global,legalName:customer.localName || "",tradeName:"",registeredAddress:billing.address || "",registryDetails:{},gstProfile:{}};
  }
  return {...global,legalName:snapshot.legalName,tradeName:snapshot.tradeName,
    registeredAddress:snapshot.principalAddress,pan:snapshot.pan,
    registryDetails:snapshot.registryDetails,
    gstProfile:{...global.gstProfile,taxpayerType:snapshot.registryDetails?.taxpayerType,constitution:snapshot.registryDetails?.constitution}};
}
