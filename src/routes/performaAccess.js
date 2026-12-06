import express from "express";
import bcrypt from "bcryptjs";
import { requireAuth } from "../middleware/auth.js";
import { PerformaAccess } from "../models/performaAccess.model.js";
import { User } from "../models/index.js";
import { env } from "../config/env.js";
import { ok, fail } from "../utils/http.js";
import { sendBusinessEmail } from "../services/mailService.js";
import { livePerformaOwner, sessionHash } from "../services/performaAccessService.js";
import { normalizeShortcut, validPassword, hashSecret, newSecret, validSecret, UNLOCK_TTL_MS, RESET_TTL_MS, ATTEMPT_WINDOW_MS, MAX_ATTEMPTS, RESET_COOLDOWN_MS } from "../services/performaAccessRules.js";
const router = express.Router();
const noSession = { unlockHash: 1, loginHash: 1, unlockExpiresAt: 1, unlockScope: 1 };
const noReset = { resetHash: 1, resetExpiresAt: 1 };
router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

// Public, one-time reset token is the only authority for changing the password.
// It does not grant access to invoices or change the normal login password.
router.post("/reset-password", async (req, res) => {
  const { token, password } = req.body || {};
  if (!validSecret(token) || !validPassword(password)) return fail(res, "Invalid reset link or password (8–72 UTF-8 bytes required)", 400);
  const filter = { resetHash: hashSecret(token), resetExpiresAt: { $gt: new Date() } };
  const settings = await PerformaAccess.findOne(filter).lean();
  if (!settings) return fail(res, "Reset link expired or already used", 400);
  const user = await User.findOne({ _id: settings.ownerId, role: "SUPERADMIN", status: "ACTIVE", loginEnabled: { $ne: false } }).select("passwordHash tenantId tenantKey").lean();
  if (!user || String(user.tenantId || user.tenantKey) !== settings._id) return fail(res, "Reset link is no longer valid", 400);
  if (user.passwordHash && await bcrypt.compare(password, user.passwordHash)) return fail(res, "Use a password different from your DMS login password", 400);
  const passwordHash = await bcrypt.hash(password, 12);
  const changed = await PerformaAccess.findOneAndUpdate({ _id: settings._id, ...filter, resetExpiresAt: { $gt: new Date() } }, { $set: { passwordHash, attempts: 0 }, $inc: { revision: 1 }, $unset: { ...noSession, ...noReset, attemptWindowUntil: 1 } });
  if (!changed) return fail(res, "Reset link expired or already used", 400);
  return ok(res, {}, "Challan password reset. Your shortcut is unchanged.");
});

