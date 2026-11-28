import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { selectExecutionPolicy, validateGoal } from './continuity-decision.mjs';
import { effectArgsDigest } from './approvals.mjs';
import { goalOwner } from './continuity-custody.mjs';
import { sessionEffectRetired } from './ledger.mjs';
import { prepareEffect } from './policy.mjs';
import { validateTaskReceipt } from './session-task.mjs';

const digest = input => 'sha256:'+createHash('sha256').update(input).digest('hex');
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const effectKey = /^sha256:[a-f0-9]{64}$/;
const unitStates = new Set(['Scoped','Implementing','SelfGated','InReview','Accepted','Delivering','Delivered','Blocked','Stopped','Closed']);
const unresolvedStatuses = new Set(['unknown','uncertain','pending','running']);
const liveWatchStatuses = new Set(['active','paused','HOLD']);
const terminalWatchStatuses = new Set(['removed','retired','expired','exhausted']);
const reconciliationDomains = Object.freeze({
 goals:['adoptions','bootstraps','handovers','rebindings','reviews','stoppedOwnerRecoveries','transfers'],
 units:['failures','retryContinuations','retryResumptions','sessionFinalizationHistory','gateRecoveryHistory'],
});
const effectEvents = new Set(['intent','submission','result']);
const recheckStatuses = new Set(['not-applied','remote-ahead','conflict']);
const knownStatuses = new Set([...unresolvedStatuses,...recheckStatuses,'completed','open','closed','merged']);
const invalid = (message, code='WORK_STATE_INVENTORY_INVALID') => Object.assign(new Error(message),{code});
const object = value => Boolean(value && typeof value==='object' && !Array.isArray(value));
const revision = value => Number.isSafeInteger(value) && value>0;
const id = value => typeof value==='string' && identifier.test(value);
const key = value => typeof value==='string' && effectKey.test(value);

async function optionalStat(filename) {
 try { return await lstat(filename,{bigint:true}); }
 catch(error) { if(error.code==='ENOENT')return null;throw error; }
}

