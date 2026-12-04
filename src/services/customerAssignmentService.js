import { CustomerLink } from "../models/index.js";
import { getAssignmentOptions } from "./assignmentHierarchyService.js";

const eligibleCustomer = {
  status: { $nin: ["DEACTIVATED", "DELETED"] },
  systemManaged: { $ne: true },
  systemKey: { $ne: "CASH" },
  partyType: { $ne: "CREDITOR" },
  // Matching null also includes legacy records with no salespersonId field.
  salespersonId: { $in: ["", null] },
};
const pincodeOf = record => String(
  (record.addresses || []).find(a => String(a.type).toUpperCase() === "BILLING")?.pincode
    ?? record.addresses?.[0]?.pincode ?? "",
).trim();

export async function autoAssignCustomersByPincode({ tenantKey, ids, actorId }) {
  const records = await CustomerLink.find({ tenantKey, globalCustomerId: { $in: ids }, ...eligibleCustomer })
    .select("globalCustomerId addresses").sort({ _id: 1 }).lean();
  const pins = [...new Set(records.map(pincodeOf).filter(pin => /^\d{6}$/.test(pin)))];
  const optionsByPin = new Map();
  for (let index = 0; index < pins.length; index += 10) {
    const batch = await Promise.all(pins.slice(index, index + 10).map(async pin => [pin, await getAssignmentOptions(tenantKey, pin)]));
    batch.forEach(([pin, options]) => optionsByPin.set(pin, options.users));
  }
  const userIds = [...new Set([...optionsByPin.values()].flat().map(user => String(user._id)))];
  const totals = userIds.length ? await CustomerLink.aggregate([
    { $match: { tenantKey, status: eligibleCustomer.status, systemManaged: eligibleCustomer.systemManaged,
      systemKey: eligibleCustomer.systemKey, partyType: eligibleCustomer.partyType, salespersonId: { $in: userIds } } },
    { $group: { _id: "$salespersonId", count: { $sum: 1 } } },
  ]) : [];
  const counts = new Map(totals.map(row => [String(row._id), row.count]));
  const operations = [];
  let invalidPincodes = 0, noCoverage = 0;
  for (const record of records) {
    const pin = pincodeOf(record);
    if (!/^\d{6}$/.test(pin)) { invalidPincodes++; continue; }
    const users = optionsByPin.get(pin) || [];
    if (!users.length) { noCoverage++; continue; }
    // Shared pincodes go to the eligible salesperson with the fewest customers.
    const [chosen] = [...users].sort((a, b) => (counts.get(String(a._id)) || 0) - (counts.get(String(b._id)) || 0)
      || String(a.name || "").localeCompare(String(b.name || "")) || String(a._id).localeCompare(String(b._id)));
    const salespersonId = String(chosen._id);
    counts.set(salespersonId, (counts.get(salespersonId) || 0) + 1);
    operations.push({ updateOne: {
      // Recheck ownership and address so a concurrent edit cannot be overwritten.
      filter: { _id: record._id, tenantKey, ...eligibleCustomer, addresses: record.addresses },
      update: { $set: { salespersonId }, $push: { approvalHistory: {
        action: "SALESPERSON_ASSIGNED", by: actorId, at: new Date(),
        changes: { pincode: pin, salespersonId, mode: "AUTO_PINCODE" },
      } } },
    } });
  }
  const result = operations.length ? await CustomerLink.bulkWrite(operations, { ordered: false }) : { modifiedCount: 0 };
  const updated = Number(result.modifiedCount || 0);
  return { updated, noCoverage, invalidPincodes, skipped: ids.length - records.length + operations.length - updated };
}
