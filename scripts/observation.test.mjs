import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAdapters } from './lib/adapters.mjs';
import { goalDigest } from './lib/goal-store.mjs';
import { createLedgerStore } from './lib/ledger.mjs';
import { createUnitStateStore } from './lib/unit-state.mjs';
import { runUnitCli } from './lib/unit-driver.mjs';
import { verifyProfileCompletion } from './lib/profile-completion.mjs';

async function fixture(t, { count = 1, tracker = null } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'unit-observation-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateRoot = path.join(root, 'state');
  const store = createUnitStateStore(stateRoot);
  const unit = 'read-approved';
  const observations = [];
  for (let n = 0; n < count; n += 1) {
    const source = path.join(root, `source-${n}.bin`);
    const bytes = Buffer.from([0, 255, n, 10]);
    await writeFile(source, bytes);
    observations.push({ id: `source-${n}`, path: source, digest: goalDigest(bytes) });
  }
  let adapters = createAdapters({ repositoryRoot: root, clock: () => new Date('2026-01-02T03:04:05.000Z') });
  const request = { kind: 'ops', request: { text: 'Inspect the exact approved files', userInputRef: 'fixture:user-observation' },
    policyOverrides: { goal: { class: 'task' }, delivery: 'none' }, observations, ...(tracker ? { tracker } : {}) };
  const fields = { title: 'Approved file observations', objective: request.request.text, acceptance: 'Every approved file was read',
    tracking: tracker ? 'fixture tracker' : 'none', decision: 'Read exact approved bytes', changed: 'none',
    verification: 'Completed E0 ledger operations and immutable source evidence', remainingRisk: 'none', nextFirstAction: 'none' };
  const invoke = async args => {
    const output = await runUnitCli(args, { cwd: root, stateRoot, adapters });
    const result = JSON.parse(output.trim().split('\n').at(-1).slice('RESULT '.length));
    return { ...result, output };
  };
  const start = async (patch = {}) => {
    const file = path.join(root, 'start.json'); await writeFile(file, JSON.stringify({ ...request, ...patch }));
    return invoke(['unit', 'start', unit, '--request', file, '--global-root', path.join(root, 'global'), '--workspace-root', path.join(root, 'workspace'), '--non-interactive']);
  };
  const effect = async (args = { id: observations[0]?.id }, effect = 'file.read') => {
    const file = path.join(root, `args-${typeof args.id === 'string' ? args.id.replaceAll('/', '_') : 'invalid'}.json`);
    await writeFile(file, JSON.stringify(args));
    return invoke(['unit', 'effect', unit, '--effect', effect, '--args', file]);
  };
  const finish = async (patch = {}) => {
    const file = path.join(root, 'finish.json');
    await writeFile(file, JSON.stringify({ resultFields: fields, goalComplete: true, ...patch }));
    return invoke(['unit', 'finish', unit, '--request', file]);
  };
  return { root, stateRoot, store, unit, observations, request, start, effect, finish, invoke,
    setAdapters(value) { adapters = { ...adapters, ...value }; },
    record: () => store.read(unit),
    ledger: () => createLedgerStore(stateRoot).withLock(unit, ledger => ledger.read()),
  };
}

test('ops reads actual approved bytes through E0 and closes without a change-delivery lifecycle', async t => {
  const f = await fixture(t, { count: 2 });
  assert.equal((await f.start()).code, 0);
  assert.equal((await f.effect()).code, 0);
  assert.notEqual((await f.finish()).code, 0);
  assert.equal((await f.record()).state, 'Scoped');
  assert.equal((await f.effect()).status, 'duplicate');
  assert.equal((await f.effect({ id: 'source-1' })).code, 0);
  const record = await f.record();
  assert.equal(record.profileCompletion.kind, 'observation');
  assert.equal(record.profileCompletion.observations.length, 2);
  for (const item of record.profileCompletion.observations) {
    const evidence = await readFile(item.evidence.path);
    assert.equal(goalDigest(evidence), item.evidence.digest);
    const receipt = JSON.parse(evidence);
    assert.deepEqual(Buffer.from(receipt.value, 'base64'), await readFile(f.observations.find(source => source.id === item.id).path));
  }
  const rows = await f.ledger();
  assert.equal(rows.filter(row => row.event === 'intent').length, 2);
  assert.equal(rows.filter(row => row.event === 'result').length, 2);
  assert.ok(rows.filter(row => row.event === 'intent').every(row => row.class === 'E0' && row.effect === 'file.read'));
  assert.equal((await f.finish()).code, 0);
  const closed = await f.record();
  assert.equal(closed.state, 'Closed');assert.equal(closed.accepted, null);assert.equal(closed.deliveryResult, null);
  assert.deepEqual(closed.evidence, []);assert.deepEqual(closed.acceptance, []);
  assert.match(await readFile(closed.resultRef.path, 'utf8'), /전체 목표 완료/);
});

