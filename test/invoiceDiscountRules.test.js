import test from 'node:test';
import assert from 'node:assert/strict';
import {commonInvoiceDiscountRules} from '../src/services/invoiceDiscountRules.js';
import {variableDiscountSummary} from '../src/services/variableDiscountService.js';
import {variableDiscountSummary as previewSummary} from '../../frontend/src/lib/variableDiscounts.js';
import {CompanyProfile,PriceDiscountRule,CustomerLink,Target} from '../src/models/index.js';
import {createDiscountPaymentRouter} from '../src/routes/discountPayments.js';
import {CompanyTargetPlan} from '../src/models/companyTargetPlan.js';

const company={commonPricingDiscounts:{reserves:{quantitySlabs:[{min:10,max:19,discountPct:5},{min:20,max:null,discountPct:10}],monthlyTargetPct:2,yearlyTargetPct:3}}};
const rules=commonInvoiceDiscountRules([],company);

test('common quantity slabs replace legacy quantity rules and retain independent schemes',()=>{
  const legacy=[{code:'OLD_QTY',basis:'QUANTITY'},{code:'OLD_YEAR',basis:'YEARLY_TARGET'},{code:'OLD_CUSTOMER_TARGET',basis:'TARGET',target:{source:'YEARLY'}},{code:'SCHEME',basis:'TARGET',target:{source:'SCHEME'}},{code:'PROMOTION',basis:'TARGET',target:{source:'DMS_FINAL'}},{code:'CASH',basis:'CASH'}];
  assert.deepEqual(commonInvoiceDiscountRules(legacy),legacy);
  const merged=commonInvoiceDiscountRules(legacy,company);
  assert.deepEqual(merged.map(rule=>rule.code),['SCHEME','PROMOTION','CASH','COMMON_QUANTITY','COMMON_MONTHLY_TARGET','COMMON_YEARLY_TARGET']);
  assert.equal(merged.filter(rule=>rule.basis==='QUANTITY').length,1);
  assert.equal(commonInvoiceDiscountRules(legacy,{commonPricingDiscounts:{reserves:{}}}).some(rule=>rule.basis==='QUANTITY'),false);
});

test('quantity uses a single matching slab and reverses the saved common price loading',()=>{
  for(const [quantity,discount] of [[9,0],[10,110],[19,110],[20,210],[100,210]]){
    const context={amount:2310,quantity};
    const server=variableDiscountSummary(rules,context);
    assert.equal(server.discount,discount);
    assert.deepEqual(previewSummary(rules,context),server);
    assert.equal(server.applied.length,quantity<10?0:1);
    assert.deepEqual(variableDiscountSummary(server.applied,context),server,'saved snapshots reproduce the invoice');
  }
});

test('customer monthly and yearly target percentages require the assigned target to be achieved',()=>{
  for(const achieved of [0,999,1000,1500]){
    const context={amount:1050.6,quantity:1,targetAchievements:{COMMON_MONTHLY_TARGET:{threshold:1000,achieved},COMMON_YEARLY_TARGET:{threshold:1000,achieved}}};
    const server=variableDiscountSummary(rules,context);
    assert.deepEqual(previewSummary(rules,context),server);
    assert.equal(server.discount,achieved>=1000?50.6:0);
  }
  assert.equal(variableDiscountSummary(rules,{amount:1000,quantity:1,targetAchievements:{COMMON_YEARLY_TARGET:{threshold:0,achieved:100000}}}).discount,0);
});

test('legacy slab percentages retain their existing subtraction method',()=>{
  const legacy={code:'LEGACY',basis:'QUANTITY',mode:'VARIABLE',slabs:[{min:1,max:null,discountPct:10}]};
  assert.equal(variableDiscountSummary([legacy],{amount:110,quantity:1}).discount,11);
});

test('eligibility API exposes the same common rules used when saving an invoice',async t=>{
  const query=value=>({select(){return this;},sort(){return this;},lean:async()=>value});
  t.mock.method(CompanyProfile,'findOne',filter=>{assert.equal(filter.tenantKey,'TENANT');return query(company);});
  t.mock.method(PriceDiscountRule,'find',()=>query([]));
  t.mock.method(CustomerLink,'findOne',()=>query({gradeCode:'A'}));
  t.mock.method(Target,'findOne',()=>query(null));
  t.mock.method(CompanyTargetPlan,'findOne',()=>query(null));
  const router=createDiscountPaymentRouter({calculateSalesInvoice:async()=>{}});
  const handler=router.stack.find(layer=>layer.route?.path==='/eligibility').route.stack[0].handle;
  const res={status(code){this.code=code;return this;},json(payload){this.payload=payload;return this;}};
  await handler({auth:{tenantKey:'TENANT',role:'SUPERADMIN'},query:{customerGlobalId:'CUSTOMER',financialYear:'2026-27',date:'2026-11-29'}},res);
  assert.deepEqual(res.payload.data.rules,rules);
  assert.deepEqual(res.payload.data.targetAchievements,{});
  assert.equal(res.payload.data.gradeCode,'A');
});
