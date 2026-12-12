import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createGoalStore, goalDigest } from './lib/goal-store.mjs';
import { createUnitStateStore } from './lib/unit-state.mjs';
import { advanceGoal, resumeGoal, stopGoal, supervisorCapabilities } from './lib/goal-supervisor.mjs';
import { createGoalUnitAdapter } from './lib/goal-unit-adapter.mjs';
import { createAdapters } from './lib/adapters.mjs';
import { gateFingerprint } from './lib/evidence.mjs';
import { runUnitCli } from './lib/unit-driver.mjs';
import { selectProfile } from './lib/profile.mjs';

async function setup(t, kind = 'impl', typed = false, successorKind) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'goal-unit-adapter-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateRoot = path.join(root, '.state');
  const ref = async (name, content) => {
    const file = path.join(root, name); await writeFile(file, content);
    return { path: file, digest: goalDigest(content) };
  };
  const source = await ref('source.txt', 'approved content');
  const request = await ref('request.json', JSON.stringify({ kind, request: { text: 'Implement approved work', userInputRef: 'user:1' },
    ...(kind === 'ops' ? { observations: [{ id: 'READ-1', ...source }] } : {}),
    ...(kind === 'review' ? { targetUnit: 'TARGET' } : {}),
    policyOverrides: { goal: { class: 'product-prelaunch' }, delivery: 'none' } }));
  const packet = await ref('packet.md', 'Approved context');
  const successorRequest = successorKind ? await ref('next-request.json', JSON.stringify({ kind: successorKind,
    request: { text: 'Apply the approved follow-up change', userInputRef: 'user:2' },
    policyOverrides: { goal: { class: 'product-prelaunch' }, delivery: 'none' } })) : request;
  const report = await ref('gate.log', 'verified acceptance');
  const gate = { id: 'acceptance', format: 'exec', command: ['verifier'], files: [{ path: 'source.txt', content: 'approved content' }], config: {}, toolVersions: { verifier: '1' } };
  const target = { head: 'head', contentFingerprint: 'sha256:content' };
  const adapters = { ...createAdapters(), git: { async inspectUnit() { return { ...target }; } },
    gates: { async describe(id) { return { ...gate, id, files: [{ path: 'source.txt', content: await readFile(path.join(root, 'source.txt'), 'utf8') }] }; } } };
  const goals = createGoalStore(stateRoot), units = createUnitStateStore(stateRoot);
  await goals.create({ id: 'G1', objective: 'Verify complete product', criteria: [{ id: 'C1', text: 'Every unit works' }], approval: { userInputRef: 'user:1' }, policy: {},
    work: ['U1', 'U2'].map(unit => ({ unit, cwd: root, packet, request: unit === 'U2' ? successorRequest : request, criteria: [{ goalCriterion: 'C1',
      ...(typed && !(unit === 'U2' && successorKind) ? { evidenceRef: kind === 'ops' ? { kind: 'observation', id: 'READ-1' } : { kind: 'review', targetUnit: 'TARGET' } }
        : { acceptanceRef: 'AC-1' }) }] })) });
  const observed = new Map(), starts = [], releases = [];
  const runtime = { capabilities: [...supervisorCapabilities],
    async start(intent) {
      starts.push(intent.id);
      const result = { status: 'started', receipt: { intentId: intent.id, goalId: intent.goalId, unit: intent.unit, cwd: intent.cwd,
        objectiveDigest: intent.objectiveDigest, packetDigest: intent.packet.digest, requestDigest: intent.request.digest,
        nativeStatus: 'active', packetRead: true, workStarted: true, sessionId: `session-${intent.unit}`, incarnationId: `incarnation-${intent.unit}`,
        nativeGoalId: `goal-${intent.unit}`, nativeRequestId: `request-${intent.unit}` } };
      observed.set(intent.id, result); return result;
    },
    async observe(intent) { return observed.get(intent.id) ?? { status: 'not-started', verified: true, intentId: intent.id }; },
    async release(receipt) { releases.push(receipt.sessionId); return { released: true }; },
    async suspend() { return { suspended: true }; }, async wait() {},
  };
  const adapter = createGoalUnitAdapter({ stateRoot, runtime, adaptersForWork: async () => adapters });
  const fields = { title: 'Delivered work', objective: 'Approved unit', acceptance: 'AC-1', tracking: 'none', decision: 'approved',
    changed: 'source.txt', verification: 'gate passed', remainingRisk: 'none', nextFirstAction: 'supervisor selects next work' };
  async function delivered(unit) {
    const fingerprint = gateFingerprint(await adapters.gates.describe('tests', { unit }));
    await units.update(unit, current => ({ ...current, state: 'Delivered', accepted: { ...target },
      acceptance: [{ id: 'AC-1', text: 'Works', status: 'covered' }],
      deliveryResult: { level: 'none', head: target.head, effectRefs: [] }, managedResultFields: fields,
      evidence: selectProfile(current.kind).gates.map(id => ({ gate: id, status: 'passed', exit: 0, covers: ['AC-1'], fingerprint,
        execution: { kind: 'isolated-snapshot-v1', fingerprint }, report: report.path, digest: report.digest })) }));
  }
  return { root, stateRoot, goals, units, starts, releases, report, adapters, fields, delivered, observed, adapter, target, runtime,
    advance: () => advanceGoal({ store: goals, goalId: 'G1', adapter }) };
}

