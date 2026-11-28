import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { inventoryLegacyWorkState } from './work-state-inventory.mjs';

const fail=(message,code='LEGACY_WRITER_CUSTODY_INVALID')=>{throw Object.assign(new Error(message),{code});};

function classify({record,lock}){
 // lockf -k / flock can leave the file when the OS releases a holder.
 if(record.startsWith('goals/')&&lock==='.lock')return ['goal-transaction','advisory-inode'];
 if(record.startsWith('units/')){
  if(lock==='.lock.guard')return ['unit-state','advisory-inode'];
  if(lock==='.ledger.lock.guard')return ['effect-ledger','advisory-inode'];
  if(lock==='.goal-acceptance.lock')return ['goal-acceptance','advisory-inode'];
  if(lock==='.lock')return ['unit-state','operation-marker'];
  if(lock==='.ledger.lock')return ['effect-ledger','operation-marker'];
  if(lock==='.legacy-fence.lease')return ['legacy-compound-fence','operation-marker'];
 }
 if(record==='causes.json'&&lock==='causes.json.lock')return ['cause-registry','operation-marker'];
 if(record==='watches'&&lock==='.runner.lock')return ['watch-runner','advisory-inode'];
 if(record==='watches'&&lock==='.store.lock')return ['watch-store','advisory-inode'];
 fail('writer marker has no audited classification');
}

const version=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
const exactPid=value=>Number.isSafeInteger(value)&&value>0;

async function sampleMarkers(root,markers){
 const snapshots=[];
 for(const marker of markers){
  const [domain,kind]=classify(marker);
  const file=path.join(root,marker.record==='causes.json'?'':marker.record,marker.lock);
  const first=await lstat(file,{bigint:true});
  if(!first.isFile()||await realpath(file)!==file)fail('writer evidence is not a canonical regular file');
  let shape='not-inspected-advisory-ownership';
  if(kind==='operation-marker'){
   shape='malformed-or-incomplete';
   if(first.size>0n&&first.size<=4096n){
    const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
     const opened=await fd.stat({bigint:true});
     if(!opened.isFile()||version(opened)!==version(first))fail('operation marker changed','LEGACY_WRITER_CUSTODY_CHANGED');
     const bytes=Buffer.alloc(Number(first.size)+1);
     let offset=0;
     while(offset<bytes.length){
      const {bytesRead}=await fd.read(bytes,offset,bytes.length-offset,offset);
      if(!bytesRead)break;
      offset+=bytesRead;
     }
     if(offset!==Number(first.size)||version(await fd.stat({bigint:true}))!==version(first))
      fail('operation marker changed','LEGACY_WRITER_CUSTODY_CHANGED');
     let parsed;
     try{parsed=JSON.parse(bytes.subarray(0,offset));}catch{}
     if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed)&&exactPid(parsed.pid)){
      if(domain==='legacy-compound-fence')
       shape=parsed.schema==='harness.compound-fence-operation/1'?'pid-marker-present-unverified':shape;
      else shape='pid-marker-present-unverified';
     }
    }finally{await fd.close();}
   }
  }
  if(version(await lstat(file,{bigint:true}))!==version(first))fail('writer evidence changed','LEGACY_WRITER_CUSTODY_CHANGED');
  snapshots.push({domain,kind,shape,version:version(first)});
 }
 return snapshots;
}

async function policyArtifacts(root){
 const sampled=[];
 for(const filename of ['policy.json','policy-changes.ndjson']){
  const file=path.join(root,filename);
  try{
   const stat=await lstat(file,{bigint:true});
   if(!stat.isFile() || await realpath(file)!==file)fail('project policy artifact is not a canonical regular file');
   sampled.push({file:filename,version:version(stat)});
  }catch(error){if(error.code!=='ENOENT')throw error;}
 }
 return sampled;
}

export async function inspectLegacyWriterCustody(stateRoot){
 if(typeof stateRoot!=='string'||!path.isAbsolute(stateRoot))fail('an absolute state-root path is required');
 const root=await realpath(stateRoot);
 const before=await policyArtifacts(root);
 const inventory=await inventoryLegacyWorkState(root);
 const first=await sampleMarkers(root,inventory.locks);
 const finalInventory=await inventoryLegacyWorkState(root);
 const last=await sampleMarkers(root,finalInventory.locks);
 const after=await policyArtifacts(root);
 if(inventory.sourceSeal!==finalInventory.sourceSeal || JSON.stringify(first)!==JSON.stringify(last) ||
    JSON.stringify(before)!==JSON.stringify(after)||await realpath(stateRoot)!==root)
  fail('observed inputs changed during rehearsal','LEGACY_WRITER_CUSTODY_CHANGED');
 const counts=new Map();
 for(const {domain,kind,shape} of last){
  const key=domain+':'+kind+':'+shape;
  const count=counts.get(key)?.count??0;
  counts.set(key,{domain,kind,shape,count:count+1});
 }
 return {
  mode:'read-only-rehearsal',
  sourceSeal:inventory.sourceSeal,
  disposition:'blocked-writer-custody-unproven',
  writerFenceVerified:false,
  observed:{
   markerPresence:last.length?'present':'not-observed',
   markers:[...counts].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,row])=>row),
   watchRunnerRecord:inventory.watchRunnerPresent?'present-unverified':'not-observed',
   runningOrHeldWatchRecords:inventory.liveWatches.length,
   pendingWatchReservations:inventory.pendingWatches.length,
   pendingFinalizations:inventory.pendingFinalizations.length,
   projectPolicyArtifacts:after.map(row=>row.file),
  },
  notVerified:[
   'native-advisory-holders',
   'operation-marker-owners',
   'legacy-version-and-explicit-root-writer-admission',
   'detached-finalizer-and-watch-processes',
   'account-receiver-and-external-schedulers',
   'workspace-and-global-policy-writers',
   'one-writer-retirement-and-authority-switch',
  ],
 };
}
