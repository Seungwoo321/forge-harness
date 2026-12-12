import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAdapters } from './lib/adapters.mjs';
import { createLedgerStore } from './lib/ledger.mjs';
import { createUnitStateStore } from './lib/unit-state.mjs';
import { effectArgsDigest } from './lib/approvals.mjs';
import { runUnitCli } from './lib/unit-driver.mjs';

async function fixture(t, state = 'Accepted') {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'unit-policy-change-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const stateRoot = path.join(cwd, '.state'), unit = 'change-a';
  const store = createUnitStateStore(stateRoot);
  const policy = { goal: { class: 'task' }, delivery: 'none', review: { mode: 'none', by: 'session', triggers: [] } };
  await store.create({ schema: 'harness.unit/1', unit, kind: 'impl', state, request: { text: 'Approved work', userInputRef: 'user:1' },
    policy, policyOverrides: structuredClone(policy), policySources: { delivery: 'project' },
    stages: [], tracker: null, evidence: [], findings: [], acceptance: [{ id: 'AC-1', text: 'Behavior verified' }],
    changedPaths: [], assumptions: [], openDecisions: [], head: 'head-a', contentFingerprint: 'sha256:content',
    accepted: state === 'Accepted' ? { head: 'head-a', contentFingerprint: 'sha256:content', basis: 'gates' } : null,
    reviewDecision: { required: false }, verdict: 'ship', reviewedHead: 'head-a' });
  const authorizations = [];
  const adapters = { ...createAdapters(), now: () => '2026-01-01T00:00:00.000Z',
    git: { async inspectUnit() { return { head: 'head-a', contentFingerprint: 'sha256:content' }; } },
    provider: { async verifyUserInput(input) { authorizations.push(input); return { ...input, verified: true }; } } };
  const call = async args => {
    const output = await runUnitCli(args, { cwd, stateRoot, adapters });
    return JSON.parse(output.split('\n').at(-1).slice(7));
  };
  const change = async request => {
    const file = path.join(cwd, 'policy-change.json'); await writeFile(file, JSON.stringify(request));
    return call(['unit', 'policy', 'change', unit, '--request', file, '--user-input', 'user:change']);
  };
  const request = async fields => ({ id: 'policy-1', expectedRevision: (await store.read(unit)).revision, reason: 'Explicit user policy decision', ...fields });
  return { cwd, stateRoot, unit, store, adapters, authorizations, call, change, request };
}

test('public policy change binds exact user authority, preserves history, invalidates acceptance and retries idempotently', async t => {
  const f = await fixture(t);
  const before = await f.store.read(f.unit);
  const request = await f.request({ delivery: 'push' });
  const changed = await f.change(request);
  assert.equal(changed.code, 0, JSON.stringify(changed));
  const current = await f.store.read(f.unit);
  assert.equal(current.state, 'SelfGated');
  assert.equal(current.accepted, null); assert.equal(current.reviewDecision, null); assert.equal(current.verdict, null);
  assert.equal(current.policy.delivery, 'push'); assert.equal(current.policyOverrides.delivery, 'push');
  assert.equal(current.policySources.delivery, 'user');
  assert.deepEqual(current.evidence, before.evidence);
  assert.deepEqual(current.policyChanges[0].previousAcceptance, before.accepted);
  assert.deepEqual(current.policyChanges[0].previousPolicy, before.policy);
  assert.deepEqual(f.authorizations[0], { unit: f.unit, effect: 'policy.change', userInputRef: 'user:change',
    argsDigest: effectArgsDigest({ request, userInputRef: 'user:change' }), reason: request.reason, field: 'delivery', before: 'none', after: 'push' });
  const replay = await f.change(request);
  assert.equal(replay.change.duplicate, true);
  assert.equal((await f.store.read(f.unit)).revision, current.revision);
  assert.equal(f.authorizations.length, 1);
  assert.equal((await f.change({ ...request, delivery: 'merge' })).error, 'POLICY_CHANGE_CONFLICT');
});

test('policy changes reject fabricated authority, stale revisions and malformed values without mutating the unit', async t => {
  const f = await fixture(t);
  const before = await f.store.read(f.unit);
  f.adapters.provider.verifyUserInput = async input => ({ ...input, verified: true, after: 'different-value' });
  assert.equal((await f.change(await f.request({ review: { mode: 'required', by: 'session', triggers: [] } }))).error, 'EFFECT_APPROVAL_REQUIRED');
  assert.equal((await f.change({ ...await f.request({ delivery: 'push' }), expectedRevision: 99 })).error, 'POLICY_CHANGE_STALE');
  for (const fields of [{ delivery: '__proto__' }, { delivery: 'push', review: { mode: 'none', by: 'session', triggers: [] } }, { review: { mode: 'none' } }]) {
    assert.equal((await f.change(await f.request(fields))).error, 'POLICY_CHANGE_INVALID');
  }
  assert.deepEqual(await f.store.read(f.unit), before);
});