test('ops cannot close with no operation or a caller-authored completion receipt', async t => {
  const f = await fixture(t);
  const forged = { kind: 'observation', observations: [{ id: 'source-0', seq: 1, key: 'forged', evidence: { path: f.observations[0].path, digest: f.observations[0].digest } }] };
  assert.equal((await f.start({ profileCompletion: forged })).code, 0);
  assert.equal((await f.record()).profileCompletion, undefined);
  assert.notEqual((await f.finish()).code, 0);
  assert.notEqual((await f.invoke(['unit', 'close', f.unit])).code, 0);
  await f.store.update(f.unit, record => ({ ...record, profileCompletion: forged }));
  assert.equal((await f.finish()).error, 'PROFILE_EVIDENCE_INVALID');
  assert.equal((await f.invoke(['unit', 'close', f.unit])).error, 'PROFILE_EVIDENCE_INVALID');
  assert.equal((await f.record()).state, 'Scoped');
  assert.deepEqual(await f.ledger(), []);
});

test('ops request requires nonempty distinct IDs and canonical absolute paths', async t => {
  const f = await fixture(t);
  for (const observations of [[], [f.observations[0], f.observations[0]], [{ ...f.observations[0], path: 'relative.bin' }],
    [{ ...f.observations[0], path: `${f.root}/../${path.basename(f.root)}/source-0.bin` }]]) {
    assert.equal((await f.start({ observations })).error, 'PROFILE_EVIDENCE_INVALID');
    assert.equal(await f.record(), null);
  }
});

test('ops rejects caller path overrides, unknown IDs and every other effect before reading', async t => {
  const f = await fixture(t);assert.equal((await f.start()).code, 0);
  assert.equal((await f.start({ observations: [{ ...f.observations[0], path: path.join(f.root, 'replacement.bin') }] })).error, 'UNIT_START_CONFLICT');
  assert.deepEqual((await f.record()).observations, f.observations);
  let reads = 0;
  f.setAdapters({ observation: { async read() { reads += 1; throw new Error('unexpected read'); } } });
  assert.equal((await f.effect({ id: 'source-0', path: f.observations[0].path })).error, 'CLI_USAGE');
  assert.equal((await f.effect({ id: 'source-0', digest: f.observations[0].digest })).error, 'CLI_USAGE');
  assert.equal((await f.effect({ id: 'unapproved' })).error, 'PROFILE_EVIDENCE_INVALID');
  for (const kind of ['generator.run', 'git.commit', 'tracker.sync']) assert.equal((await f.effect({ id: 'source-0' }, kind)).error, 'EFFECT_DENIED');
  assert.equal(reads, 0);assert.deepEqual(await f.ledger(), []);
});

test('observation requires approved bytes when performed and preserves that fact after later source changes', async t => {
  const before = await fixture(t);assert.equal((await before.start()).code, 0);
  await writeFile(before.observations[0].path, 'changed');
  assert.notEqual((await before.effect()).code, 0);
  assert.equal((await before.record()).profileCompletion, undefined);
  assert.notEqual((await before.finish()).code, 0);
  const after = await fixture(t);assert.equal((await after.start()).code, 0);assert.equal((await after.effect()).code, 0);
  await writeFile(after.observations[0].path, 'changed after observation');
  assert.equal((await after.finish()).code, 0);
  assert.equal((await after.record()).state, 'Closed');
});

