import test from 'node:test';
import assert from 'node:assert/strict';
import {invoiceQueueFilter} from '../src/services/orderInvoiceVisibility.js';
// Evaluate the small subset of Mongo predicates used by the queue filters on
// fixtures. These tests exercise the same query object used by both reports/list.
function matches(doc,query){return Object.entries(query).every(([key,rule])=>{
 if(key==='$and')return rule.every(q=>matches(doc,q));
 if(key==='$or')return rule.some(q=>matches(doc,q));
 if(key==='$nor')return !rule.some(q=>matches(doc,q));
 const v=key.split('.').reduce((d,k)=>d?.[k],doc);
 if(rule&&typeof rule==='object')return Object.entries(rule).every(([op,arg])=>{
 if(op==='$in')return arg.includes(v);
 if(op==='$nin')return !arg.includes(v);
 if(op==='$exists')return (v!==undefined)===arg;
 if(op==='$type')return arg==='date'&&v instanceof Date;
 throw Error(op);
 });
 return v===rule;
});}
for(const [name,row,queue] of [
 ['direct',{billingMode:'DIRECT',sourceOrderId:'',workflowStatus:'POSTED'},'FINAL'],
 ['legacy direct',{},'FINAL'],
 ['legacy linked',{sourceOrderId:'order-id',workflowStatus:'POSTED'},'ORDER'],
 ['pending',{billingMode:'ORDER',workflowStatus:'INVOICED'},'ORDER'],
 ['dispatch',{billingMode:'ORDER',workflowStatus:'OUT_FOR_DELIVERY'},'ORDER'],
 ['confirmed',{billingMode:'ORDER',workflowStatus:'DELIVERED'},'FINAL'],
 ['transporter handover',{sourceOrderId:'order-id',workflowStatus:'HANDED_TO_TRANSPORTER'},'FINAL'],
 ['closed',{billingMode:'ORDER',workflowStatus:'CLOSED'},'FINAL'],
 ['historical delivery',{billingMode:'ORDER',delivery:{deliveredAt:new Date('2026-12-06')}},'FINAL'],
])test(name+' is in exactly one invoice queue',()=>{
 assert.equal(matches(row,invoiceQueueFilter(queue)),true);
 assert.equal(matches(row,invoiceQueueFilter(queue==='FINAL'?'ORDER':'FINAL')),false);
});
