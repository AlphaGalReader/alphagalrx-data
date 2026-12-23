import assert from 'node:assert/strict';
import { packageIds, activeConcept } from './reconcile';
const ids = packageIds(['61269-509-06','61269-518-12','61269-509-06','61269-509-123']
  .map(code=>'<code code="'+code+'" codeSystem="2.16.840.1.113883.6.69"/>').join(''),'61269-0509');
assert.deepEqual(ids,['61269050906']);
const name = '60 ACTUAT budesonide 0.09 MG/ACTUAT Dry Powder Inhaler';
const names = new Map([[name.toLowerCase(),['966527']]]);
const lookup = (change:object) => activeConcept(JSON.stringify({ndcStatus:{
  ndc11:ids[0],status:'ACTIVE',active:'YES',conceptStatus:'ACTIVE',rxnormNdc:'YES',conceptName:name+' [Pulmicort]',...change
}}),ids[0],names);
assert.equal(lookup({}),'966527');
for(const x of [{status:'UNKNOWN'},{active:'NO'},{conceptStatus:'RETIRED'},{ndc11:'61269051812'},
  {conceptName:name.replace('0.09','0.18')},{conceptName:name.replace('60','120')},{rxnormNdc:'NO'}]) assert.throws(()=>lookup(x));
names.get(name.toLowerCase())!.push('duplicate');
assert.throws(()=>lookup({}));
console.log('Package reconciliation checks passed');
