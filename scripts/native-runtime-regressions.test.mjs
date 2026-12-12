import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSessionRunner } from './lib/session-runtime.mjs';
import { taskDigest } from './lib/session-task.mjs';
import { createAdapters } from './lib/adapters.mjs';
import { submitNativeGoal } from './lib/goal-composer.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('Codex native goal observation calls the public goal API without a local database', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'native-goal-api-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const executable = path.join(cwd, 'codex');
  const goal = { threadId: 'thread-1', status: 'active', objective: 'complete the work', createdAt: 1 };
  await writeFile(executable, `#!/usr/bin/env node
const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',line=>{const request=JSON.parse(line);if(!Object.hasOwn(request,'id'))return;
require('node:fs').appendFileSync('calls.ndjson',JSON.stringify(request)+'\\n');
const result=request.method==='initialize'?{}:request.method==='thread/read'?{thread:{id:'thread-1',cwd:process.cwd()}}:request.method==='thread/goal/get'?{goal:${JSON.stringify(goal)}}:null;
process.stdout.write(JSON.stringify(result===null?{id:request.id,error:{message:'unsupported method'}}:{id:request.id,result})+'\\n');});
`, { mode: 0o755 });
  const result = await createAdapters().command(process.execPath, [path.join(root, 'scripts/codex-task-query.mjs')], {
    cwd, env: { CODEX_HOME: cwd }, input: JSON.stringify({ executable, operation: 'goal', threadId: goal.threadId, cwd }),
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).goal, goal);
  const calls = (await readFile(path.join(cwd, 'calls.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(call => call.method), ['initialize', 'thread/read', 'thread/goal/get']);
  assert.deepEqual(calls.at(-1).params, { threadId: goal.threadId });
});

test('Codex current double-chevron composer submits the goal only after exact draft verification', async () => {
  let draft = '', entered = 0;
  await submitNativeGoal({ provider: 'codex', objective: 'complete approved work',
    read: async () => `» ${draft || 'Ask Codex to do anything'}\n\n model · Working · context\n ? for shortcuts`,
    write: async text => { draft += text; }, verify: async () => {}, enter: async () => { entered += 1; },
  });
  assert.equal(draft, '/goal complete approved work');
  assert.equal(entered, 1);
});

test('public absent-goal query reads actual prior turns and queued requests', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'native-absent-goal-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const executable = path.join(cwd, 'codex');
  await writeFile(executable, `#!/usr/bin/env node
const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',line=>{const r=JSON.parse(line);if(!Object.hasOwn(r,'id'))return;
const result=r.method==='initialize'?{}:r.method==='thread/read'?{thread:{id:'thread',cwd:process.cwd()}}:r.method==='thread/goal/get'?{goal:null}:r.method==='thread/turns/list'?{data:[{id:'prior-turn',items:[]}],nextCursor:null}:r.method==='thread/queue/list'?{data:[{clientUserMessageId:'queued-request'}],nextCursor:null}:null;
process.stdout.write(JSON.stringify(result===null?{id:r.id,error:{message:'unsupported method'}}:{id:r.id,result})+'\\n');});
`, { mode: 0o755 });
  const result = await createAdapters().command(process.execPath, [path.join(root, 'scripts/codex-task-query.mjs')], {
    cwd, input: JSON.stringify({ executable, operation: 'goal-observe', threadId: 'thread', cwd }),
  });
  assert.equal(result.exitCode, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.goal, null);
  assert.equal(data.turns[0].id, 'prior-turn');
  assert.equal(data.queued[0].clientUserMessageId, 'queued-request');
});

test('Codex startup hook executes with only the Codex plugin root environment', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'native-hook-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const manifest = JSON.parse(await readFile(path.join(root, '.codex-plugin/plugin.json'), 'utf8'));
  const hookFile = manifest.hooks.find(file => file.endsWith('/codex-hooks.json'));
  const hooks = JSON.parse(await readFile(path.join(root, hookFile), 'utf8'));
  const command = hooks.hooks.SessionStart[0].hooks[0].command;
  const env = { ...process.env, PLUGIN_ROOT: root, CODEX_HOME: cwd };
  delete env.CLAUDE_PLUGIN_ROOT;
  const result = spawnSync('/bin/sh', ['-c', command], { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

for (const orphaned of [false, true]) {
  test(`renamed Orca Claude worker uses default account and exact live identity (orphaned=${orphaned})`, async t => {
    const account = await mkdtemp(path.join(os.tmpdir(), 'native-account-'));
    t.after(() => rm(account, { recursive: true, force: true }));
    const prior = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = account;
    t.after(() => { if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prior; });
    const threadId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const packet = path.join(account, 'handoff.md');
    await writeFile(packet, 'continue approved work');
    const digest = taskDigest('continue approved work');
    const prompt = `${packet} ${digest} continue approved work`;
    const project = path.join(account, 'projects', 'test-project');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, `${threadId}.jsonl`), [
      { type: 'user', sessionId: threadId, cwd: account, uuid: 'request', message: { content: prompt } },
      { type: 'assistant', sessionId: threadId, cwd: account, uuid: 'activity', parentUuid: 'request', message: { content: [{ type: 'text', text: 'working' }] } },
    ].map(JSON.stringify).join('\n') + '\n');
    let launches = 0, epoch = 0;
    const terminal = { handle: 'child', title: 'agent renamed the terminal', incarnationId: 'child-inc', executionHostId: 'local', connected: true, writable: true, worktreePath: account, orphaned };
    const command = async (binary, args) => {
      let stdout;
      if (binary === 'orca') {
        if (args.includes('create')) { launches += 1; stdout = JSON.stringify({ terminal }); }
        else if (args.includes('list')) stdout = JSON.stringify({ terminals: [terminal] });
        else stdout = JSON.stringify({ terminal });
      } else if (binary === 'ps') {
        stdout = args.includes('lstart=') ? 'START' : args.includes('args=') ? `claude --session-id ${threadId}` : 'ttys2 202 claude';
      } else if (binary === 'lsof') stdout = `p202\nn${account}\n`;
      else throw new Error(`unexpected command ${binary}`);
      return { exitCode: 0, stdout };
    };
    const runtimeRpc = async () => ({ process: { foregroundProcessEvidence: {
      verdict: 'live', ptyId: 'child', ptyIncarnationId: 'child-inc', authorityGeneration: 'generation', observationEpoch: ++epoch, capturedAgeMs: 0,
      fence: { platform: 'posix', shellPid: 1, shellStartTime: 'SHELL', tty: 'ttys2', foregroundPgid: 202, process: { pid: 202, startTime: 'START' } },
    } } });
    const runner = createSessionRunner({ runtime: 'orca', command, runtimeRpc, pollAttempts: 1,
      parent: { sessionId: 'parent', incarnationId: 'parent-inc', cwd: account },
      launch: () => ['claude', '--session-id', threadId, prompt],
    });
    const input = { effect: 'session.start', key: 'launch-key', args: { cwd: account, handoffPath: packet, handoffDigest: digest } };
    const result = await runner.execute(input);
    assert.equal(result.task.threadId, threadId);
    assert.equal(result.task.activityId, 'activity');
    assert.equal(result.orphaned, orphaned);
    assert.equal((await runner.verify(input)).status, 'completed');
    assert.equal(launches, 1);
    terminal.writable = false;
    assert.equal((await runner.verify(input)).status, 'unknown');
    assert.equal(launches, 1);
  });
}
