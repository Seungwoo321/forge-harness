import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createFreshJobLifecycle, freshJobId } from './lib/fresh-session-job.mjs';
import { openSqliteWorkState } from './lib/sqlite-work-state.mjs';

const program=fileURLToPath(new URL('./codex-startup-context-hook.mjs',import.meta.url));

async function fixture(t){
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'codex-startup-proof-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const capsule=path.join(root,'capsule'),worktree=path.join(root,'worktree');
 await mkdir(capsule,{mode:0o700});await mkdir(worktree,{mode:0o700});
 const filename=path.join(capsule,'job-state.sqlite'),binding=path.join(capsule,'startup-binding.json');
 const store=await openSqliteWorkState(filename,{initialize:true});
 const lifecycle=createFreshJobLifecycle({store});
 const input={jobId:freshJobId('project','current'),goalId:'project',unitId:'current',formerSession:'predecessor-id',
  worktree,toBe:{path:'docs/spec.md',anchor:'next',revision:'a'.repeat(40)},base:{ref:'refs/heads/main',commit:'b'.repeat(40)},
  gap:'current gap',nextAction:'current action',scope:['scripts'],checks:['test'],evidence:['check:sha'],dependencies:['required-fact'],transcript:'DO_NOT_EMIT'};
 const worker={runtime:'codex-app-server',sessionId:'fresh-session-id',worktree,source:'startup'};
 const operation='launch-once';
 try{await lifecycle.launch({input,operation,observeSource:async()=>input,adapter:{startFresh:async()=>worker}});}
 finally{store.close();}
 const config={schema:'harness.codex-startup-binding/1',jobId:input.jobId,sessionId:worker.sessionId,operation,worktree,maxPacketBytes:4096};
 await writeFile(binding,JSON.stringify(config),{mode:0o600});
 const event={hook_event_name:'SessionStart',source:'startup',session_id:worker.sessionId,cwd:worktree,transcript_path:'/NEVER_READ'};
 const run=(changes={},bindingFile=binding)=>spawnSync(process.execPath,[program,bindingFile],{input:JSON.stringify({...event,...changes}),encoding:'utf8',
  timeout:5000,env:{...process.env,CODEX_HOME:'/NEVER_READ',UNRELATED_SECRET:'NEVER_EMIT'}});
 return {run,filename,binding,capsule,config,input};
}

test('configured command projects only the current packet from a natively read-only database',async t=>{
 const f=await fixture(t);
 const original=await readFile(f.filename);
 await chmod(f.filename,0o400);
 const store=await openSqliteWorkState(f.filename,{readOnly:true});
 assert.equal(typeof store.commit,'undefined');
 assert.equal(store.read('receipt','fresh-job:'+f.input.jobId).value.phase,'worker-bound');
 store.close();
 const result=f.run();
 assert.equal(result.status,0,result.stderr);assert.equal(result.stderr,'');
 const {hookSpecificOutput}=JSON.parse(result.stdout);
 assert.equal(hookSpecificOutput.hookEventName,'SessionStart');
 assert.ok(Buffer.byteLength(hookSpecificOutput.additionalContext)<=4096);
 const packet=JSON.parse(hookSpecificOutput.additionalContext);
 assert.equal(packet.unitId,'current');
 assert.deepEqual(packet.dependencies,['required-fact']);
 assert.doesNotMatch(result.stdout,/NEVER|DO_NOT_EMIT|predecessor-id/);
 assert.deepEqual(await readFile(f.filename),original);
 assert.deepEqual(await readdir(f.capsule),['job-state.sqlite','startup-binding.json']);
});

test('events and capsules with wrong identity, privilege, paths, or contents return no context',async t=>{
 const f=await fixture(t);
 const refused=result=>{assert.equal(result.status,2);assert.equal(result.stdout,'');
  assert.equal(result.stderr,'Startup context unavailable for this exact session.\n');};
 for(const source of ['resume','compact','fork','clear'])refused(f.run({source}));
 refused(f.run({session_id:'stranger'}));refused(f.run({cwd:'/'}));
 refused(f.run({extra:'x'.repeat(20000)}));
 await chmod(f.binding,0o644);refused(f.run());await chmod(f.binding,0o600);
 await writeFile(f.binding,JSON.stringify({...f.config,operation:'wrong-operation'}));refused(f.run());
 await writeFile(f.binding,JSON.stringify({...f.config,database:'/NEVER_READ'}));refused(f.run());
 await writeFile(f.binding,JSON.stringify(f.config));
 await rename(f.filename,f.filename+'.safe');
 await symlink(f.filename+'.safe',f.filename);refused(f.run());await rm(f.filename);
 refused(f.run());
 assert.deepEqual(await readdir(f.capsule),['job-state.sqlite.safe','startup-binding.json']);
});
