import mongoose from 'mongoose';
import {randomUUID} from 'node:crypto';
import {CompanyTargetPlan} from '../models/companyTargetPlan.js';
import {Target,CustomerLink,User,Product,Role} from '../models/index.js';
import {financialModels,financialCollectionExists} from './accountingService.js';
import {financialYearFromDate} from '../utils/financialYear.js';
import {validDiscountDate} from './variableDiscountService.js';
import {targetRound} from './targetPlanning.js';
import {debtorPartyFilter} from '../utils/salesCustomer.js';
import {COMPANY_TARGET_SOURCE,capacityHierarchy,normalizeCompanyTarget,allocateCompanyTarget,reviseTargetBranch,reviseTargetMonth,targetFilterBounds,targetPeriodSummary,rollupTargetLeaves,attachPendingTargetCustomers} from './companyTargetEngine.js';
import {salesDepartmentRoles,validateTargetOwners,assertNewYearStart,currentTargetMonth} from './targetDepartmentRules.js';
export {CompanyTargetPlan};
export async function targetSalesDepartment(tenantKey){
  return salesDepartmentRoles(await Role.find({tenantKey,status:'ACTIVE',hierarchyOrder:{$gt:0}}).select('name code departmentId hierarchyOrder').lean());
}
export async function readTargetSales({tenantKey,from,to,customerIds,excludeInvoiceId},{modelsFor=financialModels,collectionExists=financialCollectionExists}={}){
  if(!validDiscountDate(from)||!validDiscountDate(to))throw new Error('Choose valid sales history dates');
  if(to<from)return {sales:[],products:[]};
  const first=Number(financialYearFromDate(from).slice(0,4)),last=Number(financialYearFromDate(to).slice(0,4));
  if(last-first>5)throw new Error('Choose a sales period of up to five years');
  const sales=[],products=[];
  for(let year=first;year<=last;year++){
    const financialYear=`${year}-${String((year+1)%100).padStart(2,'0')}`;
    if(!await collectionExists(tenantKey,financialYear,'salesinvoices'))continue;
    const {SalesInvoice}=modelsFor(tenantKey,financialYear);
    const match={tenantKey,financialYear,status:{$in:['POSTED','COMPLETED']},invoiceType:{$ne:'PERFORMA'},workflowStatus:{$nin:['CANCELLED','DELETED','PERFORMA']},date:{$gte:new Date(`${from}T00:00:00Z`),$lte:new Date(`${to}T23:59:59.999Z`)},...(customerIds?{customerGlobalId:{$in:customerIds}}:{})};
    if(excludeInvoiceId&&mongoose.isValidObjectId(excludeInvoiceId))match._id={$ne:new mongoose.Types.ObjectId(excludeInvoiceId)};
    const rows=await SalesInvoice.aggregate([{$match:match},{$facet:{sales:[{$group:{_id:{customer:'$customerGlobalId'},sales:{$sum:'$subtotal'}}}],products:[{$unwind:'$items'},{$group:{_id:{customer:'$customerGlobalId',product:'$items.productId'},qty:{$sum:'$items.qty'},amount:{$sum:'$items.taxable'}}}]}}]);
    // Each call already has exact date bounds. Customer aggregates keep the
    // response bounded even when a scheme spans several years of invoices.
    for(const row of rows[0]?.sales||[])sales.push({customerGlobalId:String(row._id.customer),date:from,sales:targetRound(row.sales)});
    for(const row of rows[0]?.products||[])products.push({customerGlobalId:String(row._id.customer),date:from,productId:String(row._id.product),qty:targetRound(row.qty),amount:targetRound(row.amount)});
  }
  return {sales,products};
}
export async function targetPlanningContext(tenantKey,customerIds){
  const [customers,users]=await Promise.all([
    CustomerLink.find({tenantKey,status:'ACTIVE',systemKey:{$ne:'CASH'},...debtorPartyFilter,...(customerIds?.length?{globalCustomerId:{$in:customerIds}}:{})}).select('globalCustomerId localName salespersonId partyType').lean(),
    User.find({tenantKey,status:'ACTIVE'}).select('_id name role roleId designation departmentId assignedToUserId reportsTo status').populate('roleId','name code hierarchyOrder departmentId').lean(),
  ]);
  return {customers,users};
}
const historyDates=body=>{
  const date=new Date(`${body.startsOn}T00:00:00Z`);date.setUTCDate(date.getUTCDate()-1);const to=body.historyTo||date.toISOString().slice(0,10);date.setUTCDate(date.getUTCDate()-89);return {from:body.historyFrom||date.toISOString().slice(0,10),to};
};
export async function previewCompanyTarget(tenantKey,body){
  assertNewYearStart(body);
  if(!validDiscountDate(body.startsOn)||!validDiscountDate(body.endsOn))throw new Error('Choose target dates');
  const context=await targetPlanningContext(tenantKey,body.customerIds),historyPeriod=historyDates(body);
  validateTargetOwners(context.customers,context.users,await targetSalesDepartment(tenantKey));
  if(historyPeriod.to>=body.startsOn)throw new Error('Capacity history must end before the target starts');
  const ids=context.customers.map(row=>row.globalCustomerId),history=await readTargetSales({tenantKey,...historyPeriod,customerIds:ids});
  const historySales={};for(const row of history.sales)historySales[row.customerGlobalId]=targetRound((historySales[row.customerGlobalId]||0)+row.sales);
  let baseline={sales:[]};
  if(body.targetType==='PERCENTAGE'){
    if(!validDiscountDate(body.baselineFrom)||!validDiscountDate(body.baselineTo)||body.baselineTo>=body.startsOn)throw new Error('Choose a baseline sales period ending before this target starts');
    baseline=await readTargetSales({tenantKey,from:body.baselineFrom,to:body.baselineTo,customerIds:ids});
  }
  const products=new Map((body.targetType==='PRODUCT'&&body.productTargets?.length?await Product.find({tenantKey,status:'ACTIVE',_id:{$in:body.productTargets.map(row=>row.productId)}}).select('name category subCategory color basicUnit packingUnit packingUnitName qtyInBag salePrice').lean():[]).map(row=>[String(row._id),row]));
  const baselineSales=targetRound(baseline.sales.reduce((sum,row)=>sum+row.sales,0));
  const config={...normalizeCompanyTarget(body,products,{baselineSales}),historyFrom:historyPeriod.from,historyTo:historyPeriod.to,historySales,customerIds:ids,customerSelection:body.customerIds?.length?'SELECTED':'ALL',baselineByCustomer:{}};
  for(const row of baseline.sales)config.baselineByCustomer[row.customerGlobalId]=targetRound((config.baselineByCustomer[row.customerGlobalId]||0)+row.sales);
  const hierarchy=capacityHierarchy(context.customers,context.users,{history:historySales,weights:config.capacityWeights,allocationMode:config.allocationMode});
  const nodes=allocateCompanyTarget(config,hierarchy);
  return {config,nodes,customerCount:ids.length,historyPeriod,method:'Sibling shares use posted historical sales. Branches without history receive a 25% sibling-average floor; an entirely new sibling group starts equally.'};
}
export async function activeTargetNodes(plan){
  return Target.find({tenantKey:plan.tenantKey,schemeId:String(plan._id),allocationRevision:plan.activeRevision,source:COMPANY_TARGET_SOURCE}).sort({depth:1,entityName:1}).lean();
}
export async function publishCompanyTarget(plan,config,nodes,{actorId,action='ALLOCATE',nodeKey='COMPANY',note=''}={}){
  const revision=randomUUID(),scope={tenantKey:plan.tenantKey,schemeId:String(plan._id),allocationRevision:revision,source:COMPANY_TARGET_SOURCE};
  await Target.insertMany(nodes.map(node=>{const {_id,__v,createdAt,updatedAt,...snapshot}=node;const monthly=(snapshot.monthly||[]).map(month=>{const {_id,...values}=month;return values;});return {...snapshot,monthly,...scope,financialYear:financialYearFromDate(config.startsOn),targetName:config.targetName,startsOn:config.startsOn,endsOn:config.endsOn,targetType:config.targetType,status:'PLAN_SNAPSHOT'};}),{ordered:true});
  const root=nodes.find(node=>node.nodeKey==='COMPANY');
  config={...config,requestedAnnual:config.requestedAnnual||config.annual,annual:root.annual,productTargets:root.productTargets};
  const saved=await CompanyTargetPlan.findOneAndUpdate({_id:plan._id,tenantKey:plan.tenantKey,version:plan.version},{$set:{config,targetName:config.targetName,targetType:config.targetType,startsOn:config.startsOn,endsOn:config.endsOn,financialYear:financialYearFromDate(config.startsOn),allocationMode:config.allocationMode,activeRevision:revision,status:'PUBLISHED',updatedBy:actorId},$inc:{version:1},$push:{history:{actorId,at:new Date(),nodeKey,action,note,afterAmount:root.annual.sales}}},{new:true,runValidators:true}).lean();
  if(!saved)throw Object.assign(new Error('This target was changed by another user. Refresh before applying your changes.'),{statusCode:409});
  return saved;
}
async function pendingTargetCustomers(plan,nodes){
  const owners=nodes.filter(n=>n.hierarchyRole==='SALES_PERSON').map(n=>n.entityId);
  if(!owners.length||plan.endsOn.slice(0,7)<currentTargetMonth())return [];
  const existing=nodes.filter(n=>n.level==='CUSTOMER').map(n=>n.entityId);
  return CustomerLink.find({tenantKey:plan.tenantKey,status:'ACTIVE',systemKey:{$ne:'CASH'},...debtorPartyFilter,salespersonId:{$in:owners},globalCustomerId:{$nin:existing}}).select('globalCustomerId localName salespersonId').lean();
}
export async function reviseCompanyTarget(plan,nodeKey,body,actorId){
  if(Number(body.expectedVersion)!==Number(plan.version))throw Object.assign(new Error('This target changed. Refresh before editing.'),{statusCode:409});
  let nodes=await activeTargetNodes(plan);const config=structuredClone(plan.config);
  if(!nodes.some(n=>n.nodeKey===nodeKey)&&nodeKey.startsWith("CUSTOMER:")&&body.month){
    nodes=attachPendingTargetCustomers(nodes,await pendingTargetCustomers(plan,nodes),currentTargetMonth(),nodeKey);
    const added=nodes.find(n=>n.nodeKey===nodeKey);
    if(!added)throw new Error("Customer is not assigned to an active salesperson in this target plan");
    if(config.targetType==="PRODUCT"?!body.productTargets?.some(p=>Number(p.primaryQty)>0||Number(p.secondaryQty)>0):!(Number(body.amount)>0))throw new Error("Enter a positive customer target before assigning");
    delete added.pendingAssignment;
    config.customerIds=[...new Set([...(config.customerIds||[]),added.entityId])];
  }
  if(body.month&&String(body.month)<currentTargetMonth())throw new Error("Completed month targets cannot be edited");
  if(!body.month&&nodes.some(node=>node.monthly.some(row=>row.month<currentTargetMonth())))throw new Error("Edit an individual current or upcoming month to preserve completed months");
  if(body.month&&body.capacityWeights)throw new Error("Monthly edits cannot change scheme capacity weights");
  if(body.capacityWeights){config.capacityWeights={...config.capacityWeights,...body.capacityWeights};for(const node of nodes)if(config.capacityWeights[node.nodeKey]!==undefined){const value=Number(config.capacityWeights[node.nodeKey]);if(!Number.isFinite(value)||value<0)throw new Error('Capacity weights must be zero or greater');node.capacityWeight=value;node.capacityReason='Super Admin capacity override';}}
  const selected=nodes.find(node=>node.nodeKey===nodeKey);if(!selected)throw new Error('Target branch not found');
  const products=new Map((body.productTargets?.length?await Product.find({tenantKey:plan.tenantKey,status:'ACTIVE',_id:{$in:body.productTargets.map(row=>row.productId)}}).select('name category subCategory color basicUnit packingUnit packingUnitName qtyInBag salePrice').lean():[]).map(row=>[String(row._id),row]));
  const baselineSales=targetRound(selected.customerIds.reduce((sum,id)=>sum+Number(config.baselineByCustomer?.[id]||0),0));
  const change={...body,amount:body.amount??(body.month?selected.monthly.find(row=>row.month===body.month)?.sales:selected.annual.sales),baselineSales};
  if(body.month&&body.growthPct!==undefined)throw new Error("Enter a monthly amount instead of a growth percentage");
  const revised=body.month?reviseTargetMonth(config,nodes,nodeKey,change,products):reviseTargetBranch(config,nodes,nodeKey,change,products);
  {
    const root=revised.find(node=>node.nodeKey==='COMPANY');config.annual={sales:root.annual.sales};config.productTargets=root.productTargets;
    if(body.growthPct!==undefined)config.growthPct=Number(body.growthPct);
  }
  return publishCompanyTarget(plan,config,revised,{actorId,nodeKey,action:body.month?'REVISE_MONTH':'REVISE_BRANCH',note:String(body.note||'').slice(0,300)});
}
export async function companyTargetWorkspace(plan,filters={},scope={}){
  const bounds=targetFilterBounds(plan.config,filters),savedNodes=await activeTargetNodes(plan),nodes=attachPendingTargetCustomers(savedNodes,await pendingTargetCustomers(plan,savedNodes),currentTargetMonth()),ids=nodes.find(node=>node.nodeKey==='COMPANY')?.customerIds||[];
  const today=new Date().toISOString().slice(0,10),to=bounds.to<today?bounds.to:today;
  const actual=to>=bounds.from?await readTargetSales({tenantKey:plan.tenantKey,from:bounds.from,to,customerIds:scope.customerIds||ids}):{sales:[],products:[]};
  const scopedRoot=scope.nodeKey?nodes.find(node=>node.nodeKey===scope.nodeKey):null;
  const ownedIds=scopedRoot?.hierarchyRole==='SALES_PERSON'?new Set((await CustomerLink.find({tenantKey:plan.tenantKey,salespersonId:scopedRoot.entityId,status:'ACTIVE',...debtorPartyFilter}).select('globalCustomerId').lean()).map(row=>row.globalCustomerId)):new Set();
  const directCustomers=scopedRoot?.hierarchyRole==='SALES_PERSON'?nodes.filter(node=>node.parentKey===scopedRoot.nodeKey&&node.level==='CUSTOMER'&&ownedIds.has(node.entityId)):[];
  const visible=scope.nodeKey?(scopedRoot?[{...scopedRoot,parentKey:'',depth:0,children:directCustomers.map(node=>node.nodeKey)},...directCustomers.map(node=>({...node,depth:1,children:[]}))]:[]):nodes;
  const byMonth=new Map();
  if(filters.includeMonths==='1'){
    const months=[...new Set(visible.flatMap(node=>node.monthly.map(row=>row.month)))].filter(month=>month>=bounds.from.slice(0,7)&&month<=bounds.to.slice(0,7));
    await Promise.all(months.map(async month=>{const b=targetFilterBounds(plan.config,{period:'MONTHLY',periodKey:month}),end=b.to<today?b.to:today;const a=end>=b.from?await readTargetSales({tenantKey:plan.tenantKey,from:b.from,to:end,customerIds:scope.customerIds||ids}):{sales:[],products:[]};byMonth.set(month,{b,a});}));
  }
  return {plan:{id:String(plan._id),targetName:plan.targetName,targetType:plan.targetType,startsOn:plan.startsOn,endsOn:plan.endsOn,version:plan.version,allocationMode:plan.allocationMode,config:scope.nodeKey?undefined:plan.config},bounds,nodes:visible.map(node=>({...node,summary:targetPeriodSummary(node,plan.config,bounds,actual.sales,actual.products),...(filters.includeMonths==='1'?{monthly:node.monthly.filter(row=>byMonth.has(row.month)).map(row=>{const {b,a}=byMonth.get(row.month);return {...row,summary:targetPeriodSummary(node,plan.config,b,a.sales,a.products)};})}:{})})),generatedAt:new Date().toISOString(),refreshAfterSeconds:15};
}
export async function mobileCompanyTargets({tenantKey,financialYear,customerGlobalId,userId,visibleCustomerIds,period='SCHEME',periodKey=''}){
  const year=Number(String(financialYear||'').slice(0,4));
  const plans=await CompanyTargetPlan.find({tenantKey,status:'PUBLISHED',...(year?{startsOn:{$lte:`${year+1}-03-31`},endsOn:{$gte:`${year}-04-01`}}:{})}).sort({startsOn:-1}).lean(),items=[];
  for(const plan of plans){
    const bounds=targetFilterBounds(plan.config,{period,periodKey,financialYear}),nodes=await activeTargetNodes(plan);
    let node=customerGlobalId?nodes.find(row=>row.level==='CUSTOMER'&&row.entityId===customerGlobalId):nodes.find(row=>row.nodeKey===`USER:${userId}`);
    if(!customerGlobalId&&visibleCustomerIds){
      const allowed=new Set(visibleCustomerIds),leaves=nodes.filter(row=>row.level==='CUSTOMER'&&allowed.has(row.entityId));
      if(!leaves.length)continue;
      const root={nodeKey:'COMPANY',parentKey:'',level:'USER',entityId:userId,depth:0,children:leaves.map(row=>row.nodeKey),customerIds:leaves.map(row=>row.entityId)};
      node=rollupTargetLeaves([root,...leaves.map(row=>({...row,parentKey:'COMPANY',depth:1}))],leaves)[0];
    }
    if(!node)continue;
    const today=new Date().toISOString().slice(0,10),to=bounds.to<today?bounds.to:today;
    const actual=to>=bounds.from?await readTargetSales({tenantKey,from:bounds.from,to,customerIds:node.customerIds}):{sales:[],products:[]};
    items.push({id:String(plan._id),name:plan.targetName,targetType:plan.targetType,version:plan.version,...targetPeriodSummary(node,plan.config,bounds,actual.sales,actual.products)});
  }
  return {items,generatedAt:new Date().toISOString(),refreshAfterSeconds:15};
}
export async function rebuildCompanyTargetHierarchy(plan,actorId){
  const context=await targetPlanningContext(plan.tenantKey,plan.config.customerSelection==='ALL'?undefined:plan.config.customerIds);
  validateTargetOwners(context.customers,context.users,await targetSalesDepartment(plan.tenantKey));
  const hierarchy=capacityHierarchy(context.customers,context.users,{history:plan.config.historySales,weights:plan.config.capacityWeights,allocationMode:plan.allocationMode});
  const saved=await activeTargetNodes(plan),leaves=saved.filter(node=>node.level==='CUSTOMER');
  const existingKeys=new Set(leaves.map(node=>node.nodeKey));
  const months=saved.find(node=>node.nodeKey==='COMPANY')?.monthly||[];
  for(const node of hierarchy.filter(row=>row.level==='CUSTOMER'&&!existingKeys.has(row.nodeKey))){
    leaves.push({nodeKey:node.nodeKey,monthly:months.filter(row=>row.month>=currentTargetMonth()).map(row=>({month:row.month,sales:0,productTargets:[]}))});
  }
  const nodes=rollupTargetLeaves(hierarchy,leaves),root=nodes.find(node=>node.nodeKey==='COMPANY');
  return publishCompanyTarget(plan,{...plan.config,annual:root.annual,productTargets:root.productTargets,customerIds:context.customers.map(row=>row.globalCustomerId)},nodes,{actorId,action:'SYNC_HIERARCHY'});
}
export async function customerCompanyTargetAllocation({tenantKey,customerGlobalId,date}){
  const plan=await CompanyTargetPlan.findOne({tenantKey,status:'PUBLISHED',startsOn:{$lte:date},endsOn:{$gte:date},'config.customerIds':customerGlobalId}).sort({startsOn:-1,updatedAt:-1}).lean();
  if(!plan)return null;
  return Target.findOne({tenantKey,schemeId:String(plan._id),allocationRevision:plan.activeRevision,nodeKey:`CUSTOMER:${customerGlobalId}`,source:COMPANY_TARGET_SOURCE}).lean();
}

