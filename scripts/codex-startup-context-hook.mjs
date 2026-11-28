#!/usr/bin/env node
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { openSqliteWorkState } from './lib/sqlite-work-state.mjs';
import { projectFreshJobStartup } from './lib/fresh-session-job.mjs';

const MAX_EVENT_BYTES=16*1024;
const MAX_BINDING_BYTES=4096;
const runtime='codex-app-server';
const fail=()=>{throw Error('Startup context unavailable for this exact session');};
const identifier=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const sameSnapshot=(x,y)=>['dev','ino','size','mtimeNs','ctimeNs'].every(key=>x[key]===y[key]);

async function privatePath(filename,directory=false){
 if(!path.isAbsolute(filename??'') || await realpath(filename)!==filename)fail();
 const stat=await lstat(filename,{bigint:true});
 if((directory?!stat.isDirectory():!stat.isFile()) || (stat.mode & 0o077n)!==0n ||
    stat.uid!==BigInt(process.getuid?.()??-1))fail();
 return stat;
}

async function loadBoundInput(filename){
 if(path.basename(filename)!=='startup-binding.json')fail();
 const root=path.dirname(filename);
 await privatePath(root,true);
 const prior=await privatePath(filename);
 if(prior.size>BigInt(MAX_BINDING_BYTES))fail();
 const fd=await open(filename,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const current=await fd.stat({bigint:true});
  if(!current.isFile() || !sameSnapshot(prior,current))fail();
  const bytes=Buffer.alloc(Number(current.size)+1);
  let length=0;
  while(length<bytes.length){
   const {bytesRead}=await fd.read(bytes,length,bytes.length-length,length);
   if(!bytesRead)break;
   length+=bytesRead;
  }
  if(length!==Number(current.size) || !sameSnapshot(current,await fd.stat({bigint:true})) ||
    !sameSnapshot(current,await lstat(filename,{bigint:true})))fail();
  return JSON.parse(bytes.subarray(0,length));
 }finally{await fd.close();}
}

async function readEvent(input){
 const chunks=[];
 let length=0;
 for await(const data of input){
  const bytes=Buffer.isBuffer(data)?data:Buffer.from(data);
  length+=bytes.length;
  if(length>MAX_EVENT_BYTES)fail();
  chunks.push(bytes);
 }
 return JSON.parse(Buffer.concat(chunks));
}

async function main([bindingPath,...extra]){
 if(extra.length || typeof bindingPath!=='string')fail();
 const event=await readEvent(process.stdin);
 if(event?.hook_event_name!=='SessionStart' || event.source!=='startup'
    || typeof event.cwd!=='string' || typeof event.session_id!=='string' || !identifier.test(event.session_id))fail();
 const binding=await loadBoundInput(bindingPath);
 if(!binding || Object.keys(binding).sort().join(',')!=='jobId,maxPacketBytes,operation,schema,sessionId,worktree'
   || binding.schema!=='harness.codex-startup-binding/1' || event.session_id!==binding.sessionId ||
   event.cwd!==binding.worktree || await realpath(event.cwd)!==event.cwd ||
   typeof binding.jobId!=='string' || typeof binding.operation!=='string')fail();
 const root=path.dirname(bindingPath);
 const relative=path.relative(event.cwd,root);
 if(relative==='' || (!path.isAbsolute(relative) && !relative.startsWith('..'+path.sep) && relative!=='..'))fail();
 const filename=path.join(root,'job-state.sqlite');
 const prior=await privatePath(filename);
 const store=await openSqliteWorkState(filename,{readOnly:true});
 try{
  if(!sameSnapshot(prior,await privatePath(filename)))fail();
  const {json}=projectFreshJobStartup({store,jobId:binding.jobId,operation:binding.operation,maxPacketBytes:binding.maxPacketBytes,
   worker:{source:event.source,runtime,sessionId:event.session_id,worktree:event.cwd}});
  if(!sameSnapshot(prior,await privatePath(filename)))fail();
  // Host stdout is only the bounded context. Startup output is not an acknowledgment receipt.
  process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:json}})+'\n');
 } finally {store.close();}
}

main(process.argv.slice(2)).catch(()=>{
 process.stderr.write('Startup context unavailable for this exact session.\n');
 process.exitCode=2;
});
