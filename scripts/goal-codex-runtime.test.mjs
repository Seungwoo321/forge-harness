import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCodexGoalRuntime } from './lib/goal-codex-runtime.mjs';
import { createJsonRpcProcess } from './lib/adapters.mjs';
import { goalDigest } from './lib/goal-store.mjs';

const serverSource = String.raw`
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const file = process.env.PROTOCOL_STATE;
const loaded = new Set();
function state() { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return { threads: {}, calls: [], replies: [] }; } }
function save(value) { writeFileSync(file, JSON.stringify(value)); }
function emit(value) { process.stdout.write(JSON.stringify(value)+'\n'); }
createInterface({ input: process.stdin }).on('line', line => {
 const request = JSON.parse(line);
 const s = state();
 if (!request.method) { s.replies.push(request); save(s); return; }
 if (request.id === undefined) return;
 const p = request.params ?? {};
 s.calls.push({ method: request.method, params: p });
 let result;
 switch (request.method) {
 case 'initialize': result = {}; break;
 case 'model/list': result = {data:[{model:'fixture-model',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]}; break;
 case 'thread/start': {
   const id = 'thread-'+(Object.keys(s.threads).length+1);
   const thread = {id,cwd:p.cwd,createdAt:100,model:p.model,status:{type:'idle'},turns:[]};
   s.threads[id] = {thread,goal:null}; loaded.add(id); result = {thread:process.env.PROTOCOL_MODE==='timestamp-delta'?{...thread,createdAt:101}:thread,model:p.model,reasoningEffort:'high'};
   save(s); if (process.env.PROTOCOL_MODE === 'lost-thread-reply') return; break;
 }
 case 'thread/resume': loaded.add(p.threadId);result={thread:s.threads[p.threadId].thread,model:s.threads[p.threadId].thread.model};break;
 case 'thread/goal/set': {
   if(!loaded.has(p.threadId)){emit({id:request.id,error:{code:-32600,message:'thread not found'}});save(s);return;}
   if(process.env.PROTOCOL_MODE==='first-goal-failure'&&!s.goalFailed){s.goalFailed=true;save(s);emit({id:request.id,error:{code:-32600,message:'temporary setup failure'}});return;}
   const t=s.threads[p.threadId]; t.goal={...(t.goal ?? {}),threadId:p.threadId,...(p.objective === undefined ? {} : {objective:p.objective.trim()}),status:p.status};
   result={goal:t.goal}; break;
 }
 case 'thread/goal/get': result={goal:s.threads[p.threadId].goal}; break;
 case 'turn/start': {
   const t=s.threads[p.threadId];
   const user={type:'userMessage',id:'u-1',clientId:p.clientUserMessageId,content:p.input};
   const agent={type:'agentMessage',id:'a-1',text:'Do not publish this final answer yet',phase:'final_answer'};
   const turn={id:'turn-1',status:process.env.PROTOCOL_MODE === 'active' ? 'inProgress':'completed',items:[user,...(process.env.PROTOCOL_MODE === 'no-work' ? [] : [agent])]};
   if(process.env.PROTOCOL_MODE==='lost-empty-turn-reply'){turn.status='interrupted';turn.items=[];}
   t.thread.turns.push(turn); t.thread.status={type:turn.status==='inProgress'?'active':'idle'};
   save(s);
   if(process.env.PROTOCOL_MODE==='lost-empty-turn-reply') return;
   const events=[{method:'turn/started',params:{threadId:p.threadId,turn}},{method:'item/completed',params:{threadId:p.threadId,turnId:turn.id,item:user}}];
   if (process.env.PROTOCOL_MODE !== 'no-work') events.push({method:'item/completed',params:{threadId:p.threadId,turnId:turn.id,item:agent}});
   if (process.env.PROTOCOL_MODE === 'approval') events.push({id:'server-approval',method:'item/commandExecution/requestApproval',params:{threadId:p.threadId,turnId:turn.id}});
   if (process.env.PROTOCOL_MODE !== 'lost-turn-reply') events.push({id:request.id,result:{turn}});
   process.stdout.write(events.map(v=>JSON.stringify(v)).join('\n')+'\n'); return;
 }
 case 'thread/read': if(!s.threads[p.threadId]||process.env.PROTOCOL_MODE==='archive-unreadable'&&s.threads[p.threadId].archived){save(s);emit({id:request.id,error:{code:-32600,message:'thread not found'}});return;} if(process.env.PROTOCOL_MODE==='exit-once-read'&&!s.exited){s.exited=true;save(s);process.exit(1);} result={thread:{...s.threads[p.threadId].thread,...(!loaded.has(p.threadId)?{status:{type:'notLoaded'}}:{})}}; break;
 case 'thread/turns/list': result={data:s.threads[p.threadId].thread.turns}; break;
 case 'turn/interrupt': {
   const t=s.threads[p.threadId].thread;t.turns.find(v=>v.id===p.turnId).status='interrupted';t.status={type:'idle'};result={};break;
 }
 case 'thread/archive': loaded.delete(p.threadId);s.threads[p.threadId].archived=true;s.threads[p.threadId].thread.status={type:'notLoaded'}; result={};break;
 case 'crash': process.exit(1);
 default: emit({id:request.id,error:{code:-32601,message:'unsupported '+request.method}});return;
 }
 save(s);emit({id:request.id,result});
});
`;

