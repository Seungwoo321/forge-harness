import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createUnitStateStore } from './lib/unit-state.mjs';
import { runUnitCli } from './lib/unit-driver.mjs';
import { effectArgsDigest } from './lib/approvals.mjs';
import { resolveReview } from './lib/profile.mjs';
import { scopeGuard } from './lib/checkpoint.mjs';

async function fixture(t, overrides = {}) {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'scope-recheck-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const store = createUnitStateStore(stateRoot);
  const generated = paths => ({ kind: 'scope-guard', severity: 'must-fix', paths, resolvedAt: null });
  await store.create({ schema: 'harness.unit/1', unit: 'U1', kind: 'impl', state: 'SelfGated',
    policy: { goal: { class: 'product-prelaunch' } }, scopePaths: ['src/**'], stages: [], accepted: null,
    findings: [generated(['src/a.mjs']), generated(['outside/a.mjs']),
      { ...generated(['src/reviewed.mjs']), id: 'reviewer-finding', site: 'src/reviewed.mjs', claim: 'Review finding', case: 'Actual defect', fix: 'Fix defect' }],
    ...overrides });
  const run = async (...extra) => JSON.parse((await runUnitCli(['unit', 'scope', 'recheck', 'U1', ...extra], {
    stateRoot, adapters: { now: () => '2026-01-01T00:00:00.000Z' },
  })).split('\n').at(-1).slice(7));
  return { store, run };
}

test('public scope recheck resolves only generated in-scope findings and preserves exact history', async t => {
  const f = await fixture(t);
  const before = await f.store.read('U1');
  const result = await f.run();
  assert.equal(result.code, 0, result.summary);
  const after = await f.store.read('U1');
  assert.equal(after.findings[0].resolvedAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(after.findings.slice(1), before.findings.slice(1));
  assert.deepEqual(after.scopePaths, before.scopePaths);
  assert.deepEqual(after.scopeRechecks[0].resolved, [{ index: 0, digest: effectArgsDigest(before.findings[0]), finding: before.findings[0] }]);
  assert.equal(resolveReview({ kind: after.kind, policy: { review: { mode: 'conditional', by: 'session', triggers: ['out-of-scope'] } }, findings: after.findings }).required, true);
  assert.deepEqual((await f.run()).recheck.resolved, []);
  assert.deepEqual(await f.store.read('U1'), after);
});

test('explicit empty product ownership grants no paths and task scope ignores broader product ownership', async t => {
  const empty = await fixture(t, { productPaths: [] });
  const before = await empty.store.read('U1');
  assert.deepEqual((await empty.run()).recheck.resolved, []);
  assert.deepEqual(await empty.store.read('U1'), before);
  const task = await fixture(t, { policy: { goal: { class: 'task' } }, productPaths: ['outside/**'] });
  assert.equal((await task.run()).recheck.resolved.length, 1);
  assert.equal((await task.store.read('U1')).findings[1].resolvedAt, null);
});

test('scope recheck refuses active stages, accepted work, and caller authorization additions', async t => {
  for (const overrides of [{ stages: [{ name: 'implement', attempts: [{ n: 1, endedAt: null }] }] },
    { state: 'Accepted', accepted: { head: 'accepted' } }, { kind: 'ops', state: 'Scoped' }]) {
    const f = await fixture(t, overrides); const before = await f.store.read('U1');
    assert.notEqual((await f.run()).code, 0);
    assert.deepEqual(await f.store.read('U1'), before);
  }
  const f = await fixture(t);
  assert.equal((await f.run('--request', 'extra-authority.json')).code, 2);
});

test('prelaunch scope falls back only when product paths are absent', () => {
  const input = { goalClass: 'product-prelaunch', scopePaths: ['src/**'], changedPaths: ['src/a.mjs'] };
  assert.equal(scopeGuard(input).ok, true);
  assert.equal(scopeGuard({ ...input, productPaths: [] }).ok, false);
  assert.throws(() => scopeGuard({ ...input, productPaths: null }), /allowed paths/);
});
