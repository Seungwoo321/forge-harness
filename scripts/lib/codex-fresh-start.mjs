import path from 'node:path';
import { verifyCodexHookDeployment } from './codex-hook-deployment.mjs';

const sha=/^sha256:[a-f0-9]{64}$/;
const fail=(message,code='CODEX_FRESH_HOOK_UNVERIFIED')=>{throw Object.assign(new Error(message),{code});};
const absolute=value=>typeof value==='string'&&path.isAbsolute(value)&&path.normalize(value)===value;

// Host responses must come from one owned App Server connection. No trust is
// granted here, and callers must supply a reviewed key, source and hash.
export function verifyCodexFreshHook(response,{cwd,definition}) {
 if(!absolute(cwd) || !absolute(definition?.sourcePath) || !sha.test(definition?.hash??'') ||
    typeof definition?.key!=='string' || !definition.key ||
    typeof definition?.command!=='string' || !definition.command ||
    !['user','project','plugin'].includes(definition.source))
  fail('expected an independently reviewed hook definition');
 const entries=response?.data?.filter?.(entry=>entry?.cwd===cwd);
 if(entries?.length!==1 || !Array.isArray(entries[0].errors) || entries[0].errors.length || !Array.isArray(entries[0].hooks))
  fail('native hook listing is absent or ambiguous for the exact worktree');
 // No other enabled SessionStart can inject competing startup context.
 const matches=entries[0].hooks.filter(hook=>hook?.enabled===true && hook.eventName==='sessionStart');
 if(matches.length!==1)fail('expected exactly one enabled startup hook');
 const [hook]=matches;
 if(hook.trustStatus!=='trusted' || hook.isManaged!==false || hook.async!==false ||
    hook.handlerType!=='command' || hook.matcher!=='^startup$' ||
    hook.key!==definition.key || hook.currentHash!==definition.hash ||
    hook.source!==definition.source || hook.sourcePath!==definition.sourcePath || hook.command!==definition.command)
  fail('startup hook is untrusted, changed, asynchronous, or differs from the reviewed definition');
 return {key:hook.key,hash:hook.currentHash};
}

function threadIdentity(result,{cwd,formerSession,id}) {
 const thread=result?.thread;
 if(typeof thread?.id!=='string' || !thread.id || thread.id===formerSession ||
    thread.cwd!==cwd || (id!==undefined && thread.id!==id))
  fail('native App Server did not observe a distinct fresh thread in the exact worktree','CODEX_FRESH_THREAD_UNVERIFIED');
 return thread.id;
}

// Creates no turn and runs no project command. First-turn startup output and its
// consumption remain separate proofs; neither follows from thread/start alone.
export function createCodexFreshStartAdapter({rpc,definition,formerSession}){
 if(typeof rpc!=='function' || typeof formerSession!=='string' || !formerSession)
  fail('owned App Server connection and previous session identity are required');
 const reviewed=structuredClone(definition);
 async function preflight(worktree) {
  await verifyCodexHookDeployment({worktree,definition:reviewed});
  return verifyCodexFreshHook(await rpc('hooks/list',{cwds:[worktree]}),{cwd:worktree,definition:reviewed});
 }
 return Object.freeze({
  preflight:({worktree})=>preflight(worktree),
  async startFresh({worktree}){
   await preflight(worktree);
   await verifyCodexHookDeployment({worktree,definition:reviewed});
   const sessionId=threadIdentity(await rpc('thread/start',{cwd:worktree,approvalPolicy:'never',sandbox:'read-only',ephemeral:true}),
    {cwd:worktree,formerSession});
   threadIdentity(await rpc('thread/read',{threadId:sessionId,includeTurns:false}),{cwd:worktree,formerSession,id:sessionId});
   verifyCodexFreshHook(await rpc('hooks/list',{threadId:sessionId}),{cwd:worktree,definition:reviewed});
   await verifyCodexHookDeployment({worktree,definition:reviewed});
   return {runtime:'codex-app-server',sessionId,worktree,source:'startup'};
  },
 });
}
