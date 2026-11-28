import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createFreshJobLifecycle, freshJobId } from './lib/fresh-session-job.mjs';
import { openSqliteWorkState } from './lib/sqlite-work-state.mjs';

const cli=fileURLToPath(new URL('./unit.mjs',import.meta.url));
const execute=(...args)=>spawnSync(process.execPath,[cli,'work-state',...args],{encoding:'utf8',timeout:5000});
const result=run=>JSON.parse(run.stdout.trim().split('\n').at(-1).slice(7));
const command=(file,jobId)=>execute('startup-status','--state-db',file,'--job-id',jobId);

async function fixture(t){
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'startup-status-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const file=path.join(root,'state.sqlite'), store=await openSqliteWorkState(file,{initialize:true});
 t.after(()=>store.close());
 const input={goalId:'project',unitId:'unit',jobId:freshJobId('project','unit'),formerSession:'former-session',
  worktree:root,toBe:{path:'docs/private-spec.md',anchor:'private-anchor',revision:'a'.repeat(40)},
  base:{ref:'refs/heads/protected-branch',commit:'b'.repeat(40)},gap:'DO_NOT_EMIT_GAP',nextAction:'DO_NOT_EMIT_ACTION',
  scope:['private-scope'],checks:['DO_NOT_EMIT_CHECK'],evidence:['private-evidence'],dependencies:[]};
 const worker={source:'startup',runtime:'fixture',sessionId:'actual-successor',worktree:root};
 const lifecycle=createFreshJobLifecycle({store});
 return {root,file,store,input,worker,lifecycle,operation:'hidden-operation',observeSource:async()=>input};
}

test('real operator command observes empty, reserved, ambiguous, worker-bound and acknowledged SQLite phases',async t=>{
 const f=await fixture(t), {jobId}=f.input;
 const read=phase=>{
  const run=command(f.file,jobId);
  assert.equal(run.status,0,run.stderr+run.stdout);
  assert.doesNotMatch(run.stdout,/DO_NOT_EMIT|private-|protected-branch|hidden-operation/);
  assert.ok(!run.stdout.includes(f.root));
  const view=result(run).startup;
  assert.equal(view.phase,phase);assert.equal(view.jobId,jobId);
  return view;
 };
 assert.equal(read('no-current-job').receipt,null);
 let second=0;
 await assert.rejects(f.lifecycle.launch({...f,observeSource:async()=>{
  if(++second===2)assert.equal(read('reserved-before-dispatch').receipt,null);
  return f.input;
 },adapter:{startFresh:async()=>{
  assert.equal(read('dispatch-ambiguous').receipt,null);
  throw Error('fixture launch interrupted');
 }}}),/interrupted/);
 assert.equal(read('dispatch-ambiguous').receipt,null);
 await f.lifecycle.reconcile({...f,jobId,adapter:{observeLaunch:async launch=>({...launch,state:'observed',
  worker:f.worker,proofDigest:'sha256:'+'e'.repeat(64)})}});
 assert.equal(read('worker-bound').receipt,null);
 const request={jobId,operation:f.operation,worker:f.worker};
 const packet=f.lifecycle.projectStartup(request);
 const receipt=f.lifecycle.acknowledge({...request,packetDigest:packet.digest});
 const before=await readFile(f.file);
 await chmod(f.file,0o400);
 assert.deepEqual(read('digest-acknowledged').receipt,receipt);
 assert.deepEqual(await readFile(f.file),before);
 assert.deepEqual(await readdir(f.root),['state.sqlite']);
});

test('missing and invalid stores are not empty jobs; bad flags and inconsistent receipts fail quietly',async t=>{
 const f=await fixture(t),{jobId}=f.input;
 const absent=path.join(f.root,'missing.sqlite');
 let r=command(absent,jobId);
 assert.equal(r.status,4);assert.equal(result(r).error,'WORK_STATE_STARTUP_DB_MISSING');
 assert.deepEqual(await readdir(f.root),['state.sqlite']);
 const foreign=path.join(f.root,'foreign.sqlite');
 await writeFile(foreign,'opaque invalid database',{mode:0o600});
 r=command(foreign,jobId);
 assert.equal(r.status,4);assert.doesNotMatch(r.stdout,/opaque invalid/);
 assert.equal(execute('startup-status','--help').status,0);
 assert.equal(execute('startup-status','--state-db',f.file,'--job-id',jobId,'--initialize').status,2);
 await f.lifecycle.launch({...f,adapter:{startFresh:async()=>f.worker}});
 const key='fresh-job:'+jobId;
 const current=f.store.read('receipt',key);
 f.store.commit({kind:'receipt',key,expectedRevision:current.revision,operation:'bad-fixture-record',
  value:{...current.value,phase:'acknowledged',receipt:{digest:'opaque-wrong'}}});
 r=command(f.file,jobId);
 assert.equal(r.status,4);assert.equal(result(r).error,'WORK_STATE_STARTUP_STATUS_UNAVAILABLE');
 assert.doesNotMatch(r.stdout,/opaque-wrong|private-/);
});
