import test from 'node:test';
import assert from 'node:assert/strict';
import {validateTargetOwners} from '../src/services/targetDepartmentRules.js';
import {capacityHierarchy,allocateCompanyTarget} from '../src/services/companyTargetEngine.js';

const department={valid:true,departmentId:'SALES',roles:[{code:'SALES_PERSON',rank:1}]};
const users=[{_id:'SP',name:'Salesperson',role:'SALES_PERSON',departmentId:'SALES',status:'ACTIVE'}];
const debtors=[{globalCustomerId:'BUYER',localName:'Buyer',partyType:'DEBITOR',salespersonId:'SP'}];
const creditors=[{globalCustomerId:'SUPPLIER',partyType:'CREDITOR'},{globalCustomerId:'OLD_SUPPLIER',partyType:'CREDITOR',salespersonId:'INACTIVE_SP'}];

test('unassigned creditors do not block target validation or receive any allocation',()=>{
  const parties=[...debtors,...creditors];
  assert.doesNotThrow(()=>validateTargetOwners(parties,users,department));
  const nodes=allocateCompanyTarget({targetName:'Sales target',targetType:'AMOUNT',startsOn:'2027-01-01',endsOn:'2027-01-31',annual:{sales:1000},productTargets:[],allocationMode:'EQUAL'},capacityHierarchy(parties,users));
  assert.deepEqual(nodes.filter(node=>node.level==='CUSTOMER').map(node=>node.entityId),['BUYER']);
  assert.equal(nodes.find(node=>node.entityId==='BUYER').annual.sales,1000);
});

test('every debtor still needs a salesperson when creditors are unassigned',()=>{
  for(const partyType of ['DEBITOR','DEBTOR','1',undefined]){
    const parties=[...debtors,...creditors,{globalCustomerId:'PENDING',localName:'Pending debtor',partyType}];
    assert.throws(()=>validateTargetOwners(parties,users,department),/Pending debtor: assign an active Salesperson/);
    assert.throws(()=>capacityHierarchy(parties,users),/Pending debtor has no assigned salesperson/);
  }
});