async function fixture(t, mode = '') {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'goal-captured-'));
  const server = path.join(directory, 'server.mjs');
  const state = path.join(directory, 'protocol.json');
  await writeFile(server, serverSource);
  const packet = path.join(directory, 'handoff.md');
  const request = path.join(directory, 'request.json');
  await writeFile(packet, 'The approved handoff has exact content.');
  await writeFile(request, '{"work":"Continue the approved unit"}\n');
  const objective = 'Complete approved work';
  const intent = { id:goalDigest('launch-1'),goalId:'goal-1',unit:'unit-1',cwd:directory,objective,objectiveDigest:goalDigest(objective),
    packet:{path:packet,digest:goalDigest(await readFile(packet))},request:{path:request,digest:goalDigest(await readFile(request))} };
  const options = {stateRoot:directory,command:process.execPath,args:[server],model:'fixture-model',effort:'high',
    env:{PROTOCOL_STATE:state,PROTOCOL_MODE:mode},timeoutMs:mode.startsWith('lost-')?1000:3000,pollMs:1};
  const runtimes=[];
  const create = extra => { const runtime=createCodexGoalRuntime({...options,...extra});runtimes.push(runtime);return runtime; };
  t.after(async()=>{ for(const r of runtimes) await r.dispose(); await rm(directory,{recursive:true,force:true}); });
  const journal = async () => {
    const folder=path.join(directory,'managed-goals','goal-1','native');
    const file=(await readdir(folder)).find(name=>name.endsWith('.json'));
    return JSON.parse(await readFile(path.join(folder,file),'utf8'));
  };
  return {directory,intent,options,create,journal,state:async()=>JSON.parse(await readFile(state,'utf8')),stateFile:state};
}

