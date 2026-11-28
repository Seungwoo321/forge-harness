import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,open,realpath,unlink} from 'node:fs/promises';
import path from 'node:path';
import {readVerifiedLegacyCoreBackup} from './legacy-backup.mjs';
import {effectArgsDigest} from './approvals.mjs';
import {inventoryLegacyWorkState} from './work-state-inventory.mjs';

const schema='harness.legacy-referenced-evidence/1';
const sha=/^sha256:[a-f0-9]{64}$/;
const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const maxFile=8*1024*1024,maxFiles=1024,maxBytes=24*1024*1024,maxArchive=34*1024*1024;
const fail=(message,code='LEGACY_EVIDENCE_INVALID')=>{throw Object.assign(new Error(message),{code});};
const version=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeNs].join(':');
const sort=(a,b)=>a<b?-1:a>b?1:0;
const stagePath=/^units\/([A-Za-z0-9][A-Za-z0-9._-]*)\/stages\/implement\.([1-9][0-9]*)\.input\.json$/;
const gitHash=/^[a-f0-9]{40}$|^[a-f0-9]{64}$/;
const evidencePath=/^units\/[A-Za-z0-9][A-Za-z0-9._-]*\/(?:failures\/[A-Za-z0-9][A-Za-z0-9._-]*\.json|gate-reports\/[a-f0-9]{64}\.log)$/;

const positive=value=>Number.isSafeInteger(value)&&value>0;
const validPath=file=>evidencePath.test(file)||stagePath.test(file);

function verifyActiveStage(file,bytes,binding){
 const match=stagePath.exec(file);
 if(!match || !binding || typeof binding!=='object' || Array.isArray(binding) ||
    Object.keys(binding).sort().join(',')!=='checkpointHead,inputDigest,inputRevision' ||
    !gitHash.test(binding.checkpointHead??'') || !sha.test(binding.inputDigest??'') || !positive(binding.inputRevision))
  fail('invalid active implementation stage binding');
 let stage;
 try{stage=JSON.parse(bytes);}catch{fail('active implementation StageInput is not valid JSON');}
 if(!stage || typeof stage!=='object' || Array.isArray(stage))fail('invalid active implementation StageInput');
 const {inputDigest,...envelope}=stage;
 const attempt=Number(match[2]);
 if(!positive(attempt)||inputDigest!==binding.inputDigest||effectArgsDigest(envelope)!==inputDigest ||
    stage.unit!==match[1]||stage.targetUnit!==match[1]||stage.stage!=='implement'||stage.attempt!==attempt||
    stage.inputRevision!==binding.inputRevision||stage.head!==binding.checkpointHead)
  fail('active implementation StageInput does not match its recorded attempt');
}

async function readRegular(file,limit,privateFile=false){
 if(await realpath(file)!==file)fail('referenced evidence must use canonical regular paths');
 const named=await lstat(file,{bigint:true});
 if(!named.isFile() || named.size>BigInt(limit) || (privateFile && (named.mode & 0o077n)!==0n))
  fail('referenced evidence is inaccessible or exceeds limits');
 const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const current=await fd.stat({bigint:true});
  if(!current.isFile() || version(named)!==version(current))fail('referenced evidence changed');
  const bytes=Buffer.alloc(Number(current.size)+1);
  let got=0;
  while(got<bytes.length){
   const next=await fd.read(bytes,got,bytes.length-got,got);
   if(!next.bytesRead)break;
   got+=next.bytesRead;
  }
  if(got!==Number(current.size) || version(current)!==version(await fd.stat({bigint:true})) ||
     version(current)!==version(await lstat(file,{bigint:true})))fail('referenced evidence changed');
  return bytes.subarray(0,got);
 }finally{await fd.close();}
}

