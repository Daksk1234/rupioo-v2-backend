import {createCanvas,loadImage} from "@napi-rs/canvas";
import {CompanyProfile} from "../models/index.js";
import {readFile,saveUploadedFile,COMPANY_ASSET_LIMIT} from "./storageService.js";

export const INVOICE_ASSET_FIELDS = new Set(["logoFileId","signatureFileId"]);
const error=(message,status=400)=>Object.assign(new Error(message),{statusCode:status,status});

export async function normalizeInvoiceImage(buffer) {
  const png=buffer?.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const jpeg=buffer?.[0]===255 && buffer?.[1]===216;
  const webp=buffer?.subarray(0,4).toString()==="RIFF" && buffer?.subarray(8,12).toString()==="WEBP";
  if (!png && !jpeg && !webp) throw error("Use a PNG, JPEG or WebP image for the company logo and signature.");
  let image;
  try {image=await loadImage(buffer);} catch {throw error("The uploaded image cannot be read. Upload a valid PNG, JPEG or WebP image.");}
  if (png || jpeg) return buffer;
  const canvas=createCanvas(image.width,image.height);
  canvas.getContext("2d").drawImage(image,0,0);
  return canvas.encode("png");
}

export async function invoiceAssetBuffer(fileId,company) {
  if (!fileId) return null;
  // Older invoice images may have been uploaded without COMPANY_PROFILE
  // metadata. Persist their bytes too before accepting the image reference.
  const stored=await readFile(fileId,{ensureBackup:true});
  if (!stored) throw error("The uploaded invoice image was not found. Please upload it again.",404);
  const owners=[company.tenantKey,...(company.previousTenantKeys || [])];
  if (!owners.includes(stored.meta.tenantKey)) throw error("This image belongs to another company.",403);
  return normalizeInvoiceImage(stored.buffer);
}

export async function updateInvoiceAsset({tenantKey,field,fileId,remove=false}) {
  if (!INVOICE_ASSET_FIELDS.has(field)) throw error("Choose the company logo or authorized signature.");
  const company=await CompanyProfile.findOne({tenantKey}).select("tenantKey previousTenantKeys").lean();
  if (!company) throw error("Company profile not found",404);
  const value=String(fileId || "").trim();
  if (!value && !remove) throw error("An uploaded file is required. Use Remove to clear an invoice image.");
  if (value) await invoiceAssetBuffer(value,company);
  const saved=await CompanyProfile.findOneAndUpdate({tenantKey},{$set:{[field]:value}},{new:true,runValidators:true})
    .select("logoFileId signatureFileId").lean();
  if (!saved) throw error("Company profile not found",404);
  return saved;
}

export async function uploadInvoiceAsset({tenantKey,field,file,uploadedBy}) {
  if (!INVOICE_ASSET_FIELDS.has(field)) throw error("Choose the company logo or authorized signature.");
  if (!file?.buffer?.length) throw error("An image file is required.");
  if (file.buffer.length > COMPANY_ASSET_LIMIT) throw error("Company logo and signature images must be 5 MB or smaller.",413);
  const company=await CompanyProfile.findOne({tenantKey}).select("_id").lean();
  if (!company) throw error("Company profile not found",404);
  // Validate actual image bytes before writing a file or changing the profile.
  await normalizeInvoiceImage(file.buffer);
  const meta=await saveUploadedFile({file,tenantKey,module:"DMS",entityType:"COMPANY_PROFILE",entityId:String(company._id),uploadedBy,access:"PRIVATE"});
  // One browser request completes both durable storage and profile linking.
  // A failure keeps the previously selected logo/signature in place.
  return updateInvoiceAsset({tenantKey,field,fileId:meta.fileId});
}

export async function backupCompanyInvoiceAssets() {
  const summary={checked:0,unavailable:0};
  const companies=CompanyProfile.find({$or:[{logoFileId:{$nin:["",null]}},{signatureFileId:{$nin:["",null]}}]})
    .select("tenantKey previousTenantKeys logoFileId signatureFileId").cursor();
  for await (const company of companies) {
    for (const fileId of new Set([company.logoFileId,company.signatureFileId].filter(Boolean))) {
      summary.checked++;
      try {await invoiceAssetBuffer(fileId,company);} catch {summary.unavailable++;}
    }
  }
  return summary;
}