test('real Unit Record bridge publishes only after successor receipt and completes all criterion mappings', async t => {
  const f = await setup(t);
  await f.advance(); await f.delivered('U1');
  await f.advance();
  assert.equal((await f.units.read('U1')).state, 'Delivered');
  await assert.rejects(readFile(path.join(f.stateRoot, 'handoff', 'U1-result.md')), { code: 'ENOENT' });
  await f.advance();
  assert.equal((await f.units.read('U1')).resultRef, undefined);
  await f.advance();
  assert.equal((await f.units.read('U1')).state, 'Closed');
  assert.match(await readFile((await f.units.read('U1')).resultRef.path, 'utf8'), /단위 종료 — 인계 완료: .*다음: U2/);
  assert.deepEqual(f.releases, ['session-U1']);
  await f.delivered('U2');
  await f.advance();
  const goal = await f.advance();
  assert.equal(goal.state, 'Completed');
  assert.equal(goal.completion.proof.length, 2);
  assert.deepEqual(goal.completion.proof.map(p => p.acceptanceRef), ['AC-1', 'AC-1']);
  assert.match(await readFile((await f.units.read('U2')).resultRef.path, 'utf8'), /전체 목표 완료 — Verify complete product/);
  assert.equal(f.starts.length, 2);
});

test('managed workers cannot self-close or announce overall completion', async t => {
  const f = await setup(t); await f.advance(); await f.delivered('U1');
  const request = path.join(f.root, 'finish.json');
  await writeFile(request, JSON.stringify({ resultFields: f.fields, goalComplete: true }));
  const finish = await runUnitCli(['unit', 'finish', 'U1', '--request', request], { cwd: f.root, stateRoot: f.stateRoot, adapters: f.adapters });
  assert.match(finish, /GOAL_SUPERVISOR_REQUIRED|managed goal continuation/);
  await runUnitCli(['unit', 'close', 'U1'], { cwd: f.root, stateRoot: f.stateRoot, adapters: f.adapters });
  assert.equal((await f.units.read('U1')).state, 'Delivered');
  assert.equal((await f.units.read('U1')).resultRef, undefined);
});

test('changed evidence cannot become a completed goal or a terminal result', async t => {
  const f = await setup(t); await f.advance(); await f.delivered('U1');
  await writeFile(f.report.path, 'tampered report');
  await assert.rejects(f.advance(), { code: 'GOAL_REFERENCE_CHANGED' });
  assert.equal((await f.goals.read('G1')).state, 'Active');
  assert.equal((await f.units.read('U1')).resultRef, undefined);
  assert.equal(f.starts.length, 1);
});