test('captured native goal binds packet and request, holds output, and suspends before release',async t=>{
  const f=await fixture(t,'active'); const runtime=f.create();
  assert.equal((await runtime.observe(f.intent)).status,'not-started');
  const result=await runtime.start(f.intent);
  assert.equal(result.status,'started');
  assert.equal(result.receipt.packetRead,true);
  assert.equal(result.receipt.workStarted,true);
  assert.equal(result.receipt.nativeRequestId,'turn-1');
  assert.equal('output' in result,false);
  const journal=await f.journal();
  assert.equal(journal.output[0].text,'Do not publish this final answer yet');
  const state=await f.state();
  assert.ok(state.threads['thread-1'].goal.objective.includes('The approved handoff has exact content.'));
  assert.ok(state.threads['thread-1'].goal.objective.includes('Continue the approved unit'));
  const nativeObjective=state.threads['thread-1'].goal.objective;
  assert.equal(nativeObjective,nativeObjective.trim());
  assert.ok(nativeObjective.includes(await readFile(f.intent.request.path,'utf8')));
  assert.ok(nativeObjective.endsWith('End of immutable input.'));
  assert.equal(state.threads['thread-1'].thread.turns[0].items[0].content[0].text,nativeObjective);
  await assert.rejects(runtime.release(result.receipt),/quiescent/);
  assert.deepEqual(await runtime.suspend({id:'suspend-1',receipt:result.receipt,reason:'unit is delivered'}),{suspended:true});
  assert.deepEqual(await runtime.release(result.receipt),{released:true});
  const calls=(await f.state()).calls.map(v=>v.method);
  assert.ok(calls.indexOf('turn/interrupt')<calls.indexOf('thread/archive'));
  assert.equal((await f.state()).threads['thread-1'].thread.status.type,'notLoaded');
});

test('native submission without actual model work cannot prove receipt',async t=>{
  const f=await fixture(t,'no-work'); const runtime=f.create();
  const result=await runtime.start(f.intent);
  assert.equal(result.status,'stopped');assert.equal(result.receipt,undefined);
  assert.match(result.reason,/without verifiable/);
  assert.equal((await runtime.observe(f.intent)).status,'stopped');
  assert.equal((await f.state()).threads['thread-1'].goal.status,'paused');
  assert.equal((await f.state()).calls.filter(v=>v.method==='turn/start').length,1);
});

test('verified durable release survives an inaccessible archived thread without reconnecting', async t => {
  const f = await fixture(t); let runtime = f.create();
  const started = await runtime.start(f.intent);
  await runtime.suspend({ id: 'release-ready', receipt: started.receipt, reason: 'verified continuation' });
  assert.deepEqual(await runtime.release(started.receipt), { released: true });
  assert.equal((await f.journal()).released, true);
  await runtime.dispose();
  const state = await f.state();
  delete state.threads[started.receipt.sessionId];
  await writeFile(f.stateFile, JSON.stringify(state));
  runtime = f.create();
  assert.deepEqual(await runtime.release(started.receipt), { released: true });
  assert.deepEqual(await runtime.release({ ...started.receipt, nativeStatus: 'complete' }), { released: true });
  for (const receipt of [{ ...started.receipt, sessionId: 'other' }, { ...started.receipt, cwd: '/other' },
    { ...started.receipt, packetDigest: goalDigest('different packet') }]) {
    await assert.rejects(runtime.release(receipt), { code: 'GOAL_NATIVE_UNVERIFIED' });
  }
  assert.deepEqual((await f.state()).calls, state.calls);
});

test('archive acknowledgment and thread-not-found do not invent a verified release', async t => {
  const f = await fixture(t, 'archive-unreadable'); let runtime = f.create();
  const started = await runtime.start(f.intent);
  await runtime.suspend({ id: 'release-ready', receipt: started.receipt, reason: 'verified continuation' });
  await assert.rejects(runtime.release(started.receipt), /thread not found/);
  assert.equal((await f.journal()).releaseIntent, true);
  assert.notEqual((await f.journal()).released, true);
  await runtime.dispose(); runtime = f.create();
  await assert.rejects(runtime.release(started.receipt), /thread not found/);
  assert.notEqual((await f.journal()).released, true);
  assert.equal((await f.state()).calls.filter(call => call.method === 'thread/archive').length, 1);
});