function plan(core,root,inventory){
 const refs=new Map(),unsupported=new Set();
 if(inventory.closedDependencies.length)unsupported.add('closed-dependency-evidence');
 function add(unit,kind,file,digest){
  if(typeof file!=='string'||typeof digest!=='string'||!sha.test(digest))fail('invalid typed evidence reference');
  const rel=path.isAbsolute(file)?path.relative(root,file):file;
  if(!evidencePath.test(rel)||!rel.startsWith('units/'+unit+'/'+kind+'/')||
     (kind==='gate-reports' && path.basename(rel)!==digest.slice(7)+'.log') ||
     (path.isAbsolute(file) && path.join(root,rel)!==file))fail('typed evidence reference escaped its exact unit namespace');
  const prior=refs.get(rel);
  if(prior!==undefined && prior.digest!==digest)fail('conflicting digests for the same evidence reference');
  if(prior===undefined&&refs.size>=maxFiles)fail('too many referenced evidence artifacts');
  refs.set(rel,{digest});
 }
 function failure(unit,ref){
  if(ref!=null)add(unit,'failures',ref.path,ref.digest);
 }
 function gate(unit,row){
  if(row==null)return;
  if(typeof row!=='object'||Array.isArray(row))fail('invalid captured gate evidence row');
  if(row.execution?.kind!=='isolated-snapshot-v1'){
   if(row.report!=null||row.digest!=null)unsupported.add('non-captured-gate-evidence');
   return;
  }
  add(unit,'gate-reports',row.report,row.digest);
  if(row.execution.diagnostics!=null)
   add(unit,'gate-reports',row.execution.diagnostics.report,row.execution.diagnostics.digest);
 }
 for(const item of core.files){
  if(!/^units\/[^/]+\/unit\.json$/.test(item.path))continue;
  const record=JSON.parse(item.content);
  if(record.state==='Closed')continue;
  const unit=record.unit;
  if(record.failures!=null&&!Array.isArray(record.failures))fail('invalid failure references');
  if(record.evidence!=null&&!Array.isArray(record.evidence))fail('invalid gate evidence references');
  failure(unit,record.failures?.at(-1));
  failure(unit,record.gateRecovery?.failure);
  gate(unit,record.gateRecovery?.baseline);
  const latest=new Map();
  for(const row of record.evidence??[]){
   if(typeof row?.gate!=='string'||!row.gate)fail('invalid current gate identity');
   latest.set(row.gate,row);
  }
  for(const row of latest.values())gate(unit,row);
  let implementationActive=false;
  for(const stage of record.stages??[]){
   const open=stage.attempts?.filter(item=>item.endedAt==null)??[];
   if(!open.length)continue;
   if(stage.name!=='implement'){unsupported.add('active-stage-input');continue;}
   const [attempt]=open;
   if(implementationActive || open.length!==1 || !positive(attempt.n) || !positive(attempt.inputRevision) ||
      attempt.inputRevision>=record.revision || attempt.inputPath!==`stages/implement.${attempt.n}.input.json` ||
      !sha.test(attempt.inputDigest??'') || !gitHash.test(attempt.checkpointHead??''))
    fail('ambiguous or invalid active implementation stage reference');
   const rel='units/'+unit+'/'+attempt.inputPath;
   if(refs.size>=maxFiles || refs.has(rel))fail('too many or conflicting referenced evidence artifacts');
   refs.set(rel,{stageBinding:{checkpointHead:attempt.checkpointHead,inputDigest:attempt.inputDigest,inputRevision:attempt.inputRevision}});
   implementationActive=true;
  }
  if(record.sessionFinalization!=null||record.stopReport!=null)unsupported.add('continuity-packet');
  if(record.retryContinuations?.length||record.retryResumptions?.length)unsupported.add('retry-reconciliation');
 }
 return {refs:[...refs].sort(([a],[b])=>sort(a,b)),unsupported:[...unsupported].sort(sort)};
}

function verifyPacked(bytes,expected){
 if(hash(bytes)!==expected.archiveDigest)fail('evidence archive digest differs from pinned artifact');
 const doc=JSON.parse(bytes);
 if(doc.schema!==schema || doc.authority!=='partial-evidence-only' || doc.sourceSeal!==expected.sourceSeal ||
    doc.coreDigest!==expected.coreDigest || !Array.isArray(doc.files) || doc.files.length>maxFiles ||
    !Array.isArray(doc.unsupported) || doc.unsupported.some(item=>typeof item!=='string'))fail('evidence archive binding differs');
 let previous='',total=0;
 for(const row of doc.files){
  if(typeof row?.path!=='string'||!validPath(row.path)||sort(previous,row.path)>=0||
     typeof row.digest!=='string'||!sha.test(row.digest)||typeof row.contents!=='string')
   fail('invalid referenced evidence archive entry');
  const content=Buffer.from(row.contents,'base64');
  if(content.toString('base64')!==row.contents || hash(content)!==row.digest || content.length>maxFile)
   fail('evidence entry integrity check failed');
  if(stagePath.test(row.path))verifyActiveStage(row.path,content,row.stageBinding);
  else if(row.stageBinding!==undefined)fail('unexpected stage binding for non-stage evidence');
  total+=content.length;
  if(total>maxBytes)fail('evidence archive exceeds bounded size');
  previous=row.path;
 }
 return {schema,authority:doc.authority,sourceSeal:doc.sourceSeal,coreDigest:doc.coreDigest,
  archiveDigest:expected.archiveDigest,fileCount:doc.files.length,unsupported:doc.unsupported};
}