test('a successor may change the shared HEAD after launch without invalidating the sealed predecessor', async t => {
  const f = await setup(t); await f.advance(); await f.delivered('U1'); await f.advance();
  const original = f.runtime.start;
  f.runtime.start = async intent => {
    const result = await original(intent);
    f.target.head = 'successor-head'; f.target.contentFingerprint = 'sha256:successor-content';
    return result;
  };
  await f.advance(); await f.advance();
  assert.equal((await f.units.read('U1')).state, 'Closed');
  await f.delivered('U2'); await f.advance();
  assert.equal((await f.advance()).state, 'Completed');
});

test('changed final gate inputs invalidate historical goal contributions', async t => {
  const f = await setup(t); await f.advance(); await f.delivered('U1');
  await f.advance(); await f.advance(); await f.advance();
  await f.delivered('U2'); await f.advance();
  await writeFile(path.join(f.root, 'source.txt'), 'different final inputs');
  assert.deepEqual(await f.adapter.verifyCompletion(await f.goals.read('G1')), []);
  assert.equal((await f.units.read('U1')).state, 'Closed');
});

test('changed sealed acceptance cannot release a predecessor', async t => {
  const f = await setup(t); await f.advance(); await f.delivered('U1');
  await f.advance(); await f.advance();
  await f.units.update('U1', record => ({ ...record, accepted: { ...record.accepted, head: 'forged-head' } }));
  const goal = await f.advance();
  assert.ok(goal.release);
  assert.equal((await f.units.read('U1')).resultRef, undefined);
  assert.equal(f.releases.length, 0);
});

test('a changing-unit acceptance mapping cannot stand in for read-only profile evidence', async t => {
  for (const kind of ['ops', 'review']) {
    const f = await setup(t, kind);
    const goal = await f.advance();
    assert.equal(goal.state, 'Stopped');
    assert.match(goal.blocker.reason, /mapping does not match/);
    assert.equal(f.starts.length, 0);
    assert.equal(await f.units.read('U1'), null);
  }
});

test('an unowned unit with the same request text cannot import a broader policy into a managed goal', async t => {
  const f = await setup(t);
  const request = path.join(f.root, 'unowned-start.json');
  await writeFile(request, JSON.stringify({ kind: 'impl', request: { text: 'Implement approved work', userInputRef: 'user:1' },
    policyOverrides: { goal: { class: 'product-prelaunch' }, delivery: 'merge' } }));
  await runUnitCli(['unit', 'start', 'U1', '--request', request, '--non-interactive'], { stateRoot: f.stateRoot, cwd: f.root, adapters: f.adapters });
  await assert.rejects(f.advance(), { code: 'GOAL_WORK_MISMATCH' });
  assert.equal(f.starts.length, 0);
  assert.equal((await f.units.read('U1')).managedGoal, undefined);
});

test('managed ops completes through actual E0 receipts without Accepted or AC gates', async t => {
  const f = await setup(t, 'ops', true);
  const args = path.join(f.root, 'read.json');
  const finish = path.join(f.root, 'finish-read.json');
  await writeFile(args, JSON.stringify({ id: 'READ-1' }));
  await writeFile(finish, JSON.stringify({ resultFields: f.fields }));
  const cli = async argv => JSON.parse((await runUnitCli(argv, { stateRoot: f.stateRoot, cwd: f.root, adapters: f.adapters })).split('\n').at(-1).slice(7));
  await f.advance();
  for (const unit of ['U1', 'U2']) {
    assert.equal((await cli(['unit', 'effect', unit, '--effect', 'file.read', '--args', args])).code, 0);
    assert.equal((await f.units.read(unit)).accepted, null);
    assert.deepEqual((await f.units.read(unit)).evidence, []);
    assert.equal((await f.advance()).work.find(work => work.unit === unit).state, 'running');
    assert.equal((await cli(['unit', 'finish', unit, '--request', finish])).code, 0);
    assert.equal((await f.units.read(unit)).state, 'Scoped');
    await f.advance();
    if (unit === 'U1') {
      await f.advance();
      assert.equal((await f.units.read(unit)).resultRef, undefined);
      await f.advance();
      assert.equal((await f.units.read(unit)).state, 'Closed');
    }
  }
  const goal = await f.advance();
  assert.equal(goal.state, 'Completed');
  assert.ok(goal.completion.proof.every(row => row.evidenceRef.kind === 'observation' && !row.acceptanceRef));
});