test('lost turn response reconciles exact user message across a fresh protocol connection',async t=>{
  const f=await fixture(t,'lost-turn-reply');let runtime=f.create();
  assert.equal((await runtime.start(f.intent)).status,'ended');
  await runtime.dispose();runtime=f.create();
  const recovered=await runtime.observe(f.intent);
  assert.equal(recovered.status,'ended');
  assert.equal(recovered.receipt.nativeRequestId,'turn-1');
  assert.equal((await f.state()).calls.filter(v=>v.method==='turn/start').length,1);
  const s=await f.state();s.threads['thread-1'].goal.objective='different goal';await writeFile(f.stateFile,JSON.stringify(s));
  await assert.rejects(runtime.observe(f.intent),/differs from the saved launch/);
});

test('lost thread creation stops without duplicate creation and requires authorized empty-thread adoption',async t=>{
  const f=await fixture(t,'lost-thread-reply');let runtime=f.create();
  assert.equal((await runtime.start(f.intent)).status,'stopped');
  await runtime.dispose();runtime=f.create();
  assert.equal((await runtime.observe(f.intent)).status,'stopped');
  await assert.rejects(runtime.recoverThread({intent:f.intent,threadId:'thread-1',userInputRef:'claimed'}),/provenance verifier/);
  const recovery=f.create({authorizeRecovery:async({intent,threadId,userInputRef})=>({authorized:true,intentId:intent.id,threadId,userInputRef})});
  assert.deepEqual(await recovery.recoverThread({intent:f.intent,threadId:'thread-1',userInputRef:'verified-user:1'}),{adopted:true,threadId:'thread-1'});
  assert.deepEqual(await recovery.recoverThread({intent:f.intent,threadId:'thread-1',userInputRef:'verified-user:1'}),{adopted:true,threadId:'thread-1'});
  await assert.rejects(recovery.recoverThread({intent:f.intent,threadId:'thread-1',userInputRef:'different-approval'}),/only an uncertain/);
  assert.equal((await recovery.start(f.intent)).status,'ended');
  assert.equal((await f.state()).calls.filter(v=>v.method==='thread/start').length,1);
  assert.equal((await f.journal()).recovery.kind,'authorized-idle-thread-adoption');
});

test('external native pause is distinguished from a replayed supervisor suspension', async t => {
  const f = await fixture(t, 'active'); const runtime = f.create();
  const { receipt } = await runtime.start(f.intent);
  const state = await f.state();
  state.threads['thread-1'].goal.status = 'paused';
  await writeFile(f.stateFile, JSON.stringify(state));
  const suspension = { id: 'transfer-1', receipt, reason: 'Unit accepted' };
  const observed = await runtime.suspend(suspension);
  assert.equal(observed.suspended, true);
  assert.equal(observed.stopped, true);
  assert.match(observed.reason, /paused/);
  assert.equal((await f.state()).threads['thread-1'].thread.status.type, 'idle');
  assert.deepEqual(await runtime.suspend(suspension), observed);
});

test('native approval requests stop and are never blanket approved',async t=>{
  const f=await fixture(t,'approval');const runtime=f.create();
  assert.equal((await runtime.start(f.intent)).status,'stopped');
  await runtime.wait();
  const replies=(await f.state()).replies;
  assert.equal(replies.length,1);assert.equal(replies[0].error.code,-32000);assert.equal(replies[0].result,undefined);
  assert.equal((await f.state()).threads['thread-1'].goal.status,'paused');
  assert.equal((await f.state()).threads['thread-1'].thread.status.type,'idle');
});

test('protocol process exit rejects both pending and subsequent requests',async t=>{
  const f=await fixture(t);const connection=await createJsonRpcProcess(f.options.command,f.options.args,{env:f.options.env,timeoutMs:3000});
  t.after(()=>connection.close());
  await assert.rejects(connection.request('crash',{}),/exited/);
  assert.equal(connection.isClosed(),true);
  await assert.rejects(connection.request('thread/read',{threadId:'unavailable'}),/exited/);
});


