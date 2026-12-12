import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { addGoalWork, createApprovedGoal, createGoalStore, goalDigest } from './lib/goal-store.mjs';
import { advanceGoal, runGoalSupervisor, resumeGoal, stopGoal, supervisorCapabilities } from './lib/goal-supervisor.mjs';

async function fixture(t, count = 2) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'goal-supervisor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ref = async (name, body) => {
    const file = path.join(root, name); await writeFile(file, body);
    return { path: file, digest: goalDigest(body) };
  };
  const store = createGoalStore(root);
  const packet = await ref('handoff.md', 'Approved context');
  const request = await ref('request.json', '{"kind":"impl"}');
  const result = await ref('result.json', '{"checked":true}');
  const definition = { id: 'goal-1', objective: 'Complete the approved product work', criteria: [{ id: 'C1', text: 'Works' }],
    approval: { userInputRef: 'input:1' }, policy: { retry: { maxPerSignature: 2 } },
    work: Array.from({ length: count }, (_, n) => ({ unit: `U${n + 1}`, cwd: root, packet, request,
      criteria: n === 0 ? [{ goalCriterion: 'C1', acceptanceRef: 'AC1' }] : [] })) };
  await store.create(definition);
  const launched = new Map();
  const units = new Map();
  const starts = [];
  const finalized = [];
  const adapter = {
    contractVersion: 'harness.goal-supervisor-adapter/1', capabilities: [...supervisorCapabilities],
    async observe(intent) { return launched.get(intent.id) ?? { status: 'not-started', verified: true, intentId: intent.id }; },
    async start(intent) {
      starts.push(intent);
      const observed = { status: 'started', receipt: { intentId: intent.id, goalId: intent.goalId, unit: intent.unit,
        cwd: intent.cwd, objectiveDigest: intent.objectiveDigest, packetDigest: intent.packet.digest,
        requestDigest: intent.request.digest, sessionId: `session-${starts.length}`, incarnationId: `process-${starts.length}`,
        nativeGoalId: `native-${starts.length}`, nativeRequestId: `request-${starts.length}`, nativeStatus: 'active', packetRead: true, workStarted: true } };
      launched.set(intent.id, observed); return observed;
    },
    async inspectUnit({ work }) { return units.get(work.unit) ?? { status: 'running' }; },
    async verifyCompletion(goal) { return [{ criterion: 'C1', unit: goal.work[0].unit, acceptanceRef: 'AC1', evidence: result }]; },
    async finalizeUnit(input) {
      finalized.push(input);
      const report = input.successorReceipt ? `단위 종료 — 인계 완료: ${packet.path} · 다음: ${input.successorReceipt.unit}` : '전체 목표 완료 — approved work';
      return { finalized: true, resultRef: await ref(`${input.unit}-published.md`, report) };
    },
    async suspend() { return { suspended: true }; },
    async wait() {},
  };
  return { root, store, definition, adapter, starts, units, launched, finalized, result, packet,
    advance: () => advanceGoal({ store, goalId: definition.id, adapter }) };
}

test('publishes a transfer only after exact successor work starts and previous unit is finalized', async t => {
  const f = await fixture(t);
  let goal = await f.advance();
  assert.equal(goal.work[0].state, 'running');
  assert.deepEqual(goal.events, []);
  f.units.set('U1', { status: 'completed', result: f.result });
  goal = await f.advance();
  assert.equal(f.starts.length, 1);
  goal = await f.advance();
  assert.equal(f.starts.length, 2);
  assert.equal(goal.work[0].state, 'ready');
  assert.deepEqual(goal.events, []);
  goal = await f.advance();
  assert.equal(goal.work[0].state, 'finished');
  assert.equal(goal.events[0].type, 'unit-transferred');
  assert.equal(goal.events[0].successor.sessionId, 'session-2');
  assert.ok(goal.events[0].resultRef.path.endsWith('U1-published.md'));
  assert.notDeepEqual(goal.events[0].resultRef, f.result);
  f.units.set('U2', { status: 'completed', result: f.result });
  goal = await f.advance();
  goal = await f.advance();
  assert.equal(goal.state, 'Completed');
  assert.equal(goal.events.at(-1).type, 'goal-completed');
  assert.equal(f.starts.length, 2);
});

