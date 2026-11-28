#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run=promisify(execFile);
const fail=message=>{throw Object.assign(new Error(message),{code:'PLUGIN_PAYLOAD_INVALID'});};
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);

async function inspectRoot(root){
 if(!path.isAbsolute(root??'')||await realpath(root)!==root)fail('a canonical absolute payload root is required');
 const file=async(relative)=>{
  if(typeof relative!=='string'||!relative||path.isAbsolute(relative)||relative.split('/').includes('..'))fail('invalid payload path');
  const name=path.resolve(root,relative);
  if(name!==await realpath(name))fail('payload entries must not use symbolic links');
  return name;
 };
 const regular=async relative=>{
  const name=await file(relative);
  if(!(await stat(name)).isFile())fail('expected a regular payload file');
  return name;
 };
 const json=async relative=>JSON.parse(await readFile(await regular(relative),'utf8'));
 const manifest=await json('package.json');
 const codex=await json('.codex-plugin/plugin.json'),claude=await json('.claude-plugin/plugin.json');
 const codexMarket=await json('.agents/plugins/marketplace.json'),claudeMarket=await json('.claude-plugin/marketplace.json');
 const es=[codexMarket.plugins,claudeMarket.plugins];
 if(!manifest.name||!/^\d+\.\d+\.\d+$/.test(manifest.version)||codex.name!==manifest.name||claude.name!==manifest.name||
    [codex.version,claude.version].some(version=>version!==manifest.version) ||
    es.some(entries=>!Array.isArray(entries)||entries.length!==1||entries[0].name!==manifest.name||entries[0].version!==manifest.version))
  fail('package, plugin and marketplace identity or version disagrees');
 if(!object(es[0][0].source)||es[0][0].source.source!=='local'||es[0][0].source.path!=='./'||es[1][0].source!=='./')
  fail('marketplace does not use the standalone local payload');
 const assets=codex.interface?.screenshots;
 if(!Array.isArray(assets))fail('invalid declared plugin assets');
 for(const asset of [codex.interface.composerIcon,codex.interface.logo,...assets]){
  if(typeof asset!=='string'||!/^\.\/assets\/[^/]+\.(svg|png)$/.test(asset))fail('invalid declared plugin asset');
  await regular(asset);
 }
 for(const directory of new Set([codex.skills,claude.skills??'./skills/'])){
  const entries=await readdir(await file(directory),{withFileTypes:true});
  if(!entries.some(entry=>entry.isDirectory()))fail('declared skills directory contains no skills');
  for(const entry of entries){
   if(entry.isSymbolicLink())fail('skills must not use symbolic links');
   if(entry.isDirectory())await regular(path.join(directory,entry.name,'SKILL.md'));
  }
 }
 const declared=[...(Array.isArray(codex.hooks)?codex.hooks:[codex.hooks]),
  ...(Array.isArray(claude.hooks)?claude.hooks:[claude.hooks]),'hooks/hooks.json'];
 for(const entry of new Set(declared)){
  const config=await json(entry);
  if(!object(config.hooks)||!Object.keys(config.hooks).length)fail('invalid declared plugin hooks');
  // This command is intentionally provisioned by a separately reviewed fixed capsule,
  // not run automatically by standard Claude or Codex installation.
  if(JSON.stringify(config).includes('codex-startup-context-hook.mjs'))
   fail('SQLite startup requires separate opt-in and must not be installed as an ambient hook');
  for(const groups of Object.values(config.hooks)){
   if(!Array.isArray(groups)||!groups.length)fail('invalid declared hook groups');
   for(const group of groups){
    if(!Array.isArray(group?.hooks)||!group.hooks.length)fail('invalid declared hook commands');
    for(const hook of group.hooks){
     // Verify the current fixed Node command declarations without executing their shell text.
     const match=hook?.type==='command'&&typeof hook.command==='string'&&
      /^node "\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT(?::-\$PLUGIN_ROOT)?)\}\/(scripts\/[a-z0-9/-]+\.mjs)"$/.exec(hook.command);
     if(!match)fail('unsupported declared hook command');
     await regular(match[1]);
    }
   }
  }
 }
 const scripts={};
 for(const name of ['unit','codex-startup-context-hook','lib/sqlite-work-state','lib/fresh-session-job'])
  scripts[name]=await regular('scripts/'+name+'.mjs');
 return {version:manifest.version,engine:manifest.engines?.node,scripts};
}

