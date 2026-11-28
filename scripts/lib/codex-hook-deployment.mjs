import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { supportsSqliteWorkStateNode } from './sqlite-work-state.mjs';

const modules=['codex-startup-context-hook.mjs','lib/fresh-session-job.mjs','lib/sqlite-work-state.mjs'];
const hash=/^sha256:[a-f0-9]{64}$/;
const absolute=value=>typeof value==='string'&&!/[\x00-\x1f\x7f]/.test(value)&&path.isAbsolute(value)&&path.normalize(value)===value;
const sha=value=>typeof value==='string'&&hash.test(value);
const keys=(value,expected)=>value&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).sort().join('|')===expected.sort().join('|');
const reject=()=>{throw Object.assign(new Error('startup deployment does not match reviewed files'),{code:'CODEX_FRESH_DEPLOYMENT_UNVERIFIED'});};
const quoted=value=>"'"+value.replaceAll("'","'\\''")+"'";
const outside=(root,target)=>{
 const relative=path.relative(root,target);
 return relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative);
};
const snapshot=(x,y)=>['dev','ino','mode','uid','nlink','size','mtimeNs','ctimeNs'].every(key=>x[key]===y[key]);

async function approvedDirectory(directory) {
 if(!absolute(directory)||await realpath(directory)!==directory)reject();
 const stat=await lstat(directory,{bigint:true});
 if(!stat.isDirectory()||stat.uid!==BigInt(process.getuid?.()??-1)||(stat.mode&0o277n)!==0n)reject();
 return stat;
}
async function digestFile(filename,expected,{max,immutable=false,collect=false,executable=false}) {
 if(!absolute(filename)||!sha(expected)||await realpath(filename)!==filename)reject();
 const handle=await open(filename,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const prior=await handle.stat({bigint:true});
  if(!prior.isFile()||prior.nlink!==1n||prior.size<1n||prior.size>BigInt(max)||
    (immutable&&(prior.uid!==BigInt(process.getuid?.()??-1)||(prior.mode&0o277n)!==0n))||
    (executable&&(prior.mode&0o111n)===0n))reject();
  const digest=createHash('sha256'),buffer=Buffer.alloc(Math.min(65536,Number(prior.size))),pieces=[];
  let offset=0;
  while(offset<Number(prior.size)){
   const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,Number(prior.size)-offset),offset);
   if(!bytesRead)reject();
   const chunk=buffer.subarray(0,bytesRead);
   digest.update(chunk);
   if(collect)pieces.push(Buffer.from(chunk));
   offset+=bytesRead;
  }
  if('sha256:'+digest.digest('hex')!==expected||!snapshot(prior,await handle.stat({bigint:true}))||
    !snapshot(prior,await lstat(filename,{bigint:true})))reject();
  if(collect)return Buffer.concat(pieces).toString('utf8');
 }finally{await handle.close();}
}

export async function verifyCodexHookDeployment({worktree,definition}) {
 try{
  const deployment=definition?.deployment;
  if(!keys(deployment,['root','manifestDigest'])||!absolute(worktree)||await realpath(worktree)!==worktree||
    !absolute(deployment.root)||!outside(worktree,deployment.root)||!outside(deployment.root,worktree))reject();
  const root=deployment.root;
  const lib=path.join(root,'lib');
  const rootBefore=await approvedDirectory(root),libBefore=await approvedDirectory(lib);
  const manifest=JSON.parse(await digestFile(path.join(root,'deployment-pin.json'),deployment.manifestDigest,
   {max:8192,immutable:true,collect:true}));
  if(!keys(manifest,['schema','runtime','source','binding','modules'])||manifest.schema!=='harness.codex-hook-deployment/1'||
    !keys(manifest.runtime,['path','digest','version'])||!supportsSqliteWorkStateNode(manifest.runtime.version)||!keys(manifest.source,['path','digest'])||!keys(manifest.modules,[...modules])||
    manifest.source.path!==definition.sourcePath||
    !absolute(manifest.runtime.path)||!outside(worktree,manifest.runtime.path)||
    !absolute(manifest.binding)||path.basename(manifest.binding)!=='startup-binding.json'||
    !outside(worktree,manifest.binding)||!outside(root,manifest.binding))reject();
  const expectedCommand=['/usr/bin/env','-i',manifest.runtime.path,path.join(root,modules[0]),manifest.binding].map(quoted).join(' ');
  if(definition.command!==expectedCommand)reject();
  await digestFile(manifest.source.path,manifest.source.digest,{max:1048576});
  await digestFile(manifest.runtime.path,manifest.runtime.digest,{max:256*1024*1024,executable:true});
  for(const relative of modules){
   await digestFile(path.join(root,relative),manifest.modules[relative],{max:1048576,immutable:true});
  }
  if(!snapshot(rootBefore,await approvedDirectory(root))||!snapshot(libBefore,await approvedDirectory(lib)))reject();
 }catch{reject();}
}
