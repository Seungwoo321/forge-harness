import { createHash } from 'node:crypto';
import path from 'node:path';
import { projectFreshJobStartup } from './fresh-session-job.mjs';

// Review against the generated App Server v2 schema for this exact release,
// not a promise that a given installed runtime emits these notifications.
export const codexFirstTurnProtocol='codex-app-server/0.172.0/v2';
const identity=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const runId=value=>typeof value==='string'&&value.length>0&&value.length<=1024&&!/[\x00-\x1f\x7f]/.test(value);
const digest=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
const unavailable=reason=>({state:'unproven',reason});

function jobProjection(store,binding) {
 const {jobId,operation,dispatchDigest,threadId,worktree,formerSession,maxPacketBytes}=binding;
 const row=store.read('receipt','fresh-job:'+jobId)?.value;
 if(row?.phase!=='worker-bound'||row.dispatchDigest!==dispatchDigest||row.job?.formerSession!==formerSession)
  return null;
 return projectFreshJobStartup({store,jobId,operation,maxPacketBytes,worker:{runtime:'codex-app-server',source:'startup',sessionId:threadId,worktree}});
}

// Consumes a bounded, already filtered observation from an independently owned
// transport. Cannot authenticate that transport, persist a receipt, or close a session.
export function classifyCodexFirstTurn({protocol,store,binding,notifications}={}) {
 if(protocol!==codexFirstTurnProtocol)return unavailable('unsupported-protocol');
 if(!binding||typeof binding.jobId!=='string'||!/^job:[a-f0-9]{64}$/.test(binding.jobId??'')||
  ![binding.operation,binding.threadId,binding.formerSession,binding.turnId].every(identity)||
  binding.threadId===binding.formerSession||!digest(binding.dispatchDigest)||
  !['user','project','plugin'].includes(binding.source)||typeof binding.sourcePath!=='string'||
  !path.isAbsolute(binding.sourcePath)||typeof binding.worktree!=='string'||!path.isAbsolute(binding.worktree)||
  !Array.isArray(notifications)||notifications.length>5)return unavailable('invalid-bound-observation');
 let projected;
 try{projected=jobProjection(store,binding);}catch{return unavailable('job-binding-unproven');}
 if(!projected)return unavailable('job-binding-unproven');
 let phase=0,started=null,modelAcknowledgmentObserved=false,turnCompleted=false;
 for(const entry of notifications){
  const {method,params}=entry??{};
  if(params?.threadId!==binding.threadId)return unavailable('foreign-notification');
  const run=params.run;
  const sameHook=run?.eventName==='sessionStart'&&run.handlerType==='command'&&run.executionMode==='sync'&&
   run.scope==='thread'&&run.sourcePath===binding.sourcePath&&run.source===binding.source&&runId(run.id)&&
   Number.isSafeInteger(run.displayOrder)&&run.displayOrder>=0&&
   Number.isSafeInteger(run.startedAt)&&run.startedAt>=0;
  if(method==='turn/started'&&phase===0){
   if(params.turn?.id!==binding.turnId||params.turn.status!=='inProgress')return unavailable('wrong-initial-turn');
   phase=1;
  }else if(method==='hook/started'&&phase===1){
   if(params.turnId!==binding.turnId||!sameHook||run.status!=='running'||run.completedAt!==null)
    return unavailable('startup-run-unproven');
   started=run;
   phase=2;
  }else if(method==='hook/completed'&&phase===2){
   if(params.turnId!==binding.turnId||!sameHook||run.id!==started.id||run.displayOrder!==started.displayOrder||run.startedAt<started.startedAt||
    run.status!=='completed'||!Number.isSafeInteger(run.completedAt)||run.completedAt<run.startedAt||
    !Array.isArray(run.entries)||run.entries.length!==1||run.entries[0]?.kind!=='context')
    return unavailable('startup-completion-unproven');
   const content=run.entries[0].text;
   if(typeof content!=='string'||content.length>projected.bytes||Buffer.byteLength(content)!==projected.bytes||
    'sha256:'+createHash('sha256').update(content).digest('hex')!==projected.digest)
    return unavailable('context-digest-mismatch');
   phase=3;
  }else if(method==='item/completed'&&phase===3){
   const item=params.item;
   if(params.turnId!==binding.turnId||item?.type!=='agentMessage'||!identity(item.id)||
    typeof item.text!=='string'||item.text.length>512||Buffer.byteLength(item.text)>512)return unavailable('model-acknowledgment-unproven');
   let value;
   try{value=JSON.parse(item.text);}catch{return unavailable('model-acknowledgment-unproven');}
   if(!value||Object.keys(value).sort().join(',')!=='jobId,packetDigest,schema'||value.schema!=='harness.first-turn-ack/1'||
    value.jobId!==binding.jobId||value.packetDigest!==projected.digest)return unavailable('model-acknowledgment-unproven');
   modelAcknowledgmentObserved=true;
   phase=4;
  }else if(method==='turn/completed'&&[3,4].includes(phase)){
   if(params.turn?.id!==binding.turnId||params.turn.status!=='completed'||params.turn.error!==null)
    return unavailable('initial-turn-not-completed');
   turnCompleted=true;
   phase=5;
  }else return unavailable('duplicate-or-unordered-notification');
 }
 if(phase<3)return unavailable('startup-evidence-incomplete');
 return {state:modelAcknowledgmentObserved&&turnCompleted?'acknowledgment-observed':'hook-context-observed',
  jobId:binding.jobId,threadId:binding.threadId,turnId:binding.turnId,bytes:projected.bytes,digest:projected.digest,
  modelAcknowledgmentObserved,turnCompleted};
}
