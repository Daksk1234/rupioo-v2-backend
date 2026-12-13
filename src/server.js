import {startRecruitmentMailWorker} from './services/recruitmentMailWorker.js';
import {createDiscountPaymentRouter} from "./routes/discountPayments.js";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { env } from "./config/env.js";
import {COLLECTOR_WORKFLOW_VERSION} from './services/collectorWorkflowVersion.js';
import { connectDb } from "./config/db.js";
import { warmFinancialStorageTenantKeyCache } from "./services/financialStorageTenantService.js";
import { errorHandler } from "./middleware/error.js";
import { invalidateCashbookAfterMutation } from "./services/cashbookSnapshotStore.js";
import { invalidateFinancialYearDiscovery } from "./services/financialYearDiscoveryService.js";
import { optionalAuth } from "./middleware/auth.js";
import { companyPermissionGuard } from "./middleware/companyPermissionGuard.js";
import authRoutes from "./routes/auth.js";
import challanRoutes from "./routes/challans.js";
import performaAccessRoutes from "./routes/performaAccess.js";
import masterRoutes from "./routes/master.js";
import customerRoutes from "./routes/customers.js";
import productRoutes from "./routes/products.js";
import leadRoutes from "./routes/leads.js";
import targetRoutes from "./routes/targets.js";
import promotionRoutes from './routes/promotions.js';
import dashboardRoutes from "./routes/dashboard.js";
import reportRoutes from "./routes/reports.js";
import otpRoutes from "./routes/otp.js";
import fileRoutes from "./routes/files.js";
import genericRoutes from "./routes/generic.js";
import transactionRoutes from "./routes/transactions.js";
import salesWithProductRoutes from "./routes/salesWithProduct.js";
import documentNoteRoutes from "./routes/documentNotes.js";
import salesInvoiceBulkRoutes from "./routes/salesInvoiceBulk.js";
import referenceRoutes from "./routes/reference.js";
import accessRoutes from "./routes/access.js";
import employeeRoutes from "./routes/employees.js";
import recruitmentRoutes from "./routes/recruitment.js";
import {publicRecruitmentRouter,hiringRouter} from "./routes/recruitmentPortal.js";
import operationsRoutes from "./routes/operations.js";
import companyRoutes from "./routes/company.js";
import catalogRoutes from "./routes/catalog.js";
import groupRoutes from "./routes/groups.js";
import registrationRoutes from "./routes/registration.js";
import bankRoutes from "./routes/banks.js";
import chequeControlRoutes, { chequeMobileRouter } from "./routes/cheques.js";
import { dmsCollectionHubRouter, mobileCollectionHubRouter } from "./routes/collectionHub.js";
import collectionWorkflowRoutes from "./routes/collectionWorkflow.js";
import profileRoutes from "./routes/profile.js";
import {backupCompanyInvoiceAssets} from "./services/invoiceAssetsService.js";
import documentAiRoutes from "./routes/documentAi.js";
import migrationRoutes from "./routes/migration.js";
import storageRoutes from "./routes/storage.js";
import mailRoutes from "./routes/mail.route.js";
import salesAppRoutes from "./routes/salesApp.js";
import orderFlowRoutes from "./routes/orderFlow.js";
import orderCompletionRoutes from "./routes/orderCompletion.js";
import warehouseAuthRoutes from "./routes/warehouseAuth.js";
import { startWarehouseClosingScheduler } from "./services/warehouseStockService.js";
import customerAppRoutes from "./routes/customerApp.js";
import customerAppAdminRoutes from "./routes/customerAppAdmin.js";
import purchaseAiRoutes, { vendorRouter as purchaseAiVendorRoutes, startPurchaseAiAutomation } from "./routes/purchaseAi.js";

await connectDb();
await warmFinancialStorageTenantKeyCache();
const app = express();
app.use(helmet({ crossOriginResourcePolicy: false }));
const configuredCorsOrigins = new Set(
  String(env.corsOrigin || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);

function isPrivateLanHost(hostname = "") {
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  const match = hostname.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  return Boolean(match && Number(match[1]) >= 16 && Number(match[1]) <= 31);
}

function allowCorsOrigin(origin, callback) {
  if (!origin || configuredCorsOrigins.has(origin)) return callback(null, true);
  try {
    const parsed = new URL(origin);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && isPrivateLanHost(parsed.hostname)) {
      return callback(null, true);
    }
  } catch {}
  return callback(new Error(`CORS origin not allowed: ${origin}`));
}

app.use(cors({ origin: allowCorsOrigin, credentials: true }));
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan("dev"));
app.use((req,res,next)=>{
  if(!['GET','HEAD','OPTIONS'].includes(req.method))res.on('finish',()=>{
    if(req.auth?.tenantKey)invalidateFinancialYearDiscovery(req.auth.tenantKey);
  });
  invalidateCashbookAfterMutation(req,res,next);
});
app.get("/health", (_req, res) =>
  res.json({ ok: true, service: "rupioo-global-v2", collectorWorkflowVersion:COLLECTOR_WORKFLOW_VERSION, time: new Date() }),
);
app.get("/api/health", (_req, res) =>
  res.json({ ok: true, service: "rupioo-global-v2", collectorWorkflowVersion:COLLECTOR_WORKFLOW_VERSION, time: new Date() }),
);
app.use("/api/discount-payments",createDiscountPaymentRouter());
app.use("/api/auth", authRoutes);
app.use("/api/challan-access", performaAccessRoutes);
// Legacy reset URLs continue to work with the same protected credentials.
app.use("/api/performa-access", performaAccessRoutes);
app.use("/api/challans", challanRoutes);
app.use("/api/registration", registrationRoutes);
app.use("/api/profile", optionalAuth, profileRoutes);
// Smart Mail owns its own signed-session/database guard. Mount both aliases so
// existing builds using either VITE_API_URL=/api or the historical /mail path
// reach the same secure connection/send endpoints.
app.use("/api/mail", mailRoutes);
app.use("/mail", mailRoutes);
// Storage OAuth callbacks and Superadmin/Master storage setup use their own auth guard.
app.use("/api/storage", storageRoutes);

