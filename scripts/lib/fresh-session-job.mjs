import { createHash } from 'node:crypto';
import path from 'node:path';

const schema='harness.fresh-job/1';
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const token=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const sha=/^[a-f0-9]{40}$|^[a-f0-9]{64}$/;
const digest=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const text=(value,max=1024)=>typeof value==='string' && value.length>0 && Buffer.byteLength(value)<=max;
const rel=value=>text(value,512) && !path.posix.isAbsolute(value) && !value.includes('\\')
 && value.split('/').every(piece=>piece && piece!=='.' && piece!=='..');
const shaValue=value=>typeof value==='string' && sha.test(value);
const list=(value,validator,max)=>Array.isArray(value)&&value.length<=max&&value.every(validator);
const identity=value=>token.test(value??'') && typeof value==='string';

export function freshJobId(goalId,unitId){
 if(!identity(goalId)||!identity(unitId))fail('FRESH_JOB_INVALID','valid goal and unit identities are required');
 return 'job:'+digest(JSON.stringify([goalId,unitId])).slice(7);
}

function validatePlan(input) {
 if(!input || !identity(input.jobId) || !identity(input.goalId) || !identity(input.unitId) || !identity(input.formerSession)
   || input.jobId!==freshJobId(input.goalId,input.unitId) || !text(input.worktree,512) || !path.isAbsolute(input.worktree)
   || path.normalize(input.worktree)!==input.worktree || !rel(input.toBe?.path)
   || !text(input.toBe.anchor,128) || !shaValue(input.toBe.revision)
   || typeof input.base?.ref!=='string' || !/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(input.base.ref)
   || !shaValue(input.base.commit) || !text(input.gap) || !text(input.nextAction,512)
   || !list(input.scope,rel,32) || !input.scope.length || !list(input.checks,item=>text(item,256),16) || !input.checks.length
   || !list(input.evidence,item=>text(item,256),16) || !list(input.dependencies,item=>identity(item)&&item!==input.unitId,16))
   fail('FRESH_JOB_INVALID','an actionable scoped job and exact design and base revisions are required');
 const {jobId,goalId,unitId,formerSession,worktree,toBe,base,gap,nextAction,scope,checks,evidence,dependencies}=input;
 return {jobId,goalId,unitId,formerSession,worktree,toBe:{path:toBe.path,anchor:toBe.anchor,revision:toBe.revision},
  base:{ref:base.ref,commit:base.commit},gap,nextAction,scope,checks,evidence,dependencies};
}

function exactSource(a,b) {
 return a?.base?.ref===b.base.ref && a?.base?.commit===b.base.commit && a?.toBe?.path===b.toBe.path &&
  a?.toBe?.anchor===b.toBe.anchor && a?.toBe?.revision===b.toBe.revision && a?.worktree===b.worktree;
}

function assertWorker(worker,job) {
 if(worker?.source!=='startup' || !identity(worker.sessionId) || worker.sessionId===job.formerSession
   || !identity(worker.runtime) || worker.worktree!==job.worktree)
   fail('FRESH_JOB_WORKER_INVALID','a distinct fresh startup in the exact worktree is required');
 return {runtime:worker.runtime,sessionId:worker.sessionId,worktree:worker.worktree};
}

function packet(job,revision,maxPacketBytes) {
 // Only the explicitly selected unfinished job enters context. Prior receipts and transcript never do.
 const json=JSON.stringify({schema:'harness.startup-packet/1',jobId:job.jobId,goalId:job.goalId,unitId:job.unitId,
  revision,worktree:job.worktree,base:job.base,toBe:job.toBe,gap:job.gap,nextAction:job.nextAction,scope:job.scope,
  checks:job.checks,evidence:job.evidence,dependencies:job.dependencies});
 const bytes=Buffer.byteLength(json);
 if(bytes>maxPacketBytes)fail('FRESH_JOB_PACKET_TOO_LARGE','required current job context exceeds the startup budget');
 return {json,bytes,digest:digest(json)};
}

export function projectFreshJobStartup({store,maxPacketBytes=4096,jobId,operation,worker}){
  if(!store || typeof store.read!=='function' || !identity(jobId) || !identity(operation) ||
    !Number.isSafeInteger(maxPacketBytes) || maxPacketBytes<256 || maxPacketBytes>16384)
   fail('FRESH_JOB_INVALID','a bounded startup projection and valid binding are required');
  const record=store.read('receipt','fresh-job:'+jobId), value=record?.value;
  if(value?.schema!==schema || value.operation!==operation || !['worker-bound','acknowledged'].includes(value.phase))
   fail('FRESH_JOB_NOT_BOUND','no matching reserved and bound startup exists');
  const binding=assertWorker(worker,value.job);
  if(binding.sessionId!==value.binding.sessionId || binding.runtime!==value.binding.runtime)
   fail('FRESH_JOB_WORKER_INVALID','startup does not match the observed worker');
  return packet(value.job,value.jobRevision,maxPacketBytes);
 }

