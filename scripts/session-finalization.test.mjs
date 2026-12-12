import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAdapters } from './lib/adapters.mjs';
import { createUnitStateStore } from './lib/unit-state.mjs';
import { createLedgerStore } from './lib/ledger.mjs';
import { runUnitCli } from './lib/unit-driver.mjs';
import { taskDigest } from './lib/session-task.mjs';
import { launchSessionFinalization, sessionFinalizationDigest } from './lib/session-finalization.mjs';
import { runPublicUnitCli } from './lib/runtime-adapters.mjs';

async function fixture(t, mode = 'return') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-finalize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createUnitStateStore(root), events = [];
  const owner = { sessionId: 'owner', incarnationId: 'owner-inc', cwd: root, closable: true,
    worker: { pid: 42, executable: 'codex', incarnationId: 'worker-inc', threadId: 'owner-thread' } };
  const recipient = ['complete', 'stopped'].includes(mode) ? null : { sessionId: 'recipient', incarnationId: 'recipient-inc', cwd: root, executable: 'codex' };
  const resultPath = path.join(root, 'result.md'), content = 'Verified unit result';
  await writeFile(resultPath, content);
  await store.create({ schema: 'harness.unit/1', unit: 'u', revision: 0, kind: 'impl', state: mode === 'stopped' ? 'Stopped' : 'Closed',
    policy: { goal: { class: 'product-prelaunch' }, review: { mode: 'none' }, delivery: 'none' },
    sessionFinalization: { owner, recipient, mode: recipient ? 'return' : mode, resultPath, resultDigest: taskDigest(content) } });
  let received = mode !== 'queued', closed = false;
  const receipt = input => ({ ...recipient, task: { schema: 'harness.task-receipt/1', effectKey: input.key,
    sessionId: recipient.sessionId, incarnationId: mode === 'wrong-receipt' ? 'wrong' : recipient.incarnationId, cwd: root,
    promptDigest: taskDigest('request'), threadId: 'recipient-thread', requestId: 'request', turnId: 'turn', activityId: 'activity',
    packets: [{ path: resultPath, digest: taskDigest(content) }] } });
  const closedResult = () => ({ closed: true, sessionId: owner.sessionId, incarnationId: owner.incarnationId });
  const session = {
    async execute(input) {
      events.push(input.effect);
      if (input.effect === 'session.deliver') {
        if (!received) throw new Error('queued');
        return receipt(input);
      }
      assert.equal(input.effect, 'session.close');
      assert.equal(input.args.owner.sessionId, owner.sessionId);
      if (!recipient) assert.equal(input.args.terminalMode, mode);
      closed = true;
      if (mode === 'lost-response') throw new Error('response lost');
      return closedResult();
    },
    async verify(input) {
      events.push(`verify:${input.effect}`);
      if (input.effect === 'session.deliver' && received) return { status: 'completed', result: receipt(input) };
      if (input.effect === 'session.close' && closed && mode !== 'missing-postcheck') return { status: 'completed', result: closedResult() };
      return { status: 'unknown' };
    },
  };
  const adapters = { ...createAdapters(), session };
  const run = async () => {
    const output = await runUnitCli(['unit', 'finalize', 'u'], { stateRoot: root, adapters });
    return JSON.parse(output.slice(output.lastIndexOf('RESULT ') + 7));
  };
  return { root, store, events, resultPath, run, receive: () => { received = true; },
    ledger: () => createLedgerStore(root).withLock('u', entries => entries.read()) };
}

test('public finalizer delivers the result, confirms exact owner disappearance and is idempotent', async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).code, 0);
  assert.deepEqual(f.events, ['session.deliver', 'session.close', 'verify:session.close']);
  assert.ok((await f.store.read('u')).sessionFinalization.closeReceipt);
  assert.equal((await f.run()).code, 0);
  assert.equal(f.events.filter(event => event === 'session.close').length, 1);
});

test('a queued result stays pending and later consumption reconciles without duplicate submission', async t => {
  const f = await fixture(t, 'queued');
  assert.equal((await f.run()).code, 3);
  assert.ok(!f.events.includes('session.close'));
  const intent = (await f.ledger())[0];
  f.receive();
  assert.equal((await f.run()).code, 0);
  assert.deepEqual((await f.ledger())[0], intent);
  assert.equal(f.events.filter(event => event === 'session.deliver').length, 1);
});

for (const mode of ['wrong-receipt', 'missing-postcheck']) test(`finalization does not claim owner closure for ${mode}`, async t => {
  const f = await fixture(t, mode);
  assert.equal((await f.run()).code, 3);
  assert.equal((await f.store.read('u')).sessionFinalization.closeReceipt, undefined);
  if (mode === 'wrong-receipt') assert.ok(!f.events.includes('session.close'));
});

