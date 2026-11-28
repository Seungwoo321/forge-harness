import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFreshJobLifecycle, freshJobId } from './lib/fresh-session-job.mjs';
import { openSqliteWorkState } from './lib/sqlite-work-state.mjs';

async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'fresh-job-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const filename=path.join(root,'state.sqlite');
 const store=await openSqliteWorkState(filename,{initialize:true});
 t.after(()=>store.close());
 const lifecycle=createFreshJobLifecycle({store});
 const input={goalId:'goal',unitId:'next-unit',jobId:freshJobId('goal','next-unit'),formerSession:'prior-process',
  worktree:root,toBe:{path:'docs/spec.md',anchor:'next-task',revision:'a'.repeat(40)},
  base:{ref:'refs/heads/release/1.0.0',commit:'b'.repeat(40)},gap:'A current actionable gap',nextAction:'Run the current check',
  scope:['scripts/sub'],checks:['native regression'],evidence:['evidence:sha'],dependencies:['prerequisite-only'],
  history:'DO_NOT_INJECT'};
 const operation='deterministic-launch';
 const worker={source:'startup',runtime:'fixture-node',sessionId:'fresh-worker',worktree:root};
 return {store,lifecycle,input,filename,operation,worker,observeSource:async()=>input};
}

test('a fresh separate worker sees the bounded registered job, then acknowledgment survives reopening SQLite',async t=>{
 const f=await fixture(t);
 let child, replies=[];
 const adapter={startFresh:async()=>{
  assert.equal(f.lifecycle.inspect(f.input.jobId).phase,'dispatch-intent');
  child=spawn(process.execPath,['--input-type=module','-e',`
   import { createHash } from 'node:crypto';
   process.send({pid:process.pid});
   process.once('message',packet=>{
    const job=JSON.parse(packet);
    process.send({unit:job.unitId,digest:'sha256:'+createHash('sha256').update(packet).digest('hex')});
    process.disconnect();
   });
  `],{cwd:f.input.worktree,stdio:['ignore','ignore','inherit','ipc']});
  t.after(()=>{if(child.exitCode===null && child.signalCode===null)child.kill();});
  child.on('message',data=>replies.push(data));
  const [{pid}]=await once(child,'message');
  assert.equal(pid,child.pid);assert.notEqual(pid,process.pid);
  return {...f.worker,sessionId:'pid-'+pid};
 }};
 assert.deepEqual(await f.lifecycle.launch({...f,adapter}),{phase:'worker-bound',invoked:true});
 const worker={...f.worker,sessionId:'pid-'+child.pid};
 const request={jobId:f.input.jobId,operation:f.operation,worker};
 assert.throws(()=>f.lifecycle.projectStartup({...request,worker:{...worker,source:'resume'}}),{code:'FRESH_JOB_WORKER_INVALID'});
 const packet=f.lifecycle.projectStartup(request);
 assert.ok(packet.bytes<=4096);
 assert.doesNotMatch(packet.json,/DO_NOT_INJECT|prior-process/);
 child.send(packet.json);
 const [{digest,unit}]=await once(child,'message');
 assert.equal(unit,f.input.unitId);
 assert.equal(digest,packet.digest);
 assert.throws(()=>f.lifecycle.acknowledge({...request,packetDigest:'invalid'}),{code:'FRESH_JOB_ACK_MISMATCH'});
 assert.equal(f.lifecycle.inspect(f.input.jobId).phase,'worker-bound');
 const receipt=f.lifecycle.acknowledge({...request,packetDigest:digest});
 assert.deepEqual(f.lifecycle.acknowledge({...request,packetDigest:digest}),receipt);
 const reopened=await openSqliteWorkState(f.filename);
 try{
  assert.deepEqual(createFreshJobLifecycle({store:reopened}).inspect(f.input.jobId),{phase:'acknowledged',jobId:f.input.jobId,receipt});
 }finally{reopened.close();}
 assert.equal(receipt.formerSession,'prior-process');
 assert.notEqual(receipt.sessionId,receipt.formerSession);
 assert.deepEqual(await readdir(f.input.worktree),['state.sqlite']);
 assert.deepEqual(await f.lifecycle.launch({...f,adapter}),{phase:'acknowledged',invoked:false});
 assert.equal(replies.length,2);
});

