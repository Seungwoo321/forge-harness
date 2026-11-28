import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { effectArgsDigest } from './lib/approvals.mjs';
import { prepareEffect } from './lib/policy.mjs';
import { createContinuityStore } from './lib/continuity-store.mjs';
import { createLedgerStore } from './lib/ledger.mjs';
import { createUnitStateStore } from './lib/unit-state.mjs';
import { inventoryLegacyWorkState } from './lib/work-state-inventory.mjs';

async function fixture(t) {
 const root=await mkdtemp(path.join(os.tmpdir(),'legacy-inventory-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const write=async(name,value)=>{
  await mkdir(path.dirname(path.join(root,name)),{recursive:true});
  await writeFile(path.join(root,name),typeof value==='string'?value:JSON.stringify(value));
 };
 return {root,write};
}

const unit=(unit,state,extra={})=>({schema:'harness.unit/1',unit,state,kind:'impl',revision:3,...extra});
const goal=(id,status,remaining)=>({schema:'harness.goal/1',revision:2,goal:{id,status,objective:'private objective',criteria:['one proof'],remaining},
 policy:{runtime:'cmux',provider:'codex',account:path.resolve('test-account'),model:'model',effort:'low',argv:['codex']}});
const intent=(unit,seq,session)=>{const args={session,incarnation:'incarnation',resultDigest:'digest',private:'test-only data'};
 return {event:'intent',unit,seq,args,effect:'session.deliver',key:prepareEffect('session.deliver',args).key};};
const ledger=rows=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n';
const cli=(...args)=>spawnSync(process.execPath,[fileURLToPath(new URL('./unit.mjs',import.meta.url)),...args],{encoding:'utf8'});
const result=raw=>JSON.parse(raw.stdout.trim().split('\n').at(-1).slice(7));

test('inventory exposes current graph and exact unresolved receipt keys without persisting anything',async t=>{
 const {root,write}=await fixture(t);
 const delivery=intent('active',1,'session-a'),closedArgs={repo:'repo',branch:'branch',head:'head'};
 const closed={event:'intent',unit:'finished',seq:1,effect:'git.push',args:closedArgs,key:prepareEffect('git.push',closedArgs).key};
 await write('goals/project/goal.json',goal('project','active',['active','next']));
 await write('goals/done/goal.json',goal('done','complete',[]));
 await write('units/active/unit.json',unit('active','Delivered',{continuity:{goalId:'project'},sessionFinalization:{resultPath:'not read',deliveryReceipt:{key:delivery.key,seq:1}}}));
 await write('units/finished/unit.json',unit('finished','Closed'));
 await write('units/active/ledger.ndjson',ledger([delivery,{event:'submission',unit:'active',seq:1,key:delivery.key,effect:delivery.effect,binding:{private:'test-only data'}}]));
 await write('units/finished/ledger.ndjson',ledger([closed,{event:'result',unit:'finished',seq:1,key:closed.key,result:{status:'completed',head:'head'}},
  {event:'closed-delivery-revalidation',id:'correction'}]));
 await write('units/active/.lock','lock marker');
 await write('handoff/results.md','UNREAD_HISTORY');
 await write('.local/state.sqlite','NOT_MY_DATABASE');
 await write('projection-queue.ndjson','UNREAD_PROJECTION');
 const before=await readFile(path.join(root,'units/active/unit.json'),'utf8');
 const r=cli('work-state','inventory','--state-root',root);
 assert.equal(r.status,0,r.stderr+r.stdout);
 const {inventory}=result(r);
 assert.match(inventory.sourceSeal,/^sha256:[a-f0-9]{64}$/);
 assert.deepEqual(inventory.currentUnits,[{id:'active',revision:3,status:'Delivered',goalId:'project',targetUnit:null}]);
 assert.deepEqual(inventory.currentGoals,[{id:'project',revision:2,status:'active',remaining:['active','next']}]);
 assert.deepEqual(inventory.planned,[{goal:'project',unit:'next'}]);
 assert.deepEqual(inventory.pendingEffects,[{unit:'active',seq:1,key:delivery.key,effect:delivery.effect,submitted:true,disposition:'unresolved',lastStatus:null}]);
 assert.deepEqual(inventory.pendingFinalizations,[{unit:'active',deliveryReceipt:{seq:1,key:delivery.key},closeReceipt:null}]);
 assert.deepEqual(inventory.locks,[{record:'units/active',lock:'.lock'}]);
 assert.deepEqual(inventory.omitted,{closedUnits:1,completedGoals:1,terminalEffects:1});
 assert.doesNotMatch(r.stdout,/private objective|test-only data|UNREAD|finished|session-a/);
 assert.equal(await readFile(path.join(root,'units/active/unit.json'),'utf8'),before);
 assert.equal(await readFile(path.join(root,'.local/state.sqlite'),'utf8'),'NOT_MY_DATABASE');
 assert.deepEqual((await readdir(root)).sort(),['.local','goals','handoff','projection-queue.ndjson','units']);
 await write('handoff/results.md','DIFFERENT_BUT_EXCLUDED');
 await write('projection-queue.ndjson','DIFFERENT_BUT_EXCLUDED');
 assert.equal((await inventoryLegacyWorkState(root)).sourceSeal,inventory.sourceSeal);
 await write('units/active/unit.json',JSON.parse(before.replace('"revision":3','"revision":4')));
 assert.notEqual((await inventoryLegacyWorkState(root)).sourceSeal,inventory.sourceSeal);
});

test('a pre-ledger watch reservation is surfaced but a submitted watch without its intent fails closed',async t=>{
 const {root,write}=await fixture(t);
 const fields={watchId:'watch',stateRoot:root,goalId:'project',custodyDigest:'sha256:'+'a'.repeat(64),conditionDigest:'sha256:'+'b'.repeat(64),run:1};
 const pending=prepareEffect('session.wake',fields).key;
 await write('goals/project/goal.json',goal('project','active',['active']));
 await write('units/active/unit.json',unit('active','Implementing',{continuity:{goalId:'project'}}));
 const watch={id:'watch',status:'HOLD',unit:'active',goalId:'project',stateRoot:root,custodyDigest:fields.custodyDigest,runs:1,pending,attempts:[{seq:1,key:pending,state:fields.conditionDigest,submitted:false,status:'intent'}]};
 await write('watches/store.json',{schema:'harness.watches/1',watches:[watch]});
 assert.deepEqual((await inventoryLegacyWorkState(root)).pendingWatches,[{watch:'watch',unit:'active',goalId:'project',seq:1,key:pending,phase:'reserved-before-intent'}]);
 watch.runs=2;
 await write('watches/store.json',{schema:'harness.watches/1',watches:[watch]});
 await assert.rejects(inventoryLegacyWorkState(root),/key cannot be verified/);
 watch.runs=1;watch.attempts[0].submitted=true;
 await write('watches/store.json',{schema:'harness.watches/1',watches:[watch]});
 await assert.rejects(inventoryLegacyWorkState(root),{code:'WORK_STATE_INVENTORY_INVALID'});
});

test('inventory rejects dangling, independently claimed, and contradictory current graph references',async t=>{
 const {root,write}=await fixture(t);
 await write('units/active/unit.json',unit('active','Implementing',{continuity:{goalId:'absent'}}));
 await assert.rejects(inventoryLegacyWorkState(root),/missing goal/);
 await write('goals/actual/goal.json',goal('actual','active',['active']));
 await assert.rejects(inventoryLegacyWorkState(root),/different goal/);
 await write('units/active/unit.json',unit('active','Implementing',{continuity:{goalId:'actual'}}));
 await write('goals/second/goal.json',goal('second','active',['active']));
 await assert.rejects(inventoryLegacyWorkState(root),/two goals/);
});

test('pending intent recomputes keys and finalization receipts cannot invent a ledger reference',async t=>{
 const {root,write}=await fixture(t),actual=intent('active',1,'session-a'),fake='sha256:'+'0'.repeat(64);
 await write('units/active/unit.json',unit('active','Delivered'));
 await write('units/active/ledger.ndjson',ledger([{...actual,key:fake}]));
 await assert.rejects(inventoryLegacyWorkState(root),/exact arguments/);
 await write('units/active/ledger.ndjson',ledger([actual]));
 await write('units/active/unit.json',unit('active','Delivered',{sessionFinalization:{deliveryReceipt:{seq:1,key:fake}}}));
 await assert.rejects(inventoryLegacyWorkState(root),/receipt is not backed/);
});

test('inventory never follows symlink records or initializes a missing root; CLI blocks mixed mutation options',async t=>{
 const {root,write}=await fixture(t);
 await write('units/active/value',unit('active','Implementing'));
 await symlink('value',path.join(root,'units/active/unit.json'));
 assert.equal(result(cli('work-state','inventory','--state-root',root)).error,'WORK_STATE_INVENTORY_INVALID');
 const absent=path.join(root,'absent');
 assert.equal(result(cli('work-state','inventory','--state-root',absent)).error,'WORK_STATE_INVENTORY_ROOT_MISSING');
 assert.equal(result(cli('work-state','inventory','--state-root',root,'--output','different')).code,2);
 assert.equal(result(cli('work-state','inventory','--state-root','relative')).code,2);
 assert.equal(result(cli('work-state','--help')).code,0);
 assert.deepEqual(await readdir(root),['units']);
});

test('receipt types and multi-hop review loops cannot be mistaken for valid bindings',async t=>{
 const {root,write}=await fixture(t),actual=intent('active',1,'session-a');
 await write('units/active/unit.json',unit('active','Delivered',{sessionFinalization:{closeReceipt:{seq:1,key:actual.key}}}));
 await write('units/active/ledger.ndjson',ledger([actual]));
 await assert.rejects(inventoryLegacyWorkState(root),/close receipt is not backed/);
 await write('units/active/unit.json',unit('active','Implementing',{targetUnit:'review'}));
 await write('units/review/unit.json',unit('review','InReview',{kind:'review',targetUnit:'third'}));
 await write('units/third/unit.json',unit('third','InReview',{kind:'review',targetUnit:'active'}));
 await assert.rejects(inventoryLegacyWorkState(root),/circular review target/);
});

test('historical closed review targets are not current claims, but pending closed-unit operations remain visible',async t=>{
 const {root,write}=await fixture(t),actual=intent('closed-active',2,'session-a');
 await write('units/archived/unit.json',unit('archived','Closed',{targetUnit:'removed-history'}));
 await write('units/closed-active/unit.json',unit('closed-active','Closed'));
 await write('units/closed-active/ledger.ndjson',ledger([actual]));
 const inventory=await inventoryLegacyWorkState(root);
 assert.deepEqual(inventory.currentUnits.map(u=>u.id),['closed-active']);
 assert.equal(inventory.omitted.closedUnits,1);
 assert.equal(inventory.pendingEffects[0].key,actual.key);
});

test('inventory reads actual v1 store files without changing their bytes',async t=>{
 const {root}=await fixture(t);
 const fixtureGoal=goal('project','active',['unit-a']);
 await createContinuityStore(root).create({goal:fixtureGoal.goal,policy:fixtureGoal.policy,
  source:{path:path.join(root,'unused.md'),digest:'sha256:'+'d'.repeat(64)}});
 await createUnitStateStore(root).create({...unit('unit-a','Scoped'),revision:1,continuity:{goalId:'project'}});
 const expected=intent('unit-a',1,'session-a');
 await createLedgerStore(root).withLock('unit-a',store=>store.append(expected));
 const file=path.join(root,'units/unit-a/ledger.ndjson'),before=await readFile(file);
 const inventory=await inventoryLegacyWorkState(root);
 assert.equal(inventory.pendingEffects[0].key,expected.key);
 assert.deepEqual(await readFile(file),before);
});

test('unrecognized, incomplete and retryable results are retained rather than counted as settled',async t=>{
 const {root,write}=await fixture(t);
 const outcomes=[{}, {status:'private typo'}, {status:'not-applied'}, {status:'completed'}, {status:'completed',head:'wrong'}, {head:'head'}];
 const effects=outcomes.flatMap((result,index)=>{
  const seq=index+1,args={repo:'repo',branch:'branch-'+seq,head:'head'},key=prepareEffect('git.push',args).key;
  return [{event:'intent',unit:'active',seq,args,key,effect:'git.push'},{event:'result',unit:'active',seq,key,result}];
 });
 await write('units/active/unit.json',unit('active','Closed'));
 await write('units/active/ledger.ndjson',ledger(effects));
 const observed=await inventoryLegacyWorkState(root);
 assert.deepEqual(observed.pendingEffects.map(({seq,disposition,lastStatus})=>[seq,disposition,lastStatus]),
 [[1,'ambiguous-result',null],[2,'ambiguous-result','unrecognized'],[3,'needs-reconciliation','not-applied'],
  [4,'ambiguous-result','completed'],[5,'ambiguous-result','completed']]);
 assert.equal(observed.omitted.terminalEffects,1);
 assert.doesNotMatch(JSON.stringify(observed),/private typo/);
});


test('read-only custody inventory keeps watches without pending receipts and closed review dependencies visible',async t=>{
 const {root,write}=await fixture(t);
 const owner={unit:'active',private:'DO_NOT_PRINT'};
 await write('goals/project/goal.json',{...goal('project','active',['active']),adoptions:[owner]});
 await write('units/active/unit.json',unit('active','Implementing',{continuity:{goalId:'project'},targetUnit:'finished'}));
 await write('units/finished/unit.json',unit('finished','Closed',{targetUnit:'earlier',retryResumptions:[{private:'DO_NOT_PRINT'}]}));
 await write('units/earlier/unit.json',unit('earlier','Closed'));
 const watch={unit:'active',goalId:'project',stateRoot:root,custodyDigest:effectArgsDigest(owner)};
 await write('watches/store.json',{schema:'harness.watches/1',runner:{private:'DO_NOT_PRINT'},watches:[
  {...watch,id:'paused',status:'paused'},
  {...watch,id:'live',status:'active'},
  {...watch,id:'held',status:'HOLD',custodyDigest:effectArgsDigest({stale:true})},
 ]});
 await write('watches/.runner.lock','private');
 const observed=await inventoryLegacyWorkState(root);
 assert.deepEqual(observed.locks,[{record:'watches',lock:'.runner.lock'}]);
 assert.deepEqual(observed.liveWatches.map(({watch,status,binding})=>[watch,status,binding]),[
  ['held','HOLD','unverified'],['live','active','custody-digest-matched'],['paused','paused','custody-digest-matched']]);
 assert.deepEqual(observed.pendingWatches,[]);
 assert.deepEqual(observed.closedDependencies.map(({id})=>id),['finished','earlier']);
 assert.equal(observed.watchRunnerPresent,true);
 assert.deepEqual(observed.priorReceiptDomains,[{record:'goals/project',domain:'adoptions',count:1},
  {record:'units/finished',domain:'retryResumptions',count:1}]);
 await write('goals/project/goal.json',{...goal('project','active',['active']),adoptions:[false]});
 await assert.rejects(inventoryLegacyWorkState(root),/invalid legacy reconciliation domain: adoptions/);
 assert.doesNotMatch(JSON.stringify(observed),/DO_NOT_PRINT/);
});

test('cause registry and acceptance lock change the seal, but never establish a writer fence',async t=>{
 const {root,write}=await fixture(t);
 await write('units/active/unit.json',unit('active','Implementing'));
 const initial=await inventoryLegacyWorkState(root);
 await write('causes.json',{opaque:'DO_NOT_PRINT'});
 await write('causes.json.lock','private');
 await write('units/active/.goal-acceptance.lock','private');
 await write('units/active/.ledger.lock.guard','private');
 const inventory=await inventoryLegacyWorkState(root);
 assert.equal(inventory.causeRegistryPresent,true);
 assert.notEqual(inventory.sourceSeal,initial.sourceSeal);
 assert.deepEqual(inventory.locks,[{record:'causes.json',lock:'causes.json.lock'},
  {record:'units/active',lock:'.goal-acceptance.lock'},{record:'units/active',lock:'.ledger.lock.guard'}]);
 assert.equal(inventory.authority,'legacy-files-unchanged');
 assert.doesNotMatch(JSON.stringify(inventory),/DO_NOT_PRINT/);
 await write('causes.json',[]);
 await assert.rejects(inventoryLegacyWorkState(root),/invalid cause registry/);
});