test('a lost close response is reconciled using the original intent by the surviving finalizer', async t => {
  const f = await fixture(t, 'lost-response');
  assert.equal((await f.run()).code, 0);
  assert.equal(f.events.filter(event => event === 'session.close').length, 1);
  assert.equal((await f.ledger()).filter(row => row.event === 'intent' && row.effect === 'session.close').length, 1);
});

for (const mode of ['complete', 'stopped']) test(`recipient-free ${mode} closes only the authorized owner without inventing a session`, async t => {
  const f = await fixture(t, mode);
  assert.equal((await f.run()).code, 0);
  assert.deepEqual(f.events, ['session.close', 'verify:session.close']);
  assert.equal((await f.store.read('u')).state, mode === 'stopped' ? 'Stopped' : 'Closed');
});

test('tampered result and unowned worker prevent finalization effects', async t => {
  const f = await fixture(t);
  await writeFile(f.resultPath, 'tampered');
  assert.notEqual((await f.run()).code, 0);
  assert.deepEqual(f.events, []);
  const g = await fixture(t);
  await g.store.update('u', record => ({ ...record, sessionFinalization: { ...record.sessionFinalization,
    owner: { ...record.sessionFinalization.owner, closable: false } } }));
  assert.notEqual((await g.run()).code, 0);
  assert.deepEqual(g.events, []);
});

test('public finalize launches one surviving process and records its confirmed result and log', async t => {
  const f = await fixture(t, 'complete');
  const module = path.join(f.root, 'runtime.mjs');
  await writeFile(module, `export function createRuntimeAdapters() { return { sessionRunner: {
    contractVersion:'harness.session-adapter/1',
    capabilities:['fix-forward','failure-classification-five-way','retry-limit','ops-e0-only','policy-review'],
    async observe() {},
    async execute(input) { await new Promise(resolve=>setTimeout(resolve,200));
      return {closed:true,sessionId:input.args.session,incarnationId:input.args.incarnation}; },
    async verify(input) { return {status:'completed',result:{closed:true,sessionId:input.args.session,incarnationId:input.args.incarnation}}; }
  } }; }`);
  const argv = ['unit', 'finalize', 'u', '--state-root', f.root, '--project-root', f.root, '--adapters', module];
  const parse = value => JSON.parse(value.slice(value.lastIndexOf('RESULT ') + 7));
  const first = parse(await runPublicUnitCli(argv, { cwd: f.root }));
  assert.equal(first.code, 3);
  assert.equal(first.finalizer.status, 'running');
  assert.notEqual(first.finalizer.pid, process.pid);
  const second = parse(await runPublicUnitCli(argv, { cwd: f.root }));
  assert.equal(second.finalizer.pid, first.finalizer.pid);
  assert.equal(second.finalizer.reused, true);
  let record;
  for (let index = 0; index < 500; index += 1) {
    record = await f.store.read('u');
    if (record.sessionFinalization.launch.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(record.sessionFinalization.launch.status, 'completed');
  assert.ok(record.sessionFinalization.closeReceipt);
  assert.match(await readFile(first.finalizer.logPath, 'utf8'), /exact owner closure are verified/);
  assert.equal(parse(await runPublicUnitCli(argv, { cwd: f.root })).code, 0);
});

test('a finalizer launch failure is durable and cannot be reported as closure', async t => {
  const f = await fixture(t, 'complete');
  const result = await launchSessionFinalization({ stateRoot: f.root, store: f.store, unit: 'u', cwd: f.root,
    projectRoot: f.root, adapters: { ...createAdapters(), async launchFinalizer() {
      throw Object.assign(new Error('spawn unavailable'), { code: 'EACCES' });
    } } });
  assert.equal(result.status, 'failed');
  const plan = (await f.store.read('u')).sessionFinalization;
  assert.equal(plan.launch.error, 'EACCES');
  assert.equal(plan.closeReceipt, undefined);
});

test('a stale detached finalizer cannot act on a changed plan or claim another child identity', async t => {
  const f = await fixture(t, 'complete'), core = createAdapters();
  const plan = (await f.store.read('u')).sessionFinalization;
  await f.store.update('u', record => ({ ...record, sessionFinalization: { ...record.sessionFinalization,
    launch: { token: 'current-child', pid: process.pid, status: 'running', planDigest: sessionFinalizationDigest(plan) } } }));
  const payload = { unit: 'u', stateRoot: f.root, cwd: f.root, projectRoot: f.root, token: 'old-child', planDigest: sessionFinalizationDigest(plan) };
  const child = await core.command(process.execPath, [path.resolve('scripts/session-finalizer.mjs'), JSON.stringify(payload)], { cwd: f.root });
  assert.equal(child.exitCode, 3);
  assert.match(child.stdout, /SESSION_FINALIZATION_STALE/);
  const current = (await f.store.read('u')).sessionFinalization;
  assert.equal(current.closeReceipt, undefined);
  assert.equal(current.launch.token, 'current-child');
});