// A read-only operator projection; do not expose the plan, paths, launch arguments,
 // observer proof bodies, or even a redacted packet preview by default.
export function inspectFreshJobStartupStatus(store,jobId){
 if(!store || typeof store.read!=='function' || typeof jobId!=='string' || !/^job:[a-f0-9]{64}$/.test(jobId))
  fail('FRESH_JOB_INVALID','an exact recorded job ID is required');
 const record=store.read('receipt','fresh-job:'+jobId);
 if(record===null)return {jobId,phase:'no-current-job',receipt:null};
 const value=record?.value;
 const malformed=()=>fail('FRESH_JOB_STATUS_INVALID','recorded startup state is inconsistent');
 if(value?.schema!==schema || value.job?.jobId!==jobId || !identity(value.operation)
    || !Number.isSafeInteger(record.revision) || record.revision<1)malformed();
 validatePlan(value.job);
 if(value.phase==='launch-intent'){
  if(value.jobRevision!==undefined && value.jobRevision!==record.revision)malformed();
  return {jobId,phase:value.jobRevision===undefined?'dispatch-ambiguous':'reserved-before-dispatch',receipt:null};
 }
 if(value.phase==='reselection-required')return {jobId,phase:value.phase,receipt:null};
 if(value.phase==='dispatch-intent'){
  if(typeof value.dispatchDigest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(value.dispatchDigest))malformed();
  return {jobId,phase:'dispatch-ambiguous',receipt:null};
 }
 if(!['worker-bound','acknowledged'].includes(value.phase) || !Number.isSafeInteger(value.jobRevision) ||
    value.jobRevision<1 || value.jobRevision>=record.revision)malformed();
 const worker=assertWorker({...value.binding,source:'startup'},value.job);
 if(value.phase==='worker-bound')return {jobId,phase:'worker-bound',receipt:null};
 const rendered=packet(value.job,value.jobRevision,16384);
 const receipt={runtime:worker.runtime,formerSession:value.job.formerSession,sessionId:worker.sessionId,
  unitId:value.job.unitId,jobRevision:value.jobRevision,digest:rendered.digest,bytes:rendered.bytes,acknowledged:true};
 if(!Object.keys(receipt).every(key=>value.receipt?.[key]===receipt[key]))malformed();
 return {jobId,phase:'digest-acknowledged',receipt};
}

