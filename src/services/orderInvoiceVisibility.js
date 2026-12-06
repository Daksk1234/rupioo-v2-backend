// Order invoices keep the existing posting/credit-note lifecycle, but are not final sales list rows until delivery.
export const FINAL_ORDER_INVOICE_STATES = ["DELIVERED", "HANDED_TO_TRANSPORTER", "CLOSED"];
export const linkedOrderInvoiceFilter = { $or: [{ billingMode: "ORDER" }, { sourceOrderId: { $exists: true, $nin: ["", null] } }] };
export const finalOrderInvoiceFilter = { $or: [{ workflowStatus: { $in: FINAL_ORDER_INVOICE_STATES } }, { "delivery.deliveredAt": { $type: "date" } }] };
export function invoiceQueueFilter(queue) {
  if (queue === "ORDER") return { $and: [linkedOrderInvoiceFilter, { $nor: [finalOrderInvoiceFilter] }] };
  return { $or: [{ $nor: [linkedOrderInvoiceFilter] }, finalOrderInvoiceFilter] };
}
