// Reward formulas ported from dms-old/faceAppTwo/backend/controller/promotion.controller.js
// (PromotionApply): amount/percentage rewards repeat for each achieved target;
// product rewards prefer free goods, then percentage, then a fixed amount.
const round=n=>Math.round((Number(n)+Number.EPSILON)*100)/100;
const positive=(v,label)=>{const n=Number(v);if(!Number.isFinite(n)||n<=0)throw new Error(`${label} must be greater than zero`);return n};
const percentage=(v,label)=>{const n=positive(v,label);if(n>=100)throw new Error(`${label} must be below 100%`);return n};
const validDate=v=>/^\d{4}-\d{2}-\d{2}$/.test(v)&&!Number.isNaN(Date.parse(`${v}T00:00:00Z`))&&new Date(`${v}T00:00:00Z`).toISOString().slice(0,10)===v;
export function validateFinalizedPromotion(input={}){
  const activity={ActivityName:String(input.activity?.ActivityName||'').trim(),FromDate:String(input.activity?.FromDate||''),ToDate:String(input.activity?.ToDate||'')};
  if(!activity.ActivityName||!validDate(activity.FromDate)||!validDate(activity.ToDate)||activity.ToDate<activity.FromDate||Number(activity.ToDate.slice(0,4))-Number(activity.FromDate.slice(0,4))>10)throw new Error('Promotion activity name and valid start/end dates are required');
  const types=['percentageWise','amountWise','productWise'].filter(k=>Array.isArray(input[k])&&input[k].length);
  if(types.length!==1)throw new Error('Choose one finalized promotion type');
  const type=types[0],rows=input[type];
  if(rows.length>50||(type!=='productWise'&&rows.length!==1))throw new Error('Use one amount/percentage target or up to 50 product targets');
  return {activity,[type]:rows.map(row=>{
    if(type==='percentageWise')return {totalAmount:positive(row.totalAmount,'Sales target'),percentageDiscount:percentage(row.percentageDiscount,'Reward percentage'),status:'Active'};
    if(type==='amountWise')return {totalAmount:positive(row.totalAmount,'Sales target'),percentageAmount:positive(row.percentageAmount,'Reward amount'),status:'Active'};
    const productId=String(row.productId||'').trim(),targetQty=positive(row.targetQty,'Product target quantity');
    if(!productId)throw new Error('Select the target product');
    const rewardTypes=['freeProductQty','discountPercentage','discountAmount'].filter(k=>Number(row[k])>0);
    if(rewardTypes.length!==1)throw new Error('Choose one reward for each product target');
    if(rewardTypes[0]==='freeProductQty'){
      const freeProduct=String(row.freeProduct||'').trim();if(!freeProduct)throw new Error('Select the free product');
      return {productId,targetQty,freeProduct,freeProductQty:positive(row.freeProductQty,'Free product quantity')};
    }
    if(rewardTypes[0]==='discountPercentage')return {productId,targetQty,discountPercentage:percentage(row.discountPercentage,'Reward percentage')};
    return {productId,targetQty,discountAmount:positive(row.discountAmount,'Reward amount')};
  })};
}
export function finalizedPromotionRows(promotion={}){
  const type=['productWise','amountWise','percentageWise'].find(k=>promotion[k]?.length);
  return type?(promotion[type]||[]).filter(row=>!row.status||String(row.status).toUpperCase()==='ACTIVE').map((row,index)=>({row,type,rowKey:`${type}:${index}`})):[];
}
export function evaluateFinalizedPromotion(promotion,achievement={amount:0,quantities:{}},prior={}){
  return finalizedPromotionRows(promotion).map(({row,type,rowKey})=>{
    const threshold=Number(type==='productWise'?row.targetQty:row.totalAmount);
    const achieved=Number(type==='productWise'?achievement.quantities?.[row.productId]||0:achievement.amount||0);
    const cycles=threshold>0?Math.floor(achieved/threshold):0;
    const previous=prior[rowKey]||{creditedAmount:0,creditedQty:0,claimedCycles:0};
    let rewardType='AMOUNT',perCycle=0,productId='',discountPct=0;
    if(type==='productWise'){
      if(row.freeProductQty){rewardType='FREE_PRODUCT';perCycle=Number(row.freeProductQty);productId=row.freeProduct}
      else if(row.discountPercentage){rewardType='PERCENT';discountPct=Number(row.discountPercentage)}
      else perCycle=Number(row.discountAmount||0);
    }else perCycle=type==='amountWise'?Number(row.percentageAmount):threshold*Number(row.percentageDiscount)/100;
    const earnedAmount=rewardType==='AMOUNT'?round(cycles*perCycle):0;
    const earnedQty=rewardType==='FREE_PRODUCT'?cycles*perCycle:0;
    return {rowKey,type,targetProductId:row.productId||'',threshold,achieved,cycles,remaining:Math.max(0,threshold-achieved),rewardType,discountPct,productId,earnedAmount,earnedQty,
      availableAmount:round(Math.max(0,earnedAmount-Number(previous.creditedAmount||0))),availableQty:Math.max(0,earnedQty-Number(previous.creditedQty||0)),availableCycles:Math.max(0,cycles-Number(previous.claimedCycles||0)),previous};
  });
}
export function finalizedPromotionDiscount(rewards=[],amount=0){
  let remaining=Math.max(0,Number(amount)||0);const grants=[];
  for(const reward of rewards){
    const creditedAmount=reward.rewardType==='AMOUNT'?round(Math.min(remaining,reward.availableAmount)):reward.rewardType==='PERCENT'&&reward.availableCycles>0?round(remaining*reward.discountPct/100):0;
    const creditedQty=reward.rewardType==='FREE_PRODUCT'?reward.availableQty:0;
    const claimedCycles=reward.rewardType==='PERCENT'&&creditedAmount>0?reward.availableCycles:0;
    if(!(creditedAmount>0||creditedQty>0))continue;
    remaining=round(remaining-creditedAmount);
    grants.push({...reward,creditedAmount,creditedQty,claimedCycles,...(creditedQty?{fulfillmentStatus:'PENDING'}:{})});
  }
  return {discount:round(Number(amount)-remaining),grants};
}
