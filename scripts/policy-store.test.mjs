import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, mkdir, link, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAdapters } from './lib/adapters.mjs';
import { detectPolicyClues, resolveStoredPolicy, setPolicy } from './lib/policy-store.mjs';
import { runPolicyCli } from './policy.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'forge-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project');
  const stateRoot = path.join(root, '.git', 'work-state');
  await mkdir(projectRoot, { recursive: true });
  return { root, projectRoot, stateRoot, adapters: createAdapters({ clock: () => new Date('2026-01-02T03:04:05.000Z'), id: () => 'change-1' }) };
}

test('policy detect reads clues without creating or changing files', async t => {
  const { root, projectRoot, stateRoot } = await fixture(t);
  const before = await readdir(root);
  const clues = await detectPolicyClues({ projectRoot, stateRoot, remote: 'git@example.test:org/app.git' });
  assert.equal(clues.remote, 'git@example.test:org/app.git');
  assert.deepEqual(await readdir(root), before);
});

test('non-interactive resolve uses conservative default and interactive resolve blocks', async t => {
  const { projectRoot, stateRoot } = await fixture(t);
  await assert.rejects(() => resolveStoredPolicy({ stateRoot, projectRoot }), error => error.code === 'POLICY_UNSET');
  const result = await resolveStoredPolicy({ stateRoot, projectRoot, nonInteractive: true });
  assert.equal(result.policy.goal.class, 'task');
  assert.equal(result.policySources['goal.class'], 'unconfirmed-default');
});