test('stale source and missing actionable work do not start a worker; uncertain launch cannot rerun',async t=>{
 const f=await fixture(t);
 let calls=0;
 const adapter={startFresh:async()=>{calls++;throw Error('ambiguous termination');}};
 assert.equal((await f.lifecycle.launch({...f,input:null,adapter})).phase,'parked');
 await assert.rejects(f.lifecycle.launch({...f,adapter,observeSource:async()=>({...f.input,base:{...f.input.base,commit:'c'.repeat(40)}})}),{code:'FRESH_JOB_SOURCE_STALE'});
 assert.equal(f.lifecycle.inspect(f.input.jobId),null);
 await assert.rejects(f.lifecycle.launch({...f,adapter}),/ambiguous termination/);
 const retry=await f.lifecycle.launch({...f,adapter});
 assert.deepEqual(retry,{phase:'dispatch-intent',invoked:false});
 await assert.rejects(f.lifecycle.launch({...f,operation:'different',adapter}),{code:'SQLITE_STATE_STALE'});
 assert.equal(calls,1);
});

test('late drift, invalid identity and oversized mandatory packet fail without starting or acknowledging',async t=>{
 const f=await fixture(t);
 let observed=0,started=0;
 const adapter={startFresh:async()=>{started++;return f.worker;}};
 await assert.rejects(createFreshJobLifecycle({store:f.store,maxPacketBytes:256}).launch({...f,adapter}),{code:'FRESH_JOB_PACKET_TOO_LARGE'});
 await assert.rejects(f.lifecycle.launch({...f,input:{...f.input,jobId:'arbitrary-alias'},adapter}),{code:'FRESH_JOB_INVALID'});
 await assert.rejects(f.lifecycle.launch({...f,adapter,observeSource:async()=>++observed===1 ? f.input : null}),{code:'FRESH_JOB_SOURCE_STALE'});
 assert.equal(f.lifecycle.inspect(f.input.jobId).phase,'reselection-required');
 assert.equal(started,0);
 assert.throws(()=>f.lifecycle.projectStartup({jobId:f.input.jobId,operation:f.operation,worker:f.worker}),{code:'FRESH_JOB_NOT_BOUND'});
});


test('concurrent launch requests across database connections dispatch the one reserved job once',async t=>{
 const f=await fixture(t);
 const other=await openSqliteWorkState(f.filename);
 try{
  let signalInvoked,releaseWorker,calls=0;
  const invoked=new Promise(resolve=>{signalInvoked=resolve;});
  const workerReady=new Promise(resolve=>{releaseWorker=resolve;});
  const adapter={startFresh:async()=>{calls++;signalInvoked();await workerReady;return f.worker;}};
  const first=f.lifecycle.launch({...f,adapter});
  await invoked;
  try{
   const lifecycle=createFreshJobLifecycle({store:other});
   assert.deepEqual(await lifecycle.launch({...f,adapter}),{phase:'dispatch-intent',invoked:false});
   assert.equal(calls,1);
  }finally{releaseWorker();}
  assert.deepEqual(await first,{phase:'worker-bound',invoked:true});
 }finally{other.close();}
});


test('a managed host preflight denial cannot reserve or start an untrusted job',async t=>{
 const f=await fixture(t);
 const adapter={preflight:async()=>{throw Error('untrusted hook');},startFresh:()=>assert.fail('must not start')};
 await assert.rejects(f.lifecycle.launch({...f,adapter}),/untrusted hook/);
 assert.equal(f.lifecycle.inspect(f.input.jobId),null);
});

