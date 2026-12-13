import {targetMonths,targetRound} from './targetPlanning.js';

export function reportMonths(financialYear,period='YEARLY',periodKey=''){
  const months=targetMonths(financialYear).map(row=>row.month);
  if(period==='YEARLY')return months;
  if(period==='CUSTOM'){const requested=String(periodKey||'').split(',').filter(Boolean);if(!requested.length||requested.some(month=>!months.includes(month)))throw new Error('Choose valid months in this financial year');const keys=new Set(requested);return months.filter(month=>keys.has(month));}
  if(period==='MONTHLY'&&months.includes(periodKey))return [periodKey];
  const size=period==='QUARTERLY'?3:period==='HALF_YEARLY'?6:0,index=Number(periodKey)-1;
  if(size&&Number.isInteger(index)&&index>=0&&index<12/size)return months.slice(index*size,(index+1)*size);
  throw new Error('Choose a valid report period');
}
const number=value=>Number.isFinite(Number(value))?Number(value):0;
export function summarizeLegacyReport({lines=[],products=[],mode,monthCount,admin=false}){
  const catalog=new Map(products.map(product=>[String(product._id),product])),groups=new Map();
  for(const line of lines){
    const id=String(line.productId||'');if(!id)continue;
    const row=groups.get(id)||{productId:id,productName:line.productName||catalog.get(id)?.name||id,qty:0,amount:0,rateSum:0,rateCount:0};
    row.qty+=number(line.qty);row.amount+=number(line.amount);row.rateSum+=number(line.rateSum);row.rateCount+=number(line.rateCount);groups.set(id,row);
  }
  return [...groups.values()].map(row=>{
    const product=catalog.get(row.productId)||{},qty=targetRound(row.qty),avgSaleRate=mode==='SALES'&&row.rateCount?targetRound(row.rateSum/row.rateCount):qty?targetRound(row.amount/qty):0;
    // Match the legacy Auto Company Target arithmetic mean of invoice item rates.
    const amount=mode==='SALES'?targetRound(qty*avgSaleRate):targetRound(row.amount);
    const result={productId:row.productId,productName:product.name||row.productName,category:product.category||'',subCategory:product.subCategory||'',qty,avgQty:targetRound(qty/monthCount),avgSaleRate,amount};
    if(!admin)return result;
    const avgPurchaseRate=targetRound(Math.max(number(product.averagePurchasePrice)||number(product.lastPurchasePrice),number(product.landedCost))),purchaseAmount=targetRound(qty*avgPurchaseRate),profit=targetRound(amount-purchaseAmount),profitPercent=purchaseAmount>0?targetRound(profit/purchaseAmount*100):0;
    return {...result,avgPurchaseRate,purchaseAmount,profit,profitPercent,profitBand:profitPercent>=15?'HIGH':profitPercent>=10?'GOOD':profitPercent>=5?'LOW':'RISK',missingCost:!avgPurchaseRate};
  }).sort((a,b)=>a.productName.localeCompare(b.productName));
}
