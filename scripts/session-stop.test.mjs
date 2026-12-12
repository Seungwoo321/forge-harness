import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAdapters } from './lib/adapters.mjs';
import { createUnitStateStore } from './lib/unit-state.mjs';
import { runUnitCli } from './lib/unit-driver.mjs';
import { runPublicUnitCli } from './lib/runtime-adapters.mjs';

const parse = output => JSON.parse(output.slice(output.lastIndexOf('RESULT ') + 7));
async function fixture(t, scope = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createUnitStateStore(root), adapters = createAdapters();
  await store.create({ schema: 'harness.unit/1', unit: 'u', revision: 0, state: 'Implementing', kind: 'impl',
    policy: { goal: { class: 'product-prelaunch' }, review: { mode: 'none' }, retry: { maxPerSignature: 1 }, delivery: 'none' }, ...scope });
  const failure = path.join(root, 'failure.json'), request = path.join(root, 'stop.json');
  await writeFile(failure, JSON.stringify({ class: 'user-domain', failurePoint: 'approval', reason: 'Required publishing permission is missing',
    resumeCondition: 'The authorized owner grants publishing permission' }));
  const resultFields = { title: 'Work stopped', objective: 'Deliver the approved change', acceptance: 'Approved criteria',
    tracking: 'Local unit', decision: 'Await permission', changed: ['Implementation prepared'], verification: 'Checks passed',
    remainingRisk: 'Request cannot invent a different stop reason', nextFirstAction: 'Request cannot invent a resume condition' };
  await writeFile(request, JSON.stringify({ resultFields }));
  const run = async (...argv) => parse(await runUnitCli(['unit', ...argv], { cwd: root, stateRoot: root, adapters }));
  return { root, store, request, failure, resultFields, run, stop: () => run('fail', 'u', '--failure', failure) };
}

test('public stop publishes the recorded blocker without a recipient and preserves Stopped', async t => {
  const f = await fixture(t);
  assert.notEqual((await f.run('stop', 'u', '--request', f.request)).code, 0);
  assert.equal((await f.store.read('u')).state, 'Implementing');
  assert.equal((await f.stop()).state, 'Stopped');
  const result = await f.run('stop', 'u', '--request', f.request);
  assert.equal(result.state, 'Stopped');
  assert.equal(result.finalizePending, false);
  const record = await f.store.read('u');
  assert.equal(record.state, 'Stopped');
  assert.equal(record.stoppedFrom, 'Implementing');
  assert.equal(record.sessionFinalization, undefined);
  const report = await readFile(result.resultPath, 'utf8');
  assert.match(report, /Required publishing permission is missing/);
  assert.match(report, /목표 중단 — user-domain · 재개: The authorized owner grants publishing permission\n?$/);
  assert.doesNotMatch(report, /Request cannot invent|인계 완료/);
  assert.equal((await f.run('stop', 'u', '--request', f.request)).resultDigest, result.resultDigest);
});