test('native goal completion does not invalidate the original custody receipt',async t=>{
  const f=await fixture(t,'active');const runtime=f.create();
  const original=await runtime.start(f.intent);
  const state=await f.state();state.threads['thread-1'].goal.status='complete';await writeFile(f.stateFile,JSON.stringify(state));
  assert.equal((await runtime.observe(f.intent)).receipt.nativeStatus,'complete');
  assert.deepEqual(await runtime.suspend({id:'same-custody',receipt:original.receipt,reason:'handoff'}),{suspended:true});
  assert.deepEqual(await runtime.release(original.receipt),{released:true});
});

test('dead native connection is replaced only for read-only reconciliation',async t=>{
  const f=await fixture(t,'exit-once-read');const runtime=f.create();
  assert.equal((await runtime.start(f.intent)).status,'unknown');
  assert.equal((await runtime.observe(f.intent)).status,'ended');
  const calls=(await f.state()).calls;
  assert.equal(calls.filter(v=>v.method==='thread/start').length,1);
  assert.equal(calls.filter(v=>v.method==='turn/start').length,1);
  assert.equal(calls.filter(v=>v.method==='initialize').length,2);
});


test('pre-turn setup restart resumes the exact saved thread before native mutations',async t=>{
  const f=await fixture(t,'first-goal-failure');let runtime=f.create();
  assert.equal((await runtime.start(f.intent)).status,'stopped');
  assert.equal((await f.journal()).phase,'thread-created');
  await runtime.dispose();runtime=f.create();
  assert.equal((await runtime.observe(f.intent)).status,'not-started');
  assert.equal((await runtime.start(f.intent)).status,'ended');
  const calls=(await f.state()).calls;
  assert.equal(calls.filter(v=>v.method==='thread/start').length,1);
  assert.equal(calls.filter(v=>v.method==='thread/resume').length,1);
  assert.equal(calls.filter(v=>v.method==='turn/start').length,1);
});

test('native start/read timestamp difference does not change the exact thread incarnation',async t=>{
  const f=await fixture(t,'timestamp-delta');let runtime=f.create();
  const original=await runtime.start(f.intent);
  assert.equal(original.status,'ended');
  assert.equal(original.receipt.incarnationId,original.receipt.sessionId);
  assert.notEqual((await f.journal()).createdAt,(await f.state()).threads['thread-1'].thread.createdAt);
  await runtime.dispose();runtime=f.create();
  assert.equal((await runtime.observe(f.intent)).receipt.incarnationId,original.receipt.incarnationId);
  assert.deepEqual(await runtime.suspend({id:'timestamp-stable',receipt:original.receipt,reason:'handoff'}),{suspended:true});
  assert.deepEqual(await runtime.release(original.receipt),{released:true});
  assert.equal((await f.state()).calls.filter(v=>v.method==='turn/start').length,1);
});

test('lost submission receipt with an empty interrupted turn stops durably without another launch',async t=>{
  const f=await fixture(t,'lost-empty-turn-reply');let runtime=f.create();
  const result=await runtime.start(f.intent);
  assert.equal(result.status,'stopped');assert.equal(result.receipt,undefined);
  assert.match(result.reason,/without an exact request receipt/);
  const journal=await f.journal();
  assert.equal(journal.turnId,undefined);assert.equal(journal.verifiedReceipt,undefined);
  assert.deepEqual(journal.unresolvedTurnIds,['turn-1']);
  assert.equal(journal.suspension.state,'suspended');
  assert.equal((await f.state()).threads['thread-1'].goal.status,'paused');
  await runtime.dispose();runtime=f.create();
  assert.deepEqual(await runtime.observe(f.intent),result);
  assert.deepEqual(await runtime.start(f.intent),result);
  const calls=(await f.state()).calls;
  assert.equal(calls.filter(v=>v.method==='thread/start').length,1);
  assert.equal(calls.filter(v=>v.method==='turn/start').length,1);
});
