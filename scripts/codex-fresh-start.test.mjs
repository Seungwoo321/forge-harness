import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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

const digest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
async function deploymentFixture(t){
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'codex-hook-deployment-')));
 const deployed=path.join(root,'deployment'),lib=path.join(deployed,'lib'),worktree=path.join(root,'worktree');
 const source=path.join(root,'hooks.json'),runtime=path.join(root,'node'),binding=path.join(root,'capsule','startup-binding.json');
 await Promise.all([mkdir(lib,{recursive:true}),mkdir(worktree)]);
 t.after(async()=>{await chmod(deployed,0o700);await chmod(lib,0o700);await rm(root,{recursive:true,force:true});});
 const relatives=['codex-startup-context-hook.mjs','lib/fresh-session-job.mjs','lib/sqlite-work-state.mjs'];
 const modules=Object.fromEntries(relatives.map(name=>[name,digest(name)]));
 const command=['/usr/bin/env','-i',runtime,path.join(deployed,relatives[0]),binding].map(value=>"'"+value+"'").join(' ');
 const bytes=JSON.stringify({fixture:command});
 await writeFile(source,bytes);
 await writeFile(runtime,'runtime fixture',{mode:0o700});
 for(const relative of relatives)await writeFile(path.join(deployed,relative),relative,{mode:0o400});
 const manifest={schema:'harness.codex-hook-deployment/1',runtime:{path:runtime,digest:digest('runtime fixture'),version:'24.21.0'},source:{path:source,digest:digest(bytes)},binding,modules};
 const manifestFile=path.join(deployed,'deployment-pin.json');
 const manifestPins=async value=>{
  await chmod(deployed,0o700);
  await rm(manifestFile,{force:true});
  const contents=JSON.stringify(value);
  await writeFile(manifestFile,contents,{mode:0o400});
  await chmod(lib,0o500);await chmod(deployed,0o500);
  return {...definition,sourcePath:source,command,deployment:{root:deployed,manifestDigest:digest(contents)}};
 };
 const pinned=await manifestPins(manifest);
 const hook={...trusted,sourcePath:source,command};
 return {root,worktree,source,runtime,deployed,lib,relatives,manifest,manifestPins,pinned,listing:(fields={})=>({data:[{cwd:worktree,errors:[],hooks:[{...hook,...fields}]}]})};
}

test('adapter only requests an isolated fresh thread and checks its loaded hook, without sending a turn',async t=>{
 const f=await deploymentFixture(t);
 const cwd=f.worktree,seen=[];
 const rpc=async(method,params)=>{
  seen.push({method,params});
  if(method==='hooks/list')return f.listing();
  if(['thread/start','thread/read'].includes(method))return {thread:{id:'fresh-thread',cwd}};
  assert.fail('unexpected '+method);
 };
 const adapter=createCodexFreshStartAdapter({rpc,definition:f.pinned,formerSession:'previous'});
 assert.deepEqual(await adapter.startFresh({worktree:cwd}),{runtime:'codex-app-server',sessionId:'fresh-thread',worktree:cwd,source:'startup'});
 assert.deepEqual(seen,[
  {method:'hooks/list',params:{cwds:[cwd]}},
  {method:'thread/start',params:{cwd,approvalPolicy:'never',sandbox:'read-only',ephemeral:true}},
  {method:'thread/read',params:{threadId:'fresh-thread',includeTurns:false}},
  {method:'hooks/list',params:{threadId:'fresh-thread'}},
 ]);
});