for (const mode of ['user-domain', 'retry-limit']) test(`public ${mode} stop automatically finalizes only the exact authorized worker`, async t => {
  const f = await fixture(t);
  if (mode === 'retry-limit') {
    await writeFile(f.failure, JSON.stringify({ class: 'product', failurePoint: 'gate:unit', reason: 'Invariant failed' }));
    assert.equal((await f.stop()).state, 'Implementing');
  }
  await f.stop();
  const owner = { sessionId: 'owner', incarnationId: 'inc', cwd: f.root, closable: true,
    worker: { pid: 42, executable: 'codex', incarnationId: 'worker-inc', threadId: 'thread' } };
  await writeFile(f.request, JSON.stringify({ resultFields: f.resultFields,
    parentRuntime: { sessionId: owner.sessionId, incarnationId: owner.incarnationId, cwd: owner.cwd } }));
  const module = path.join(f.root, 'provider.mjs');
  await writeFile(module, `export function createRuntimeAdapters() { return { sessionRunner: {
    contractVersion:'harness.session-adapter/1', capabilities:['fix-forward','failure-classification-five-way','retry-limit','ops-e0-only','policy-review'],
    async observe() { return ${JSON.stringify(owner)}; },
    async execute(input) { if(input.effect!=='session.close'||input.args.recipient!==null) throw Error('unexpected session effect');
      return {closed:true,sessionId:input.args.session,incarnationId:input.args.incarnation}; },
    async verify(input) { return {status:'completed',result:{closed:true,sessionId:input.args.session,incarnationId:input.args.incarnation}}; }
  } }; }`);
  const result = parse(await runPublicUnitCli(['unit', 'stop', 'u', '--request', f.request, '--state-root', f.root,
    '--project-root', f.root, '--adapters', module], { cwd: f.root }));
  assert.equal(result.finalizer.status, 'running');
  let record;
  for (let index = 0; index < 500; index += 1) {
    record = await f.store.read('u');
    if (record.sessionFinalization.launch.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(record.state, 'Stopped');
  assert.equal(record.sessionFinalization.mode, 'stopped');
  assert.equal(record.sessionFinalization.recipient, null);
  assert.equal(record.sessionFinalization.launch.status, 'completed');
  assert.ok(record.sessionFinalization.closeReceipt);
  if (mode === 'retry-limit') {
    const causes = JSON.parse(await readFile(path.join(f.root, 'causes.json'), 'utf8'));
    assert.equal(causes['gate:unit|Invariant failed'].retries, 1);
    assert.match(record.stoppedResult.stop.resumeCondition, /gate:unit\|Invariant failed; recorded retry and resolver budgets remain in force/);
  }
});

test('stopped result publication refuses altered failure evidence', async t => {
  const f = await fixture(t);
  await f.stop();
  const record = await f.store.read('u');
  await writeFile(path.join(f.root, record.failures[0].path), '{}');
  const result = await f.run('stop', 'u', '--request', f.request);
  assert.notEqual(result.code, 0);
  assert.equal(result.error, 'SESSION_FINALIZATION_INVALID');
  assert.equal((await f.store.read('u')).resultRef, undefined);
});

test('public deferred scope records exact decision and criterion resume conditions without a recipient', async t => {
  const f = await fixture(t, { state: 'Scoped', canon: [{ path: 'docs/spec.md', digest: 'sha256:spec' }],
    acceptance: [{ id: 'AC-1', text: 'First behavior', status: 'open' }, { id: 'AC-2', text: 'Second behavior', status: 'open' }],
    openDecisions: [
      { id: 'D-1', kind: 'preference', question: 'Choose first behavior', options: ['A', 'B'], blocks: ['AC-1'], requiredAction: null, canonRefs: ['docs/spec.md'], answer: null },
      { id: 'D-2', kind: 'preference', question: 'Choose second behavior', options: ['C', 'D'], blocks: ['AC-2'], requiredAction: null, canonRefs: ['docs/spec.md'], answer: null },
    ] });
  assert.equal((await f.run('decision', 'notify', 'u', '--decision-id', 'D-1')).state, 'Scoped');
  assert.equal((await f.run('decision', 'notify', 'u', '--decision-id', 'D-2')).state, 'Stopped');
  await writeFile(f.request, JSON.stringify({ resultFields: { ...f.resultFields, decision: 'Await recorded product decisions' } }));
  const result = await f.run('stop', 'u', '--request', f.request);
  assert.equal(result.state, 'Stopped');
  assert.equal(result.finalizePending, false);
  const record = await f.store.read('u');
  assert.equal(record.stoppedFrom, 'Scoped');
  assert.equal(record.sessionFinalization, undefined);
  assert.deepEqual(record.stoppedResult.stop.decisionRefs.map(item => item.id), ['D-1', 'D-2']);
  assert.deepEqual(record.stoppedResult.stop.acceptanceIds, ['AC-1', 'AC-2']);
  assert.match(record.stoppedResult.stop.resumeCondition, /Answer decisions D-1, D-2.*clear deferrals.*AC-1, AC-2/);
  const report = await readFile(result.resultPath, 'utf8');
  assert.match(report, /D-1: Choose first behavior; D-2: Choose second behavior/);
  assert.doesNotMatch(report, /인계 완료|permission/);
  assert.equal((await f.run('stop', 'u', '--request', f.request)).resultDigest, result.resultDigest);
  assert.equal((await f.run('decision', 'resolve', 'u', '--decision-id', 'D-1', '--answer', 'A')).state, 'Stopped');
  assert.equal((await f.run('decision', 'resolve', 'u', '--decision-id', 'D-2', '--answer', 'C')).state, 'Scoped');
  assert.ok((await f.store.read('u')).acceptance.every(item => item.status === 'open'));
});
