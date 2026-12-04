import test from 'node:test';
import assert from 'node:assert/strict';
import {createDiscountPaymentRouter} from '../src/routes/discountPayments.js';
import {GenericRecord} from '../src/models/index.js';

test('invoice discount requests and verification are retired without creating records',async t=>{
  t.mock.method(GenericRecord,'create',()=>{throw new Error('Discount requests must not be created');});
  t.mock.method(GenericRecord,'findOneAndUpdate',()=>{throw new Error('Discount payments must not be verified');});
  const router=createDiscountPaymentRouter();
  for(const path of ['/','/:id/verify']){
    const handler=router.stack.find(layer=>layer.route?.path===path&&layer.route.methods.post).route.stack[0].handle;
    const res={status(code){this.code=code;return this;},json(value){this.value=value;return this;}};
    await handler({auth:{tenantKey:'T',role:'SUPERADMIN'},body:{channel:'CASH',draft:{cashDiscountCodes:['CASH']}},params:{id:'507f1f77bcf86cd799439011'}},res);
    assert.equal(res.code,410);assert.match(JSON.stringify(res.value),/Invoice discounts have been removed/);
  }
});