test('open stages, delivery plans and unresolved effects prevent policy changes', async t => {
  for (const [field, value, error] of [
    ['stages', [{ name: 'review', attempts: [{ n: 1, endedAt: null }] }], 'STAGE_ALREADY_OPEN'],
    ['deliveryPlan', { level: 'push' }, 'POLICY_CHANGE_PENDING'],
    ['sessionFinalization', { pending: true }, 'POLICY_CHANGE_PENDING'],
  ]) {
    const f = await fixture(t);
    await f.store.update(f.unit, current => ({ ...current, [field]: value }));
    assert.equal((await f.change(await f.request({ delivery: 'push' }))).error, error);
    assert.equal(f.authorizations.length, 0);
  }
  const f = await fixture(t);
  await createLedgerStore(f.stateRoot).withLock(f.unit, ledger => ledger.append({ event: 'intent', seq: 1, key: 'unresolved', effect: 'git.push' }));
  assert.equal((await f.change(await f.request({ delivery: 'push' }))).error, 'EFFECT_UNCERTAIN');
  assert.equal(f.authorizations.length, 0);
});

test('N/A plus review none is repaired by an authorized policy change on the same public unit', async t => {
  const f = await fixture(t, 'SelfGated');
  await writeFile(path.join(f.cwd, 'package.json'), '{}');
  await writeFile(path.join(f.cwd, 'source.mjs'), 'export const value = true;');
  f.adapters.gates = { async describe(id) {
    if (['typecheck', 'build'].includes(id)) return { id, format: 'exec', command: ['absent'],
      files: [{ path: 'package.json', content: '{}' }], applicability: { state: 'not-applicable', reason: 'No script is configured', evidencePath: 'package.json' } };
    return { id, format: 'exec', resultFormat: 'json', command: [process.execPath, '-e', 'console.log(JSON.stringify({ok:true,covers:["AC-1"]}))'],
      files: [{ path: 'source.mjs', content: await readFile(path.join(f.cwd, 'source.mjs'), 'utf8') }] };
  } };
  const rejected = await f.call(['unit', 'accept', f.unit]);
  assert.equal(rejected.code, 1); assert.match(rejected.summary, /independent review/);
  const evidence = (await f.store.read(f.unit)).evidence;
  assert.equal((await f.change(await f.request({ review: { mode: 'required', by: 'session', triggers: [] } }))).code, 0);
  assert.deepEqual((await f.store.read(f.unit)).evidence, evidence);
  const acceptance = await f.call(['unit', 'accept', f.unit]);
  assert.equal(acceptance.code, 20, JSON.stringify(acceptance));
  assert.equal(acceptance.state, 'InReview');
  assert.equal((await f.store.read(f.unit)).reviewDecision.required, true);
});

test('an already prepared irreversible effect cannot execute after an authorized policy change invalidates acceptance', async t => {
  const f = await fixture(t);
  const args = { resource: 'owned-drafts', selectionDigest: 'sha256:selected' };
  const file = path.join(f.cwd, 'effect.json'); await writeFile(file, JSON.stringify(args));
  await f.store.update(f.unit, record => ({ ...record, policy: { ...record.policy, authority: { allow: ['data.delete'] } }, approvals: [{ id: 'approved-delete', effect: 'data.delete',
    argsDigest: effectArgsDigest(args), head: record.accepted.head, reason: 'Remove approved drafts', userInputRef: 'user:delete', approvedAt: '2026-01-01T00:00:00.000Z' }] }));
  let prepared, release;
  const ready = new Promise(resolve => { prepared = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  let executed = 0;
  f.adapters.effectContext = async () => {
    prepared(); await resume;
    return { resourceOwned: true, productOwned: true, inScope: true, operational: false,
      irreversible: true, containsSecret: false, forbiddenCommand: false };
  };
  f.adapters.effect = { async execute() { executed += 1; return { ok: true }; }, async verify() { return { status: 'unknown' }; } };
  const effect = f.call(['unit', 'effect', f.unit, '--effect', 'data.delete', '--args', file, '--approval', 'approved-delete']);
  await ready;
  assert.equal((await f.change(await f.request({ delivery: 'push' }))).code, 0);
  release();
  assert.equal((await effect).error, 'EFFECT_APPROVAL_REQUIRED');
  assert.equal(executed, 0);
  assert.deepEqual(await createLedgerStore(f.stateRoot).withLock(f.unit, ledger => ledger.read()), []);
});
