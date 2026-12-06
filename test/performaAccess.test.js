import test from "node:test";
import assert from "node:assert/strict";
import { normalizeShortcut, validPassword, requiresPerformaUnlock, newSecret, validSecret, hashSecret, grantFilter, UNLOCK_TTL_MS, RESET_TTL_MS, MAX_ATTEMPTS } from "../src/services/performaAccessRules.js";
test("accepts two different keys and preserves the chosen chord", () => {
  assert.deepEqual(normalizeShortcut(["Control", "K"]), ["control", "k"]);
  assert.deepEqual(normalizeShortcut(["a", "B"]), ["a", "b"]);
  assert.deepEqual(normalizeShortcut(["alt", "f8"]), ["alt", "f8"]);
});
test("rejects reserved settings shortcut, invalid and duplicate keys", () => {
  for (const keys of [["m","control"],["ctrl","x"],["x","x"],["control","alt"],["a"],null,[{},"b"]]) assert.equal(normalizeShortcut(keys),null);
});
test("bcrypt input bounds prevent silent 72-byte truncation", () => {
  assert.equal(validPassword("short"),false); assert.equal(validPassword("password-123"),true);
  assert.equal(validPassword("a".repeat(72)),true); assert.equal(validPassword("a".repeat(73)),false);
  assert.equal(validPassword("₹".repeat(25)),false);
});
test("explicit Performa list/detail/number/PDF/create/edit requests require gate", () => {
  for(const data of [{query:{invoiceType:"PERFORMA"}},{query:{invoiceType:" performa "}},{body:{invoiceType:"PERFORMA"}},{query:{invoiceType:"INVOICE"},body:{invoiceType:"PERFORMA"}},{path:"/507f1f77bcf86cd799439011/convert-to-invoice"}]) assert.equal(requiresPerformaUnlock(data),true);
});
test("normal sales invoice requests remain unaffected", () => {
  assert.equal(requiresPerformaUnlock({query:{invoiceType:"INVOICE"}}),false); assert.equal(requiresPerformaUnlock({}),false);
});
test("random secrets are 256-bit opaque values and only hashes are persisted", () => {
  const a=newSecret(), b=newSecret(); assert.ok(validSecret(a)); assert.notEqual(a,b); assert.notEqual(a,hashSecret(a)); assert.equal(hashSecret(a),hashSecret(a));
});
test("grant is bound to owner, company, login and unexpired timestamp", () => {
  const accessToken=newSecret(), loginHash=hashSecret("session A"), now=new Date();
  const grant=grantFilter({companyKey:"company A",ownerId:"user A",accessToken,loginHash,now});
  assert.deepEqual(grant,{_id:"company A",ownerId:"user A",unlockHash:hashSecret(accessToken),loginHash,unlockExpiresAt:{$gt:now}});
  assert.equal(grantFilter({companyKey:"company A",ownerId:"user A",accessToken:"wrong",loginHash}),null);
  assert.notEqual(grant.loginHash,hashSecret("session B")); assert.equal(UNLOCK_TTL_MS,1800000); assert.equal(RESET_TTL_MS,1800000); assert.equal(MAX_ATTEMPTS,5);
});