// Customer App uses its own global-customer JWT and supplier membership guard.
// Mount before the company-user permission middleware so customer tokens are not
// interpreted as DMS employee sessions.
app.use("/api/customer-app", customerAppRoutes);
app.use("/api/recruitment-portal", publicRecruitmentRouter);

// IMPORTANT: Order Flow is mounted BEFORE the generic /api permission middleware
// and BEFORE the broad /api/sales-app router. This guarantees that requests like
// GET /api/sales-app/order-flow/orders reach this router first. The orderFlow
// router still performs its own requireAuth check for all business endpoints.
app.get("/api/sales-app/order-flow/health", (_req, res) =>
  res.json({
    ok: true,
    module: "order-flow",
    mount: "server-priority",
    build: "2026-09-20-priority-mount",
    time: new Date().toISOString(),
  }),
);
app.use("/api/warehouse-app", warehouseAuthRoutes);
app.use("/api/warehouse-app/flow", orderCompletionRoutes);
app.use("/api/warehouse-app/flow", orderFlowRoutes);
app.use("/api/sales-app/order-flow", orderCompletionRoutes);
app.use("/api/sales-app/order-flow", orderFlowRoutes);
// Backward-compatible alias for older frontend/mobile builds.
app.use("/api/order-flow", orderCompletionRoutes);
app.use("/api/order-flow", orderFlowRoutes);
// Vendor Portal is public only through its signed vendor token. It must be mounted before company auth guards.
app.use("/api/purchase-ai/vendor", purchaseAiVendorRoutes);

// Sales Invoice Bulk is mounted before the generic /api guard and before the large
// transactions router. The bulk router performs its own authentication and DMS checks.
// This keeps LOAD XLS / MANUAL MAPPING available through one deterministic route.
app.get("/api/transactions/sales-invoices/bulk-health-live", (_req, res) =>
  res.json({
    ok: true,
    module: "sales-invoice-bulk",
    build: "2026-09-20-manual-mapping-v7",
    mode: "LOAD XLS -> MANUAL PARTY/PRODUCT MAP -> VALIDATE -> POST",
    time: new Date().toISOString(),
  }),
);
app.use("/api/transactions/sales-invoices", salesInvoiceBulkRoutes);

// Sales-with-Product bulk import + GST/product resolution. Priority mount avoids
// generic /api middleware/router changes from hiding import-preview. The same
// router is also compatibility-mounted inside transactions.js.
app.get("/api/transactions/sales-with-products/health-live", (_req, res) =>
  res.json({ ok: true, module: "sales-with-products", build: "2026-09-25-deep-gst-product-v4", time: new Date().toISOString() }),
);
app.use("/api/transactions", salesWithProductRoutes);

// Resolve the signed company session once, then enforce the Plan Group's page/action ceiling across business APIs.
app.use("/api", optionalAuth, companyPermissionGuard);
app.use("/api/master", masterRoutes);
app.use("/api/reference", referenceRoutes);
app.use("/api/access", accessRoutes);
app.use("/api/company", companyRoutes);
app.use("/api/banks", bankRoutes);
app.use("/api/cheques", chequeControlRoutes);
app.use("/api/collection-hub", dmsCollectionHubRouter);
app.use("/api/collection-workflow", collectionWorkflowRoutes);
app.use("/api/catalog", catalogRoutes);
app.use("/api/groups", groupRoutes);
app.use("/api/employees", employeeRoutes);
app.use("/api/recruitment", recruitmentRoutes);
app.use("/api/hiring", hiringRouter);
app.use("/api/operations", operationsRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/products", productRoutes);
app.use("/api/leads", leadRoutes);
app.use("/api/targets", targetRoutes);
app.use('/api/promotions',promotionRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/otp", otpRoutes);
app.use("/api/files", fileRoutes);
app.use("/api/document-ai", documentAiRoutes);
app.use("/api/migration", migrationRoutes);
app.use("/api/transactions", documentNoteRoutes);
app.use("/api/transactions", salesWithProductRoutes);
app.use("/api/transactions", transactionRoutes);
app.use("/api/purchase-ai", purchaseAiRoutes);
app.use("/api/sales-app/cheques", chequeMobileRouter);
app.use("/api/sales-app/collection-hub", mobileCollectionHubRouter);
app.use("/api/sales-app", salesAppRoutes);
app.use("/api/customer-app-admin", customerAppAdminRoutes);
app.use("/api/modules", genericRoutes);


// Recalculate AI purchase triggers in the background. The scan is idempotent and
// preserves buyer-edited quantities while refreshing AI-owned recommendations.
startPurchaseAiAutomation();
startWarehouseClosingScheduler();
startRecruitmentMailWorker();

// Protect existing image references as well as new uploads, without requiring
// the owner to revisit Profile before a local upload volume is replaced.
backupCompanyInvoiceAssets().then(({checked,unavailable})=>{
  if (checked) console.log(`[invoice assets] Checked ${checked} saved images; ${unavailable} unavailable.`);
}).catch(error=>console.warn("[invoice assets] Database backup scan failed:",error.message));

app.use(errorHandler);
app.listen(env.port, () =>
  console.log(`Rupioo Global V2 API listening on http://localhost:${env.port}`),
);