test('an approved observation followed by implementation on new bytes preserves both typed proofs', async t => {
  const f = await setup(t, 'ops', true, 'impl');
  const args = path.join(f.root, 'observe.json'), finish = path.join(f.root, 'finish-observe.json');
  await writeFile(args, JSON.stringify({ id: 'READ-1' }));
  await writeFile(finish, JSON.stringify({ resultFields: f.fields }));
  const cli = async argv => JSON.parse((await runUnitCli(argv, { stateRoot: f.stateRoot, cwd: f.root, adapters: f.adapters })).split('\n').at(-1).slice(7));
  await f.advance();
  assert.equal((await cli(['unit', 'effect', 'U1', '--effect', 'file.read', '--args', args])).code, 0);
  assert.equal((await cli(['unit', 'finish', 'U1', '--request', finish])).code, 0);
  await f.advance(); await f.advance();
  await writeFile(path.join(f.root, 'source.txt'), 'approved successor implementation');
  f.target.head = 'implemented-head'; f.target.contentFingerprint = 'sha256:implemented';
  await f.advance();
  assert.equal((await f.units.read('U1')).state, 'Closed');
  await f.delivered('U2'); await f.advance();
  const goal = await f.advance();
  assert.equal(goal.state, 'Completed');
  assert.equal(goal.completion.proof[0].evidenceRef.kind, 'observation');
  assert.equal(goal.completion.proof[1].acceptanceRef, 'AC-1');
  await writeFile(path.join(f.root, 'source.txt'), 'unverified product change');
  assert.deepEqual(await f.adapter.verifyCompletion(goal), []);
});

for (const stale of [false, true]) test(stale ? 'later target changes preserve the historical performed-review criterion without accepting the product'
  : 'managed review fix is real completed review evidence and leaves the target unaccepted', async t => {
  const f = await setup(t, 'review', true);
  f.adapters.checkpoint = {
    async createCheckpoint({ ref }) { return { commit: `commit:${ref}`, worktreeChanged: false, indexChanged: false, excluded: [] }; },
    async inspectChanges() { return { firstCheckpointDiff: [], attemptDiff: [] }; },
  };
  await f.units.create({ schema: 'harness.unit/1', unit: 'TARGET', kind: 'impl', state: 'InReview',
    request: { text: 'Review the actual implementation', userInputRef: 'user:target' },
    policy: { goal: { class: 'product-prelaunch' }, review: { mode: 'required', by: 'session' } },
    head: 'head', contentFingerprint: 'sha256:content', acceptance: [{ id: 'AC-X', text: 'Target works', status: 'open' }],
    evidence: [], assumptions: [], changedPaths: [], scopePaths: [], canon: [], diff: {}, handoff: {},
    reviewDecision: { required: true, by: 'session' }, accepted: null, tracker: null, stages: [], findings: [] });
  const cli = async argv => JSON.parse((await runUnitCli(argv, { stateRoot: f.stateRoot, cwd: f.root, adapters: f.adapters })).split('\n').at(-1).slice(7));
  await f.advance();
  for (const unit of ['U1', 'U2']) {
    if (unit === 'U2') await f.units.update('TARGET', target => ({ ...target, state: 'InReview' }));
    const opened = await cli(['unit', 'stage', 'open', unit, 'review']);
    assert.equal(opened.code, 0, opened.summary);
    const input = JSON.parse(await readFile(opened.input, 'utf8'));
    const output = path.join(f.root, `${unit}-review.json`);
    await writeFile(output, JSON.stringify({ inputDigest: input.inputDigest, attempt: input.attempt,
      submissionId: `review-${unit}`, status: 'done', summary: 'Independent review found required changes', findings: [], verdict: 'fix', reviewedHead: input.head }));
    const submitted = await cli(['unit', 'stage', 'submit', unit, 'review', '--output', output]);
    assert.equal(submitted.code, 0, submitted.summary);
    assert.equal((await f.units.read(unit)).state, 'InReview');
    const finish = path.join(f.root, `${unit}-finish.json`);
    await writeFile(finish, JSON.stringify({ resultFields: f.fields }));
    const finished = await cli(['unit', 'finish', unit, '--request', finish]);
    assert.equal(finished.code, 0, finished.summary);
    await f.advance();
    if (unit === 'U1') { await f.advance(); await f.advance(); }
  }
  if (stale) {
    f.target.head = 'unreviewed-head'; f.target.contentFingerprint = 'sha256:unreviewed-content';
    await f.units.update('TARGET', target => ({ ...target, head: f.target.head, contentFingerprint: f.target.contentFingerprint }));
  }
  const goal = await f.advance();
  assert.equal(goal.state, 'Completed');
  assert.ok(goal.completion.proof.every(row => row.evidenceRef.kind === 'review' && !row.acceptanceRef));
  assert.equal((await f.units.read('TARGET')).state, 'Implementing');
  assert.equal((await f.units.read('TARGET')).accepted, null);
});