test('a native user pause overrides a completed unit before successor selection', async t => {
  const f = await fixture(t);
  const started = await f.advance();
  f.units.set('U1', { status: 'completed', result: f.result });
  f.launched.set(started.launch.id, { status: 'stopped', reason: 'Native goal is paused', resumeCondition: 'User explicitly resumes' });
  const goal = await f.advance();
  assert.equal(goal.state, 'Stopped');
  assert.equal(goal.work[0].state, 'running');
  assert.equal(f.starts.length, 1);
  assert.deepEqual(f.finalized, []);
});

test('a native pause arriving during suspension stops transfer after quiescence', async t => {
  const f = await fixture(t);
  await f.advance();
  f.units.set('U1', { status: 'completed', result: f.result });
  await f.advance();
  f.adapter.suspend = async () => ({ suspended: true, stopped: true, reason: 'Native goal is paused', resumeCondition: 'User explicitly resumes' });
  const goal = await f.advance();
  assert.equal(goal.state, 'Stopped');
  assert.equal(goal.suspension, null);
  assert.equal(goal.work[0].state, 'ready');
  assert.equal(f.starts.length, 1);
  assert.deepEqual(f.finalized, []);
});

test('launch uncertainty is reconciled after restart without a second start', async t => {
  const f = await fixture(t);
  const start = f.adapter.start;
  f.adapter.start = async intent => { await start(intent); throw new Error('connection lost after submission'); };
  await assert.rejects(f.advance(), /connection lost/);
  assert.equal((await f.store.read('goal-1')).launch.status, 'intent');
  const goal = await f.advance();
  assert.equal(f.starts.length, 1);
  assert.equal(goal.launch.status, 'started');
});

test('unknown native launch is observed without submission', async t => {
  const f = await fixture(t);
  f.adapter.observe = async () => ({ status: 'unknown' });
  await f.advance(); await f.advance();
  assert.equal(f.starts.length, 0);
  assert.equal((await f.store.read('goal-1')).launch.status, 'intent');
});

test('a mismatched receipt never releases a predecessor or publishes unit-end', async t => {
  const f = await fixture(t);
  await f.advance();
  f.units.set('U1', { status: 'completed', result: f.result });
  const start = f.adapter.start;
  f.adapter.start = async intent => { const observed = await start(intent); observed.receipt.packetDigest = 'wrong'; return observed; };
  await f.advance();
  await assert.rejects(f.advance(), { code: 'GOAL_RECEIPT_UNVERIFIED' });
  assert.deepEqual(f.finalized, []);
  assert.deepEqual((await f.store.read('goal-1')).events, []);
});

test('turn-end without unit completion resumes the same work in a fresh context', async t => {
  const f = await fixture(t);
  let goal = await f.advance();
  f.launched.get(goal.launch.id).status = 'ended';
  goal = await f.advance();
  goal = await f.advance();
  assert.equal(f.starts[1].unit, 'U1');
  assert.equal(goal.work[1].state, 'pending');
  assert.equal(goal.work[0].attempts, 2);
  assert.deepEqual(goal.events, []);
});

test('repeated premature turns consume a single bounded retry signature', async t => {
  const f = await fixture(t);
  let goal = await f.advance();
  for (let n = 0; n < 3; n += 1) {
    f.launched.get(goal.launch.id).status = 'ended';
    goal = await f.advance();
    if (goal.state === 'Active') goal = await f.advance();
  }
  assert.equal(goal.state, 'Stopped');
  assert.equal(f.starts.length, 3);
  assert.equal(goal.work[1].state, 'pending');
});

