import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { env } from "../config/env.js";
import { FileMeta } from "../models/index.js";
import { makeId } from "../utils/ids.js";
import {fileURLToPath} from "node:url";

const backendRoot = fileURLToPath(new URL("../../",import.meta.url));
export const COMPANY_ASSET_LIMIT = 5 * 1024 * 1024;
const isCompanyAsset = meta => meta.entityType === "COMPANY_PROFILE";
export function storageRoots() {
  const configured=env.nasRoot || env.storageRoot || "../storage";
  return [...new Set([
    path.resolve(backendRoot,configured),
    path.resolve(process.cwd(),configured),
    path.resolve(backendRoot,"storage"),
    path.resolve(backendRoot,"../storage"),
  ])];
}
const storedPath=(root,key)=>{
  const absolute=path.resolve(root,String(key || ""));
  const relative=path.relative(root,absolute);
  if (!key || relative===".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Invalid stored file path");
  return absolute;
};

export async function saveUploadedFile({ file, tenantKey, module, entityType, entityId, uploadedBy, access = "PRIVATE" }) {
  const companyAsset=isCompanyAsset({entityType});
  if (companyAsset && file.buffer.length > COMPANY_ASSET_LIMIT) {
    throw Object.assign(new Error("Company logo and signature images must be 5 MB or smaller."),{status:413});
  }
  const fileId = makeId("FIL");
  const ext = path.extname(file.originalname || "") || "";
  const key = path.join("tenant", tenantKey || "demo", module || "misc", entityType || "files", `${fileId}${ext}`);
  const full = storedPath(storageRoots()[0], key);
  try {
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, file.buffer);
  } catch(error) {
    // Company images remain available from the database even on a server
    // without a writable/persistent local upload volume.
    if (!companyAsset) throw error;
  }
  const checksum = crypto.createHash("sha256").update(file.buffer).digest("hex");
  const meta = await FileMeta.create({ fileId, tenantKey, module, entityType, entityId, originalName: file.originalname, mimeType: file.mimetype, size: file.size, storageKey: key, access, checksum, uploadedBy,
    ...(companyAsset ? {backupData:file.buffer} : {}) });
  return meta;
}

export async function readFile(fileId,{ensureBackup=false}={}) {
  const meta = await FileMeta.findOne({ fileId }).select("+backupData");
  if (!meta) return null;
  // The database copy is authoritative. A stale, truncated or unavailable
  // local file must not break an image that was already saved successfully.
  if (meta.backupData?.length) return {meta,buffer:Buffer.from(meta.backupData)};
  for (const root of storageRoots()) {
    let buffer;
    try {buffer=await fs.readFile(storedPath(root,meta.storageKey));}
    catch(error) {
      if(error.code==="ENOENT" || error.code==="ENOTDIR") continue;
      throw error;
    }
    // Protect older uploads as soon as their existing disk copy is read.
    if (ensureBackup || (isCompanyAsset(meta) && buffer.length <= COMPANY_ASSET_LIMIT)) {
      if (buffer.length > COMPANY_ASSET_LIMIT) throw Object.assign(new Error("Company logo and signature images must be 5 MB or smaller."),{status:413,statusCode:413});
      // File contents are immutable; also repair legacy null/empty backups.
      await FileMeta.updateOne({fileId},{$set:{backupData:buffer}});
    }
    return {meta,buffer};
  }
  throw Object.assign(new Error(isCompanyAsset(meta)
    ? "The saved logo or signature image is missing from storage. Please re-upload it in Profile > Invoice Print Template."
    : "The uploaded file is missing from storage. Please upload it again."),{status:404,statusCode:404,code:"FILE_CONTENT_MISSING"});
}