async function directoryEntries(root) {
 const stat=await optionalStat(root);
 if(!stat)return [];
 if(!stat.isDirectory() || await realpath(root)!==root)throw invalid('state layout must contain real directories');
 return (await readdir(root,{withFileTypes:true})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
}

async function directFile(filename, limit) {
 const named=await optionalStat(filename);
 if(!named)return null;
 if(!named.isFile() || await realpath(filename)!==filename)throw invalid('state records must be regular files at their canonical paths');
 if(named.size>BigInt(limit))throw invalid('state record exceeds the diagnostic read limit');
 const file=await open(filename,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const readStat=await file.stat({bigint:true});
  const version=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
  if(version(named)!==version(readStat))throw invalid('state changed during observation','WORK_STATE_INVENTORY_CHANGED');
  const bytes=Buffer.alloc(Number(readStat.size)+1);
  let bytesRead=0;
  while(bytesRead<bytes.length){
   const read=await file.read(bytes,bytesRead,bytes.length-bytesRead,bytesRead);
   if(read.bytesRead===0)break;
   bytesRead+=read.bytesRead;
  }
  const after=await file.stat({bigint:true});
  const current=await optionalStat(filename);
  if(!current || version(after)!==version(readStat) || version(current)!==version(readStat)
     || bytesRead!==Number(readStat.size))throw invalid('state changed during observation','WORK_STATE_INVENTORY_CHANGED');
  return bytes.subarray(0,bytesRead);
 }finally{await file.close();}
}

function parseRecord(bytes,label) {
 try { const value=JSON.parse(bytes.toString('utf8'));if(object(value))return value; }
 catch {}
 throw invalid('invalid '+label);
}

// v1 execute() accepts provider-shaped results, so object presence is not settlement proof.
// Match only established stable-success shapes; disambiguation and live re-observation are later migration gates.
function outcome(intent,result) {
 if(result==null || unresolvedStatuses.has(result.status))return 'unresolved';
 if(recheckStatuses.has(result.status))return 'needs-reconciliation';
 if(result.status!==undefined && !knownStatuses.has(result.status))return 'ambiguous-result';
 const {args,effect}=intent;
 const resultFields=(...names)=>names.every(name=>typeof result[name]==='string' && result[name].length>0);
 const matches=(...names)=>names.every(name=>result[name]===args[name]);
 const ordinarySuccess=result.status===undefined || result.status==='completed';
 if(effect==='git.commit' && ordinarySuccess && resultFields('sha','parent','tree','contentFingerprint') && matches('parent','tree'))return 'settled';
 if(effect==='git.push' && ordinarySuccess && resultFields('head') && matches('head'))return 'settled';
 if(effect==='pr.merge' && (ordinarySuccess || result.status==='merged') && resultFields('acceptedHead','base','mergeHead')
    && result.acceptedHead===args.head && matches('base'))return 'settled';
 if(effect==='pr.create' && resultFields('repo','branch','head','base','pr') && matches('repo','branch','head','base')){
  if(['closed','merged'].includes(result.status) && object(result.verify))return 'settled';
  if(result.status==='open')return 'needs-reconciliation';
 }
 if(effect==='session.close' && ordinarySuccess && result.closed===true && resultFields('sessionId','incarnationId')
    && result.sessionId===args.session && result.incarnationId===args.incarnation)return 'settled';
 if(effect==='session.start' && ordinarySuccess){
  try {validateTaskReceipt(result,intent);return 'needs-reconciliation';}catch{}
 }
 if(effect==='session.deliver' && ordinarySuccess){
  try {validateTaskReceipt(result,intent);return 'settled';}catch{}
 }
 return 'ambiguous-result';
}

function inspectEffects(bytes,unit) {
 if(!bytes)return {pending:[],known:new Map(),terminal:0};
 const rows=bytes.toString('utf8').split('\n').filter(Boolean).map(bytes=>parseRecord(bytes,'effect ledger record'));
 const intents=new Map(),latest=new Map(),submissions=new Set();
 for(const row of rows) {
  if(typeof row.event!=='string' || row.unit!==undefined && row.unit!==unit)throw invalid('invalid effect ledger event binding');
  if(!effectEvents.has(row.event))continue;
  if(row.unit!==unit || !revision(row.seq) || !key(row.key))throw invalid('invalid effect receipt key or sequence');
  if(row.event==='intent') {
   if(intents.has(row.seq) || typeof row.effect!=='string' || !object(row.args))throw invalid('invalid or repeated effect intent');
   intents.set(row.seq,row);
  } else {
   const intent=intents.get(row.seq);
   if(!intent || intent.key!==row.key || row.effect!==undefined && row.effect!==intent.effect)throw invalid('effect history references a different intent');
   if(row.event==='submission')submissions.add(row.seq);
   else {if(row.result!=null && !object(row.result))throw invalid('invalid effect result');latest.set(row.seq,row.result);}
  }
 }
 const pending=[];
 for(const intent of intents.values()){
  const last=latest.get(intent.seq);
  let expected;
  try{expected=prepareEffect(intent.effect,intent.args).key;}catch{}
  if(expected!==intent.key)throw invalid('effect key cannot be verified against its exact arguments');
  if(sessionEffectRetired(rows,intent))continue;
  const disposition=outcome(intent,last);
  if(disposition==='settled')continue;
  pending.push({unit,seq:intent.seq,key:intent.key,effect:intent.effect,submitted:submissions.has(intent.seq),disposition,lastStatus:last?.status===undefined?null:knownStatuses.has(last.status)?last.status:'unrecognized'});
 }
 return {pending,known:new Map([...intents.values()].map(row=>[row.seq+':'+row.key,row.effect])),terminal:intents.size-pending.length};
}

function currentReceipt(value,known,name,allowedEffects) {
 if(value===undefined || value===null)return null;
 if(!object(value) || !revision(value.seq) || !key(value.key) || !allowedEffects.includes(known.get(value.seq+':'+value.key)))throw invalid(name+' is not backed by an observed effect intent');
 return {seq:value.seq,key:value.key};
}

async function inspectWatches(root,units,goals,goalRecords,knownEffects,observed,locks,capture) {
 const dir=path.join(root,'watches');
 const entries=await directoryEntries(dir);
 for(const lock of entries.filter(item=>['.store.lock','.runner.lock'].includes(item.name))){
  if(!lock.isFile())throw invalid('invalid watch lock marker');
  locks.push({record:'watches',lock:lock.name});
 }
 const bytes=await directFile(path.join(dir,'store.json'),8*1024*1024);
 if(!bytes)return {pending:[],live:[],runnerPresent:false};
 observed.push(['watches',digest(bytes)]);
 capture?.('watches/store.json',bytes);
 const store=parseRecord(bytes,'watch store');
 if(store.schema!=='harness.watches/1' || !Array.isArray(store.watches))throw invalid('invalid watch store schema');
 const seen=new Set(),pending=[],live=[];
 for(const watch of store.watches) {
  if(!object(watch) || !id(watch.id) || seen.has(watch.id) || (!liveWatchStatuses.has(watch.status) && !terminalWatchStatuses.has(watch.status)))throw invalid('invalid watch identity or status');
  seen.add(watch.id);
  if(liveWatchStatuses.has(watch.status)){
   const unit=units.get(watch.unit), goal=goals.get(watch.goalId);
   if(!id(watch.unit) || !id(watch.goalId) || !key(watch.custodyDigest) || !path.isAbsolute(watch.stateRoot??''))
    throw invalid('live watch lacks a valid custody reference');
   let binding='unverified';
   if(unit?.goalId===watch.goalId && goal?.remaining[0]===watch.unit && ['active','blocked'].includes(goal.status)
      && !['Closed','Stopped'].includes(unit.status)){
    const owner=goalOwner(goalRecords.get(watch.goalId),watch.unit);
    if(owner && effectArgsDigest(owner)===watch.custodyDigest)binding='custody-digest-matched';
   }
   live.push({watch:watch.id,unit:watch.unit,goalId:watch.goalId,status:watch.status,binding});
  }
  if(watch.pending===undefined || watch.pending===null)continue;
  if(!key(watch.pending) || !id(watch.unit) || !id(watch.goalId)
     || !units.has(watch.unit) || !goals.has(watch.goalId)
     || units.get(watch.unit).goalId!==watch.goalId || !Array.isArray(watch.attempts))throw invalid('invalid pending watch binding');
  const attempts=watch.attempts.filter(item=>item?.key===watch.pending);
  if(attempts.length!==1 || !revision(attempts[0].seq))throw invalid('pending watch does not identify one attempt');
  const attempt=attempts[0];
  if(!path.isAbsolute(watch.stateRoot??'') || !key(watch.custodyDigest) || !key(attempt.state) || !revision(watch.runs))
   throw invalid('pending watch reservation lacks fingerprinted inputs');
  const expected=prepareEffect('session.wake',{watchId:watch.id,stateRoot:watch.stateRoot,goalId:watch.goalId,
   custodyDigest:watch.custodyDigest,conditionDigest:attempt.state,run:watch.runs}).key;
  if(expected!==attempt.key)throw invalid('pending watch key cannot be verified against its exact arguments');
  const known=knownEffects.get(watch.unit)?.get(attempt.seq+':'+attempt.key);
  if(known!==undefined && known!=='session.wake')throw invalid('watch receipt refers to a different effect');
  const found=known==='session.wake';
  if(!found && (attempt.submitted!==false || attempt.status!=='intent'))throw invalid('submitted watch is missing its ledger intent');
  pending.push({watch:watch.id,unit:watch.unit,goalId:watch.goalId,seq:attempt.seq,key:attempt.key,
   phase:found?'observed-intent':'reserved-before-intent'});
 }
 const byWatch=(a,b)=>a.watch<b.watch?-1:a.watch>b.watch?1:0;
 return {pending:pending.sort(byWatch),live:live.sort(byWatch),runnerPresent:store.runner!=null};
}

async function scan(root,capture) {
 const units=new Map(),goals=new Map(),goalRecords=new Map(),knownEffects=new Map(),pendingEffects=[],pendingFinalizations=[],locks=[],observed=[],priorReceiptDomains=[];
 let closedGoals=0,terminalEffects=0;
 const causeLock=await optionalStat(path.join(root,'causes.json.lock'));
 if(causeLock){if(!causeLock.isFile())throw invalid('invalid cause registry lock marker');locks.push({record:'causes.json',lock:'causes.json.lock'});}
 const causes=await directFile(path.join(root,'causes.json'),8*1024*1024);
 if(causes){parseRecord(causes,'cause registry');observed.push(['causes.json',digest(causes)]);capture?.('causes.json',causes);}
 for(const type of ['goals','units']){
  const dir=path.join(root,type), children=await directoryEntries(dir);
  for(const item of children){
   if(!id(item.name) || !item.isDirectory())throw invalid('invalid '+type+' namespace entry');
   const rel=type+'/'+item.name,entryRoot=path.join(root,rel);
   const entries=await directoryEntries(entryRoot);
   for(const lock of entries.filter(x=>['.lock','.lock.guard'].includes(x.name) || type==='units' &&
    ['.ledger.lock','.ledger.lock.guard','.goal-acceptance.lock','.legacy-fence.lease'].includes(x.name))){
    if(!lock.isFile())throw invalid('invalid lock marker');
    locks.push({record:rel,lock:lock.name});
   }
   const filename=type==='goals'?'goal.json':'unit.json';
   const data=await directFile(path.join(entryRoot,filename),8*1024*1024);
   const ledger=type==='units'?await directFile(path.join(entryRoot,'ledger.ndjson'),32*1024*1024):null;
   observed.push([rel,data?digest(data):null,ledger?digest(ledger):null]);
   if(data)capture?.(rel+'/'+filename,data);
   if(ledger)capture?.(rel+'/ledger.ndjson',ledger);
   if(!data){
    capture?.(rel,null);
    if(ledger)throw invalid('effect ledger has no unit record');
    continue;
   }
   const record=parseRecord(data,type==='goals'?'goal record':'unit record');
   for(const field of reconciliationDomains[type]){
    const entries=record[field];
    if(entries==null)continue;
    if(!Array.isArray(entries) || !entries.every(object))throw invalid('invalid legacy reconciliation domain: '+field);
    if(entries.length)priorReceiptDomains.push({record:rel,domain:field,count:entries.length});
   }
   if(type==='goals'){
    if(record.schema!=='harness.goal/1' || record.goal?.id!==item.name || !revision(record.revision))throw invalid('invalid goal record identity or revision');
    try{validateGoal(record.goal);selectExecutionPolicy(record.policy,'implementation');}catch{throw invalid('invalid goal state or execution policy');}
    goalRecords.set(item.name,record);
    goals.set(item.name,{id:item.name,revision:record.revision,status:record.goal.status,remaining:record.goal.remaining});
    if(record.goal.status==='complete')closedGoals++;
    continue;
   }
   if(record.schema!=='harness.unit/1' || record.unit!==item.name || !revision(record.revision) || !unitStates.has(record.state)
      || typeof record.kind!=='string' || !record.kind || record.continuity!=null && !object(record.continuity)
      || record.continuity?.goalId!==undefined && !id(record.continuity.goalId)
      || record.targetUnit!==undefined && record.targetUnit!==null && !id(record.targetUnit))
    throw invalid('invalid unit record identity, revision or references');
   const effects=inspectEffects(ledger,item.name);
   terminalEffects+=effects.terminal;pendingEffects.push(...effects.pending);
   knownEffects.set(item.name,effects.known);
   const finalization=record.sessionFinalization;
   if(finalization!=null && record.state!=='Closed'){
    if(!object(finalization))throw invalid('invalid pending session finalization record');
    pendingFinalizations.push({unit:item.name,deliveryReceipt:currentReceipt(finalization.deliveryReceipt,effects.known,'delivery receipt',['session.deliver','session.start']),
      closeReceipt:currentReceipt(finalization.closeReceipt,effects.known,'close receipt',['session.close'])});
   }
   units.set(item.name,{id:item.name,revision:record.revision,status:record.state,goalId:record.continuity?.goalId??null,targetUnit:record.targetUnit??null});
  }
 }
 const planned=[],activeClaims=new Map();
 for(const goal of goals.values())for(const name of goal.remaining){
  if(activeClaims.has(name) && activeClaims.get(name)!==goal.id)throw invalid('two goals claim the same unfinished unit');
  activeClaims.set(name,goal.id);
  const unit=units.get(name);
  if(!unit){planned.push({goal:goal.id,unit:name});continue;}
  if(unit.goalId!==null && unit.goalId!==goal.id)throw invalid('goal remaining unit is bound to a different goal');
 }
 const {pending:pendingWatches,live:liveWatches,runnerPresent:watchRunnerPresent}=await inspectWatches(root,units,goals,goalRecords,knownEffects,observed,locks,capture);
 const pendingUnits=new Set([...pendingEffects,...pendingWatches].map(row=>row.unit));
 const currentUnits=[...units.values()].filter(row=>row.status!=='Closed' || pendingUnits.has(row.id));
 const validated=new Set(),dependencies=new Map();
 for(const unit of currentUnits){
  if(unit.goalId!==null && !goals.has(unit.goalId))throw invalid('unit references a missing goal');
  const chain=new Set([unit.id]);
  for(let target=unit.targetUnit;target!==null && !validated.has(target);target=units.get(target).targetUnit){
   if(chain.has(target) || !units.has(target))throw invalid('unit references a missing or circular review target');
   chain.add(target);
   if(units.get(target).status==='Closed')dependencies.set(target,units.get(target));
  }
  for(const checked of chain)validated.add(checked);
 }
 return {sourceSeal:digest(JSON.stringify({observed,locks})),currentUnits,priorReceiptDomains,
  liveWatches,watchRunnerPresent,closedDependencies:[...dependencies.values()],causeRegistryPresent:causes!=null,
  currentGoals:[...goals.values()].filter(row=>row.status!=='complete'),planned,pendingEffects,pendingFinalizations,pendingWatches,locks,
  omitted:{closedUnits:units.size-currentUnits.length,completedGoals:closedGoals,terminalEffects}};
}

// Capture is for trusted migration internals only; the public inventory does not expose file bodies.
export async function observeLegacyWorkState(stateRoot,capture) {
 if(typeof stateRoot!=='string' || !path.isAbsolute(stateRoot))throw invalid('an absolute state-root path is required');
 const canonical=await realpath(stateRoot);
 if(!(await lstat(canonical)).isDirectory())throw invalid('state root must be a directory');
 const first=await scan(canonical),second=await scan(canonical,capture);
 if(first.sourceSeal!==second.sourceSeal || await realpath(stateRoot)!==canonical)throw invalid('state changed during observation','WORK_STATE_INVENTORY_CHANGED');
 return {mode:'read-only',authority:'legacy-files-unchanged',...second};
}

export const inventoryLegacyWorkState = stateRoot => observeLegacyWorkState(stateRoot);
