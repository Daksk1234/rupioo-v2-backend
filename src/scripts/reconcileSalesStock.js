// Run from backend with all stock writers stopped, after backup. Dry run by default.
// node src/scripts/reconcileSalesStock.js TENANT_KEY PRODUCT_ID
// To apply only after physical count: append --apply EXPECTED_CACHED VERIFIED_PHYSICAL
import mongoose from "mongoose";
import { env } from "../config/env.js";
import { CompanyProfile, Product } from "../models/index.js";
import { ensureFinancialStorageTenantKey } from "../services/financialStorageTenantService.js";
import { dmsStockSnapshot } from "../services/dmsAvailableStockService.js";
import { financialYearFromDate } from "../utils/financialYear.js";
import { isTenantMigrationActive } from "../services/tenantMigrationLock.js";

const [tenantKey, productId, flag, expectedRaw, verifiedRaw] = process.argv.slice(2);
try {
  if (!tenantKey || !mongoose.isValidObjectId(productId) || (flag && flag !== "--apply")) throw new Error("Usage: TENANT_KEY PRODUCT_ID [--apply EXPECTED_CACHED VERIFIED_PHYSICAL]");
  const financialYear = financialYearFromDate(new Date(Date.now()+330*60000).toISOString().slice(0,10));
  await mongoose.connect(env.mongoUri,{autoCreate:false,autoIndex:false,serverSelectionTimeoutMS:10000});
  const company = await CompanyProfile.findOne({tenantKey,status:{$ne:"DELETED"}}).select("tenantKey").lean();
  if (!company || isTenantMigrationActive(tenantKey)) throw new Error("Active company not found or migration in progress");
  await ensureFinancialStorageTenantKey(tenantKey);
  const product = await Product.findOne({_id:productId,tenantKey,status:"ACTIVE"}).lean();
  if (!product) throw new Error("Active product not found");
  const snapshot = await dmsStockSnapshot({tenantKey,financialYear,productIds:[productId]});
  const row = snapshot.rows[0];
  if (!row) throw new Error("Closing Stock row not found");
  console.table([row]);
  const physical = Math.round((row.closingQty+row.pendingQty)*100)/100;
  console.log(`FY ${financialYear}; computed physical ${physical}; cached physical ${product.currentStock}; cached reserved ${product.reservedStock || 0}`);
  if (!flag) {
    console.log("DRY RUN ONLY. No stock changed. Verify count and all movements first.");
  } else {
    if (!expectedRaw?.trim() || !verifiedRaw?.trim()) throw new Error("Both expected cached stock and verified physical stock are required");
    const expected = Number(expectedRaw), verified = Number(verifiedRaw);
    if (!Number.isFinite(expected) || !Number.isFinite(verified) || verified < 0 || expected !== Number(product.currentStock) || verified !== physical) throw new Error("Expected stored balance or independently verified physical count does not match. Nothing changed.");
    if (Number(row.pendingQty) !== 0 || Number(product.reservedStock || 0) !== 0) throw new Error("Pending invoices or reserved stock exist. Reconcile manually; no automatic repair.");
    const result = await Product.updateOne({_id:product._id,tenantKey,status:"ACTIVE",currentStock:expected,updatedAt:product.updatedAt,$or:[{reservedStock:0},{reservedStock:{$exists:false}}]},{$set:{currentStock:verified}});
    if (result.matchedCount !== 1) throw new Error("Product changed during review. Nothing updated; repeat audit.");
    console.log(`Stored physical stock corrected from ${expected} to ${verified}. No opening, invoice, challan, order, ledger or StockMovement was rewritten.`);
  }
} catch (error) { console.error(error.message); process.exitCode=1; }
finally { await mongoose.disconnect(); }