test('recipient-free stop is durable and never starts a successor', async t => {
  const f = await fixture(t, 1);
  await f.advance();
  f.units.set('U1', { status: 'stopped', reason: 'Credentials unavailable', resumeCondition: 'Credentials restored' });
  await f.advance();
  const goal = await f.advance();
  assert.equal(goal.state, 'Stopped');
  assert.equal(goal.events.at(-1).type, 'goal-stopped');
  assert.equal(f.starts.length, 1);
  await resumeGoal({ store: f.store, goalId: goal.id, reason: 'Credentials restored', approval: { userInputRef: 'input:2', reason: 'Access restored' },
    provider: { verifyUserInput: async input => ({ ...input, verified: true }) } });
  assert.equal((await f.store.read(goal.id)).work[0].state, 'pending');
});

test('public stop rejects empty reasons, resume conditions, and user provenance before authorization or mutation', async t => {
  const f = await fixture(t);
  let approvals = 0;
  const provider = { verifyUserInput: async input => { approvals += 1; return { ...input, verified: true }; } };
  const input = { store: f.store, goalId: 'goal-1', provider, reason: 'User requested pause',
    resumeCondition: 'User explicitly resumes', approval: { userInputRef: 'input:pause', reason: 'User requested pause' } };
  for (const invalid of [{ reason: '' }, { reason: '  ' }, { resumeCondition: null }, { resumeCondition: '\t' }, { approval: { userInputRef: ' ' } }]) {
    await assert.rejects(stopGoal({ ...input, ...invalid }), { code: 'GOAL_INVALID' });
  }
  assert.equal(approvals, 0);
  assert.equal((await f.store.read('goal-1')).revision, 1);
  const stopped = await stopGoal(input);
  assert.equal(stopped.state, 'Stopped');
  assert.deepEqual(stopped.blocker, { reason: input.reason, resumeCondition: input.resumeCondition });
});

test('absence of captured output ownership fails before any launch', async t => {
  const f = await fixture(t);
  f.adapter.capabilities = f.adapter.capabilities.filter(c => c !== 'owned-terminal-output');
  assert.equal((await f.advance()).state, 'Stopped');
  assert.equal(f.starts.length, 0);
  assert.match((await f.store.read('goal-1')).blocker.reason, /terminal output/);
});

test('last unit completion cannot replace goal criterion evidence', async t => {
  const f = await fixture(t, 1);
  await f.advance();
  f.units.set('U1', { status: 'completed', result: f.result });
  f.adapter.verifyCompletion = async () => [];
  await f.advance();
  const goal = await f.advance();
  assert.equal(goal.state, 'Blocked');
  assert.equal(goal.completion, null);
});

test('changed approved handoff bytes cannot launch a worker', async t => {
  const f = await fixture(t);
  await writeFile(f.packet.path, 'Modified without approval');
  await assert.rejects(f.advance(), { code: 'GOAL_REFERENCE_CHANGED' });
  assert.equal(f.starts.length, 0);
});

test('supervisor processes units until overall completion rather than stopping at a model turn', async t => {
  const f = await fixture(t);
  const events = [];
  f.adapter.wait = async ({ goal }) => {
    const current = goal.work.find(w => w.state === 'running');
    if (current) f.units.set(current.unit, { status: 'completed', result: f.result });
  };
  const result = await runGoalSupervisor({ store: f.store, goalId: 'goal-1', adapter: f.adapter, onEvent: e => events.push(e) });
  assert.equal(result.state, 'Completed');
  assert.equal(f.starts.length, 2);
  assert.equal(events.filter(e => e.type === 'goal-completed').length, 1);
});

test('supervisor ownership is exclusive and the same approved definition is idempotent', async t => {
  const f = await fixture(t);
  assert.equal((await f.store.create(f.definition)).revision, 1);
  const owner = await f.store.claim('goal-1');
  try { await assert.rejects(f.advance(), { code: 'GOAL_LOCKED' }); } finally { await owner.close(); }
  assert.equal(f.starts.length, 0);
  await f.advance();
  assert.equal(f.starts.length, 1);
});