export async function verifyPluginPayload(root,{expectedVersion}={}){
 if(expectedVersion!==undefined&&(typeof expectedVersion!=='string'||!/^\d+\.\d+\.\d+$/.test(expectedVersion)))
  fail('an expected package version is required in major.minor.patch form');
 const {version,engine,scripts}=await inspectRoot(root);
 if(expectedVersion!==undefined&&version!==expectedVersion)fail('payload does not match the expected package version');
 const {openSqliteWorkState,sqliteNodeEngine,supportsSqliteWorkStateNode}=await import(pathToFileURL(scripts['lib/sqlite-work-state']));
 if(engine!==sqliteNodeEngine||!supportsSqliteWorkStateNode(process.versions.node))fail('payload engine disagrees with its SQLite runtime');
 const {createFreshJobLifecycle,freshJobId}=await import(pathToFileURL(scripts['lib/fresh-session-job']));
 const temp=await realpath(await mkdtemp(path.join(os.tmpdir(),'plugin-payload-')));
 try{
  const worktree=path.join(temp,'workspace'),capsule=path.join(temp,'capsule'),home=path.join(temp,'home');
  await Promise.all([worktree,capsule,home].map(directory=>mkdir(directory,{mode:0o700})));
  const filename=path.join(capsule,'job-state.sqlite'),binding=path.join(capsule,'startup-binding.json');
  const inputs={jobId:freshJobId('payload-fixture','next'),goalId:'payload-fixture',unitId:'next',formerSession:'previous-fixture-id',worktree,
   toBe:{path:'docs/spec.md',anchor:'fixture',revision:'a'.repeat(40)},base:{ref:'refs/heads/release-fixture',commit:'b'.repeat(40)},
   gap:'check standalone payload',nextAction:'verify fixture',scope:['scripts'],checks:['offline verification'],evidence:[],dependencies:[]};
  const worker={sessionId:'standalone-fixture-worker',runtime:'codex-app-server',source:'startup',worktree};
  const operation='fixture-launch';
  const store=await openSqliteWorkState(filename,{initialize:true});
  try{
   const lifecycle=createFreshJobLifecycle({store});
   await lifecycle.launch({input:inputs,operation,observeSource:async()=>inputs,adapter:{startFresh:async()=>worker}});
   const expected=lifecycle.projectStartup({jobId:inputs.jobId,operation,worker});
   await writeFile(binding,JSON.stringify({schema:'harness.codex-startup-binding/1',jobId:inputs.jobId,operation,
    sessionId:worker.sessionId,worktree,maxPacketBytes:4096}),{mode:0o600});
   // Match the isolated gate's offline OpenSSL startup without inheriting host configuration.
   const env={PATH:'/usr/bin:/bin',HOME:home,CODEX_HOME:home,TMPDIR:temp,OPENSSL_CONF:'/dev/null'};
   const child=async (script,args,input)=>{
    // The capsule hook accepts one fixed read-only argument and JSON event on stdin.
    const options={cwd:worktree,env,timeout:5000,maxBuffer:64*1024};
    if(input===undefined)return run(process.execPath,[scripts[script],...args],options);
    return new Promise((resolve,reject)=>{
     const process_=execFile(process.execPath,[scripts[script],...args],options,(error,stdout,stderr)=>
      error?reject(error):resolve({stdout,stderr}));
     process_.stdin.on('error',reject);
     process_.stdin.end(JSON.stringify(input));
    });
   };
   const before=await readFile(filename);
   const hook=await child('codex-startup-context-hook',[binding],{hook_event_name:'SessionStart',source:'startup',
    session_id:worker.sessionId,cwd:worktree});
   if(hook.stderr||JSON.parse(hook.stdout).hookSpecificOutput?.additionalContext!==expected.json)
    fail('standalone hook did not produce the exact bounded packet');
   const status=async()=>{
    const {stdout,stderr}=await child('unit',['work-state','startup-status','--state-db',filename,'--job-id',inputs.jobId]);
    if(stderr)fail('standalone operator command produced unexpected diagnostics');
    return JSON.parse(stdout.trim().split('\n').at(-1).slice(7)).startup;
   };
   if((await status()).phase!=='worker-bound'||!before.equals(await readFile(filename)))
    fail('standalone read-only commands modified state or confused binding with acknowledgment');
   // Explicit fixture acknowledgment is not an observed native startup or real model consumption.
   lifecycle.acknowledge({jobId:inputs.jobId,operation,worker,packetDigest:expected.digest});
   const receipt=await status();
   if(receipt.phase!=='digest-acknowledged'||receipt.receipt?.digest!==expected.digest)
    fail('standalone operator command did not verify the recorded fixture digest');
   return {kind:'offline-fixture',version,node:process.version,packetBytes:expected.bytes,
    readOnly:true,explicitFixtureAcknowledgment:true,nativeTrustObserved:false,installed:false};
  }finally{store.close();}
 }finally{await rm(temp,{recursive:true,force:true});}
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{
  if(process.argv.length!==6||process.argv[2]!=='--plugin-root'||process.argv[4]!=='--expected-version')
   fail('Usage: verify-plugin-payload --plugin-root <absolute-directory> --expected-version <major.minor.patch>');
  console.log(JSON.stringify(await verifyPluginPayload(process.argv[3],{expectedVersion:process.argv[5]})));
 }catch(error){
  console.error(error.code==='PLUGIN_PAYLOAD_INVALID'?error.message:'Offline payload verification failed');
  process.exitCode=1;
 }
}
