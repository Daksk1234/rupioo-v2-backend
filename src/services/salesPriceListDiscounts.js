import {roundMoney,allocateMoney} from './invoiceMath.js';
const pct=value=>Math.max(0,Math.min(99.99,Number(value)||0));
// Both boundaries are inclusive and compared in integer paise. Gaps remain gaps.
export function matchingInvoiceAmountSlab(slabs=[],basicTotal=0){
  const paise=value=>Math.round(Number(value)*100);
  const base=paise(basicTotal);
  return (Array.isArray(slabs)?slabs:[]).find(s=>s.min!==null&&s.min!==''&&Number.isFinite(Number(s.min))&&base>=paise(s.min)&&(s.max==null||s.max===''||base<=paise(s.max)));
}
export const priceListDiscountReserves=product=>product?.priceListSettings?.discountReserves||{};
// Invoice-level discounts always use the original basic total. Product-specific
// percentages are weighted by basic value, never by number of products.
export function salesPriceListDiscounts(rows=[],products=[],options={},achievements={}){
  const map=new Map(products.map(p=>[String(p._id),p]));
  const base=roundMoney(rows.reduce((s,r)=>s+Number(r.taxable||0),0));
  const quantities={};
  for(const r of rows){const id=String(r.productId);quantities[id]=(quantities[id]||0)+Number(r.qty||0);}
  const lines=rows.map(r=>{
    const id=String(r.productId),reserves=priceListDiscountReserves(map.get(id)),basic=roundMoney(r.taxable);
    const slab=matchingInvoiceAmountSlab(reserves.quantitySlabs,base);
    const target=achievements[id]||{},targetQty=Number(target.targetQty||0),postedQty=Number(target.achievedQty||0),targetAchieved=targetQty>0&&postedQty+1e-8>=targetQty,projectedQty=postedQty+quantities[id],eligible=targetAchieved||(targetQty>0&&projectedQty+1e-8>=targetQty);
    const cashPct=options.cd?pct(reserves.cashPct):0,quantityPct=options.quantityDiscount?pct(slab?.discountPct):0,monthlyPct=options.monthlyDiscount&&eligible?pct(reserves.monthlyTargetPct):0;
    const cash=roundMoney(basic*cashPct/100),quantity=roundMoney(basic*quantityPct/100),monthly=roundMoney(basic*monthlyPct/100);
    return {productId:id,basic,cashPct,quantityPct,quantitySlab:slab?{min:Number(slab.min),max:slab.max==null||slab.max===''?null:Number(slab.max)}:null,monthlyPct,configuredMonthlyPct:pct(reserves.monthlyTargetPct),targetQty,achievedQty:postedQty,projectedQty,targetAchieved,eligible,targetUnit:target.unit||"",cash,quantity,monthly,discount:roundMoney(cash+quantity+monthly)};
  });
  // Round invoice-level totals once, then distribute exact paise across lines.
  for(const kind of ['cash','quantity']){
    const weights=lines.map(l=>l.basic*l[`${kind}Pct`]/100),total=roundMoney(weights.reduce((s,v)=>s+v,0));
    const shares=allocateMoney(total,weights);lines.forEach((l,i)=>{l[kind]=shares[i];});
  }
  lines.forEach(l=>{l.discount=roundMoney(l.cash+l.quantity+l.monthly);});
  const sum=key=>roundMoney(lines.reduce((s,l)=>s+l[key],0));
  return {base,lines,cash:sum('cash'),quantity:sum('quantity'),monthly:sum('monthly'),total:sum('discount'),invalid:lines.some(l=>l.discount>l.basic)};
}

export function annualProductReward(months=[],rate=0){
  const percent=pct(rate),targetQty=months.reduce((s,m)=>s+Number(m.targetQty||0),0),achievedQty=months.reduce((s,m)=>s+Number(m.achievedQty||0),0),basic=roundMoney(months.reduce((s,m)=>s+Number(m.basic||0),0));
  const eligible=new Set(months.map(m=>m.month)).size===12&&months.length===12&&months.every(m=>Number(m.targetQty)>0&&Number(m.achievedQty)+1e-8>=Number(m.targetQty))&&achievedQty+1e-8>=targetQty;
  return {targetQty,achievedQty,basic,percent,eligible,rewardAmount:eligible?roundMoney(basic*percent/100):0,rewardQty:eligible?Math.floor(achievedQty*percent/100+1e-8):0};
}
