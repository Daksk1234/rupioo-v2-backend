import {GlobalCustomer,Pincode} from "../models/index.js";

const coordinates=value=>{
  const lat=value?.latitude??value?.lat??value?.lt;
  const lon=value?.longitude??value?.lon??value?.lng??value?.lg;
  if(lat==null||lon==null||lat===""||lon==="")return null;
  const latitude=Number(lat),longitude=Number(lon);
  return Number.isFinite(latitude)&&Math.abs(latitude)<=90&&Number.isFinite(longitude)&&Math.abs(longitude)<=180?{latitude,longitude}:null;
};

export async function addressCoordinates({address,pincode}, {fetchCoordinates=fetch} = {}) {
  const text=String(address||"").trim(),pin=String(pincode||"").replace(/\D/g,"").slice(0,6);
  if(text){
    const global=await GlobalCustomer.findOne({$or:[{registeredAddress:text},{"registryDetails.principalAddress":text},{"registryDetails.additionalAddress":text}]}).select("registeredAddress registryDetails").lean();
    const details=global?.registryDetails||{};
    const additional=details.additionalAddress===text;
    const geo=coordinates(additional?details.additionalGeo:details.principalGeo)||coordinates(additional?details.additionalAddressRaw:details.principalAddressRaw);
    if(geo)return {...geo,found:true,source:"GST_REGISTRY",approximate:false};
  }
  // Optional company-operated or contracted Nominatim-compatible geocoder.
  // No public geocoding endpoint is enabled implicitly for customer addresses.
  const endpoint=process.env.GEOCODING_SEARCH_URL;
  if(endpoint&&text){
    const url=new URL(endpoint);url.searchParams.set("q",[text,pin,"India"].filter(Boolean).join(", "));url.searchParams.set("format","jsonv2");url.searchParams.set("limit","1");
    const response=await fetchCoordinates(url,{signal:AbortSignal.timeout(8000),headers:{"User-Agent":process.env.GEOCODING_USER_AGENT||"Rupioo-DMS/2.0"}});
    if(!response.ok)throw new Error("Address coordinate lookup is unavailable");
    const rows=await response.json(),geo=coordinates(Array.isArray(rows)?rows[0]:rows);
    if(geo)return {...geo,found:true,source:"ADDRESS_LOOKUP",approximate:false};
  }
  if(pin.length===6){
    const row=await Pincode.findOne({pincode:pin,status:{$ne:"INACTIVE"},latitude:{$ne:null},longitude:{$ne:null}}).select("latitude longitude").lean();
    const geo=coordinates(row);if(geo)return {...geo,found:true,source:"PINCODE_MASTER",approximate:true};
  }
  return {found:false,message:"Coordinates are unavailable for this address. Enter them or capture the location at the premises."};
}
