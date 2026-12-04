// Public business profile only. Phone, email, credentials, bank and credit
// information must never become shared autofill fields.
export function customerRegistryProfile(customer = {}) {
  const billing=(customer.addresses||[]).find(a=>a.type==="BILLING")||customer.addresses?.[0]||{};
  const additional=(customer.addresses||[]).find(a=>a.type==="ADDITIONAL")||{};
  const raw={pncd:customer.pincode||billing.pincode,locality:customer.area||billing.area,loc:customer.city||billing.city,dst:customer.district||billing.district,stcd:customer.state||billing.state};
  const second={pncd:customer.additionalPincode||additional.pincode,locality:customer.additionalArea||additional.area,loc:customer.additionalCity||additional.city,dst:customer.additionalDistrict||additional.district,stcd:customer.additionalState||additional.state};
  const profile={partyType:customer.partyType,taxpayerType:customer.registrationType==="UNKNOWN"?undefined:customer.registrationType,businessType:customer.businessType,constitution:customer.firmType,jurisdictionCentre:customer.gstRange,ownerName:customer.ownerName,principalAddress:customer.address||billing.address,additionalAddress:customer.address2||additional.address};
  if(Object.values(raw).some(Boolean))profile.principalAddressRaw=Object.fromEntries(Object.entries(raw).filter(([,v])=>v!=null&&v!==""));
  if(Object.values(second).some(Boolean))profile.additionalAddressRaw=Object.fromEntries(Object.entries(second).filter(([,v])=>v!=null&&v!==""));
  const geo=(lat,lon)=>lat!=null&&lat!==""&&lon!=null&&lon!==""&&Number.isFinite(Number(lat))&&Number.isFinite(Number(lon))?{latitude:Number(lat),longitude:Number(lon)}:null;
  const principalGeo=geo(customer.businessLatitude??billing.latitude,customer.businessLongitude??billing.longitude),additionalGeo=geo(customer.additionalLatitude??additional.latitude,customer.additionalLongitude??additional.longitude);
  if(principalGeo)profile.principalGeo=principalGeo;
  if(additionalGeo)profile.additionalGeo=additionalGeo;
  return Object.fromEntries(Object.entries(profile).filter(([,value])=>value!==undefined&&value!==null&&value!==""));
}
