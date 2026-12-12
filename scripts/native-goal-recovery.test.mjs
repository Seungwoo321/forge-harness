import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSessionRunner } from './lib/session-runtime.mjs';
import { createLedgerStore, executeEffect } from './lib/ledger.mjs';
import { taskDigest } from './lib/session-task.mjs';

async function fixture(t, { loseCreation = true, loseInput = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-goal-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const goalPath = path.join(root, 'goals/g1/snapshots/initial.json');
  await mkdir(path.dirname(goalPath), { recursive: true });
  const snapshot = JSON.stringify({ goal: { id: 'g1', objective: 'Finish', criteria: ['Verified'], remaining: ['next'], status: 'active' },
    policy: { runtime: 'cmux', provider: 'codex', account: root, model: 'model', effort: 'high', argv: ['codex'] } });
  const handoffPath = path.join(root, 'handoff.md');
  await writeFile(goalPath, snapshot); await writeFile(handoffPath, 'Approved handoff');
  const args = { unit: 'next', role: 'implementation', attempt: 1, cwd: root,
    goalPath, goalDigest: taskDigest(snapshot), handoffPath, handoffDigest: taskDigest('Approved handoff') };
  const state = { created: false, title: '', launches: 0, writes: 0, entered: 0, draft: '', native: 'absent', fence: 'thread', start: 'START' };
  const rows = async () => (await readFile(path.join(root, 'units/current/ledger.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  const command = async (binary, argv) => {
    let stdout = '';
    if (binary === 'cmux') {
      if (argv.includes('new-workspace')) {
        state.created = true; state.launches += 1; state.title = argv[argv.indexOf('--name') + 1];
        if (loseCreation) { loseCreation = false; throw Error('response lost after creation'); }
      } else if (argv.includes('tree')) {
        stdout = JSON.stringify({ windows: [{ id: 'window', workspaces: state.created ? [{ id: 'workspace', title: state.title,
          panes: [{ surfaces: [{ id: 'child', type: 'terminal', tty: 'ttys2' }] }] }] : [] }] });
      } else if (argv.includes('read-screen')) {
        if (state.changeWorker) state.start = 'REPLACED';
        stdout = `» ${state.draft || 'Ask Codex to do anything'}\n model · Ready · context`;
      } else if (argv.includes('surface.send_text')) {
        const checkpoints = (await rows()).filter(row => row.event === 'checkpoint');
        assert.equal(checkpoints.length, 1, 'submission boundary must be durable before any input');
        assert.equal(checkpoints[0].step, 'native-goal-submission');
        state.writes += 1;
        if (loseInput) { loseInput = false; throw Error('input response lost'); }
        state.draft += JSON.parse(argv[argv.indexOf('surface.send_text') + 1]).text;
      } else if (argv.includes('Return')) { state.entered += 1; state.native = 'started'; state.draft = ''; }
      else throw Error(`unexpected terminal call ${argv}`);
    } else if (binary === 'ps') stdout = argv.includes('pid=,pgid=,tpgid=,comm=') ? '202 202 202 codex' : state.start;
    else if (binary === 'lsof') stdout = `p202\nn${root}\n`;
    else throw Error(`unexpected binary ${binary}`);
    return { exitCode: 0, stdout };
  };
  const transport = { async observeGoal(request) {
    if (state.native === 'started') return { state: 'started', threadId: 'thread', turnId: 'turn', activityId: 'activity',
      goal: { threadId: 'thread', objective: request.prompt, status: 'active' }, packets: request.packets };
    return { state: state.native, fence: state.fence, notApplied: state.native === 'absent' };
  } };
  const run = () => {
    const runner = createSessionRunner({ runtime: 'cmux', command, parent: { sessionId: 'parent', incarnationId: 'parent-inc', cwd: root },
      launch: () => ['codex'], taskTransport: transport, pollAttempts: 1 });
    return executeEffect({ unit: 'current', effect: 'session.start', args,
      policy: { goal: { class: 'product-prelaunch' }, authority: { allow: [], deny: [] }, delivery: 'none' },
      context: { explicitUserInstruction: true, productOwned: true }, store: createLedgerStore(root),
      adapter: { now: () => 'time', execute: input => runner.execute(input), verify: input => runner.verify(input) } });
  };
  return { root, state, rows, run };
}

test('lost worker-creation response recovers the native goal on the same intent and worker', async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).status, 'uncertain');
  assert.equal((await f.rows()).filter(row => row.event === 'checkpoint').length, 0);
  const resumed = await f.run();
  assert.equal(resumed.status, 'reconciled');
  assert.equal(resumed.result.sessionId, 'child');
  assert.equal(f.state.launches, 1); assert.equal(f.state.entered, 1);
  const rows = await f.rows();
  assert.equal(rows.filter(row => row.event === 'intent').length, 1);
  assert.equal(rows.filter(row => row.event === 'checkpoint').length, 1);
  assert.equal(rows.find(row => row.event === 'checkpoint').seq, rows[0].seq);
  assert.equal((await f.run()).status, 'duplicate');
  assert.equal(f.state.entered, 1);
});

test('an uncertain goal-input boundary never resubmits even if the composer is empty', async t => {
  const f = await fixture(t, { loseCreation: false, loseInput: true });
  assert.equal((await f.run()).status, 'uncertain');
  assert.equal(f.state.draft, ''); assert.equal(f.state.writes, 1);
  assert.equal((await f.run()).status, 'uncertain');
  assert.equal(f.state.writes, 1); assert.equal(f.state.launches, 1);
  f.state.native = 'started';
  assert.equal((await f.run()).status, 'reconciled');
  assert.equal(f.state.entered, 0);
});

test('foreign draft, accepted goal and changed worker remain observation-only without a checkpoint', async t => {
  for (const condition of ['draft', 'accepted', 'changed-worker']) {
    const f = await fixture(t);
    assert.equal((await f.run()).status, 'uncertain');
    if (condition === 'draft') f.state.draft = 'Unrelated input';
    if (condition === 'accepted') f.state.native = 'accepted';
    if (condition === 'changed-worker') f.state.changeWorker = true;
    assert.equal((await f.run()).status, 'uncertain');
    assert.equal(f.state.launches, 1); assert.equal(f.state.writes, 0);
    assert.equal((await f.rows()).filter(row => row.event === 'checkpoint').length, 0);
  }
});
