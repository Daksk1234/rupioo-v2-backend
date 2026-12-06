import {targetRound,normalizeTargetProducts,roundCustomerProduct,hasSecondaryPacking} from './targetPlanning.js';
import {validDiscountDate} from './variableDiscountService.js';
import {isSalesCustomer} from '../utils/salesCustomer.js';
const clean=value=>String(value??'').trim();
const number=(value,label)=>{const n=Number(value);if(value===''||value==null||!Number.isFinite(n)||n<0)throw new Error(`Enter a valid ${label}`);return n;};
export const COMPANY_TARGET_SOURCE='COMPANY_HIERARCHY_V2';
export const targetNodeKey=(level,id)=>level==='COMPANY'?'COMPANY':`${level}:${id}`;
export function planMonths(startsOn,endsOn){
  if(!validDiscountDate(startsOn)||!validDiscountDate(endsOn)||endsOn<startsOn)throw new Error('Choose a valid target start and end date');
  const months=[];let date=new Date(`${startsOn.slice(0,7)}-01T00:00:00Z`);
  while(date.toISOString().slice(0,7)<=endsOn.slice(0,7)){
    months.push(date.toISOString().slice(0,7));date.setUTCMonth(date.getUTCMonth()+1);
    if(months.length>60)throw new Error('A target scheme can cover up to five years');
  }
  return months;
}
export function weightedTargetSplit(value,weights){
  const cents=Math.round(number(value,'target')*100),safe=weights.map(weight=>number(weight,'capacity weight')),sum=safe.reduce((a,b)=>a+b,0);
  if(!Number.isSafeInteger(cents)||!Number.isFinite(sum))throw new Error('Target or capacity weights are too large');
  if(!safe.length||sum<=0)throw new Error('At least one child in each branch needs a positive capacity');
  const rows=safe.map((weight,index)=>{const exact=cents*weight/sum;return {index,cents:Math.floor(exact),fraction:exact-Math.floor(exact)};});
  let remainder=cents-rows.reduce((sum,row)=>sum+row.cents,0);
  for(const row of [...rows].sort((a,b)=>b.fraction-a.fraction||a.index-b.index)){if(remainder>0){row.cents++;remainder--;}}
  return rows.map(row=>row.cents/100);
}
export function weightedTargetMatrix(values,weights){
  const remaining=weightedTargetSplit(targetRound(values.reduce((sum,value)=>sum+value,0)),weights).map(value=>Math.round(value*100));
  return values.map((value,index)=>{
    if(index===values.length-1)return remaining.map(cents=>cents/100);
    const shares=weightedTargetSplit(value,weights).map((share,i)=>Math.min(Math.round(share*100),remaining[i]));
    let extra=Math.round(value*100)-shares.reduce((sum,cents)=>sum+cents,0);
    for(const i of remaining.map((_,i)=>i).sort((a,b)=>(remaining[b]-shares[b])-(remaining[a]-shares[a]))){const add=Math.min(extra,remaining[i]-shares[i]);shares[i]+=add;extra-=add;}
    for(let i=0;i<remaining.length;i++)remaining[i]-=shares[i];
    return shares.map(cents=>cents/100);
  });
}
export function capacityHierarchy(customers=[],users=[],{history={},weights={},allocationMode='HISTORY'}={}){
  const map=new Map(users.filter(user=>user.status!=='INACTIVE'&&user.status!=='DELETED').map(user=>[clean(user._id),user]));
  const administrators=[...map.values()].filter(user=>['SUPERADMIN','COMPANY_ADMIN'].includes(user.roleId?.code||user.role));
  const adminId=administrators.length===1?clean(administrators[0]._id):'';
  const nodes=new Map([['COMPANY',{nodeKey:'COMPANY',parentKey:'',level:'COMPANY',entityId:'',entityName:'Company',hierarchyRole:'COMPANY',depth:0,customerIds:[]}]]);
  const ensureUser=(id,seen=new Set())=>{
    const key=`USER:${id}`;if(seen.has(id))throw new Error('The reporting hierarchy contains a cycle. Correct the user assignments before allocating targets.');
    if(nodes.has(key))return key;
    const user=map.get(id);if(!user)throw new Error('Every selected customer needs an active salesperson and reporting hierarchy');
    const parentId=clean(user.assignedToUserId?._id||user.assignedToUserId||user.reportsTo?._id||user.reportsTo)||(adminId&&id!==adminId?adminId:'');
    const parentKey=parentId?ensureUser(parentId,new Set([...seen,id])):'COMPANY';
    const role=user.roleId?.code||user.role||'USER',roleName=user.roleId?.name||user.designation||role.replaceAll('_',' ');
    nodes.set(key,{nodeKey:key,parentKey,level:'USER',entityId:id,entityName:user.name,hierarchyRole:role,hierarchyLabel:roleName,depth:nodes.get(parentKey).depth+1,customerIds:[]});
    return key;
  };
  for(const customer of customers.filter(isSalesCustomer).sort((a,b)=>clean(a.globalCustomerId).localeCompare(clean(b.globalCustomerId)))){
    const id=clean(customer.globalCustomerId);if(!id)continue;
    const owner=clean(customer.salespersonId);if(!owner)throw new Error(`${customer.localName||id} has no assigned salesperson. Assign one before allocating this target.`);
    const parentKey=ensureUser(owner),nodeKey=`CUSTOMER:${id}`;
    nodes.set(nodeKey,{nodeKey,parentKey,level:'CUSTOMER',entityId:id,entityName:customer.localName||id,hierarchyRole:'CUSTOMER',hierarchyLabel:'Customer',depth:nodes.get(parentKey).depth+1,customerIds:[id]});
    let current=parentKey;while(current){nodes.get(current).customerIds.push(id);current=nodes.get(current).parentKey;}
  }
  const result=[...nodes.values()];
  for(const node of result){node.historySales=targetRound(node.customerIds.reduce((sum,id)=>sum+Number(history[id]||0),0));node.children=result.filter(child=>child.parentKey===node.nodeKey).map(child=>child.nodeKey);}
  for(const parent of result){
    const children=parent.children.map(key=>nodes.get(key)),average=children.length?children.reduce((sum,node)=>sum+node.historySales,0)/children.length:0;
    for(const child of children){
      child.suggestedCapacity=targetRound(average>0?Math.max(child.historySales,average*.25):1);
      child.capacityWeight=weights[child.nodeKey]!==undefined?number(weights[child.nodeKey],'capacity weight'):allocationMode==='EQUAL'?1:child.suggestedCapacity;
      child.capacityReason=weights[child.nodeKey]!==undefined?'Super Admin capacity override':child.historySales>0?'Posted sales history':average>0?'New customer / branch floor (25% of sibling average)':'No sales history; equal starting share';
    }
  }
  nodes.get('COMPANY').capacityWeight=1;
  if(!result.some(node=>node.level==='CUSTOMER'))throw new Error('Select at least one active debtor customer with a salesperson');
  return result;
}
export function normalizeCompanyTarget(body,products,{baselineSales=0}={}){
  const targetType=clean(body.targetType||'AMOUNT').toUpperCase(),startsOn=clean(body.startsOn),endsOn=clean(body.endsOn);
  if(!['AMOUNT','PRODUCT','PERCENTAGE'].includes(targetType))throw new Error('Choose Amount, Product or Percentage growth');
  planMonths(startsOn,endsOn);
  const targetPeriod=clean(body.targetPeriod||'SCHEME').toUpperCase();
  if(!['YEARLY','MONTHLY','SCHEME'].includes(targetPeriod))throw new Error('Choose a yearly, monthly or custom target period');
  const year=Number(startsOn.slice(0,4)),month=Number(startsOn.slice(5,7));
  const periodEnd=targetPeriod==='YEARLY'?`${year+(month>=4?1:0)}-03-31`:targetPeriod==='MONTHLY'?new Date(Date.UTC(year,month,0)).toISOString().slice(0,10):endsOn;
  if(endsOn!==periodEnd)throw new Error(`${targetPeriod==='YEARLY'?'Yearly':'Monthly'} targets starting on ${startsOn} must end on ${periodEnd}`);
  const targetName=clean(body.targetName).slice(0,120);if(!targetName)throw new Error('Enter a target or scheme name');
  const allocationMode=clean(body.allocationMode||'HISTORY');if(!['HISTORY','EQUAL','CAPACITY'].includes(allocationMode))throw new Error('Choose a capacity allocation method');
  const productTargets=targetType==='PRODUCT'?normalizeTargetProducts(body.productTargets,products):[];
  if(targetType==='PRODUCT'&&!productTargets.length)throw new Error('Add at least one product target');
  const growthPct=targetType==='PERCENTAGE'?number(body.growthPct,'sales growth percentage'):0;
  if(targetType==='PERCENTAGE'&&!(baselineSales>0))throw new Error('The baseline period has no posted sales. Choose a different baseline or an amount target.');
  const sales=targetType==='PRODUCT'?targetRound(productTargets.reduce((sum,row)=>sum+row.targetAmount,0)):targetType==='PERCENTAGE'?targetRound(baselineSales*(1+growthPct/100)):targetRound(number(body.amount,'company target amount'));
  if(!(sales>0))throw new Error('The company target must be greater than zero');
  return {targetName,targetType,targetPeriod,startsOn,endsOn,allocationMode,growthPct,baselineSales:targetRound(baselineSales),baselineFrom:clean(body.baselineFrom),baselineTo:clean(body.baselineTo),annual:{sales},productTargets,capacityWeights:body.capacityWeights||{}};
}
function finishNode(node){
  node.annual={sales:targetRound(node.monthly.reduce((sum,row)=>sum+row.sales,0))};
  const map=new Map();for(const month of node.monthly)for(const row of month.productTargets||[]){const prior=map.get(row.productId)||{...row,primaryQty:0,targetAmount:0,secondaryQty:0};prior.primaryQty=targetRound(prior.primaryQty+row.primaryQty);prior.secondaryQty=targetRound(prior.secondaryQty+Number(row.secondaryQty??row.primaryQty/Number(row.secondarySize||1)));prior.targetAmount=targetRound(prior.targetAmount+row.targetAmount);map.set(row.productId,prior);}
  node.productTargets=[...map.values()];return node;
}
export function allocateCompanyTarget(config,hierarchy){
  const months=planMonths(config.startsOn,config.endsOn),monthlySales=weightedTargetSplit(config.annual.sales,months.map(()=>1));
  const productSplits=(config.productTargets||[]).map(row=>weightedTargetSplit(row.primaryQty,months.map(()=>1)));
  const productAmounts=(config.productTargets||[]).map(row=>weightedTargetSplit(row.targetAmount??targetRound(row.primaryQty*row.basicPrice),months.map(()=>1)));
  const rootMonths=months.map((month,index)=>{
    const productTargets=(config.productTargets||[]).map((row,i)=>({...row,primaryQty:hasSecondaryPacking(row)?row.primaryQty/months.length:productSplits[i][index],secondaryQty:hasSecondaryPacking(row)?row.primaryQty/months.length/row.secondarySize:targetRound(productSplits[i][index]/row.secondarySize),targetAmount:productAmounts[i][index]}));
    return {month,sales:productTargets.length?targetRound(productTargets.reduce((sum,row)=>sum+row.targetAmount,0)):monthlySales[index],productTargets};
  });
  const nodes=hierarchy.map(node=>({...node,monthly:[]})),map=new Map(nodes.map(node=>[node.nodeKey,node]));
  const visit=(key,monthly)=>{
    const node=map.get(key);node.monthly=monthly;
    if(node.children.length){
      const children=node.children.map(key=>map.get(key)),weights=children.map(child=>child.capacityWeight),weightTotal=weights.reduce((sum,weight)=>sum+Number(weight),0);
      const childMonths=children.map(()=>[]);
      const valuesMatrix=weightedTargetMatrix(monthly.map(row=>row.sales),weights);
      const quantityMatrices=(monthly[0]?.productTargets||[]).map((row,i)=>hasSecondaryPacking(row)?null:weightedTargetMatrix(monthly.map(month=>month.productTargets[i].primaryQty),weights));
      const amountMatrices=(monthly[0]?.productTargets||[]).map((_,i)=>weightedTargetMatrix(monthly.map(row=>row.productTargets[i].targetAmount),weights));
      for(let monthIndex=0;monthIndex<monthly.length;monthIndex++){
        const month=monthly[monthIndex],values=valuesMatrix[monthIndex],quantities=quantityMatrices.map(matrix=>matrix?.[monthIndex]),amounts=amountMatrices.map(matrix=>matrix[monthIndex]);
        children.forEach((child,index)=>{
          const productTargets=(month.productTargets||[]).map((row,i)=>{const packed=hasSecondaryPacking(row),primaryQty=packed?row.primaryQty*(Number(weights[index])/weightTotal):quantities[i][index];return {...row,primaryQty,secondaryQty:packed?primaryQty/row.secondarySize:targetRound(primaryQty/row.secondarySize),targetAmount:amounts[i][index]};});
          childMonths[index].push({month:month.month,sales:productTargets.length?targetRound(productTargets.reduce((sum,row)=>sum+row.targetAmount,0)):values[index],productTargets});
        });
      }
      children.forEach((child,index)=>visit(child.nodeKey,childMonths[index]));
      node.monthly=aggregateBranchMonths(children,months);
    }else if(node.level==='CUSTOMER'){
      node.monthly=node.monthly.map(month=>{
        const productTargets=(month.productTargets||[]).map(roundCustomerProduct);
        return {...month,productTargets,sales:productTargets.length?targetRound(productTargets.reduce((sum,row)=>sum+row.targetAmount,0)):month.sales};
      });
    }
    finishNode(node);
  };
  visit('COMPANY',rootMonths);return nodes;
}
function aggregateBranchMonths(children,months){
  return months.map(month=>{
    const rows=children.flatMap(child=>child.monthly.filter(row=>row.month===month)),map=new Map();
    for(const row of rows)for(const product of row.productTargets||[]){const prior=map.get(product.productId)||{...product,primaryQty:0,targetAmount:0,secondaryQty:0};prior.primaryQty=targetRound(prior.primaryQty+product.primaryQty);prior.targetAmount=targetRound(prior.targetAmount+product.targetAmount);prior.secondaryQty=targetRound(prior.secondaryQty+Number(product.secondaryQty??product.primaryQty/Number(product.secondarySize||1)));map.set(product.productId,prior);}
    return {month,sales:targetRound(rows.reduce((sum,row)=>sum+row.sales,0)),productTargets:[...map.values()]};
  });
}
export function reviseTargetBranch(config,savedNodes,nodeKey,change,products){
  const nodes=structuredClone(savedNodes),map=new Map(nodes.map(node=>[node.nodeKey,node])),selected=map.get(nodeKey);
  if(!selected)throw new Error('Select a target branch or customer');
  const descendantKeys=new Set([nodeKey]);let previous=-1;while(previous!==descendantKeys.size){previous=descendantKeys.size;for(const node of nodes)if(descendantKeys.has(node.parentKey))descendantKeys.add(node.nodeKey);}
  const scoped=nodes.filter(node=>descendantKeys.has(node.nodeKey)).map(node=>({...node,nodeKey:node.nodeKey===nodeKey?'COMPANY':node.nodeKey,parentKey:node.nodeKey===nodeKey?'':node.parentKey===nodeKey?'COMPANY':node.parentKey,children:node.children.map(key=>key===nodeKey?'COMPANY':key)}));
  const baseline=Number(change.baselineSales||0),growth=change.growthPct!==undefined?number(change.growthPct,'growth percentage'):null;
  const annual=config.targetType==='PRODUCT'?selected.annual:{sales:growth!==null?(baseline>0?targetRound(baseline*(1+growth/100)):(()=>{throw new Error('This branch has no baseline sales; enter an amount instead');})()):number(change.amount,'branch target amount')};
  const productTargets=config.targetType==='PRODUCT'?normalizeTargetProducts(change.productTargets,products):[];
  if(config.targetType==='PRODUCT'&&!productTargets.length)throw new Error('Add product quantities for this branch');
  const revised=allocateCompanyTarget({...config,annual,productTargets},scoped);
  for(const row of revised){const key=row.nodeKey==='COMPANY'?nodeKey:row.nodeKey,existing=map.get(key);existing.monthly=row.monthly;existing.annual=row.annual;existing.productTargets=row.productTargets;existing.allocationEdited=true;}
  let parent=selected.parentKey;
  while(parent){const node=map.get(parent),children=node.children.map(key=>map.get(key));node.monthly=aggregateBranchMonths(children,planMonths(config.startsOn,config.endsOn));finishNode(node);parent=node.parentKey;}
  return nodes;
}
// A customer edit repeats the new monthly target through the end of the
// selected financial year, but never changes another customer's allocation.
export function reviseTargetMonth(config,savedNodes,nodeKey,change,products){
  const month=String(change.month||'');
  if(!planMonths(config.startsOn,config.endsOn).includes(month))throw new Error('Choose a month already included in this target');
  const nodes=structuredClone(savedNodes),map=new Map(nodes.map(node=>[node.nodeKey,node])),selected=map.get(nodeKey);
  if(!selected?.monthly.some(row=>row.month===month))throw new Error('Target month not found');
  if(selected.level==='CUSTOMER'){
    if(config.targetType==='PRODUCT'&&!Array.isArray(change.productTargets))throw new Error('Provide the customer product target list, including an empty list to clear it');
    const year=Number(month.slice(0,4)),fyEnd=`${year+(Number(month.slice(5))>=4?1:0)}-03`;
    const productTargets=config.targetType==='PRODUCT'?normalizeTargetProducts(change.productTargets,products).map(roundCustomerProduct):[];
    const sales=config.targetType==='PRODUCT'?targetRound(productTargets.reduce((sum,row)=>sum+row.targetAmount,0)):targetRound(number(change.amount,'customer target amount'));
    const affected=selected.monthly.filter(row=>row.month>=month&&row.month<=fyEnd).map(row=>row.month);
    const keys=new Set(affected);
    selected.monthly=selected.monthly.map(row=>keys.has(row.month)?{...row,sales,productTargets:structuredClone(productTargets),isEdited:true}:row);
    selected.allocationEdited=true;finishNode(selected);
    let parent=selected.parentKey;
    while(parent){
      const node=map.get(parent),replacements=new Map(aggregateBranchMonths(node.children.map(key=>map.get(key)),affected).map(row=>[row.month,row]));
      node.monthly=node.monthly.map(row=>replacements.has(row.month)?{...row,...replacements.get(row.month)}:row);
      finishNode(node);parent=node.parentKey;
    }
    return nodes;
  }
  const startsOn=config.startsOn.slice(0,7)===month?config.startsOn:`${month}-01`;
  const monthEnd=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5)),0)).toISOString().slice(0,10);
  const endsOn=config.endsOn<monthEnd?config.endsOn:monthEnd;
  const isolated=nodes.map(node=>({...node,monthly:node.monthly.filter(row=>row.month===month)}));
  const clearProducts=config.targetType==='PRODUCT'&&Array.isArray(change.productTargets)&&change.productTargets.length===0;
  const revised=reviseTargetBranch({...config,startsOn,endsOn,...(clearProducts?{targetType:'AMOUNT'}:{})},isolated,nodeKey,clearProducts?{...change,amount:0}:change,products),byKey=new Map(revised.map(node=>[node.nodeKey,node]));
  const affected=new Set([nodeKey]);let last=-1;
  while(last!==affected.size){last=affected.size;for(const node of nodes)if(affected.has(node.parentKey))affected.add(node.nodeKey);}
  let parent=selected.parentKey;while(parent){affected.add(parent);parent=map.get(parent).parentKey;}
  for(const node of nodes){
    if(!affected.has(node.nodeKey))continue;
    const replacement=byKey.get(node.nodeKey)?.monthly[0];
    if(replacement){node.monthly=node.monthly.map(row=>row.month===month?{...row,...replacement}:row);node.allocationEdited=Boolean(byKey.get(node.nodeKey)?.allocationEdited||node.allocationEdited);finishNode(node);}
  }
  return nodes;
}
export function targetFilterBounds(config,{period='SCHEME',periodKey='',financialYear}={}){
  let from=config.startsOn,to=config.endsOn;
  const year=Number(String(financialYear||'').slice(0,4));
  if(period==='MONTHLY'){
    if(!/^\d{4}-\d{2}$/.test(periodKey)||Number(periodKey.slice(5))<1||Number(periodKey.slice(5))>12)throw new Error('Choose a month');
    from=`${periodKey}-01`;to=new Date(Date.UTC(Number(periodKey.slice(0,4)),Number(periodKey.slice(5)),0)).toISOString().slice(0,10);
  }else if(['QUARTERLY','HALF_YEARLY','YEARLY'].includes(period)){
    if(!Number.isInteger(year)||year<2000||year>2099)throw new Error('Choose a financial year');
    const size=period==='QUARTERLY'?3:period==='HALF_YEARLY'?6:12,index=period==='YEARLY'?0:Number(periodKey)-1;
    if(!Number.isInteger(index)||index<0||index>=12/size)throw new Error('Choose a valid target period');
    from=new Date(Date.UTC(year,3+index*size,1)).toISOString().slice(0,10);to=new Date(Date.UTC(year,3+(index+1)*size,0)).toISOString().slice(0,10);
  }else if(period!=='SCHEME')throw new Error('Choose a target period');
  return {from:from>config.startsOn?from:config.startsOn,to:to<config.endsOn?to:config.endsOn};
}
export function targetPeriodSummary(node,config,bounds,actualRows=[],productRows=[]){
  const months=bounds.to<bounds.from?[]:node.monthly.filter(row=>row.month>=bounds.from.slice(0,7)&&row.month<=bounds.to.slice(0,7)),ids=new Set(node.customerIds);
  const rows=actualRows.filter(row=>ids.has(row.customerGlobalId)&&row.date>=bounds.from&&row.date<=bounds.to);
  const sales=targetRound(rows.reduce((sum,row)=>sum+Number(row.sales||0),0)),target=targetRound(months.reduce((sum,row)=>sum+row.sales,0));
  const products=finishNode({...node,monthly:months}).productTargets.map(product=>{
    const matching=productRows.filter(row=>ids.has(row.customerGlobalId)&&row.productId===product.productId&&row.date>=bounds.from&&row.date<=bounds.to),achievedQty=targetRound(matching.reduce((sum,row)=>sum+Number(row.qty||0),0));
    return {...product,achievedQty,pendingQty:targetRound(Math.max(0,product.primaryQty-achievedQty)),achievementPct:product.primaryQty>0?targetRound(achievedQty/product.primaryQty*100):0};
  });
  return {target,achieved:sales,balance:targetRound(Math.max(0,target-sales)),overAchievement:targetRound(Math.max(0,sales-target)),achievementPct:target>0?targetRound(sales/target*100):0,products,startsOn:config.startsOn,endsOn:config.endsOn,...bounds};
}
export function rollupTargetLeaves(hierarchy,leafPlans){
  const nodes=hierarchy.map(node=>({...node,monthly:[]})),map=new Map(nodes.map(node=>[node.nodeKey,node]));
  const leaves=new Map(leafPlans.map(node=>[node.nodeKey,node]));
  const months=[...new Set(leafPlans.flatMap(node=>(node.monthly||[]).map(row=>row.month)))].sort();
  for(const node of [...nodes].sort((a,b)=>b.depth-a.depth)){
    node.monthly=node.children.length?aggregateBranchMonths(node.children.map(key=>map.get(key)),months):structuredClone(leaves.get(node.nodeKey)?.monthly||[]);
    finishNode(node);
  }
  return nodes;
}