test('policy set validates, stores confirmation provenance, and logs requested changes', async t => {
  const { projectRoot, stateRoot, adapters } = await fixture(t);
  const options = { level: 'project', projectRoot, stateRoot, adapters };
  await setPolicy({ ...options, draft: { goal: { class: 'task' }, delivery: 'none' } });
  const result = await setPolicy({ ...options, change: true, reason: 'release preparation', userInputRef: 'conversation:confirmed', draft: { goal: { class: 'product-live' }, retry: { maxPerSignature: 3 } } });
  const saved = JSON.parse(await readFile(path.join(stateRoot, 'policy.json'), 'utf8'));
  const history = await readFile(path.join(stateRoot, 'policy-changes.ndjson'), 'utf8');
  assert.equal(saved.confirmedBy, 'user');
  assert.equal(saved.confirmedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(result.policySources['goal.class'], 'project');
  assert.match(history, /"before"/);
  assert.match(history, /"reason":"release preparation"/);
  await assert.rejects(() => setPolicy({ ...options, draft: { goal: { class: 'task' }, retry: { maxPerResolver: 9 } } }), /unsupported fields|invalid retry/);
  await assert.rejects(() => setPolicy({ ...options, level: 'workspace', workspaceRoot: path.join(projectRoot, 'child'), draft: { goal: { class: 'task' } } }));
});

test('policy CLI reports POLICY_UNSET and accepts non-interactive mode', async t => {
  const { projectRoot, stateRoot } = await fixture(t);
  const base = ['policy', 'resolve', '--state-root', stateRoot, '--project-root', projectRoot];
  const blocked = JSON.parse((await runPolicyCli(base)).split('RESULT ')[1]);
  const fallback = JSON.parse((await runPolicyCli([...base, '--non-interactive'])).split('RESULT ')[1]);
  assert.equal(blocked.code, 3);
  assert.equal(blocked.error, 'POLICY_UNSET');
  assert.equal(fallback.policySources['goal.class'], 'unconfirmed-default');
  const notice = await runPolicyCli(['policy', 'startup-notice', '--state-root', stateRoot, '--project-root', projectRoot]);
  assert.match(notice.split('\n')[0], /run policy-setup/);
});

test('registered SessionStart hook emits one notice without prompting or writing', async t => {
  const { projectRoot } = await fixture(t);
  execFileSync('git', ['init', '--quiet'], { cwd: projectRoot });
  const hookConfig = JSON.parse(await readFile(new URL('../hooks/hooks.json', import.meta.url), 'utf8'));
  const hookCommand = hookConfig.hooks.SessionStart[0].hooks[0].command;
  assert.match(hookCommand, /policy-startup-hook\.mjs/);
  const output = execFileSync(process.execPath, [new URL('./policy-startup-hook.mjs', import.meta.url).pathname], { cwd: projectRoot, encoding: 'utf8' });
  assert.equal(output, 'Work policy is not configured; run policy-setup before starting a unit.\n');
  await assert.rejects(() => readFile(path.join(projectRoot, '.git', 'work-state', 'policy.json')));
});

test('AC-1 AC-2 root-cause continuation is confirmed explicitly and retains numeric limits and policy source', async t => {
  const { projectRoot, stateRoot, adapters } = await fixture(t);
  const options = { level: 'project', projectRoot, stateRoot, adapters };
  const draft = { goal: { class: 'task' }, retry: { onExhaustion: 'root-cause' } };
  await assert.rejects(setPolicy({ ...options, draft }), /explicit policy confirmation/);
  await assert.rejects(setPolicy({ ...options, draft: { ...draft, retry: { onExhaustion: 'unlimited' } } }), /stop or root-cause/);
  await setPolicy({ ...options, draft, userInputRef: 'conversation:confirmed' });
  const result = await resolveStoredPolicy({ stateRoot, projectRoot });
  assert.deepEqual(result.policy.retry, { onExhaustion: 'root-cause', maxPerSignature: 2, maxResolver: 2 });
  assert.equal(result.policySources['retry.onExhaustion'], 'project');
  const history = JSON.parse(await readFile(path.join(stateRoot, 'policy-changes.ndjson'), 'utf8'));
  assert.equal(history.userInputRef, 'conversation:confirmed');
  const override = await resolveStoredPolicy({ stateRoot, projectRoot, user: { retry: { onExhaustion: 'stop' } } });
  assert.equal(override.policySources['retry.onExhaustion'], 'user');
  assert.equal(override.policy.retry.onExhaustion, 'stop');
});


test('explicit-root CLI refuses a held native policy write and succeeds after the exact lock releases',async t=>{
 const f=await fixture(t);
 await setPolicy({...f,level:'project',draft:{goal:{class:'task'}}});
 const draft=path.join(f.root,'draft.json');
 await writeFile(draft,JSON.stringify({goal:{class:'product-live'}}));
 const args=['policy','set','--level','project','--state-root',f.stateRoot,'--project-root',f.projectRoot,
  '--draft',draft,'--change','--reason','verified test change','--user-input-ref','fixture:approved'];
 const lock=await f.adapters.stateLock(path.join(f.stateRoot,'.policy-write.guard'),{wait:false});
 try{
  const before=await readFile(path.join(f.stateRoot,'policy.json'));
  const busy=JSON.parse((await runPolicyCli(args,{adapters:f.adapters})).split('RESULT ')[1]);
  assert.equal(busy.error,'POLICY_WRITER_BUSY');
  assert.deepEqual(await readFile(path.join(f.stateRoot,'policy.json')),before);
  await assert.rejects(readFile(path.join(f.stateRoot,'policy-changes.ndjson')),{code:'ENOENT'});
 }finally{await lock.close();}
 const saved=JSON.parse((await runPolicyCli(args,{adapters:f.adapters})).split('RESULT ')[1]);
 assert.equal(saved.code,0);
 const audit=JSON.parse(await readFile(path.join(f.stateRoot,'policy-changes.ndjson'),'utf8'));
 assert.equal(audit.before.goal.class,'task');
 assert.equal(audit.after.goal.class,'product-live');
});

test('a shared global destination has the same writer lock across explicit state roots and aliases',async t=>{
 const f=await fixture(t);
 const globalRoot=path.join(f.root,'global'),alias=path.join(f.root,'global-alias'),stateRoot=path.join(f.root,'other');
 await setPolicy({...f,level:'global',globalRoot,draft:{goal:{class:'task'}}});
 await symlink(globalRoot,alias);
 const lock=await f.adapters.stateLock(path.join(globalRoot,'work-state','.policy-write.guard'),{wait:false});
 const change={...f,stateRoot,level:'global',globalRoot:alias,change:true,reason:'fixture',userInputRef:'fixture:approved',draft:{goal:{class:'product-live'}}};
 try{
  await assert.rejects(setPolicy(change),{code:'POLICY_WRITER_BUSY'});
  await assert.rejects(readFile(path.join(stateRoot,'policy-changes.ndjson')),{code:'ENOENT'});
  // The failed two-lock acquisition released any earlier audit lock.
  const auditLock=await f.adapters.stateLock(path.join(stateRoot,'.policy-write.guard'),{wait:false});
  await auditLock.close();
 }finally{await lock.close();}
 await setPolicy(change);
 const audit=JSON.parse(await readFile(path.join(stateRoot,'policy-changes.ndjson'),'utf8'));
 assert.equal(audit.before.goal.class,'task');
});

test('a symlink at the policy writer lock is denied instead of following it',async t=>{
 const f=await fixture(t);
 await mkdir(f.stateRoot,{recursive:true});
 const foreign=path.join(f.root,'foreign');
 await writeFile(foreign,'untouched');
 await symlink(foreign,path.join(f.stateRoot,'.policy-write.guard'));
 await assert.rejects(setPolicy({...f,level:'project',draft:{goal:{class:'task'}}}),{code:'POLICY_LOCK_INVALID'});
 assert.equal(await readFile(foreign,'utf8'),'untouched');
});


test('an aliased audit leaf is rejected before publication and cannot write outside the held domain',async t=>{
 const f=await fixture(t);
 await setPolicy({...f,level:'project',draft:{goal:{class:'task'}}});
 const policy=path.join(f.stateRoot,'policy.json'), audit=path.join(f.stateRoot,'policy-changes.ndjson'), foreign=path.join(f.root,'foreign');
 await writeFile(foreign,'independent audit');
 const before=await readFile(policy);
 const change={...f,level:'project',change:true,reason:'fixture',userInputRef:'fixture:approved',draft:{goal:{class:'product-live'}}};
 for(const alias of [symlink,link]){
  await alias(foreign,audit);
  await assert.rejects(setPolicy(change),{code:'POLICY_WRITER_INVALID_FILE'});
  assert.deepEqual(await readFile(policy),before);
  assert.equal(await readFile(foreign,'utf8'),'independent audit');
  await rm(audit);
 }
 await rm(policy);
 await symlink(foreign,policy);
 await assert.rejects(setPolicy(change),{code:'POLICY_WRITER_INVALID_FILE'});
 assert.equal(await readFile(foreign,'utf8'),'independent audit');
});
