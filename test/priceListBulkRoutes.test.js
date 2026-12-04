import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import router from '../src/routes/priceListBulk.js';
import {Product,CustomerGrade,PriceDiscountRule,CompanyProfile,Hsn} from '../src/models/index.js';
import {productPricingRevision} from '../src/services/priceListBulkService.js';
import {commonPricingContext} from '../src/services/commonPricingDiscounts.js';
import XLSX from 'xlsx';

const query=value=>({select(){return this;},sort(){return this;},lean:async()=>value});
async function fixture(t){
  const products=[{_id:'P1',tenantKey:'T',status:'ACTIVE',sku:'001',name:'One',landedCost:100,salePrice:115,gstRate:18,pricingScheme:'STANDARD',updatedAt:new Date('2026-11-29T10:00:00Z')}];
  const company={commonPricingDiscounts:{version:1,reserves:{cashPct:3,quantitySlabs:[],monthlyTargetPct:0,yearlyTargetPct:0,otherPct:0}}},grades=[{code:'HIGH',discountPct:15}];
  t.mock.method(Product,'find',filter=>{assert.equal(filter.tenantKey,'T');return query(filter._id?products.filter(product=>product._id===filter._id):products);});
  t.mock.method(CustomerGrade,'find',()=>query(grades));t.mock.method(PriceDiscountRule,'find',()=>query([]));t.mock.method(CompanyProfile,'findOne',()=>query(company));t.mock.method(Hsn,'find',()=>query([]));
  const writes=[];
  t.mock.method(Product,'updateOne',async(filter,update)=>{
    writes.push({filter,update});assert.equal(filter.tenantKey,'T');
    const product=products.find(product=>product._id===filter._id);
    if(!product||String(product.updatedAt)!==String(filter.updatedAt))return {matchedCount:0};
    Object.assign(product,update.$set,{updatedAt:new Date()});return {matchedCount:1};
  });
  const app=express();app.use(express.json());app.use((req,res,next)=>{req.auth={role:req.headers['x-role']||'SUPERADMIN',tenantKey:'T',sub:req.headers['x-actor']||'U'};next();});
  app.use('/pricing',router);app.get('/pricing/products',(req,res)=>res.json({ok:true}));
  const server=await new Promise(resolve=>{const listening=app.listen(0,'127.0.0.1',()=>resolve(listening));});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}/pricing`;
  const upload=async(path,csv,previewToken='',headers={})=>{
    const data=new FormData();data.append('file',new Blob([csv]),'prices.csv');data.append('financialYear','2026-27');if(previewToken)data.append('previewToken',previewToken);
    const res=await fetch(base+path,{method:'POST',body:data,headers});return {status:res.status,...await res.json()};
  };
  return {base,upload,products,company,grades,writes};
}

test('preview writes nothing; apply updates valid rows and reports rejected rows individually',async t=>{
  const f=await fixture(t),csv='SKU,Basic Sale Price,Product Type\n001,120,SCHEME\nmissing,100,NON_SCHEME';
  const preview=await f.upload('/bulk-preview',csv);
  assert.equal(preview.status,200);assert.equal(preview.data.ready,1);assert.equal(preview.data.invalid,1);assert.equal(f.writes.length,0);
  const applied=await f.upload('/bulk-apply',csv,preview.data.previewToken);
  assert.equal(applied.status,200);assert.equal(applied.data.applied,1);assert.equal(applied.data.failed,1);
  assert.equal(f.writes.length,1);assert.equal(f.products[0].salePrice,120);assert.equal(f.products[0].pricingScheme,'SCHEME');
  assert.equal(f.products[0].priceListSettings.gradeDiscountPct,15);
  assert.deepEqual(applied.data.entries.map(row=>row.status),['APPLIED','ERROR']);
  const replay=await f.upload('/bulk-apply',csv,preview.data.previewToken);
  assert.equal(replay.status,409);assert.equal(f.writes.length,1);
});

test('apply rejects missing preview, edited files, changed costs and changed shared discounts before writing',async t=>{
  const f=await fixture(t),csv='SKU,Basic Sale Price\n001,120';
  assert.equal((await f.upload('/bulk-apply',csv)).status,409);
  let preview=await f.upload('/bulk-preview',csv);
  assert.equal((await f.upload('/bulk-apply',csv.replace('120','121'),preview.data.previewToken)).status,409);
  f.products[0].landedCost=101;
  assert.equal((await f.upload('/bulk-apply',csv,preview.data.previewToken)).status,409);
  preview=await f.upload('/bulk-preview',csv);
  f.company.commonPricingDiscounts.reserves.cashPct=4;
  assert.equal((await f.upload('/bulk-apply',csv,preview.data.previewToken)).status,409);
  assert.equal(f.writes.length,0);
});

test('preview is bound to its user; staff cannot export or mutate and ordinary product routes still pass through',async t=>{
  const f=await fixture(t),csv='SKU,Basic Sale Price\n001,120';
  const preview=await f.upload('/bulk-preview',csv);
  assert.equal((await f.upload('/bulk-apply',csv,preview.data.previewToken,{'x-actor':'OTHER'})).status,409);
  assert.equal((await f.upload('/bulk-preview',csv,'',{'x-role':'STAFF'})).status,403);
  assert.equal((await fetch(f.base+'/export',{headers:{'x-role':'STAFF'}})).status,403);
  assert.equal((await fetch(f.base+'/products',{headers:{'x-role':'STAFF'}})).status,200);
  assert.equal(f.writes.length,0);
});

test('conditional writes report races instead of overwriting a changed product',async t=>{
  const f=await fixture(t),csv='SKU,Basic Sale Price\n001,120';
  const preview=await f.upload('/bulk-preview',csv);
  t.mock.method(Product,'updateOne',async()=>({matchedCount:0}));
  const applied=await f.upload('/bulk-apply',csv,preview.data.previewToken);
  assert.equal(applied.status,200);assert.equal(applied.data.applied,0);assert.equal(applied.data.failed,1);
  assert.equal(applied.data.entries[0].status,'CONFLICT');assert.equal(f.products[0].salePrice,115);
});

test('single product classification changes only the label and exported workbooks reflect saved types',async t=>{
  const f=await fixture(t),context=await commonPricingContext('T');
  const revision=productPricingRevision(f.products[0],context);
  const changed=await fetch(f.base+'/products/P1/classification',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({productType:'SCHEME',expectedRevision:revision})});
  assert.equal(changed.status,200);assert.equal(f.products[0].pricingScheme,'SCHEME');
  assert.deepEqual(f.writes[0].update.$set,{pricingScheme:'SCHEME'});assert.equal(f.products[0].salePrice,115);
  const stale=await fetch(f.base+'/products/P1/classification',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({productType:'NON_SCHEME',expectedRevision:revision})});
  assert.equal(stale.status,409);
  const response=await fetch(f.base+'/export?productType=SCHEME');assert.equal(response.status,200);
  const book=XLSX.read(Buffer.from(await response.arrayBuffer()),{type:'buffer'});
  const rows=XLSX.utils.sheet_to_json(book.Sheets['Price List']);
  assert.equal(rows.length,1);assert.equal(rows[0]['Product Type'],'SCHEME');assert.equal(rows[0]['Margin Band'],'GREEN');
  const empty=await fetch(f.base+'/export?productType=NON_SCHEME');
  const filtered=XLSX.read(Buffer.from(await empty.arrayBuffer()),{type:'buffer'});
  assert.equal(XLSX.utils.sheet_to_json(filtered.Sheets['Price List']).length,0);
});

test('classification still works after a Basic edit, while a competing label edit is rejected',async t=>{
  const f=await fixture(t);
  f.products[0].salePrice=120;f.products[0].updatedAt=new Date();
  const change=body=>fetch(f.base+'/products/P1/classification',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const saved=await change({productType:'SCHEME',expectedProductType:'NON_SCHEME'});
  assert.equal(saved.status,200);assert.equal(f.products[0].salePrice,120);
  const stale=await change({productType:'NON_SCHEME',expectedProductType:'NON_SCHEME'});
  assert.equal(stale.status,409);assert.equal(f.products[0].pricingScheme,'SCHEME');
  assert.equal(f.writes.length,1);
});

test('Excel downloads honor live multiword search, phrases and exclusions',async t=>{
  const f=await fixture(t);
  Object.assign(f.products[0],{name:'Gold Cake Base 8 inch',category:'Packaging',subCategory:'MDF',sku:'MDF-CB-08'});
  f.products.push({...f.products[0],_id:'P2',name:'Paper Cake Base 10 inch',subCategory:'Paper',sku:'PAPER-CB-10'});
  for(const [q,expected] of [['8 mdf cake',['MDF-CB-08']],['"cake base" -paper',['MDF-CB-08']],['cake',['MDF-CB-08','PAPER-CB-10']],['missing',[]]]){
    const response=await fetch(f.base+'/export?'+new URLSearchParams({q}));
    assert.equal(response.status,200);
    const book=XLSX.read(Buffer.from(await response.arrayBuffer()),{type:'buffer'});
    assert.deepEqual(XLSX.utils.sheet_to_json(book.Sheets['Price List']).map(row=>row.SKU),expected);
  }
  assert.equal(f.writes.length,0);
});
