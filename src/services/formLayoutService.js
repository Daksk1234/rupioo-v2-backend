export const FORM_LAYOUT_IDS = new Set(["sales-invoice", "purchase-invoice", "customer-grades", "product"]);
export function cleanFormLayout(value) {
  const result = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid layout");
  if (Object.keys(value).length > 200) throw new Error("Too many layout fields");
  for (const [key, size] of Object.entries(value)) {
    if (!/^[a-zA-Z][a-zA-Z0-9]{0,60}$/.test(key) || typeof size !== "number" || !Number.isFinite(size) || size < 20 || size > 2000) throw new Error("Layout sizes must be between 20 and 2000");
    result[key] = Math.round(size);
  }
  return result;
}
