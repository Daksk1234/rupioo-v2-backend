import {GlobalCustomer,CustomerLink} from "../models/index.js";
import {customerRegistryProfile} from "./customerRegistryProfile.js";
import {makeId} from "../utils/ids.js";
import {searchTaxpayer} from "./gstService.js";

export const registryFields = ["partyType","taxpayerType","constitution","businessType","ownerName","status","jurisdictionCentre","eInvoiceStatus","filingFrequency","principalAddress","principalAddressRaw","principalGeo","additionalAddress","additionalAddressRaw","additionalGeo","additionalPlaces","natureOfBusiness","businessLatitude","businessLongitude","additionalLatitude","additionalLongitude","stateCode","registrationDate","cancellationDate","jurisdictionState","jurisdictionStateCode","jurisdictionCentreCode","compliance","filing"];

export async function lookupCustomerGst(rawGstin, {tenantKey,refresh = false, lookupTaxpayer = searchTaxpayer} = {}) {
  const gstin = String(rawGstin || "").trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) {
    throw Object.assign(new Error("Enter a valid 15-character GSTIN."), {status:400});
  }
  const stored = await GlobalCustomer.findOne({"gstins.value":gstin})
    .select("hiddenId legalName tradeName pan gstins registeredAddress gstProfile registryDetails").lean();
  const registration = (stored?.gstins || []).find(row => row.value === gstin);
  const snapshot = registration?.profile?.gstin === gstin ? registration.profile : null;
  const global = snapshot ? {...stored,legalName:snapshot.legalName,tradeName:snapshot.tradeName,pan:snapshot.pan,registeredAddress:snapshot.principalAddress,registryDetails:snapshot.registryDetails,gstProfile:{...stored.gstProfile,taxpayerType:snapshot.registryDetails?.taxpayerType,constitution:snapshot.registryDetails?.constitution}} : stored;
  const ambiguous = (stored?.gstins || []).length > 1 && !snapshot;
  if (refresh || !global || ambiguous || (!global.legalName && !global.tradeName && !global.registeredAddress)) {
    const taxpayer = await lookupTaxpayer(gstin);
    if (taxpayer.gstin && String(taxpayer.gstin).trim().toUpperCase() !== gstin) {
      throw Object.assign(new Error(`GST provider returned ${taxpayer.gstin} instead of ${gstin}. Details were not saved.`), {status:502,details:{code:"GSTIN_MISMATCH"}});
    }
    const verifiedAt = new Date();
    const previousDetails = ambiguous ? {} : global?.registryDetails || {};
    const details = {...Object.fromEntries(registryFields.filter(key => previousDetails[key]!==undefined).map(key=>[key,previousDetails[key]])),...Object.fromEntries(registryFields.filter(key => taxpayer[key] !== undefined).map(key => [key,taxpayer[key]]))};
    const identity = {
      legalName:taxpayer.legalName || taxpayer.tradeName || gstin,tradeName:taxpayer.tradeName || taxpayer.businessName || "",
      pan:taxpayer.pan || gstin.slice(2,12),registeredAddress:taxpayer.principalAddress || "",registryDetails:details,
      "gstProfile.taxpayerType":taxpayer.taxpayerType || "","gstProfile.constitution":taxpayer.constitution || "","gstProfile.lastVerifiedAt":verifiedAt,
    };
    // Update only the requested GSTIN so a refresh never overwrites other
    // registrations added to the same customer while the provider was running.
    const profile = {gstin,legalName:identity.legalName,tradeName:identity.tradeName,pan:identity.pan,principalAddress:identity.registeredAddress,registryDetails:details};
    const primary = !stored || stored.gstins?.[0]?.value === gstin;
    const refreshedIdentity = {...(primary ? identity : {}),"gstins.$.status":"VERIFIED","gstins.$.verifiedAt":verifiedAt,"gstins.$.profile":profile};
    if (global) await GlobalCustomer.updateOne({_id:global._id,"gstins.value":gstin},{$set:refreshedIdentity});
    else {
      // Insert once. If another fetch created this identity first, save the
      // current response and verification metadata into that existing record.
      try{
        const result = await GlobalCustomer.updateOne({"gstins.value":gstin},{$set:identity,$setOnInsert:{hiddenId:makeId("GC"),gstins:[{value:gstin,status:"VERIFIED",verifiedAt,profile}]}},{upsert:true});
        // Upsert may match an identity inserted while the provider was running.
        if(result?.matchedCount) await GlobalCustomer.updateOne({"gstins.value":gstin},{$set:{"gstins.$.status":"VERIFIED","gstins.$.verifiedAt":verifiedAt,"gstins.$.profile":profile}});
      }
      catch(error){if(error.code!==11000)throw error;await GlobalCustomer.updateOne({"gstins.value":gstin},{$set:refreshedIdentity});}
    }
    return {...taxpayer, gstin, verified:true, registrySaved:true, registrySavedAt:verifiedAt};
  }
  const details={...(global.registryDetails||{})};
  // Upgrade legacy registry entries using only this tenant's public fields.
  if(tenantKey&&!details.principalAddressRaw){
    const company=await CustomerLink.findOne({tenantKey,globalCustomerId:global.hiddenId,status:{$nin:["DELETED","DEACTIVATED"]}}).select("partyType registrationType businessType firmType gstRange ownerName addresses address2").lean();
    if(company){Object.assign(details,customerRegistryProfile(company));await GlobalCustomer.updateOne({_id:global._id},{$set:{registryDetails:details}});}
  }
  const gstRecord=(global.gstins||[]).find(row=>row.value===gstin)||{};
  return {
    source:"GLOBAL_CUSTOMER_REGISTRY", gstin, globalCustomerId:global.hiddenId,
    verified:gstRecord.status === "VERIFIED" || Boolean(gstRecord.verifiedAt),
    legalName:global.legalName || "",tradeName:global.tradeName || "",
    businessName:global.tradeName || global.legalName || "",
    pan:global.pan || gstin.slice(2,12), ownerName:details.ownerName || "",
    taxpayerType:global.gstProfile?.taxpayerType || "",
    constitution:details.constitution || global.gstProfile?.constitution || "",
    businessType:details.businessType || "",status:details.status || gstRecord.status || "",
    jurisdictionCentre:details.jurisdictionCentre || "",eInvoiceStatus:details.eInvoiceStatus || "",
    filingFrequency:details.filingFrequency || global.gstProfile?.filingStatus || "",
    principalAddress:details.principalAddress || global.registeredAddress || "",principalAddressRaw:details.principalAddressRaw || {},
    principalGeo:details.principalGeo || {},
    additionalAddress:details.additionalAddress || "",additionalAddressRaw:{},additionalPlaces:[],
    ...Object.fromEntries(registryFields.filter(key => details[key] !== undefined).map(key => [key,details[key]])),
  };
}