export async function verifyLegacyReferencedEvidence(filename,expected){
 if(!path.isAbsolute(filename??'') || !sha.test(expected?.archiveDigest??'') ||
    !sha.test(expected?.sourceSeal??'') || !sha.test(expected?.coreDigest??''))fail('absolute archive and pinned digests required');
 return verifyPacked(await readRegular(filename,maxArchive,true),expected);
}

export async function createLegacyReferencedEvidence({sourceRoot,corePath,coreDigest,filename,withQuiescedSource}){
 if(!path.isAbsolute(sourceRoot??'')||!path.isAbsolute(filename??'')||
    typeof withQuiescedSource!=='function')fail('a held source adapter and absolute paths are required');
 const root=await realpath(sourceRoot),parent=await realpath(path.dirname(filename)),parentStat=await lstat(parent,{bigint:true});
 const rel=path.relative(root,filename);
 if(path.join(parent,path.basename(filename))!==filename || !parentStat.isDirectory() || (parentStat.mode&0o077n)!==0n ||
    parentStat.uid!==BigInt(process.getuid?.()??-1) || (!path.isAbsolute(rel) && !rel.startsWith('..'+path.sep)))
  fail('private evidence destination must be outside the source');
 return withQuiescedSource(root,async assertHeld=>{
  if(typeof assertHeld!=='function')fail('held-source proof is unavailable');
  await assertHeld();
  const core=await readVerifiedLegacyCoreBackup(corePath,coreDigest);
  const assertExactCore=async()=>{
   const snapshot=await inventoryLegacyWorkState(root);
   if(snapshot.sourceSeal!==core.sourceSeal || snapshot.locks.length)fail('core state no longer matches the held backup');
   return snapshot;
  };
  const snapshot=await assertExactCore();
  const {refs,unsupported}=plan(core,root,snapshot);
  let total=0;
  const files=[],capturedHashes=new Map();
  const collect=async verifyOnly=>{
   for(const [relative,reference] of refs){
    const bytes=await readRegular(path.join(root,relative),maxFile);
    const digest=hash(bytes);
    if(reference.stageBinding)verifyActiveStage(relative,bytes,reference.stageBinding);
    else if(digest!==reference.digest)fail('referenced evidence digest changed');
    if(verifyOnly && capturedHashes.get(relative)!==digest)fail('referenced evidence bytes changed during capture');
    if(!verifyOnly){
     total+=bytes.length;
     if(total>maxBytes)fail('referenced evidence exceeds bounded size');
     capturedHashes.set(relative,digest);
     files.push({path:relative,digest,contents:bytes.toString('base64'),...(reference.stageBinding?{stageBinding:reference.stageBinding}:{})});
    }
   }
  };
  await collect(false);
  const bytes=Buffer.from(JSON.stringify({schema,authority:'partial-evidence-only',sourceSeal:core.sourceSeal,coreDigest,unsupported,files})+'\n');
  if(bytes.length>maxArchive)fail('evidence archive exceeds bounded size');
  const expected={archiveDigest:hash(bytes),sourceSeal:core.sourceSeal,coreDigest};
  const temp=path.join(parent,'.legacy-evidence-'+randomUUID()+'.tmp');
  let handle,owned=false,publication='created';
  try{
   handle=await open(temp,'wx',0o600);owned=true;
   await handle.writeFile(bytes);await handle.sync();await handle.close();handle=null;
   await verifyLegacyReferencedEvidence(temp,expected);
   await assertExactCore();
   await collect(true);
   await assertHeld();
   const observed=await lstat(parent,{bigint:true});
   if(await realpath(parent)!==parent||['dev','ino','mode','uid'].some(field=>observed[field]!==parentStat[field]))
    fail('evidence destination directory changed');
   try{await link(temp,filename);}
   catch(error){if(error.code!=='EEXIST')throw error;publication='already-present';}
   const directory=await open(parent,'r');
   try{await directory.sync();}finally{await directory.close();}
   return {...await verifyLegacyReferencedEvidence(filename,expected),publication};
  }finally{if(handle)await handle.close();if(owned)await unlink(temp);}
 });
}
