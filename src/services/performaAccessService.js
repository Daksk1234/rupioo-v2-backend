import { User } from "../models/index.js";
import { PerformaAccess } from "../models/performaAccess.model.js";
import { hashSecret, validSecret, grantFilter } from "./performaAccessRules.js";
import { fail } from "../utils/http.js";
import { canPageAction } from "../config/permissionPageMap.js";

export const LOCK_CODE = "CHALLAN_LOCKED";
export async function livePerformaOwner(req) {
  if (req.auth?.role !== "SUPERADMIN" || !req.auth.sub || !req.auth.tenantKey || !(req.auth.apps || []).includes("dms") || !canPageAction(req.auth.permissions, "/dms/sales-invoices", "view")) return null;
  const user = await User.findOne({ _id: req.auth.sub, tenantKey: req.auth.tenantKey, role: "SUPERADMIN", status: "ACTIVE", loginEnabled: { $ne: false } }).select("_id tenantId tenantKey email passwordHash").lean();
  if (!user) return null;
  const companyKey = String(user.tenantId || user.tenantKey);
  return { user, companyKey, ownerId: String(user._id) };
}
export function sessionHash(req) { return hashSecret(String(req.headers.authorization || "")); }
export async function hasChallanAccess(req) {
  const secret = req.get("X-Challan-Access");
  if (!validSecret(secret)) return false;
  const owner = await livePerformaOwner(req);
  if (!owner) return false;
  const filter = grantFilter({ ...owner, accessToken: secret, loginHash: sessionHash(req) });
  return Boolean(filter && await PerformaAccess.exists(filter));
}
export function locked(res) { return fail(res, "Challan is locked. Use your configured shortcut and password.", 403, { code: LOCK_CODE }); }
export async function protectChallanRequests(req, res, next) {
  res.set("Cache-Control", "no-store");
  if (!(await hasChallanAccess(req))) return locked(res);
  return next();
}
