import mongoose from "mongoose";

// Separate from User and the FY invoice collections. No plain-text credentials
// or bearer tokens are persisted. Do not expose this model via generic CRUD.
const schema = new mongoose.Schema({
  _id: { type: String, required: true }, // stable company identity
  ownerId: { type: String, required: true, immutable: true },
  shortcut: { type: [String], required: true, immutable: true },
  passwordHash: { type: String, required: true, select: false },
  revision: { type: Number, default: 1 },
  unlockHash: { type: String, select: false },
  loginHash: { type: String, select: false },
  unlockExpiresAt: Date,
  unlockScope: String,
  attempts: { type: Number, default: 0 },
  attemptWindowUntil: Date,
  resetHash: { type: String, select: false },
  resetExpiresAt: Date,
  resetRequestedAt: Date,
}, { timestamps: true, collection: "performa_access_settings" });
schema.index({ resetHash: 1 }, { unique: true, sparse: true });
export const PerformaAccess = mongoose.model("PerformaAccess", schema);