test('a stopped successor resumes a partially published transfer without revalidating the old shared HEAD', async t => {
  const f = await setup(t);
  await f.advance(); await f.delivered('U1'); await f.advance(); await f.advance();
  const originalRelease = f.runtime.release;
  f.runtime.release = async () => ({ released: false });
  f.target.head = 'successor-changed-head'; f.target.contentFingerprint = 'sha256:successor-content';
  await f.advance();
  assert.equal((await f.units.read('U1')).state, 'Closed');
  const report = (await f.units.read('U1')).resultRef;
  const releaseId = (await f.goals.read('G1')).release.id;
  const provider = { async verifyUserInput(input) { return { ...input, verified: true }; } };
  await stopGoal({ store: f.goals, goalId: 'G1', reason: 'Pause requested', resumeCondition: 'User resumes', approval: { userInputRef: 'pause:1', reason: 'User paused' }, provider });
  await f.advance();
  await resumeGoal({ store: f.goals, goalId: 'G1', reason: 'Resume approved', approval: { userInputRef: 'resume:1', reason: 'User resumed' }, provider });
  const originalStart = f.runtime.start;
  f.runtime.start = async intent => {
    const started = await originalStart(intent);
    if (intent.attempt > 1) { started.receipt.sessionId = 'session-U2-resumed'; started.receipt.incarnationId = 'incarnation-U2-resumed'; }
    return started;
  };
  f.runtime.release = originalRelease;
  await f.advance();
  assert.equal((await f.goals.read('G1')).release.id, releaseId);
  await f.advance();
  assert.equal((await f.goals.read('G1')).release, null);
  assert.equal((await f.goals.read('G1')).custody.sessionId, 'session-U2-resumed');
  assert.deepEqual((await f.units.read('U1')).resultRef, report);
  assert.equal(f.starts.length, 3);
});

test('final goal proof rechecks earlier unit inputs after inspecting later units', async t => {
  const f = await setup(t);
  const priorSource = path.join(f.root, 'prior-source.txt');
  await writeFile(priorSource, 'prior criterion');
  let mutate = false;
  const describe = f.adapters.gates.describe;
  f.adapters.gates.describe = async (id, input) => {
    const gate = await describe(id);
    if (input.unit === 'U1') return { ...gate, files: [{ path: 'prior-source.txt', content: await readFile(priorSource, 'utf8') }] };
    if (mutate) await writeFile(priorSource, 'criterion removed by later inspection');
    return gate;
  };
  await f.advance(); await f.delivered('U1');
  const fingerprint = gateFingerprint(await f.adapters.gates.describe('tests', { unit: 'U1' }));
  await f.units.update('U1', record => ({ ...record, evidence: record.evidence.map(item => ({ ...item,
    fingerprint, execution: { kind: 'isolated-snapshot-v1', fingerprint } })) }));
  await f.advance(); await f.advance(); await f.advance();
  await f.delivered('U2'); await f.advance();
  mutate = true;
  await assert.rejects(f.adapter.verifyCompletion(await f.goals.read('G1')), /changed|snapshot/i);
  assert.notEqual((await f.goals.read('G1')).state, 'Completed');
});