export function createFreshJobLifecycle({store,maxPacketBytes=4096}) {
 if(!store || typeof store.read!=='function' || typeof store.commit!=='function' ||
   !Number.isSafeInteger(maxPacketBytes) || maxPacketBytes<256 || maxPacketBytes>16384)
  fail('FRESH_JOB_INVALID','a transactional work store and bounded packet budget are required');
 const read=jobId=>store.read('receipt','fresh-job:'+jobId);
 function commit(jobId,expectedRevision,operation,value){
  return store.commit({kind:'receipt',key:'fresh-job:'+jobId,expectedRevision,operation,value});
 }
 const projectStartup=request=>projectFreshJobStartup({...request,store,maxPacketBytes});
 return Object.freeze({
  async launch({input,operation,observeSource,adapter}){
   if(input===null)return {phase:'parked'};
   const job=validatePlan(input);
   if(!identity(operation) || typeof observeSource!=='function' || typeof adapter?.startFresh!=='function')
    fail('FRESH_JOB_INVALID','a managed fresh-launch adapter and trusted source observer are required');
   const prior=read(job.jobId);
   if(prior?.value?.operation===operation){
    if(JSON.stringify(validatePlan(prior.value.job))!==JSON.stringify(job))
     fail('SQLITE_STATE_OPERATION_CONFLICT','operation ID is already bound to different input');
    return {phase:prior.value.phase,invoked:false};
   }
   if(prior && prior.value.phase!=='reselection-required')
    fail('SQLITE_STATE_STALE','an existing active launch must be reconciled instead of replaced');
   const expectedRevision=prior?.revision??0;
   packet(job,expectedRevision+1,maxPacketBytes);
   if(!exactSource(await observeSource(job),job))fail('FRESH_JOB_SOURCE_STALE','design or baseline changed; reselect unfinished work');
   if(typeof adapter.preflight==='function')await adapter.preflight({worktree:job.worktree});
   const intent={schema,job,phase:'launch-intent',operation,jobRevision:expectedRevision+1};
   const reserved=commit(job.jobId,expectedRevision,'fresh-start:'+operation,intent);
   if(reserved.replayed)return {phase:read(job.jobId).value.phase,invoked:false};
   if(!exactSource(await observeSource(job),job)){
    commit(job.jobId,reserved.revision,'fresh-park:'+operation,{...intent,phase:'reselection-required',reason:'source-drift'});
    fail('FRESH_JOB_SOURCE_STALE','source drift before dispatch; reselect unfinished work');
   }
   // The dispatch CAS is the single commit after which dispatch becomes ambiguous.
   // A process interrupted beforehand can safely be cancelled by an exclusive revision update.
   const dispatchDigest=digest(JSON.stringify([job,operation,reserved.revision]));
   const dispatch={...intent,phase:'dispatch-intent',dispatchDigest};
   const submitted=commit(job.jobId,reserved.revision,'fresh-dispatch:'+operation,dispatch);
   if(submitted.replayed)return {phase:read(job.jobId).value.phase,invoked:false};
   const binding=assertWorker(await adapter.startFresh({jobId:job.jobId,operation,worktree:job.worktree,dispatchDigest}),job);
   commit(job.jobId,submitted.revision,'fresh-worker:'+operation,{...dispatch,phase:'worker-bound',binding});
   return {phase:'worker-bound',invoked:true};
  },
  async reconcile({jobId,operation,observeSource,adapter}){
   if(!identity(jobId)||!identity(operation))fail('FRESH_JOB_INVALID','exact reservation coordinates are required');
   const record=read(jobId),value=record?.value;
   if(value?.schema!==schema || value.operation!==operation)fail('FRESH_JOB_NOT_BOUND','no exact recorded launch exists');
   if(value.phase==='launch-intent'){
    // Old experimental rows without jobRevision predate the dispatch boundary and stay ambiguous.
    if(value.jobRevision!==record.revision)return {phase:'unresolved',invoked:false};
    commit(jobId,record.revision,'fresh-cancel:'+operation,{...value,phase:'reselection-required',reason:'cancelled-before-dispatch'});
    return {phase:'reselection-required',invoked:false};
   }
   if(value.phase!=='dispatch-intent')return {phase:value.phase,invoked:false};
   if(typeof observeSource!=='function'||typeof adapter?.observeLaunch!=='function')
    return {phase:'unresolved',invoked:false};
   if(!exactSource(await observeSource(value.job),value.job))
    return {phase:'unresolved',invoked:false};
   const proof=await adapter.observeLaunch({jobId,operation,dispatchDigest:value.dispatchDigest,worktree:value.job.worktree});
   if(proof?.state!=='observed')return {phase:'unresolved',invoked:false};
   if(proof.jobId!==jobId || proof.operation!==operation || proof.dispatchDigest!==value.dispatchDigest
      || typeof proof.proofDigest!=='string' || !/^sha256:[a-f0-9]{64}$/.test(proof.proofDigest))
    fail('FRESH_JOB_RECONCILIATION_INVALID','observation does not prove the exact launch dispatch');
   const binding=assertWorker(proof.worker,value.job);
   if(!exactSource(await observeSource(value.job),value.job))
    return {phase:'unresolved',invoked:false};
   commit(jobId,record.revision,'fresh-recover:'+operation,{...value,phase:'worker-bound',binding,recoveryDigest:proof.proofDigest});
   return {phase:'worker-bound',invoked:false};
  },
  projectStartup,
  acknowledge({jobId,operation,worker,packetDigest}){
   const {digest:hash,bytes}=projectStartup({jobId,operation,worker});
   if(packetDigest!==hash)fail('FRESH_JOB_ACK_MISMATCH','startup acknowledgment must match the projected packet');
   const {revision,value}=read(jobId);
   if(value.phase==='acknowledged')return value.receipt;
   const receipt={runtime:value.binding.runtime,formerSession:value.job.formerSession,sessionId:value.binding.sessionId,
    unitId:value.job.unitId,jobRevision:value.jobRevision,digest:hash,bytes,acknowledged:true};
   commit(jobId,revision,'fresh-ack:'+operation,{...value,phase:'acknowledged',receipt});
   return receipt;
  },
  inspect(jobId){
   const row=read(jobId)?.value;
   return row?.schema===schema ? {phase:row.phase,jobId,receipt:row.receipt??null} : null;
  },
 });
}