test('cross-connection cancellation fences the originally reserved caller before dispatch and permits reselection',async t=>{
 const f=await fixture(t);
 const connection=await openSqliteWorkState(f.filename);
 t.after(()=>connection.close());
 const other=createFreshJobLifecycle({store:connection});
 let observeCalls=0,calls=0,held,release;
 const hasReachedSourceCheck=new Promise(resolve=>{held=resolve;});
 const resume=new Promise(resolve=>{release=resolve;});
 const first=f.lifecycle.launch({...f,observeSource:async()=>{
  if(++observeCalls===2){held();await resume;}
  return f.input;
 },adapter:{startFresh:async()=>{calls++;return f.worker;}}});
 await hasReachedSourceCheck;
 const exact={jobId:f.input.jobId,operation:f.operation};
 try{
  assert.deepEqual(await other.reconcile(exact),{phase:'reselection-required',invoked:false});
  assert.equal(other.inspect(f.input.jobId).receipt,null);
 }finally{release();}
 await assert.rejects(first,{code:'SQLITE_STATE_STALE'});
 assert.equal(calls,0);
 const updated={...f.input,base:{...f.input.base,commit:'c'.repeat(40)}};
 const request={...f,input:updated,operation:'reselect',observeSource:async()=>updated,
  adapter:{startFresh:async()=>{calls++;return f.worker;}}};
 assert.deepEqual(await other.launch(request),{phase:'worker-bound',invoked:true});
 const packet=other.projectStartup({...exact,operation:'reselect',worker:f.worker});
 assert.equal(JSON.parse(packet.json).base.commit,updated.base.commit);
 assert.equal(JSON.parse(packet.json).revision,3);
 await assert.rejects(other.launch({...f,adapter:request.adapter}),{code:'SQLITE_STATE_STALE'});
 assert.equal(calls,1);
});

test('an interrupted dispatch stays unresolved until exact independently observed worker binding',async t=>{
 const f=await fixture(t);
 let dispatchContext,started=0;
 await assert.rejects(f.lifecycle.launch({...f,adapter:{startFresh:async request=>{
  dispatchContext=request;started++;throw Error('observed spawn response lost');
 }}}),/response lost/);
 const store=await openSqliteWorkState(f.filename);
 t.after(()=>store.close());
 const recovery=createFreshJobLifecycle({store});
 const exact={jobId:f.input.jobId,operation:f.operation,observeSource:f.observeSource};
 const observation={...dispatchContext,state:'observed',worker:f.worker,proofDigest:'sha256:'+'e'.repeat(64)};
 const observe=record=>({observeLaunch:async()=>record,startFresh:()=>assert.fail('reconcile must never launch')});
 assert.deepEqual(await recovery.reconcile(exact),{phase:'unresolved',invoked:false});
 assert.deepEqual(await recovery.reconcile({...exact,adapter:observe({state:'not-found'})}),{phase:'unresolved',invoked:false});
 await assert.rejects(recovery.reconcile({...exact,adapter:observe({...observation,dispatchDigest:'wrong'})}),{code:'FRESH_JOB_RECONCILIATION_INVALID'});
 await assert.rejects(recovery.reconcile({...exact,adapter:observe({...observation,worker:{...f.worker,source:'resume'}})}),
  {code:'FRESH_JOB_WORKER_INVALID'});
 assert.deepEqual(await recovery.reconcile({...exact,observeSource:async()=>null,adapter:observe(observation)}),{phase:'unresolved',invoked:false});
 assert.deepEqual(await recovery.reconcile({...exact,adapter:observe(observation)}),{phase:'worker-bound',invoked:false});
 assert.deepEqual(await recovery.reconcile(exact),{phase:'worker-bound',invoked:false});
 const packet=recovery.projectStartup({...exact,worker:f.worker});
 assert.ok(JSON.parse(packet.json).nextAction);
 assert.equal(recovery.inspect(f.input.jobId).receipt,null);
 assert.equal(started,1);
});