test('blocked work does not stop independent approved work and only verified resolution resumes it', async t => {
  const f = await fixture(t);
  await f.advance();
  f.units.set('U1', { status: 'blocked', reason: 'Gate environment unavailable', resumeCondition: 'Gate environment restored' });
  await f.advance();
  let goal = await f.advance();
  assert.equal(goal.state, 'Active');
  assert.equal(f.starts[1].unit, 'U2');
  f.units.set('U2', { status: 'completed', result: f.result });
  await f.advance();
  goal = await f.advance();
  assert.equal(goal.state, 'Blocked');
  f.units.set('U1', { status: 'unknown' });
  goal = await f.advance();
  assert.equal(goal.work[0].state, 'blocked');
  f.units.set('U1', { status: 'running', resolutionVerified: true });
  goal = await f.advance();
  assert.equal(goal.state, 'Active');
  assert.equal(f.starts.at(-1).unit, 'U1');
});

test('previous native worker must be quiescent before successor starts', async t => {
  const f = await fixture(t);
  await f.advance();
  f.units.set('U1', { status: 'completed', result: f.result });
  f.adapter.suspend = async () => ({ suspended: false });
  await f.advance(); await f.advance();
  assert.equal(f.starts.length, 1);
  assert.deepEqual((await f.store.read('goal-1')).events, []);
  f.adapter.suspend = async () => ({ suspended: true });
  await f.advance();
  assert.equal(f.starts.length, 2);
});

test('capability rejection cannot stop a goal owned by another supervisor', async t => {
  const f = await fixture(t);
  const owner = await f.store.claim('goal-1');
  f.adapter.capabilities = [];
  try { await assert.rejects(f.advance(), { code: 'GOAL_LOCKED' }); } finally { await owner.close(); }
  assert.equal((await f.store.read('goal-1')).state, 'Active');
});

test('approved add-work is idempotent and retains prior records', async t => {
  const f = await fixture(t, 1);
  const provider = { verifyUserInput: async input => ({ ...input, verified: true }) };
  const request = { expectedRevision: 1, approval: { userInputRef: 'input:2', reason: 'Approved additional work' },
    work: [{ ...f.definition.work[0], unit: 'U2', criteria: [], dependsOn: ['U1'] }] };
  const goal = await addGoalWork({ store: f.store, goalId: 'goal-1', request, provider });
  const repeated = await addGoalWork({ store: f.store, goalId: 'goal-1', request, provider });
  assert.equal(repeated.revision, goal.revision);
  assert.equal(repeated.work.length, 2);
  assert.equal(repeated.history[0].action, 'create');
});

test('public goal creation requires verification of the exact approved definition', async t => {
  const f = await fixture(t);
  const request = { ...f.definition, id: 'another-goal', approval: { userInputRef: 'input:3', reason: 'Approved goal' } };
  await assert.rejects(createApprovedGoal({ store: f.store, request }), { code: 'EFFECT_APPROVAL_REQUIRED' });
  await assert.rejects(createApprovedGoal({ store: f.store, request,
    provider: { verifyUserInput: async input => ({ ...input, argsDigest: 'other', verified: true }) } }), { code: 'EFFECT_APPROVAL_REQUIRED' });
  assert.equal(await f.store.read(request.id), null);
});

test('acknowledged result events are not replayed on a clean supervisor restart', async t => {
  const f = await fixture(t, 1);
  f.adapter.wait = async ({ goal }) => {
    const current = goal.work.find(w => w.state === 'running');
    if (current) f.units.set(current.unit, { status: 'completed', result: f.result });
  };
  const seen = [];
  await runGoalSupervisor({ store: f.store, goalId: 'goal-1', adapter: f.adapter, onEvent: e => seen.push(e.id) });
  const length = seen.length;
  await runGoalSupervisor({ store: f.store, goalId: 'goal-1', adapter: f.adapter, onEvent: e => seen.push(e.id) });
  assert.equal(seen.length, length);
});

test('a process dying during a goal transaction preserves the record and releases its OS lock', async t => {
  const f = await fixture(t);
  const moduleUrl = new URL('./lib/goal-store.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    'const {createGoalStore}=await import(process.argv[1]); await createGoalStore(process.argv[2]).update("goal-1",()=>process.exit(9));',
    moduleUrl, f.root], { stdio: 'ignore' });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(code, 9);
  assert.equal((await f.store.read('goal-1')).revision, 1);
  await new Promise(resolve => setTimeout(resolve, 50));
  const goal = await f.advance();
  assert.equal(goal.work[0].state, 'running');
  assert.equal(f.starts.length, 1);
});

