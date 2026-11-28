import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { observeLegacyWorkState } from './work-state-inventory.mjs';

const digest = value => 'sha256:'+createHash('sha256').update(value).digest('hex');
const sha = /^sha256:[a-f0-9]{64}$/;
const allowed = /^(?:causes\.json|watches\/store\.json|goals\/[A-Za-z0-9][A-Za-z0-9._-]*\/goal\.json|units\/[A-Za-z0-9][A-Za-z0-9._-]*\/(?:unit\.json|ledger\.ndjson))$/;
const schema = 'harness.legacy-core-backup/1';
const fileLimit = 10000;
const dataLimit = 48 * 1024 * 1024;
const archiveLimit = 66 * 1024 * 1024;
const fail = (message,code='LEGACY_BACKUP_INVALID') => { throw Object.assign(new Error(message),{code}); };

function canonicalEntries(entries) {
 return entries.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}

function check(bytes,expectedDigest,includeFiles=false) {
 if(digest(bytes)!==expectedDigest)fail('backup bytes do not match the pinned digest');
 let parsed;
 try{parsed=JSON.parse(bytes);}catch{fail('invalid backup JSON');}
 if(parsed?.schema!==schema || !sha.test(parsed.sourceSeal) || !Array.isArray(parsed.files) || parsed.files.length>fileLimit)fail('invalid backup manifest');
 let last='',total=0;
 for(const entry of parsed.files){
  if(typeof entry?.path!=='string' || !allowed.test(entry.path) || entry.path<=last || typeof entry.content!=='string' || !sha.test(entry.digest))
   fail('invalid or duplicate backup entry');
  const bytes=Buffer.from(entry.content,'base64');
  if(bytes.toString('base64')!==entry.content || digest(bytes)!==entry.digest || entry.size!==bytes.length)
   fail('backup entry failed integrity verification');
  total+=bytes.length;
  if(total>dataLimit)fail('backup data exceeds the supported bound');
  last=entry.path;
 }
 return {schema,sourceSeal:parsed.sourceSeal,digest:expectedDigest,fileCount:parsed.files.length,bytes:total,
  ...(includeFiles ? {files:parsed.files.map(row=>({path:row.path,content:Buffer.from(row.content,'base64')}))} : {})};
}

async function readBackup(filename,expectedDigest,includeFiles) {
 if(!path.isAbsolute(filename??'') || !sha.test(expectedDigest??''))fail('an absolute backup path and pinned digest are required');
 if(await realpath(filename)!==filename)fail('backup path must be canonical and not a symbolic link');
 const version=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeNs].join(':');
 const named=await lstat(filename,{bigint:true});
 if(!named.isFile())fail('backup must be a private, bounded regular file');
 const handle=await open(filename,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const stat=await handle.stat({bigint:true});
  if(!stat.isFile() || version(named)!==version(stat) || (stat.mode & 0o077n)!==0n || stat.size>BigInt(archiveLimit))fail('backup must be a private, bounded regular file');
  const bytes=Buffer.alloc(Number(stat.size)+1);
  let read=0;
  while(read<bytes.length){
   const result=await handle.read(bytes,read,bytes.length-read,read);
   if(result.bytesRead===0)break;
   read+=result.bytesRead;
  }
  if(read!==Number(stat.size) || version(await handle.stat({bigint:true}))!==version(stat)
     || version(await lstat(filename,{bigint:true}))!==version(stat))fail('backup changed during verification');
  return check(bytes.subarray(0,read),expectedDigest,includeFiles);
 }finally{await handle.close();}
}

export const verifyLegacyCoreBackup = (filename,expectedDigest) => readBackup(filename,expectedDigest,false);

// Return captured, already verified core bytes for private migration reconstruction only.
export const readVerifiedLegacyCoreBackup = (filename,expectedDigest) => readBackup(filename,expectedDigest,true);

// An adapter must actually hold an independently established immutable/quiesced source
// throughout this call. No CLI or production adapter can grant that authority yet.
export async function createLegacyCoreBackup({sourceRoot,filename,withQuiescedSource}) {
 if(typeof withQuiescedSource!=='function')fail('a trusted immutable source adapter is required','LEGACY_BACKUP_UNFENCED');
 if(!path.isAbsolute(sourceRoot??'') || !path.isAbsolute(filename??''))fail('absolute source and destination paths are required');
 const source=await realpath(sourceRoot);
 const parent=await realpath(path.dirname(filename));
 const parentStat=await lstat(parent,{bigint:true});
 if(!parentStat.isDirectory() || (parentStat.mode & 0o022n)!==0n)fail('backup destination directory cannot allow broad writes');
 const target=path.join(parent,path.basename(filename));
 if(target!==filename)fail('the backup destination must be canonical');
 const rel=path.relative(source,target);
 if(!rel || (!rel.startsWith('..'+path.sep) && rel!=='..' && !path.isAbsolute(rel)))fail('backup destination must be outside the source');
 return withQuiescedSource(source,async assertHeld=>{
  if(typeof assertHeld!=='function')fail('a trusted held-source assertion is required','LEGACY_BACKUP_UNFENCED');
  await assertHeld();
  const entries=[];
  let total=0;
  const inventory=await observeLegacyWorkState(source,(filename,bytes)=>{
   if(bytes===null)fail('legacy namespace contains an incomplete record; review before backup');
   total+=bytes.length;
   if(total>dataLimit || entries.length>=fileLimit || !allowed.test(filename))fail('backup input exceeds the supported coverage or bounds');
   entries.push({path:filename,size:bytes.length,digest:digest(bytes),content:bytes.toString('base64')});
  });
  if(inventory.locks.length)fail('observed legacy lock markers require independent reconciliation','LEGACY_BACKUP_UNFENCED');
  const bytes=Buffer.from(JSON.stringify({schema,sourceSeal:inventory.sourceSeal,files:canonicalEntries(entries)})+'\n');
  if(bytes.length>archiveLimit)fail('backup archive exceeds the supported bound');
  const expected=digest(bytes);
  check(bytes,expected);
  const temporary=path.join(parent,'.legacy-core-backup-'+randomUUID()+'.tmp');
  let file,ownsTemporary=false,published=false;
  try{
   file=await open(temporary,'wx',0o600);ownsTemporary=true;
   await file.writeFile(bytes);
   await file.sync();await file.close();file=null;
   await verifyLegacyCoreBackup(temporary,expected);
   await assertHeld();
   const parentNow=await lstat(parent,{bigint:true});
   if(await realpath(parent)!==parent || parentNow.dev!==parentStat.dev || parentNow.ino!==parentStat.ino || parentNow.mode!==parentStat.mode)
    fail('backup directory changed');
   try {await link(temporary,target);published=true;}
   catch(error){if(error.code!=='EEXIST')throw error;}
   const directory=await open(parent,'r');
   try{await directory.sync();}finally{await directory.close();}
   const proof=await verifyLegacyCoreBackup(target,expected);
   return {...proof,publication:published?'created':'already-present'};
  }finally{
   if(file)await file.close();
   if(ownsTemporary)await unlink(temporary);
  }
 });
}
