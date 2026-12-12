import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runGoalCli } from './goal.mjs';
import { createGoalStore, goalDigest } from './lib/goal-store.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'goal-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = path.join(root, 'input.md');
  await writeFile(input, 'Approved work');
  const ref = { path: input, digest: goalDigest('Approved work') };
  const definition = { id: 'G1', objective: 'Complete approved work', criteria: [{ id: 'C1', text: 'Works' }],
    work: [{ unit: 'U1', cwd: root, request: ref, packet: ref, criteria: [{ goalCriterion: 'C1', acceptanceRef: 'AC1' }] }],
    approval: { userInputRef: 'input:1', reason: 'Approved by user' }, policy: { provider: 'codex' } };
  const request = path.join(root, 'request.json');
  await writeFile(request, JSON.stringify(definition));
  const module = path.join(root, 'providers.mjs');
  await writeFile(module, `export const createRuntimeAdapters = () => ({provider:{verifyUserInput:async input => ({...input, verified:true})}});`);
  const flags = ['--state-root', root, '--request', request];
  return { root, definition, request, module, flags, store: createGoalStore(root) };
}

test('public CLI cannot create an approved goal from a caller-provided reference alone', async t => {
  const f = await fixture(t);
  const result = await runGoalCli(['create', 'G1', ...f.flags], { cwd: f.root });
  assert.equal(result.code, 3);
  assert.equal(result.error, 'EFFECT_APPROVAL_REQUIRED');
  assert.equal(await f.store.read('G1'), null);
});

test('CLI provider registration cannot replace core command execution', async t => {
  const f = await fixture(t);
  await writeFile(f.module, `export const createRuntimeAdapters = () => ({command:async()=>({}),provider:{verifyUserInput:async input=>({...input,verified:true})}});`);
  const result = await runGoalCli(['create', 'G1', ...f.flags, '--adapters', f.module], { cwd: f.root });
  assert.equal(result.code, 3);
  assert.match(result.message, /register only/);
  assert.equal(await f.store.read('G1'), null);
});

test('approved CLI creation persists exact criteria and missing execution policy records a durable blocker', async t => {
  const f = await fixture(t);
  const result = await runGoalCli(['create', 'G1', ...f.flags, '--adapters', f.module], { cwd: f.root });
  assert.equal(result.code, 0);
  assert.deepEqual(result.goal.criteria, f.definition.criteria);
  const run = await runGoalCli(['run', 'G1', '--state-root', f.root, '--adapters', f.module], { cwd: f.root });
  assert.equal(run.code, 3);
  assert.equal(run.goal.state, 'Stopped');
  assert.match(run.goal.blocker.reason, /model and effort/);
  assert.equal(run.goal.launch, null);
  const shown = await runGoalCli(['show', 'G1', '--state-root', f.root], { cwd: f.root });
  assert.equal(shown.goal.revision, run.goal.revision);
});

test('public recovery verifies the exact stopped intent, adopts once, and preserves it for explicit resume', async t => {
  const f = await fixture(t);
  await f.store.create(f.definition);
  const intentId = goalDigest('uncertain-thread-creation');
  await f.store.update('G1', goal => ({ ...goal, revision: goal.revision + 1, state: 'Stopped',
    blocker: { reason: 'Native creation response lost', resumeCondition: 'Recover the exact idle native thread' },
    launch: { id: intentId, cwd: f.root, status: 'intent' } }));
  const calls = path.join(f.root, 'recovery-calls.json');
  await writeFile(f.module, `import {appendFile} from 'node:fs/promises';
export const createRuntimeAdapters = () => ({provider:{verifyUserInput:async input => ({...input, verified:true})}});
export const createGoalAdapter = () => ({recoverThread:async input => {await appendFile(${JSON.stringify(calls)}, JSON.stringify(input)+'\\n');return {adopted:true,threadId:input.threadId}}});`);
  const request = { intentId, threadId: 'exact-idle-thread', expectedRevision: 2,
    approval: { userInputRef: 'input:recovery', reason: 'User approved this existing idle thread' } };
  await writeFile(f.request, JSON.stringify(request));
  const first = await runGoalCli(['recover', 'G1', ...f.flags, '--adapters', f.module], { cwd: f.root });
  assert.equal(first.code, 0);
  assert.equal(first.goal.state, 'Stopped');
  assert.equal(first.goal.launch.id, intentId);
  assert.equal(first.goal.history.at(-1).action, 'recover');
  const second = await runGoalCli(['recover', 'G1', ...f.flags, '--adapters', f.module], { cwd: f.root });
  assert.equal(second.code, 0);
  assert.equal(second.goal.revision, first.goal.revision);
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 1);
  await writeFile(f.request, JSON.stringify({ ...request, intentId: goalDigest('other-intent') }));
  const wrong = await runGoalCli(['recover', 'G1', ...f.flags, '--adapters', f.module], { cwd: f.root });
  assert.equal(wrong.error, 'GOAL_RECOVERY_INVALID');
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 1);
});

