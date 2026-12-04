import {createHash} from 'node:crypto';
import XLSX from 'xlsx';
import {calculateProtectedPrice,PROTECTED_PRICING_STYLE,PRICING_CALCULATION_METHOD} from './protectedPriceSetup.js';
import {commonProductPrice} from './commonPricingDiscounts.js';
import {priceListProductType,priceListMargin,priceListMarginTone} from './priceListPresentation.js';
import {normalizeHeader} from '../utils/bulkSpreadsheet.js';

export const MAX_PRICE_LIST_ROWS=2000;
export const PRICE_LIST_HEADERS=['Product ID','SKU','Product Name','Category','Subcategory','Product Type','Calculation Direction','Basic Sale Price','MRP','Product Landed Price','Landed Price Used','Landed Price Source','Margin %','Margin Band','GST %','Revision'];
const aliases={id:['product id','id','_id'],sku:['sku','product sku'],name:['product name'],type:['product type','scheme type','pricing scheme'],mode:['calculation direction','direction','mode'],basic:['basic sale price','basic price','basic','sale price'],mrp:['mrp'],revision:['revision']};
const text=value=>String(value??'').trim();
const stable=value=>value instanceof Date?value.toISOString():Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
export const pricingDigest=value=>createHash('sha256').update(JSON.stringify(stable(value??null))).digest('hex');
export function productPricingRevision(product,context){
  const keys=['_id','sku','name','status','updatedAt','salePrice','mrp','landedCost','gstRate','minimumProfitPct','priceListSettings','pricingScheme'];
  return pricingDigest({product:Object.fromEntries(keys.map(key=>[key,product[key]??null])),reserves:context.reserves,grade:context.gradeDiscount,version:context.version});
}
export function readPriceListUpload(buffer){
  const book=XLSX.read(buffer,{type:'buffer',raw:true,cellFormula:true});
  const sheet=book.Sheets[book.SheetNames.includes('Price List')?'Price List':book.SheetNames[0]];
  if(!sheet?.['!ref'])throw new Error('The file has no pricing rows.');
  const range=XLSX.utils.decode_range(sheet['!ref']);
  if(range.e.r>MAX_PRICE_LIST_ROWS||range.e.c>99)throw new Error(`Upload at most ${MAX_PRICE_LIST_ROWS} product rows and 100 columns per file.`);
  const headers=Array.from({length:range.e.c+1},(_,c)=>normalizeHeader(sheet[XLSX.utils.encode_cell({r:0,c})]?.v));
  const columns={};
  for(const [key,names] of Object.entries(aliases)){
    const matches=headers.flatMap((header,index)=>names.map(normalizeHeader).includes(header)?[index]:[]);
    if(matches.length>1)throw new Error(`Duplicate ${key} columns. Keep one column per field.`);
    if(matches.length)columns[key]=matches[0];
  }
  if(columns.id==null&&columns.sku==null)throw new Error('Include a Product ID or SKU column.');
  const rows=[];
  for(let r=1;r<=range.e.r;r++){
    const cells=Object.entries(columns).map(([key,c])=>[key,sheet[XLSX.utils.encode_cell({r,c})]]);
    if(!cells.some(([,cell])=>cell?.f||text(cell?.v)))continue;
    const values=Object.fromEntries(cells.map(([key,cell])=>[key,['id','sku','revision'].includes(key)&&cell?.t==='n'?XLSX.utils.format_cell(cell):cell?.v??'']));
    rows.push({...values,row:r+1,fileError:cells.some(([,cell])=>cell?.f)?'Replace formulas in editable columns with their calculated values before uploading.':''});
  }
  if(!rows.length)throw new Error('The file has no pricing rows.');
  return rows;
}
function parsePrice(value,label){
  const raw=text(value).replace(/,/g,'');
  if(!/^\d+(?:\.\d{1,2})?$/.test(raw)||!(Number(raw)>0))throw new Error(`${label} must be greater than zero with at most two decimal places.`);
  return Number(raw);
}
function parseType(value,current){
  const code=text(value).toUpperCase().replace(/[ -]+/g,'_');
  if(!code)return current;
  if(['SCHEME','YES'].includes(code))return 'SCHEME';
  if(['NON_SCHEME','STANDARD','NO'].includes(code))return 'NON_SCHEME';
  throw new Error('Product Type must be SCHEME or NON_SCHEME.');
}
export function pricingSnapshotFilter(product,tenantKey){
  return {_id:product._id,tenantKey,status:'ACTIVE',updatedAt:product.updatedAt??{$exists:false}};
}
export function buildPriceListPlan(rows,products,context){
  const byId=new Map(products.map(product=>[String(product._id),product])),bySku=new Map();
  for(const product of products){const sku=text(product.sku).toUpperCase();if(sku)bySku.set(sku,[...(bySku.get(sku)||[]),product]);}
  const resolved=rows.map(row=>{
    try{
      if(row.fileError)throw new Error(row.fileError);
      const id=text(row.id),sku=text(row.sku).toUpperCase();
      if(!id&&!sku)throw new Error('Product ID or SKU is required.');
      const matches=bySku.get(sku)||[];
      if(!id&&matches.length>1)throw new Error('SKU is ambiguous. Use Product ID.');
      const product=id?byId.get(id):matches[0];
      if(!product)throw new Error('Active product not found in this company.');
      if(sku&&text(product.sku).toUpperCase()!==sku)throw new Error('Product ID and SKU refer to different products.');
      return {row,product};
    }catch(error){return {row,error:error.message};}
  });
  const counts=new Map();for(const item of resolved)if(item.product)counts.set(String(item.product._id),(counts.get(String(item.product._id))||0)+1);
  const entries=resolved.map(({row,product,error})=>{
    const result={row:row.row,id:String(product?._id||row.id||''),sku:product?.sku||text(row.sku),name:product?.name||text(row.name),status:'ERROR',error:error||''};
    if(error)return result;
    try{
      if(counts.get(String(product._id))>1)throw new Error('Duplicate product in this file. Keep one row for each product.');
      const revision=productPricingRevision(product,context);
      if(text(row.revision)&&text(row.revision)!==revision)throw new Error('Product or pricing settings changed since download. Download a fresh file.');
      const before=commonProductPrice(product,context),type=parseType(row.type,priceListProductType(product));
      const requested=text(row.mode).toUpperCase();
      const mode=requested==='CLASSIFICATION_ONLY'?'CLASSIFICATION_ONLY':['MRP_TO_BASIC','MRP_TO_SALE'].includes(requested)?'MRP_TO_SALE':['BASIC_TO_MRP','SALE_TO_MRP'].includes(requested)?'SALE_TO_MRP':!requested?(text(row.basic)?'SALE_TO_MRP':text(row.mrp)?'MRP_TO_SALE':'CLASSIFICATION_ONLY'):null;
      if(!mode)throw new Error('Calculation Direction must be BASIC_TO_MRP, MRP_TO_BASIC or CLASSIFICATION_ONLY.');
      if(mode==='CLASSIFICATION_ONLY'&&!text(row.type))throw new Error('Enter a Basic, MRP or Product Type to update.');
      let price=null,settings;
      if(mode!=='CLASSIFICATION_ONLY'){
        price=calculateProtectedPrice({mode,salePrice:mode==='SALE_TO_MRP'?parsePrice(row.basic,'Basic Sale Price'):undefined,mrp:mode==='MRP_TO_SALE'?parsePrice(row.mrp,'MRP'):undefined,landedCost:Number(product.landedCost||0),gstRate:product.gstRate||0,reserves:context.reserves,gradePct:context.gradeDiscount?.percent||0,minimumProfitPct:product.minimumProfitPct||3});
        settings={...product.priceListSettings,enabled:true,name:product.priceListSettings?.name||`${product.name} pricing`,pricingStyle:PROTECTED_PRICING_STYLE,calculationMethod:PRICING_CALCULATION_METHOD,commonDiscounts:true,commonDiscountVersion:context.version,mode,salePrice:price.salePrice,minimumSalePrice:price.salePrice,mrp:price.mrp,discountReserves:price.regularReserves,gradeDiscountPct:price.gradeDiscountPct,targetGradeCode:context.highestGradeCode,minimumProfitPct:Math.max(3,Number(product.minimumProfitPct)||3),landedCostSnapshot:price.landedCost,landedCostSource:price.landedCostSource};
      }
      const update={...(type!==priceListProductType(product)?{pricingScheme:type==='SCHEME'?'SCHEME':'STANDARD'}:{}),...(price?{salePrice:price.salePrice,mrp:price.mrp,profitPercentage:price.profitPct,priceListSettings:settings}:{})};
      const prior=product.priceListSettings;
      const pricingChanged=price&&(Number(product.salePrice)!==price.salePrice||Number(product.mrp)!==price.mrp||prior?.mode!==mode||prior?.calculationMethod!==PRICING_CALCULATION_METHOD||prior?.commonDiscountVersion!==context.version||prior?.gradeDiscountPct!==price.gradeDiscountPct||prior?.landedCostSnapshot!==price.landedCost||prior?.landedCostSource!==price.landedCostSource||pricingDigest(prior?.discountReserves)!==pricingDigest(price.regularReserves));
      const changed=Boolean(update.pricingScheme||pricingChanged),shown=price||before.commonPrice;
      return {...result,status:changed?'READY':'UNCHANGED',revision,type,mode,beforeBasic:before.salePrice||0,beforeMrp:before.mrp||0,basic:shown?.salePrice??before.salePrice??0,mrp:shown?.mrp??before.mrp??0,landedPrice:shown?.landedCost??null,estimated:Boolean(shown?.landedCostEstimated),margin:priceListMargin(shown),filter:pricingSnapshotFilter(product,product.tenantKey),update};
    }catch(error){return {...result,error:error.message};}
  });
  return {entries,total:entries.length,ready:entries.filter(row=>row.status==='READY').length,unchanged:entries.filter(row=>row.status==='UNCHANGED').length,invalid:entries.filter(row=>row.status==='ERROR').length};
}
export function publicPriceListPlan(plan){return {...plan,entries:plan.entries.map(({update,filter,...row})=>row)};}
export function createPriceListWorkbook(products,context,{template=false,financialYear=''}={}){
  const records=template?[]:products.map(product=>{
    const effective=commonProductPrice(product,context),price=effective.commonPrice,margin=priceListMargin(price);
    return [String(product._id),product.sku||'',product.name||'',product.category||'',product.subCategory||'',priceListProductType(product),price?.mode==='MRP_TO_SALE'?'MRP_TO_BASIC':'BASIC_TO_MRP',price?.salePrice??product.salePrice??'',price?.mrp??'',Number(product.landedCost)||0,price?.landedCost??'',price?.landedCostSource||'',margin==null?'':Number(margin.toFixed(4)),priceListMarginTone(margin).toUpperCase(),Number(product.gstRate)||0,productPricingRevision(product,context)];
  });
  const book=XLSX.utils.book_new(),sheet=XLSX.utils.aoa_to_sheet([PRICE_LIST_HEADERS,...records]);
  sheet['!cols']=PRICE_LIST_HEADERS.map(header=>({wch:header==='Revision'?68:header==='Product Name'?36:Math.max(16,header.length+3)}));
  sheet['!autofilter']={ref:sheet['!ref']};
  for(let r=1;r<=records.length;r++)for(const c of [7,8,9,10,12,14]){const cell=sheet[XLSX.utils.encode_cell({r,c})];if(cell?.t==='n')cell.z=c===12?'0.0000':'0.00';}
  XLSX.utils.book_append_sheet(book,sheet,'Price List');
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['Setting','Percentage'],['Cash',context.reserves.cashPct],['Monthly',context.reserves.monthlyTargetPct],['Yearly',context.reserves.yearlyTargetPct],['Other',context.reserves.otherPct],['Highest grade',context.gradeDiscount?.percent||0]]),'Common Discounts');
  XLSX.utils.book_append_sheet(book,XLSX.utils.json_to_sheet(context.reserves.quantitySlabs||[],{header:['min','max','discountPct']}),'Quantity Slabs');
  const instructions=[['PRICE LIST BULK UPDATE'],['Financial year',financialYear],['Maximum rows per upload',MAX_PRICE_LIST_ROWS],['Identify products','Keep Product ID and SKU unchanged. SKU alone is accepted if unique.'],['Editable columns','Product Type, Calculation Direction, Basic Sale Price, MRP.'],['BASIC_TO_MRP','Enter Basic Sale Price; MRP is calculated.'],['MRP_TO_BASIC','Enter MRP; Basic Sale Price is calculated.'],['CLASSIFICATION_ONLY','Change Product Type without changing any prices.'],['Product Type','SCHEME or NON_SCHEME. Blank keeps the current type. This is a label; common discounts remain shared.'],['Landed price','The product landed price is authoritative; otherwise Basic / 1.03 is estimated.'],['Read-only columns','Landed prices, GST, margin, discounts, categories and Revision are reference only.'],['Discount changes','Edit Common discounts in the application, then download again.'],['Revision','Keep Revision for stale-file detection. Blank templates are checked against current data during preview.'],['Review first','Upload previews changes. Apply valid changes only after reviewing the results. Errors are skipped.'],['Margin colours','Green: 15% or above. Red: below 5%. Between 5% and 15% is neutral.'],['Calculations','Percentages add sequentially; reverse by division. Use values, not spreadsheet formulas, in editable columns.']];
  const notes=XLSX.utils.aoa_to_sheet(instructions);notes['!cols']=[{wch:25},{wch:110}];XLSX.utils.book_append_sheet(book,notes,'Instructions');
  return book;
}
