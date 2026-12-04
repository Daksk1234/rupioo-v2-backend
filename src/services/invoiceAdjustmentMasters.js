export function normalizeAdjustmentMaster(body = {}) {
  const type = body.type, method = body.method;
  const title = String(body.title || "").trim().slice(0,90), value = Number(body.value);
  const appliesTo = body.appliesTo || "BOTH", status = body.status || "ACTIVE";
  if (!title || !["Discount","Charges"].includes(type) || !["Amount","Percentage"].includes(method) || !Number.isFinite(value) || value < 0 || (method === "Percentage" && type === "Discount" && value > 100) || !["BOTH","SALES","PURCHASE"].includes(appliesTo) || !["ACTIVE","INACTIVE"].includes(status)) throw new Error("Enter a name, valid method, amount or percentage, and invoice type");
  return {title,type,method,value,appliesTo,status};
}