// Explicit migration only: legacy records remain intact. Existing monthly sales
// and product allocations are copied; no historical month is generated.
export async function importLegacyCompanyTarget(tenantKey,financialYear,actorId){
  const company=await Target.findOne({tenantKey,financialYear,level:'COMPANY',status:'PUBLISHED',source:{$ne:COMPANY_TARGET_SOURCE}}).sort({updatedAt:-1}).lean();
  if(!company)throw new Error('No published legacy target found');
  const prior=await CompanyTargetPlan.findOne({tenantKey,status:'PUBLISHED','config.importedLegacyId':String(company._id)}).lean();if(prior)return prior;
  const legacyLeaves=await Target.find({tenantKey,financialYear,level:'CUSTOMER',status:'PUBLISHED',source:{$ne:COMPANY_TARGET_SOURCE}}).lean();
  const months=[...new Set((company.monthly||[]).map(row=>row.month))].sort();
  if(!months.length||months.some(month=>!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)))throw new Error('Legacy target needs saved monthly allocations in YYYY-MM format before import.');
  const context=await targetPlanningContext(tenantKey,legacyLeaves.length?legacyLeaves.map(row=>row.entityId):undefined);
  validateTargetOwners(context.customers,context.users,await targetSalesDepartment(tenantKey));
  if(legacyLeaves.length&&context.customers.length!==legacyLeaves.length)throw new Error('Some legacy customers are inactive or missing. Correct customer assignments before import.');
  const startsOn=`${months[0]}-01`,last=months.at(-1),endsOn=new Date(Date.UTC(Number(last.slice(0,4)),Number(last.slice(5)),0)).toISOString().slice(0,10);
  const config={targetName:`${company.targetName||'Legacy target'} (imported)`,targetType:(company.productTargets||[]).length||(company.monthly||[]).some(row=>row.productTargets?.length)?'PRODUCT':'AMOUNT',targetPeriod:'SCHEME',startsOn,endsOn,allocationMode:'EQUAL',annual:{sales:company.annual?.sales||0},productTargets:company.productTargets||[],capacityWeights:{},historySales:{},customerIds:context.customers.map(row=>row.globalCustomerId),customerSelection:legacyLeaves.length?'SELECTED':'ALL',importedLegacyId:String(company._id)};
  const hierarchy=capacityHierarchy(context.customers,context.users,{allocationMode:'EQUAL'});
  let nodes;
  if(legacyLeaves.length){
    const leafPlans=legacyLeaves.map(row=>({nodeKey:`CUSTOMER:${row.entityId}`,monthly:(row.monthly||[]).filter(month=>months.includes(month.month))}));
    if(leafPlans.some(row=>row.monthly.length!==months.length||months.some(month=>!row.monthly.some(saved=>saved.month===month))))throw new Error('Some legacy customers lack matching monthly targets. Repair their saved monthly allocations before importing.');
    nodes=rollupTargetLeaves(hierarchy,leafPlans);
  }else{
    const leaves=new Map();
    for(const row of company.monthly){
      const end=new Date(Date.UTC(Number(row.month.slice(0,4)),Number(row.month.slice(5)),0)).toISOString().slice(0,10);
      for(const node of allocateCompanyTarget({...config,startsOn:`${row.month}-01`,endsOn:end,annual:{sales:row.sales||0},productTargets:row.productTargets||[]},hierarchy).filter(node=>node.level==='CUSTOMER')){
        const saved=leaves.get(node.nodeKey)||{nodeKey:node.nodeKey,monthly:[]};saved.monthly.push(...node.monthly);leaves.set(node.nodeKey,saved);
      }
    }
    nodes=rollupTargetLeaves(hierarchy,[...leaves.values()]);
  }
  const root=nodes.find(node=>node.nodeKey==='COMPANY');config.annual=root.annual;config.productTargets=root.productTargets;
  const draft=await CompanyTargetPlan.create({tenantKey,targetName:config.targetName,targetType:config.targetType,startsOn,endsOn,config,createdBy:actorId});
  return publishCompanyTarget(draft.toObject?draft.toObject():draft,config,nodes,{actorId,action:'IMPORT_LEGACY'});
}
