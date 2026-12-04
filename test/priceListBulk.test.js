import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import {buildPriceListPlan,readPriceListUpload,createPriceListWorkbook,productPricingRevision,pricingDigest,publicPriceListPlan,MAX_PRICE_LIST_ROWS} from '../src/services/priceListBulkService.js';
import {commonProductPrice} from '../src/services/commonPricingDiscounts.js';

const context={configured:true,version:1,highestGradeCode:'HIGH',gradeDiscount:{code:'HIGH',percent:15},reserves:{cashPct:3,monthlyTargetPct:3,yearlyTargetPct:2,otherPct:0,quantitySlabs:[{min:0,max:null,discountPct:3}]}};
const products=[{_id:'P1',tenantKey:'T',sku:'0001',name:'One',landedCost:100,salePrice:115,gstRate:18,status:'ACTIVE',pricingScheme:'STANDARD',updatedAt:new Date('2026-11-29T10:00:00Z')},{_id:'P2',tenantKey:'T',sku:'0002',name:'Two',landedCost:0,salePrice:4.14,gstRate:18,status:'ACTIVE',pricingScheme:'SCHEME'}];
const file=rows=>{const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(rows),'Price List');return XLSX.write(book,{type:'buffer',bookType:'xlsx'});};

test('Excel export round-trips IDs and SKUs, reference sheets and canonical prices into a preview',()=>{
  const book=createPriceListWorkbook(products,context,{financialYear:'2026-27'});
  assert.deepEqual(book.SheetNames,['Price List','Common Discounts','Quantity Slabs','Instructions']);
  const rows=readPriceListUpload(XLSX.write(book,{type:'buffer',bookType:'xlsx'}));
  assert.equal(rows[0].sku,'0001');assert.equal(rows[1].sku,'0002');
  const plan=buildPriceListPlan(rows,products,context);
  assert.equal(plan.invalid,0);assert.equal(plan.ready,2);
  for(const row of plan.entries){
    const expected=commonProductPrice(products.find(product=>product._id===row.id),context).commonPrice;
    assert.equal(row.basic,expected.salePrice);assert.equal(row.mrp,expected.mrp);
  }
  const second=plan.entries[1];assert.equal(second.estimated,true);assert.equal(second.landedPrice,4.14/1.03);
  assert.equal(second.type,'SCHEME');
  const saved=products.map(product=>({...product,...plan.entries.find(row=>row.id===product._id).update}));
  const fresh=createPriceListWorkbook(saved,context);
  const repeat=buildPriceListPlan(readPriceListUpload(XLSX.write(fresh,{type:'buffer',bookType:'xlsx'})),saved,context);
  assert.equal(repeat.unchanged,2);assert.equal(repeat.ready,0);
  assert.equal(publicPriceListPlan(plan).entries[0].update,undefined);
});

test('CSV keeps leading-zero SKUs; Basic and reverse MRP use the common calculation',()=>{
  const rows=readPriceListUpload(Buffer.from('SKU,Basic Sale Price,MRP,Calculation Direction,Product Type\n0002,4.14,,,NON_SCHEME\n0001,,200,MRP_TO_BASIC,SCHEME'));
  const plan=buildPriceListPlan(rows,products,context);
  assert.equal(plan.invalid,0);assert.equal(plan.entries[0].mrp,6.26);
  assert.equal(plan.entries[0].update.pricingScheme,'STANDARD');
  const reverse=plan.entries[1];assert.equal(reverse.mrp,200);
  const exact=200/1.18/1.15/1.02/1.03/1.03/1.03;
  assert.equal(reverse.basic,Math.round(exact*100)/100);
});

test('scheme-only uploads can classify an unpriced product without changing financial fields',()=>{
  const product={...products[0],salePrice:0,landedCost:0};
  const plan=buildPriceListPlan([{row:2,id:'P1',type:'SCHEME',mode:'CLASSIFICATION_ONLY'}],[product],context);
  assert.equal(plan.ready,1);assert.deepEqual(plan.entries[0].update,{pricingScheme:'SCHEME'});
  const same=buildPriceListPlan([{row:2,id:'P1',type:'NON_SCHEME',mode:'CLASSIFICATION_ONLY'}],[product],context);
  assert.equal(same.unchanged,1);
});

test('duplicates, ID/SKU mismatches, unknown products and below-margin prices never produce writes',()=>{
  const rows=[{row:2,id:'P1',basic:115},{row:3,sku:'0001',basic:116},{row:4,id:'P2',sku:'0001',basic:4.14},{row:5,id:'OTHER_TENANT',basic:100},{row:6,sku:'0002',basic:'not a price'}];
  const plan=buildPriceListPlan(rows,products,context);
  assert.equal(plan.invalid,5);assert.equal(plan.ready,0);
  assert.match(plan.entries[0].error,/Duplicate/);assert.match(plan.entries[2].error,/different products/);
  assert.match(plan.entries[3].error,/not found/);
  const low=buildPriceListPlan([{row:2,id:'P1',basic:102.99}],products,context);
  assert.match(low.entries[0].error,/at least 103/);assert.equal(low.entries[0].update,undefined);
});

test('a changed product, grade, GST or shared discount invalidates downloaded revisions and reviewed plans',()=>{
  const revision=productPricingRevision(products[0],context),row={row:2,id:'P1',basic:120,revision};
  assert.equal(buildPriceListPlan([row],products,context).ready,1);
  for(const change of [{landedCost:101},{gstRate:5},{salePrice:116},{pricingScheme:'SCHEME'},{updatedAt:new Date('2026-11-29T11:00:00Z')}]){
    const newer=[{...products[0],...change},products[1]];
    assert.match(buildPriceListPlan([row],newer,context).entries[0].error,/changed since download/);
  }
  const modified={...context,reserves:{...context.reserves,cashPct:4}};
  assert.match(buildPriceListPlan([row],products,modified).entries[0].error,/changed since download/);
  const grade={...context,gradeDiscount:{code:'HIGH',percent:20}};
  assert.match(buildPriceListPlan([row],products,grade).entries[0].error,/changed since download/);
  const original=buildPriceListPlan([{...row,revision:''}],products,context);
  assert.notEqual(pricingDigest(original),pricingDigest(buildPriceListPlan([{...row,basic:121,revision:''}],products,context)));
  assert.notEqual(pricingDigest(original),pricingDigest(buildPriceListPlan([{...row,revision:''}],products,modified)));
});

test('formulas, oversized ranges and duplicate editable headers are rejected with useful errors',()=>{
  const buffer=file([['SKU','Basic Sale Price'],['0001',115]]),book=XLSX.read(buffer,{type:'buffer'});
  book.Sheets['Price List'].B2={t:'n',v:115,f:'100+15'};
  const rows=readPriceListUpload(XLSX.write(book,{type:'buffer',bookType:'xlsx'}));
  assert.match(buildPriceListPlan(rows,products,context).entries[0].error,/Replace formulas/);
  assert.throws(()=>readPriceListUpload(file([['SKU','Basic','Basic Sale Price'],['0001',115,120]])),/Duplicate basic/);
  book.Sheets['Price List']['!ref']=`A1:B${MAX_PRICE_LIST_ROWS+2}`;
  assert.throws(()=>readPriceListUpload(XLSX.write(book,{type:'buffer',bookType:'xlsx'})),/at most 2000/);
  assert.throws(()=>readPriceListUpload(file([['Product Name','Basic'],['One',115]])),/Product ID or SKU/);
});