test('repeated observation errors stop durably with the original launch intent instead of silently abandoning an active goal', async t => {
  const f = await fixture(t);
  f.adapter.observe = async () => { throw Object.assign(new Error('Native observation unavailable'), { code: 'NATIVE_UNAVAILABLE' }); };
  const goal = await runGoalSupervisor({ store: f.store, goalId: 'goal-1', adapter: f.adapter });
  assert.equal(goal.state, 'Stopped');
  assert.equal(goal.supervisorFailures.length, 3);
  assert.equal(goal.launch.status, 'intent');
  assert.match(goal.blocker.resumeCondition, /existing launch/);
  assert.equal(f.starts.length, 0);
});

test('runtime stop quiesces custody and approved resume preserves the unit in a fresh context', async t => {
  const f = await fixture(t);
  let goal = await f.advance();
  f.launched.set(goal.launch.id, { status: 'stopped', reason: 'Runtime approval required', resumeCondition: 'Approval supplied' });
  goal = await runGoalSupervisor({ store: f.store, goalId: 'goal-1', adapter: f.adapter });
  assert.equal(goal.state, 'Stopped');
  assert.equal(goal.suspension, null);
  assert.equal(goal.quiesced.receipt.unit, 'U1');
  await resumeGoal({ store: f.store, goalId: goal.id, reason: 'Approval supplied', approval: { userInputRef: 'input:2', reason: 'Approval supplied' },
    provider: { verifyUserInput: async input => ({ ...input, verified: true }) } });
  goal = await f.advance();
  assert.equal(f.starts.at(-1).unit, 'U1');
  assert.equal(goal.work[1].state, 'pending');
  assert.equal(goal.work[0].attempts, 2);
});

test('authorized resume replaces only verified stopped successor custody before retrying a pending release', async t => {
  const f = await fixture(t);
  await f.advance();
  f.units.set('U1', { status: 'completed', result: f.result });
  await f.advance();
  const transferred = await f.advance();
  const pending = transferred.release;
  const finalize = f.adapter.finalizeUnit;
  let invalidReport = true;
  f.adapter.finalizeUnit = async input => {
    if (input.successorReceipt) {
      const current = await f.store.read('goal-1');
      assert.equal(current.launch.id, input.successorReceipt.intentId);
      const observed = await f.adapter.observe(current.launch);
      assert.ok(['started', 'ended'].includes(observed.status));
      assert.deepEqual(observed.receipt, input.successorReceipt);
    }
    return invalidReport ? { finalized: true, resultRef: f.result } : finalize(input);
  };
  f.adapter.suspend = async ({ receipt }) => {
    f.launched.set(receipt.intentId, { status: 'stopped', reason: 'Worker quiesced', resumeCondition: 'Authorized fresh continuation' });
    return { suspended: true };
  };
  const stopped = await runGoalSupervisor({ store: f.store, goalId: 'goal-1', adapter: f.adapter });
  assert.equal(stopped.state, 'Stopped');
  assert.equal(stopped.launch.unit, 'U2');
  assert.deepEqual(stopped.release, pending);
  assert.deepEqual(stopped.quiesced.receipt, pending.successor);
  invalidReport = false;
  const resumed = await resumeGoal({ store: f.store, goalId: 'goal-1', reason: 'Report formatter repaired',
    approval: { userInputRef: 'input:repair', reason: 'Resume the original approved work' },
    provider: { verifyUserInput: async input => ({ ...input, verified: true }) } });
  assert.equal(resumed.release.id, pending.id);
  assert.equal(resumed.release.awaitingSuccessor, 'U2');
  assert.deepEqual(resumed.release.successor, pending.successor);
  assert.equal(resumed.history.at(-1).restartIntentId, pending.successor.intentId);
  const start = f.adapter.start;
  f.adapter.start = async intent => { await start(intent); throw new Error('replacement response lost'); };
  await assert.rejects(f.advance(), /replacement response lost/);
  assert.equal((await f.store.read('goal-1')).launch.status, 'intent');
  assert.equal((await f.store.read('goal-1')).release.awaitingSuccessor, 'U2');
  assert.equal(f.starts.length, 3);
  const recovered = await f.advance();
  assert.equal(f.starts.length, 3);
  assert.equal(recovered.release.id, pending.id);
  assert.equal(recovered.release.awaitingSuccessor, undefined);
  assert.equal(recovered.release.successor.sessionId, 'session-3');
  assert.equal(recovered.work[1].attempts, 2);
  assert.equal(recovered.history.filter(h => h.action === 'release-rebound').length, 1);
  const finalized = await f.advance();
  assert.equal(finalized.work[0].state, 'finished');
  assert.equal(finalized.events.filter(e => e.type === 'unit-transferred').length, 1);
  assert.equal(finalized.events.find(e => e.type === 'unit-transferred').successor.sessionId, 'session-3');
  f.units.set('U2', { status: 'completed', result: f.result });
  await f.advance();
  const complete = await f.advance();
  assert.equal(complete.state, 'Completed');
  assert.equal(complete.supervisorFailures.length, stopped.supervisorFailures.length);
});

