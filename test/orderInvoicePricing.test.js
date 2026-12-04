import test from 'node:test';
import assert from 'node:assert/strict';
import {orderItemInvoicePrice} from '../src/services/orderInvoicePricing.js';

test('invoice drafts keep the saved initial grade and rate without another deduction',()=>{
  for(const discounts of [{discountPct:15},{gradeDiscountPct:15,discountPct:5},{gradeDiscountPct:99,discountPct:100}]){
    assert.deepEqual(orderItemInvoicePrice({qty:2,listRate:1500,rate:1275,taxable:2000,...discounts}),{basicRate:1275,gradeDiscountPct:discounts.gradeDiscountPct ?? discounts.discountPct});
  }
  assert.deepEqual(orderItemInvoicePrice({basicRate:123.456,rate:150}),{basicRate:123.456,gradeDiscountPct:0});
  assert.deepEqual(orderItemInvoicePrice({listRate:200}),{basicRate:200,gradeDiscountPct:0});
  assert.deepEqual(orderItemInvoicePrice(),{basicRate:0,gradeDiscountPct:0});
});