router.use(requireAuth);
router.use(async (req, res, next) => {
  const owner = await livePerformaOwner(req);
  if (!owner) return fail(res, "Superadmin access required", 403);
  req.performaOwner = owner;
  return next();
});
router.get("/settings", async (req, res) => {
  const { companyKey, ownerId, user } = req.performaOwner;
  const settings = await PerformaAccess.findById(companyKey).lean();
  if (settings && settings.ownerId !== ownerId) return ok(res, { configured: true, available: false });
  return ok(res, { configured: Boolean(settings), available: true, email: user.email, shortcut: settings?.shortcut || [] });
});
router.post("/setup", async (req, res) => {
  const { companyKey, ownerId, user } = req.performaOwner;
  const { shortcut, password } = req.body || {};
  if (await PerformaAccess.exists({ _id: companyKey })) return fail(res, "Shortcut is already configured and cannot be changed", 409);
  const keys = normalizeShortcut(shortcut);
  if (!keys) return fail(res, "Choose two different valid keys. Ctrl+M is reserved for settings.", 400);
  if (!user.email || String(req.body?.email || "").trim().toLowerCase() !== String(user.email).toLowerCase()) return fail(res, "Use your registered Superadmin email", 400);
  if (!validPassword(password)) return fail(res, "Password must have at least 8 characters and at most 72 UTF-8 bytes", 400);
  if (user.passwordHash && await bcrypt.compare(password, user.passwordHash)) return fail(res, "Use a password different from your DMS login password", 400);
  try {
    await PerformaAccess.create({ _id: companyKey, ownerId, shortcut: keys, passwordHash: await bcrypt.hash(password, 12) });
  } catch (error) { if (error.code === 11000) return fail(res, "Shortcut already configured", 409); throw error; }
  return ok(res, { configured: true, available: true, email: user.email, shortcut: keys });
});
router.post("/unlock", async (req, res) => {
  const { companyKey, ownerId } = req.performaOwner;
  const password = req.body?.password;
  if (!validPassword(password)) return fail(res, "Incorrect Challan password", 401);
  const now = new Date();
  const ownerFilter = { _id: companyKey, ownerId };
  // Atomically reserve an attempt. Parallel requests cannot bypass the limit.
  await PerformaAccess.updateOne({ ...ownerFilter, $or: [{ attemptWindowUntil: { $lte: now } }, { attemptWindowUntil: { $exists: false } }] }, { $set: { attempts: 0, attemptWindowUntil: new Date(+now + ATTEMPT_WINDOW_MS) } });
  const settings = await PerformaAccess.findOneAndUpdate({ ...ownerFilter, attempts: { $lt: MAX_ATTEMPTS } }, { $inc: { attempts: 1 } }, { returnDocument: "after" }).select("+passwordHash").lean();
  if (!settings) return fail(res, "Access unavailable or too many attempts. Retry after 15 minutes or reset your password.", 429);
  if (!(await bcrypt.compare(password, settings.passwordHash))) return fail(res, "Incorrect Challan password", 401);
  const accessToken = newSecret(), expiresAt = new Date(Date.now() + UNLOCK_TTL_MS);
  const result = await PerformaAccess.updateOne({ ...ownerFilter, revision: settings.revision }, { $set: { unlockHash: hashSecret(accessToken), loginHash: sessionHash(req), unlockExpiresAt: expiresAt, unlockScope: "CHALLAN", attempts: 0 }, $unset: { attemptWindowUntil: 1 } });
  if (!result.matchedCount) return fail(res, "Password changed. Please retry.", 409);
  return ok(res, { accessToken, expiresAt });
});
router.post("/lock", async (req, res) => {
  const secret = req.get("X-Challan-Access");
  const { companyKey, ownerId } = req.performaOwner;
  if (validSecret(secret)) await PerformaAccess.updateOne({ _id: companyKey, ownerId, unlockHash: hashSecret(secret), loginHash: sessionHash(req) }, { $unset: noSession });
  return ok(res, {});
});
router.post("/request-reset", async (req, res) => {
  const { companyKey, ownerId, user } = req.performaOwner;
  if (!user.email) return fail(res, "Registered email not available", 400);
  const resetToken = newSecret(), resetHash = hashSecret(resetToken), now = new Date();
  const settings = await PerformaAccess.findOneAndUpdate({ _id: companyKey, ownerId, $or: [{ resetRequestedAt: { $lte: new Date(+now - RESET_COOLDOWN_MS) } }, { resetRequestedAt: { $exists: false } }] }, { $set: { resetHash, resetExpiresAt: new Date(+now + RESET_TTL_MS), resetRequestedAt: now } });
  if (!settings) return fail(res, "Reset unavailable. Wait one minute before requesting another link.", 429);
  try {
    const url = new URL(env.frontendUrl);
    url.hash = `/challan-reset?token=${resetToken}`;
    await sendBusinessEmail({ to: user.email, subject: "Reset your Challan access password", text: `Reset ONLY your Challan password using this single-use link:\n${url.href}\nExpires in 30 minutes. Your shortcut and DMS login password will not change. Ignore this email if you did not request it.` });
  } catch (error) {
    await PerformaAccess.updateOne({ _id: companyKey, resetHash }, { $unset: { ...noReset, resetRequestedAt: 1 } });
    return fail(res, "Could not send reset email. Check the DMS SMTP configuration.", 503);
  }
  return ok(res, {}, "Password reset link sent to your registered email.");
});
export default router;