test('approved observation and review mappings require every exact typed proof source', async t => {
  const f = await fixture(t, 1);
  const work = { ...f.definition.work[0], criteria: [
    { goalCriterion: 'C1', evidenceRef: { kind: 'observation', id: 'OBS1' } },
    { goalCriterion: 'C1', evidenceRef: { kind: 'review', targetUnit: 'TARGET1' } },
  ] };
  await f.store.create({ ...f.definition, id: 'typed-goal', work: [work] });
  f.adapter.verifyCompletion = async () => [
    { criterion: 'C1', unit: 'U1', evidenceRef: { id: 'OBS1', kind: 'observation' }, evidence: f.result },
    { criterion: 'C1', unit: 'U1', evidenceRef: { targetUnit: 'TARGET1', kind: 'review' }, evidence: f.result },
  ];
  f.adapter.wait = async ({ goal }) => {
    if (goal.work[0].state === 'running') f.units.set('U1', { status: 'completed', result: f.result });
  };
  const result = await runGoalSupervisor({ store: f.store, goalId: 'typed-goal', adapter: f.adapter });
  assert.equal(result.state, 'Completed');
  assert.equal(result.completion.proof.length, 2);
});

test('review evidence cannot replace an approved product acceptance mapping', async t => {
  const f = await fixture(t, 1);
  await f.advance();
  f.units.set('U1', { status: 'completed', result: f.result });
  f.adapter.verifyCompletion = async () => [{ criterion: 'C1', unit: 'U1',
    evidenceRef: { kind: 'review', targetUnit: 'TARGET1' }, evidence: f.result }];
  await f.advance();
  const goal = await f.advance();
  assert.equal(goal.state, 'Blocked');
  assert.equal(goal.completion, null);
});

test('mixed, incomplete, and duplicate typed mappings are rejected before goal creation', async t => {
  const f = await fixture(t, 1);
  const invalid = [
    [{ goalCriterion: 'C1', acceptanceRef: 'AC1', evidenceRef: { kind: 'observation', id: 'OBS1' } }],
    [{ goalCriterion: 'C1', evidenceRef: { kind: 'review' } }],
    [{ goalCriterion: 'C1', evidenceRef: { kind: 'observation', id: 'OBS1', targetUnit: 'TARGET1' } }],
    [{ goalCriterion: 'C1', evidenceRef: { kind: 'review', targetUnit: 'TARGET1' } },
      { goalCriterion: 'C1', evidenceRef: { targetUnit: 'TARGET1', kind: 'review' } }],
  ];
  for (let n = 0; n < invalid.length; n += 1) {
    await assert.rejects(f.store.create({ ...f.definition, id: `invalid-${n}`,
      work: [{ ...f.definition.work[0], criteria: invalid[n] }] }), { code: 'GOAL_INVALID' });
    assert.equal(await f.store.read(`invalid-${n}`), null);
  }
});
