import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexFreshStartAdapter, verifyCodexFreshHook } from './lib/codex-fresh-start.mjs';

const cwd='/workspace/selected', sourcePath='/workspace/.codex/hooks.json';
const definition={source:'project',sourcePath,key:'exact-key',hash:'sha256:'+'a'.repeat(64),command:'/controlled/node /controlled/hook.mjs'};
const trusted={enabled:true,async:false,eventName:'sessionStart',trustStatus:'trusted',isManaged:false,handlerType:'command',
 matcher:'^startup$',key:definition.key,currentHash:definition.hash,sourcePath,source:definition.source,command:definition.command};
const listing=(hooks=[trusted],errors=[])=>({data:[{cwd,hooks,errors}]});

test('native freshness gate requires sole reviewed synchronous startup hook',()=>{
 assert.deepEqual(verifyCodexFreshHook(listing(),{cwd,definition}),{key:definition.key,hash:definition.hash});
 for(const changed of [{trustStatus:'untrusted'},{trustStatus:'modified'},{async:true},{isManaged:true},{key:'different'},
  {sourcePath:'/different/hooks.json'},{currentHash:'sha256:'+'b'.repeat(64)},{matcher:'startup|resume'},{enabled:false}]){
  assert.throws(()=>verifyCodexFreshHook(listing([{...trusted,...changed}]),{cwd,definition}),{code:'CODEX_FRESH_HOOK_UNVERIFIED'});
 }
 assert.throws(()=>verifyCodexFreshHook(listing([trusted,{...trusted,key:'another'}]),{cwd,definition}),/exactly one/);
 assert.throws(()=>verifyCodexFreshHook(listing([trusted],[{}]),{cwd,definition}),/absent or ambiguous/);
 assert.throws(()=>verifyCodexFreshHook(listing(),{cwd:'/another/workspace',definition}),/absent or ambiguous/);
});

test('adapter only requests an isolated fresh thread and checks its loaded hook, without sending a turn',async()=>{
 const seen=[];
 const rpc=async(method,params)=>{
  seen.push({method,params});
  if(method==='hooks/list')return listing();
  if(['thread/start','thread/read'].includes(method))return {thread:{id:'fresh-thread',cwd}};
  assert.fail('unexpected '+method);
 };
 const adapter=createCodexFreshStartAdapter({rpc,definition,formerSession:'previous'});
 assert.deepEqual(await adapter.startFresh({worktree:cwd}),{runtime:'codex-app-server',sessionId:'fresh-thread',worktree:cwd,source:'startup'});
 assert.deepEqual(seen,[
  {method:'hooks/list',params:{cwds:[cwd]}},
  {method:'thread/start',params:{cwd,approvalPolicy:'never',sandbox:'read-only',ephemeral:true}},
  {method:'thread/read',params:{threadId:'fresh-thread',includeTurns:false}},
  {method:'hooks/list',params:{threadId:'fresh-thread'}},
 ]);
});

test('untrusted preflight never starts; wrong or modified loaded thread never binds',async()=>{
 for(const mode of ['untrusted','same-thread','wrong-worktree','changed-loaded-hook']){
  const seen=[];
  const rpc=async(method,params)=>{
   seen.push(method);
   if(method==='hooks/list')return listing([{...trusted,trustStatus:mode==='untrusted'?'untrusted':
    params.threadId&&mode==='changed-loaded-hook'?'modified':'trusted'}]);
   return {thread:{id:mode==='same-thread'?'previous':'fresh-thread',cwd:mode==='wrong-worktree'?'/wrong':cwd}};
  };
  const adapter=createCodexFreshStartAdapter({rpc,definition,formerSession:'previous'});
  await assert.rejects(adapter.startFresh({worktree:cwd}),/untrusted|did not observe/);
  assert.equal(seen.includes('thread/start'),mode!=='untrusted');
  assert.equal(seen.some(item=>item.startsWith('turn/')),false);
 }
});