test('symlink sources are rejected when read while later replacement preserves the completed observation', async t => {
  for (const mode of ['source', 'ancestor', 'replace']) {
    const f = await fixture(t);
    const source = f.observations[0];
    if (mode === 'source') {
      const target = `${source.path}.target`;await rename(source.path, target);await symlink(target, source.path);
    } else if (mode === 'ancestor') {
      const parent = path.join(f.root, 'linked-parent');await symlink(f.root, parent);
      source.path = path.join(parent, path.basename(source.path));
    }
    assert.equal((await f.start()).code, 0);
    if (mode === 'replace') {
      assert.equal((await f.effect()).code, 0);
      const target = `${source.path}.target`;await rename(source.path, target);await symlink(target, source.path);
      assert.equal((await f.finish()).code, 0);
      assert.equal((await f.record()).state, 'Closed');
    } else {
      assert.notEqual((await f.effect()).code, 0);
      assert.notEqual((await f.invoke(['unit', 'close', f.unit])).code, 0);
      assert.equal((await f.record()).state, 'Scoped');
    }
  }
});

test('changed immutable observation evidence cannot close the unit', async t => {
  const f = await fixture(t);await f.start();await f.effect();
  const evidence = (await f.record()).profileCompletion.observations[0].evidence;
  await writeFile(evidence.path, JSON.stringify({ schema: 'harness.observation/1', value: 'forged' }));
  assert.equal((await f.finish()).error, 'GOAL_REFERENCE_CHANGED');
  assert.equal((await f.invoke(['unit', 'close', f.unit])).error, 'GOAL_REFERENCE_CHANGED');
  assert.equal((await f.record()).resultRef, undefined);
});

test('offline terminal tracker projection holds Scoped and only the original finish can publish after recovery', async t => {
  const f = await fixture(t, { tracker: { adapter: 'fixture', ref: 'read-task', projected: false } });
  let offline = true;
  const projected = [];
  f.setAdapters({ tracker: { async read() { if (offline) throw new Error('offline'); return null; }, async project(_ref, value) { projected.push(value); } } });
  await f.start();await f.effect();
  assert.equal((await f.finish()).code, 3);
  assert.equal((await f.record()).state, 'Scoped');assert.equal((await f.record()).resultRef, undefined);
  assert.equal((await f.invoke(['unit', 'close', f.unit])).code, 3);
  offline = false;
  assert.equal((await f.finish()).code, 0);
  assert.equal((await f.record()).state, 'Closed');
  assert.equal(projected.at(-1).state, 'Closed');
});

test('concurrent approved observations preserve both completed operations', async t => {
  const f = await fixture(t, { count: 2 });await f.start();
  const results = await Promise.all(f.observations.map(source => f.effect({ id: source.id })));
  assert.ok(results.every(result => result.code === 0));
  assert.deepEqual((await f.record()).profileCompletion.observations.map(item => item.id), ['source-0', 'source-1']);
  assert.equal((await f.ledger()).filter(row => row.event === 'result').length, 2);
  assert.equal((await f.finish()).code, 0);
});

test('a policy revoked while an observation waits for the ledger prevents the actual read', async t => {
  const f = await fixture(t); await f.start();
  let acquired, release;
  const ready = new Promise(resolve => { acquired = resolve; });
  const held = createLedgerStore(f.stateRoot).withLock(f.unit, async () => {
    acquired(); await new Promise(resolve => { release = resolve; });
  });
  await ready;
  const running = f.effect();
  await new Promise(resolve => setTimeout(resolve, 100));
  await f.store.update(f.unit, current => ({ ...current,
    policyOverrides: { ...current.policyOverrides, authority: { allow: [], deny: ['file.read'] } } }));
  release(); await held;
  assert.equal((await running).error, 'EFFECT_DENIED');
  assert.deepEqual(await f.ledger(), []);
  assert.equal((await f.record()).profileCompletion, undefined);
});

test('completion evidence can be verified under unit custody while another observation owns the ledger', async t => {
  const f = await fixture(t); await f.start(); await f.effect();
  let running, checking, completed;
  await f.store.withLock(f.unit, async record => {
    running = f.effect();
    const file = path.join(f.stateRoot, 'units', f.unit, '.ledger.lock');
    let locked = false;
    for (let attempt = 0; attempt < 100 && !locked; attempt += 1) {
      try { await readFile(file); locked = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!locked) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(locked, true);
    checking = verifyProfileCompletion({ stateRoot: f.stateRoot, record });
    completed = await Promise.race([checking.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 500))]);
  });
  await running; await checking;
  assert.equal(completed, true, 'verification must not acquire the ledger while holding unit custody');
});