test('untrusted preflight never starts; wrong or modified loaded thread never binds',async t=>{
 const f=await deploymentFixture(t),cwd=f.worktree;
 for(const mode of ['untrusted','same-thread','wrong-worktree','changed-loaded-hook']){
  const seen=[];
  const rpc=async(method,params)=>{
   seen.push(method);
   if(method==='hooks/list')return f.listing({trustStatus:mode==='untrusted'?'untrusted':
    params.threadId&&mode==='changed-loaded-hook'?'modified':'trusted'});
   return {thread:{id:mode==='same-thread'?'previous':'fresh-thread',cwd:mode==='wrong-worktree'?'/wrong':cwd}};
  };
  const adapter=createCodexFreshStartAdapter({rpc,definition:f.pinned,formerSession:'previous'});
  await assert.rejects(adapter.startFresh({worktree:cwd}),/untrusted|did not observe/);
  assert.equal(seen.includes('thread/start'),mode!=='untrusted');
  assert.equal(seen.some(item=>item.startsWith('turn/')),false);
 }
});


const drift={code:'CODEX_FRESH_DEPLOYMENT_UNVERIFIED'};
test('missing pin or unrelated command cannot reach the native host',async t=>{
 const f=await deploymentFixture(t);
 for(const pinned of [definition,{...f.pinned,command:f.pinned.command+' extra'}, {...f.pinned,deployment:{...f.pinned.deployment,manifestDigest:digest('wrong')}}]){
  const adapter=createCodexFreshStartAdapter({rpc:()=>assert.fail('host was contacted'),definition:pinned,formerSession:'previous'});
  await assert.rejects(adapter.preflight({worktree:f.worktree}),drift);
 }
 const unsupported=await f.manifestPins({...f.manifest,runtime:{...f.manifest.runtime,version:'22.14.0'}});
 const adapter=createCodexFreshStartAdapter({rpc:()=>assert.fail('host was contacted'),definition:unsupported,formerSession:'previous'});
 await assert.rejects(adapter.startFresh({worktree:f.worktree}),drift);
});

test('approved hook bytes, dependencies, runtime and source must all match the separate manifest pin',async t=>{
 for(const relative of ['source','runtime','dependency','alias','writable']){
  await t.test(relative,async t=>{
   const f=await deploymentFixture(t);
   if(relative==='source')await writeFile(f.source,'changed');
   else if(relative==='runtime')await writeFile(f.runtime,'changed');
   else{
    const file=path.join(f.deployed,f.relatives[1]);
    if(relative==='writable')await chmod(file,0o600);
    else if(relative==='alias'){
     await chmod(f.lib,0o700);await rm(file);
     await symlink(path.join(f.deployed,f.relatives[2]),file);await chmod(f.lib,0o500);
    }else{
     await chmod(file,0o600);await writeFile(file,'changed');await chmod(file,0o400);
    }
   }
   const adapter=createCodexFreshStartAdapter({rpc:()=>assert.fail('host was contacted'),definition:f.pinned,formerSession:'previous'});
   await assert.rejects(adapter.startFresh({worktree:f.worktree}),drift);
  });
 }
});

test('changed payload during trusted-listing call prevents creating the native thread',async t=>{
 const f=await deploymentFixture(t),seen=[];
 const adapter=createCodexFreshStartAdapter({rpc:async method=>{
  seen.push(method);
  await writeFile(f.runtime,'changed while listing');
  return f.listing();
 },definition:f.pinned,formerSession:'previous'});
 await assert.rejects(adapter.startFresh({worktree:f.worktree}),drift);
 assert.deepEqual(seen,['hooks/list']);
});


test('drift while observing the new read-only thread yields no bound identity or first turn',async t=>{
 const f=await deploymentFixture(t),seen=[];
 const adapter=createCodexFreshStartAdapter({rpc:async (method,params)=>{
  seen.push(method);
  if(method==='hooks/list'){
   if(params.threadId)await writeFile(f.source,'changed after creation');
   return f.listing();
  }
  return {thread:{id:'fresh-thread',cwd:f.worktree}};
 },definition:f.pinned,formerSession:'previous'});
 await assert.rejects(adapter.startFresh({worktree:f.worktree}),drift);
 assert.deepEqual(seen,['hooks/list','thread/start','thread/read','hooks/list']);
});