// Display newly assigned customers immediately without publishing zero targets.
// On save, only the chosen customer is attached to the published revision.
export function attachPendingTargetCustomers(savedNodes,customers,currentMonth,onlyNodeKey=""){
  const nodes=structuredClone(savedNodes),map=new Map(nodes.map(n=>[n.nodeKey,n]));
  const months=(map.get('COMPANY')?.monthly||[]).filter(m=>m.month>=currentMonth).map(m=>m.month);
  if(!months.length)return nodes;
  for(const c of customers){
    const id=String(c.globalCustomerId||''),key=`CUSTOMER:${id}`,parent=map.get(`USER:${c.salespersonId}`);
    if(!id||map.has(key)||!parent||parent.hierarchyRole!=='SALES_PERSON'||(onlyNodeKey&&key!==onlyNodeKey))continue;
    const node={nodeKey:key,parentKey:parent.nodeKey,level:'CUSTOMER',entityId:id,entityName:c.localName||id,hierarchyRole:'CUSTOMER',hierarchyLabel:'Customer',depth:parent.depth+1,customerIds:[id],children:[],historySales:0,capacityWeight:1,annual:{sales:0},productTargets:[],monthly:months.map(month=>({month,sales:0,productTargets:[]})),pendingAssignment:true};
    nodes.push(node);map.set(key,node);parent.children=[...new Set([...(parent.children||[]),key])];
    let cursor=parent;while(cursor){cursor.customerIds=[...new Set([...(cursor.customerIds||[]),id])];cursor=map.get(cursor.parentKey);}
  }
  return nodes;
}
