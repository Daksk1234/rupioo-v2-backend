export function priceListProductType(product={}) {
  const value=String(product.pricingScheme||'STANDARD').trim().toUpperCase().replace(/[ -]+/g,'_');
  return ['', 'STANDARD', 'NON_SCHEME', 'NONE'].includes(value)?'NON_SCHEME':'SCHEME';
}

// Margin uses the entered Basic, before any pricing loadings or GST.
export function priceListMargin(price) {
  const basic=Number(price?.salePrice),cost=Number(price?.landedCost);
  if(!Number.isFinite(basic)||!Number.isFinite(cost)||basic<=0||cost<=0)return null;
  return (basic-cost)/cost*100;
}

export function priceListMarginTone(margin) {
  if(margin==null||!Number.isFinite(Number(margin)))return 'unknown';
  return margin>=15-1e-9?'green':margin<5-1e-9?'red':'neutral';
}
