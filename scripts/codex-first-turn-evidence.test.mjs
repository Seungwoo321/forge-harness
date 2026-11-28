import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyCodexFirstTurn,codexFirstTurnProtocol } from './lib/codex-first-turn-evidence.mjs';
import { createFreshJobLifecycle,freshJobId } from './lib/fresh-session-job.mjs';
import { openSqliteWorkState } from './lib/sqlite-work-state.mjs';

async function fixture(t){
 const worktree=await mkdtemp(path.join(os.tmpdir(),'first-turn-evidence-'));
 t.after(()=>rm(worktree,{recursive:true,force:true}));
 const filename=path.join(worktree,'state.sqlite');
 const store=await openSqliteWorkState(filename,{initialize:true});
 const sourcePath='/reviewed/start-hooks.json', operation='exact-start',threadId='successor',formerSession='former',turnId='one-first-turn';
 const input={jobId:freshJobId('current-goal','unfinished-unit'),goalId:'current-goal',unitId:'unfinished-unit',formerSession,worktree,
  toBe:{path:'docs/spec.md',anchor:'target',revision:'a'.repeat(40)},base:{ref:'refs/heads/base',commit:'b'.repeat(40)},
  gap:'현재 격차',nextAction:'perform bounded check',scope:['scripts'],checks:['local check'],evidence:[],dependencies:[]};
 const worker={runtime:'codex-app-server',source:'startup',sessionId:threadId,worktree};
 const lifecycle=createFreshJobLifecycle({store});
 const launch=await lifecycle.launch({input,operation,observeSource:async()=>input,adapter:{startFresh:async()=>worker}});
 assert.equal(launch.phase,'worker-bound');
 const packet=lifecycle.projectStartup({jobId:input.jobId,operation,worker});
 const {dispatchDigest}=store.read('receipt','fresh-job:'+input.jobId).value;
 store.close();
 const observedStore=await openSqliteWorkState(filename,{readOnly:true});
 t.after(()=>observedStore.close());
 const binding={jobId:input.jobId,operation,dispatchDigest,threadId,worktree,formerSession,turnId,source:'project',sourcePath};
 const hook={id:'hook-run:reviewed:0',eventName:'sessionStart',handlerType:'command',executionMode:'sync',scope:'thread',sourcePath,source:'project',displayOrder:0};
 const events=[
  {method:'turn/started',params:{threadId,turn:{id:turnId,status:'inProgress'}}},
  {method:'hook/started',params:{threadId,turnId,run:{...hook,status:'running',startedAt:100,completedAt:null,entries:[]}}},
  {method:'hook/completed',params:{threadId,turnId,run:{...hook,status:'completed',startedAt:101,completedAt:101,entries:[{kind:'context',text:packet.json}]}}},
  {method:'item/completed',params:{threadId,turnId,item:{id:'assistant-final',type:'agentMessage',
   text:JSON.stringify({schema:'harness.first-turn-ack/1',jobId:input.jobId,packetDigest:packet.digest})}}},
  {method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',error:null}}},
 ];
 const classify=(notifications,changes={})=>classifyCodexFirstTurn({protocol:codexFirstTurnProtocol,store:observedStore,binding,notifications,...changes});
 return {filename,packet,binding,events,classify};
}

test('exact hook context and a model claim are separate observations, neither writes a receipt',async t=>{
 const f=await fixture(t),before=await readFile(f.filename);
 const hook=f.classify(f.events.slice(0,3));
 assert.equal(hook.state,'hook-context-observed');
 assert.equal(hook.modelAcknowledgmentObserved,false);
 assert.equal(hook.turnCompleted,false);
 assert.equal(f.classify(f.events.slice(0,4)).state,'hook-context-observed');
 const all=f.classify(f.events);
 assert.equal(all.state,'acknowledgment-observed');
 assert.equal(all.digest,f.packet.digest);
 assert.equal(all.bytes,f.packet.bytes);
 assert.equal(all.turnCompleted,true);
 assert.doesNotMatch(JSON.stringify(all),/현재 격차|perform bounded check|start-hooks/);
 assert.deepEqual(await readFile(f.filename),before);
 assert.equal(f.classify([0,1,2,4].map(i=>f.events[i])).modelAcknowledgmentObserved,false);
});

test('missing, duplicate, reordered, foreign, incomplete, and unsupported evidence fail closed',async t=>{
 const f=await fixture(t);
 const event=(index,edit)=>{const rows=structuredClone(f.events);edit(rows[index].params);return rows;};
 for(const rows of [
  [],f.events.slice(0,2),f.events.slice(3),[0,2,1,3,4].map(i=>f.events[i]),[0,1,1,2,4].map(i=>f.events[i]),
  event(2,p=>{p.threadId='outside';}),event(2,p=>{p.turnId=null;}),event(2,p=>{p.run.id='other';}),
  event(2,p=>{p.run.sourcePath='/other/path';}),event(2,p=>{p.run.status='failed';}),event(2,p=>{p.run.entries[0].text+='x';}),
  event(3,p=>{p.item.type='userMessage';}),event(3,p=>{p.item.text='wrong digest';}),event(4,p=>{p.turn.status='interrupted';}),
 ])assert.equal(f.classify(rows).state,'unproven');
 assert.equal(f.classify(f.events,{protocol:'codex-app-server/other'}).reason,'unsupported-protocol');
 for(const changed of [{jobId:'job:'+'1'.repeat(64)},{dispatchDigest:'sha256:'+'1'.repeat(64)},{operation:'wrong'},{formerSession:'different'}]){
  assert.equal(f.classify(f.events,{binding:{...f.binding,...changed}}).reason,'job-binding-unproven');
 }
});