test('public run emits the immutable terminal report and acknowledges its stable event once', async t => {
  const f = await fixture(t);
  await f.store.create(f.definition);
  const report = '# Completed unit\n전체 목표 완료 — Complete approved work';
  const reportPath = path.join(f.root, 'published.md');
  await writeFile(reportPath, report);
  const event = { id: 'G1:3:unit-finished', type: 'unit-finished', unit: 'U1', resultRef: { path: reportPath, digest: goalDigest(report) } };
  await f.store.update('G1', goal => ({ ...goal, revision: goal.revision + 1, state: 'Completed',
    work: goal.work.map(w => ({ ...w, state: 'finished' })), completion: { proof: [] }, events: [event] }));
  const supervisorModule = fileURLToPath(new URL('./lib/goal-supervisor.mjs', import.meta.url));
  await writeFile(f.module, `import { supervisorCapabilities } from ${JSON.stringify(supervisorModule)};
export const createGoalAdapter = () => ({contractVersion:'harness.goal-supervisor-adapter/1',capabilities:supervisorCapabilities,
start:async()=>{},observe:async()=>{},inspectUnit:async()=>{},verifyCompletion:async()=>{},finalizeUnit:async()=>{},suspend:async()=>{},wait:async()=>{}});`);
  const argv = [fileURLToPath(new URL('./goal.mjs', import.meta.url)), 'run', 'G1', '--state-root', f.root, '--adapters', f.module];
  const first = await promisify(execFile)(process.execPath, argv);
  assert.ok(first.stdout.includes(`EVENT ${JSON.stringify(event)}\n${report}\n`));
  const second = await promisify(execFile)(process.execPath, argv);
  assert.equal(second.stdout.includes('EVENT '), false);
  assert.deepEqual((await f.store.read('G1')).publications, [event.id]);
});

test('public run cannot publish a changed terminal report after its event was recorded', async t => {
  const f = await fixture(t);
  await f.store.create(f.definition);
  const reportPath = path.join(f.root, 'published.md');
  await writeFile(reportPath, '전체 목표 완료 — changed');
  await f.store.update('G1', goal => ({ ...goal, revision: goal.revision + 1, state: 'Completed',
    work: goal.work.map(w => ({ ...w, state: 'finished' })), completion: { proof: [] },
    events: [{ id: 'G1:3:unit-finished', type: 'unit-finished', resultRef: { path: reportPath, digest: goalDigest('전체 목표 완료 — original') } }] }));
  const supervisorModule = fileURLToPath(new URL('./lib/goal-supervisor.mjs', import.meta.url));
  await writeFile(f.module, `import { supervisorCapabilities } from ${JSON.stringify(supervisorModule)};
export const createGoalAdapter = () => ({contractVersion:'harness.goal-supervisor-adapter/1',capabilities:supervisorCapabilities,
start:async()=>{},observe:async()=>{},inspectUnit:async()=>{},verifyCompletion:async()=>{},finalizeUnit:async()=>{},suspend:async()=>{},wait:async()=>{}});`);
  const seen = [];
  const result = await runGoalCli(['run', 'G1', '--state-root', f.root, '--adapters', f.module], { publish: event => seen.push(event) });
  assert.equal(result.code, 3);
  assert.match(result.goal.publicationFailure.reason, /goal input changed/);
  assert.deepEqual(seen, []);
  assert.deepEqual(result.goal.publications, []);
});

test('worker execution context follows the approved changing, ops, and review control-plane profiles', async t => {
  for (const kind of ['impl', 'ops', 'review']) {
    const f = await fixture(t);
    const request = { kind, ...(kind === 'ops' ? { observations: [{ id: 'READ1', path: '/approved/source', digest: goalDigest('source') }] } : {}) };
    const requestPath = path.join(f.root, 'approved-unit.json');
    const content = JSON.stringify(request);
    await writeFile(requestPath, content);
    await f.store.create({ ...f.definition, work: f.definition.work.map(w => ({ ...w, request: { path: requestPath, digest: goalDigest(content) } })) });
    const supervisorModule = fileURLToPath(new URL('./lib/goal-supervisor.mjs', import.meta.url));
    await writeFile(f.module, `import { supervisorCapabilities } from ${JSON.stringify(supervisorModule)};
export const createGoalAdapter = () => ({contractVersion:'harness.goal-supervisor-adapter/1',capabilities:supervisorCapabilities,
start:async()=>({status:'unknown'}),observe:async intent=>({status:'not-started',verified:true,intentId:intent.id}),
inspectUnit:async()=>{},verifyCompletion:async()=>{},finalizeUnit:async()=>{},suspend:async()=>{},wait:async()=>{}});`);
    const result = await runGoalCli(['advance', 'G1', '--state-root', f.root, '--adapters', f.module]);
    assert.equal(result.code, 0, result.message);
    const execution = result.goal.launch.execution;
    assert.equal(execution.kind, kind);
    assert.equal(execution.progress.at(-1), f.module);
    if (kind === 'ops') {
      assert.equal(execution.scope, undefined);
      assert.equal(execution.review, undefined);
      assert.deepEqual(execution.observations[0].argv.slice(2, 7), ['unit', 'effect', 'U1', '--effect', 'file.read']);
      assert.deepEqual(JSON.parse(await readFile(execution.observations[0].args.path)), { id: 'READ1' });
      assert.ok(execution.references.some(ref => ref.digest === execution.observations[0].args.digest));
    } else if (kind === 'review') {
      assert.equal(execution.scope, undefined);
      assert.deepEqual(execution.review.slice(2, 7), ['unit', 'stage', 'open', 'U1', 'review']);
    } else assert.deepEqual(execution.scope.slice(2, 7), ['unit', 'stage', 'open', 'U1', 'scope']);
  }
});
