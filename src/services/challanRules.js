export const CHALLAN_PURPOSES = ["JOB WORK", "SAMPLES", "REPAIR", "OTHER NON-SALE MOVEMENT"];
const bad = message => Object.assign(new Error(message), { statusCode: 400 });
export const roundMoney = n => Math.round((n + Number.EPSILON) * 100) / 100;
export function challanNumber(fy, serial) { return `CH-${fy}/${String(serial).padStart(5, "0")}`; }
export function challanItems(rows, products) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 200) throw bad("Add 1–200 product rows");
  const seen = new Set();
  return rows.map(row => {
    const id = String(row.productId || ""), p = products.get(id);
    if (!p || seen.has(id)) throw bad("Select valid, distinct products; combine duplicate quantities into one row");
    seen.add(id);
    const qty = Number(row.qty), rate = Number(row.basicRate ?? 0);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1e9 || Math.abs(qty * 100 - Math.round(qty * 100)) > 1e-5) throw bad("Quantity must be positive with at most two decimal places");
    if (!Number.isFinite(rate) || rate < 0 || rate > 1e9) throw bad("Invalid sale price");
    const pack = Number(p.qtyInBag) > 0 ? Number(p.qtyInBag) : 1;
    return { productId: id, sku: p.sku, nameSnapshot: p.name, qty, unit: p.basicUnit || p.unit || "PCS", packingUnit: p.packingUnit || "", qtyInBag: pack, grossQty: Math.round(qty / pack * 1000000) / 1000000, basicRate: roundMoney(rate), basicTotal: roundMoney(qty * roundMoney(rate)) };
  });
}

// Resolve from authoritative product masters, not from client-provided stock locations.
export function resolveChallanWarehouses(items, products, warehouses, legacyWarehouseId) {
  const selected = new Map();
  for (const item of items) {
    const product = products.get(String(item.productId));
    const warehouseId = String(product?.warehouseId || "");
    const warehouse = warehouses.get(warehouseId);
    if (!warehouse) throw bad(`Assign an active warehouse to ${item.nameSnapshot}`);
    if (legacyWarehouseId && String(legacyWarehouseId) !== warehouseId) throw bad("Select products assigned to the selected warehouse");
    item.warehouseId = warehouseId;
    item.warehouseNameSnapshot = warehouse.title || "";
    selected.set(warehouseId, warehouse.title || "");
  }
  return { warehouseId: selected.size === 1 ? [...selected.keys()][0] : "", warehouseNameSnapshot: selected.size === 1 ? [...selected.values()][0] : "MULTIPLE WAREHOUSES" };
}
