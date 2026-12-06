import { createHash, randomBytes } from "node:crypto";
export const UNLOCK_TTL_MS = 30 * 60_000;
export const RESET_TTL_MS = 30 * 60_000;
export const ATTEMPT_WINDOW_MS = 15 * 60_000;
export const MAX_ATTEMPTS = 5;
export const RESET_COOLDOWN_MS = 60_000;
export const hashSecret = value => createHash("sha256").update(String(value)).digest("hex");
export const newSecret = () => randomBytes(32).toString("hex");
export const validSecret = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export function normalizeShortcut(keys) {
  if (!Array.isArray(keys) || keys.length !== 2) return null;
  const normalized = keys.map(k => typeof k === "string" ? k.toLowerCase().trim() : "");
  const allowed = /^(control|alt|shift|meta|[a-z0-9]|f(?:[1-9]|1[0-2])|arrow(?:up|down|left|right)|home|end|pageup|pagedown|insert|delete|space|enter|tab|backspace|escape|[.,;\[\]\\/`'=-])$/;
  if (normalized.some(k => !allowed.test(k)) || normalized[0] === normalized[1]) return null;
  if (normalized.includes("control") && normalized.includes("m")) return null;
  // Require at least one non-modifier key; two modifier keys are not a useful chord.
  if (normalized.every(k => ["control", "alt", "shift", "meta"].includes(k))) return null;
  return normalized;
}
export function validPassword(password) {
  return typeof password === "string" && password.length >= 8 && Buffer.byteLength(password, "utf8") <= 72;
}
// Grant must be bound to both the live company/owner and the exact normal login.
export function grantFilter({ companyKey, ownerId, accessToken, loginHash, now = new Date() }) {
  if (!companyKey || !ownerId || !validSecret(accessToken) || !validSecret(loginHash)) return null;
  return { _id: companyKey, ownerId, unlockHash: hashSecret(accessToken), loginHash, unlockExpiresAt: { $gt: now }, unlockScope: "CHALLAN" };
}
