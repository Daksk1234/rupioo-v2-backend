import {Target,CustomerLink,User} from '../models/index.js';
import {aggregateTargetPlans,targetHierarchy} from './targetPlanning.js';
import {debtorPartyFilter} from '../utils/salesCustomer.js';

export async function syncTargetRollups(tenantKey,financialYear,{updateCompany=true}={}){
  const [targets,customers,users]=await Promise.all([
    Target.find({tenantKey,financialYear,level:'CUSTOMER',status:'PUBLISHED',source:{$ne:'COMPANY_HIERARCHY_V2'}}).lean(),
    CustomerLink.find({tenantKey,status:'ACTIVE',...debtorPartyFilter}).select('globalCustomerId localName salespersonId partyType').lean(),
    User.find({tenantKey,status:'ACTIVE'}).select('_id name assignedToUserId reportsTo').lean(),
  ]);
  const debtorIds=new Set(customers.map(customer=>customer.globalCustomerId)),eligibleTargets=targets.filter(target=>debtorIds.has(target.entityId));
  const groups=targetHierarchy(customers,users),ops=[];
  for(const group of groups){
    const plans=eligibleTargets.filter(target=>group.customerIds.includes(target.entityId));
    if(!plans.length)continue;
    ops.push({updateOne:{filter:{tenantKey,financialYear,level:group.level,entityId:group.entityId,source:{$ne:'COMPANY_HIERARCHY_V2'}},update:{$set:{...group,...aggregateTargetPlans(plans,financialYear),source:'LEGACY_DMS',status:'PUBLISHED'},$inc:{version:1}},upsert:true}});
  }
  if(ops.length)await Target.bulkWrite(ops);
  const activeKeys=groups.filter(group=>targets.some(target=>group.customerIds.includes(target.entityId))).map(group=>({level:group.level,entityId:group.entityId}));
  await Target.updateMany({tenantKey,financialYear,source:'LEGACY_DMS',level:{$in:['USER','MANAGER']},...(activeKeys.length?{$nor:activeKeys}:{})},{$set:{status:'CANCELLED'}});
  if(updateCompany&&targets.length)await Target.findOneAndUpdate({tenantKey,financialYear,level:'COMPANY',entityId:tenantKey,source:{$ne:'COMPANY_HIERARCHY_V2'}},{$set:{...aggregateTargetPlans(eligibleTargets,financialYear),source:'LEGACY_DMS'},$inc:{version:1}});
  return {groups:ops.length};
}
