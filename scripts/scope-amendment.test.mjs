import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { effectArgsDigest } from './lib/approvals.mjs';

const cli = fileURLToPath(new URL('./unit.mjs', import.meta.url));
async function fixture(t, { configInScope = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'scope-amendment-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'product');
  await mkdir(path.join(cwd, 'agents'), { recursive: true });
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(cwd, 'agents/a.md'), 'before\n');
  await writeFile(path.join(cwd, 'config.mjs'), 'before\n');
  git('add', '.'); git('commit', '-qm', 'baseline');
  const approvalFile = path.join(root, 'approval.json');
  const provider = path.join(root, 'runtime.mjs');
  await writeFile(provider, `
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
export function createRuntimeAdapters({ cwd, adapters }) {
  const files = async () => Promise.all(['agents/a.md', 'config.mjs'].map(async name =>
    ({ path: name, content: await readFile(path.join(cwd, name), 'utf8') })));
  return {
    provider: { async verifyUserInput(input) {
      const approved = JSON.parse(await readFile(${JSON.stringify(approvalFile)}, 'utf8'));
      return { ...input, verified: (Array.isArray(approved) ? approved : [approved]).some(item => isDeepStrictEqual(input, item)) };
    } },
    git: { async inspectUnit() { return {
      head: (await adapters.command('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim(),
      contentFingerprint: createHash('sha256').update(JSON.stringify(await files())).digest('hex'),
    }; } },
    gates: {
      async describe(id) { return { id, command: [process.execPath, '-e', 'console.log(JSON.stringify({ok:true,covers:["AC-1"]}))'], format: 'exec', resultFormat: 'json', files: await files() }; },
      async run(gate) { return { exit: 0, ok: true, covers: ['AC-1'], report: '{}', reportPath: gate.id+'.json' }; },
    },
  };
}
`);
  const unit = 'change-a';
  const stateRoot = path.join(cwd, '.git/work-state');
  const read = async file => JSON.parse(await readFile(file, 'utf8'));
  const record = (name = unit) => read(path.join(stateRoot, 'units', name, 'unit.json'));
  const run = args => {
    const child = spawnSync(process.execPath, [cli, ...args, '--adapters', provider], { cwd, encoding: 'utf8' });
    const result = JSON.parse(child.stdout.trim().split('\n').at(-1).slice(7));
    assert.equal(child.status, result.code, child.stderr);
    return result;
  };
  const start = async (name = unit, kind = 'impl') => {
    const request = path.join(root, name+'-start.json');
    await writeFile(request, JSON.stringify({ kind, ...(kind === 'review' ? { targetUnit: unit } : {}),
      request: { text: 'Implement the documented agent', userInputRef: 'request-1' },
      policyOverrides: { goal: { class: 'task' }, delivery: 'none', review: { mode: 'required', by: 'session', triggers: [] } } }));
    assert.equal(run(['unit', 'start', name, '--request', request, '--non-interactive']).code, 0);
  };
  const submit = async (stage, fields, name = unit) => {
    const attempt = (await record(name)).stages.find(item => item.name === stage).attempts.at(-1);
    const input = await read(path.join(stateRoot, 'units', name, attempt.inputPath));
    const output = path.join(root, name+'-'+stage+'-output.json');
    await writeFile(output, JSON.stringify({ inputDigest: input.inputDigest, attempt: attempt.n,
      submissionId: name+'-'+stage+'-'+attempt.n, status: 'done', summary: stage+' done',
      ...(stage === 'review' ? { reviewedHead: input.head } : {}), ...fields }));
    return run(['unit', 'stage', 'submit', name, stage, '--output', output]);
  };
  const open = (stage, name = unit) => run(['unit', 'stage', 'open', name, stage]);
  const prepare = async (addPaths, id = 'correction-1', extra = {}, authorize = true) => {
    const request = { id, expectedRevision: (await record()).revision, addPaths, reason: 'Canonical scope authorizes these exact paths', ...extra };
    const file = path.join(root, id+'-amend.json');
    await writeFile(file, JSON.stringify(request));
    await writeFile(approvalFile, JSON.stringify(authorize ? { unit, userInputRef: 'authorization-1', effect: 'scope.amend',
      argsDigest: effectArgsDigest({ request, userInputRef: 'authorization-1' }), reason: request.reason } : {}));
    return ['unit', 'scope', 'amend', unit, '--request', file, '--user-input', 'authorization-1'];
  };
  const prepareSupplement = async (id = 'supplement-1', extra = {}, authorize = true, userInputRef = 'original-authorization-1') => {
    const current = await record();
    const amendment = current.scopeAmendments[0];
    const request = { id, expectedRevision: current.revision, amendmentId: amendment.id,
      amendmentDigest: effectArgsDigest(amendment), reason: 'Verify original user authority against the canonical delegation', ...extra };
    const file = path.join(root, id+'-supplement.json');
    await writeFile(file, JSON.stringify(request));
    await writeFile(approvalFile, JSON.stringify(authorize ? { unit, userInputRef, effect: 'scope.supplement',
      argsDigest: effectArgsDigest({ request, userInputRef }), reason: request.reason } : {}));
    return ['unit', 'scope', 'supplement', unit, '--request', file, '--user-input', userInputRef];
  };
  const implemented = async () => {
    await start(); assert.equal(open('scope').code, 0);
    assert.equal((await submit('scope', { acceptance: [{ id: 'AC-1', text: 'Agent changes are verified' }],
      scopePaths: ['agents', ...(configInScope ? ['config.mjs'] : [])], openDecisions: [] })).code, 0);
    assert.equal(open('implement').code, 0);
    await writeFile(path.join(cwd, 'agents/a.md'), 'after\n');
    await writeFile(path.join(cwd, 'config.mjs'), 'after\n');
    assert.equal((await submit('implement', { changedPaths: ['agents/a.md', 'config.mjs'],
      coverage: [{ acceptanceRef: 'AC-1', evidenceHint: 'verified agent' }], assumptions: [], openDecisions: [] })).code, 0);
  };
  return { root, cwd, git, unit, read, record, run, start, submit, open, prepare, prepareSupplement, implemented, approvalFile, provider };
}

async function runConcurrent(f, requests) {
  return await Promise.all(requests.map(args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args, '--adapters', f.provider], { cwd: f.cwd });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', value => { stdout += value; });
    child.stderr.on('data', value => { stderr += value; });
    child.on('error', reject);
    child.on('close', code => {
      try {
        const result = JSON.parse(stdout.trim().split('\n').at(-1).slice(7));
        assert.equal(result.code, code, stderr); resolve(result);
      } catch (error) { reject(error); }
    });
  })));
}

test('public original-unit amendment resolves an out-of-scope file finding and accepts after fresh review', async t => {
  const f = await fixture(t, { configInScope: false }); await f.implemented();
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 20);
  const before = await f.record();
  assert.deepEqual(before.findings[0].paths, ['config.mjs']);
  const args = await f.prepare(['config.mjs']);
  const result = f.run(args); assert.equal(result.code, 0, JSON.stringify(result));
  const after = await f.record();
  assert.equal(f.run(['unit', 'progress', f.unit]).revision, after.revision);
  for (const key of ['unit', 'state', 'acceptance', 'evidence', 'failures', 'policy', 'stages']) assert.deepEqual(after[key], before[key]);
  assert.ok(after.findings[0].resolvedAt); assert.equal(after.findings[0].resolutionRef, 'correction-1');
  assert.deepEqual(result.amendment.resolved, [{ index: 0, digest: effectArgsDigest(before.findings[0]) }]);
  assert.equal(f.run(args).amendment.duplicate, true);
  assert.deepEqual(await f.record(), after);
  assert.equal(f.run(await f.prepare(['config.mjs'], 'correction-1')).error, 'SCOPE_AMENDMENT_CONFLICT');
  assert.equal(f.run(await f.prepare(['other/**'], 'stale', { expectedRevision: before.revision })).error, 'SCOPE_AMENDMENT_STALE');
  await f.start('review-a', 'review'); assert.equal(f.open('review', 'review-a').code, 0);
  assert.equal((await f.submit('review', { findings: [], verdict: 'ship' }, 'review-a')).code, 0);
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 0);
  assert.deepEqual((await f.record()).evidence, before.evidence);
  const accepted = await f.record();
  assert.equal(f.run(await f.prepare(['other/**'], 'too-late')).error, 'INVALID_TRANSITION');
  assert.deepEqual(await f.record(), accepted);
});

test('partial scope and unrelated findings remain blocking, even with a matching ship', async t => {
  const f = await fixture(t, { configInScope: false }); await f.implemented();
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 20);
  assert.equal(f.run(await f.prepare(['agents/**'])).code, 0);
  assert.equal((await f.record()).findings[0].resolvedAt, null);
  assert.equal(f.open('review').code, 0);
  const finding = { id: 'review-1', kind: 'scope-guard', severity: 'must-fix', site: 'config.mjs',
    claim: 'Unapproved configuration', case: 'Configuration changes outside scope', fix: 'Obtain owner authorization' };
  assert.equal((await f.submit('review', { findings: [finding], verdict: 'fix' })).code, 0);
  assert.equal(f.run(await f.prepare(['config.mjs'], 'correction-2')).code, 0);
  assert.ok((await f.record()).findings.filter(item => item.paths).every(item => item.resolvedAt));
  assert.deepEqual((await f.record()).findings.find(item => item.id === 'review-1'), finding);
  assert.equal(f.open('implement').code, 0);
  assert.equal((await f.submit('implement', { changedPaths: ['agents/a.md', 'config.mjs'],
    coverage: [{ acceptanceRef: 'AC-1', evidenceHint: 'verified agent' }], assumptions: [], openDecisions: [] })).code, 0);
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 20);
  assert.equal(f.open('review').code, 0);
  assert.equal((await f.submit('review', { findings: [], verdict: 'ship' })).code, 0);
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 20);
});

test('unsafe, unapproved, stale and active-stage corrections leave the original record intact', async t => {
  const f = await fixture(t); await f.implemented();
  for (const paths of [['../outside'], ['/absolute'], ['C:outside'], ['agents/../other'], ['agents\\a'], ['agents/**', 'agents/**']]) {
    const before = await f.record();
    assert.equal(f.run(await f.prepare(paths)).error, 'SCOPE_AMENDMENT_INVALID');
    assert.deepEqual(await f.record(), before);
  }
  await symlink(f.root, path.join(f.cwd, 'escape'));
  assert.equal(f.run(await f.prepare(['escape/**'])).error, 'SCOPE_AMENDMENT_INVALID');
  const before = await f.record();
  assert.equal(f.run(await f.prepare(['agents/**'], 'unauthorized', {}, false)).error, 'EFFECT_APPROVAL_REQUIRED');
  assert.deepEqual(await f.record(), before);
  const missingVerifier = spawnSync(process.execPath, [cli, ...await f.prepare(['agents/**'], 'no-provider')], { cwd: f.cwd, encoding: 'utf8' });
  assert.equal(JSON.parse(missingVerifier.stdout.trim().split('\n').at(-1).slice(7)).error, 'EFFECT_APPROVAL_REQUIRED');
  assert.deepEqual(await f.record(), before);
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 20);
  assert.equal(f.open('review').code, 0);
  const active = await f.record();
  assert.equal(f.run(await f.prepare(['agents/**'])).error, 'STAGE_ALREADY_OPEN');
  assert.deepEqual(await f.record(), active);
});

test('an external review predating correction is stale and reopens with its old input and ref preserved', async t => {
  const f = await fixture(t); await f.implemented();
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 20);
  await f.start('review-a', 'review');
  const first = f.open('review', 'review-a'); assert.equal(first.code, 0);
  const input = await readFile(first.input);
  const ref = f.git('rev-parse', first.checkpoint);
  assert.equal(f.run(await f.prepare(['agents/**'])).code, 0);
  assert.equal((await f.submit('review', { findings: [], verdict: 'ship' }, 'review-a')).error, 'STAGE_STALE');
  const second = f.open('review', 'review-a'); assert.equal(second.code, 0, JSON.stringify(second));
  assert.equal(second.attempt, 2);
  assert.deepEqual(await readFile(first.input), input); assert.equal(f.git('rev-parse', first.checkpoint), ref);
  assert.equal((await f.record('review-a')).stages[0].attempts[0].result, 'superseded');
  assert.equal((await f.submit('review', { findings: [], verdict: 'ship' }, 'review-a')).code, 0);
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 0);
});

test('two public amendments against one revision serialize and only one is applied', async t => {
  const f = await fixture(t); await f.implemented();
  const first = await f.prepare(['agents/**'], 'correction-a');
  const approval = await f.read(f.approvalFile);
  const second = await f.prepare(['extra/**'], 'correction-b');
  await writeFile(f.approvalFile, JSON.stringify([approval, await f.read(f.approvalFile)]));
  const outcomes = await runConcurrent(f, [first, second]);
  assert.deepEqual(outcomes.map(item => item.code).sort(), [0, 1]);
  assert.equal(outcomes.find(item => item.code !== 0).error, 'SCOPE_AMENDMENT_STALE');
  assert.equal((await f.record()).scopeAmendments.length, 1);
});

test('Implementing correction and old verdict invalidation preserve original stage history', async t => {
  const f = await fixture(t); await f.start();
  const before = await f.record();
  assert.equal(f.run(await f.prepare(['agents/**'])).error, 'INVALID_TRANSITION');
  assert.deepEqual(await f.record(), before);
  assert.equal(f.open('scope').code, 0);
  assert.equal((await f.submit('scope', { acceptance: [{ id: 'AC-1', text: 'Agent changes are verified' }],
    scopePaths: ['agents', 'config.mjs'], openDecisions: [] })).code, 0);
  const stages = (await f.record()).stages;
  assert.equal(f.run(await f.prepare(['agents/**'])).code, 0);
  assert.deepEqual((await f.record()).stages, stages);

  const g = await fixture(t); await g.implemented();
  assert.equal(g.run(['unit', 'accept', g.unit]).code, 20);
  await g.start('review-old', 'review');
  assert.equal(g.open('review', 'review-old').code, 0);
  assert.equal((await g.submit('review', { findings: [], verdict: 'ship' }, 'review-old')).code, 0);
  const oldReview = await g.record();
  assert.equal(g.run(await g.prepare(['agents/**'])).code, 0);
  const corrected = await g.record();
  assert.equal(corrected.verdict, null); assert.equal(corrected.reviewedHead, null);
  assert.deepEqual(corrected.scopeAmendments[0].previousReview, {
    verdict: oldReview.verdict, reviewedHead: oldReview.reviewedHead,
    reviewDecision: oldReview.reviewDecision, accepted: oldReview.accepted,
  });
  assert.equal(g.run(['unit', 'accept', g.unit]).code, 20);
  assert.equal(g.open('review').attempt, 1);
  assert.equal((await g.submit('review', { findings: [], verdict: 'ship' })).code, 0);
  assert.equal(g.run(['unit', 'accept', g.unit]).code, 0);
});

test('public provenance supplement preserves scope and history, invalidates review and requires a fresh external review', async t => {
  const f = await fixture(t); await f.implemented();
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 20);
  assert.equal(f.run(await f.prepare(['agents/**'])).code, 0);
  await f.start('review-old', 'review');
  assert.equal(f.open('review', 'review-old').code, 0);
  assert.equal((await f.submit('review', { findings: [], verdict: 'ship' }, 'review-old')).code, 0);
  await f.start('review-pending', 'review');
  const first = f.open('review', 'review-pending'); assert.equal(first.code, 0);
  const input = await readFile(first.input);
  const ref = f.git('rev-parse', first.checkpoint);
  const before = await f.record();
  const args = await f.prepareSupplement();
  const result = f.run(args); assert.equal(result.code, 0, JSON.stringify(result));
  const after = await f.record();
  for (const key of Object.keys(before)) {
    if (!['revision', 'verdict', 'reviewedHead', 'accepted', 'reviewDecision'].includes(key)) assert.deepEqual(after[key], before[key], key);
  }
  assert.equal(JSON.stringify(after.scopeAmendments), JSON.stringify(before.scopeAmendments));
  assert.equal(after.verdict, null); assert.equal(after.reviewedHead, null); assert.equal(after.accepted, null);
  assert.deepEqual(after.reviewDecision, { ...before.reviewDecision, submissionId: null });
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.scopeAmendmentSupplements, [result.supplement]);
  assert.equal(result.supplement.amendmentDigest, effectArgsDigest(before.scopeAmendments[0]));
  assert.equal(result.supplement.userInputRef, 'original-authorization-1');
  assert.ok(result.supplement.supplementedAt);
  assert.deepEqual(result.supplement.previousReview, { verdict: before.verdict, reviewedHead: before.reviewedHead,
    reviewDecision: before.reviewDecision, accepted: before.accepted });
  await writeFile(f.approvalFile, '{}');
  assert.equal(f.run(args).supplement.duplicate, true);
  assert.deepEqual(await f.record(), after);
  assert.equal((await f.submit('review', { findings: [], verdict: 'ship' }, 'review-pending')).error, 'STAGE_STALE');
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 20);
  const second = f.open('review', 'review-pending'); assert.equal(second.code, 0, JSON.stringify(second));
  assert.equal(second.attempt, 2);
  assert.deepEqual(await readFile(first.input), input); assert.equal(f.git('rev-parse', first.checkpoint), ref);
  const oldAttempt = (await f.record('review-pending')).stages[0].attempts[0];
  assert.equal(oldAttempt.result, 'superseded'); assert.equal(oldAttempt.scopeAmendmentSupplement, 'supplement-1');
  assert.equal((await f.submit('review', { findings: [], verdict: 'ship' }, 'review-pending')).code, 0);
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 0);
  const accepted = await f.record();
  assert.equal(f.run(await f.prepareSupplement('too-late')).error, 'INVALID_TRANSITION');
  assert.deepEqual(await f.record(), accepted);
});

test('public supplement rejects unsafe payloads, exact authorization mismatches and target drift without mutation', async t => {
  const f = await fixture(t, { configInScope: false }); await f.implemented();
  assert.equal(f.run(['unit', 'accept', f.unit]).code, 20);
  assert.equal(f.run(await f.prepare(['agents/**'])).code, 0);
  const before = await f.record();
  assert.equal(before.findings[0].resolvedAt, null);
  for (const extra of [{ addPaths: ['extra/**'] }, { id: '../bad' }, { expectedRevision: 0 }, { expectedRevision: 1.5 },
    { amendmentDigest: null }, { amendmentDigest: 'sha256:bad' }, { amendmentId: '' }, { reason: ' ' }]) {
    assert.equal(f.run(await f.prepareSupplement('invalid', extra)).error, 'SCOPE_SUPPLEMENT_INVALID');
    assert.deepEqual(await f.record(), before);
  }
  for (const extra of [{ amendmentId: 'unknown' }, { amendmentDigest: 'sha256:'+'0'.repeat(64) },
    { amendmentDigest: effectArgsDigest({ ...before.scopeAmendments[0], userInputRef: 'relay' }) }]) {
    assert.equal(f.run(await f.prepareSupplement('wrong-target', extra)).error, 'SCOPE_SUPPLEMENT_TARGET_MISMATCH');
    assert.deepEqual(await f.record(), before);
  }
  assert.equal(f.run(await f.prepareSupplement('unapproved', {}, false)).error, 'EFFECT_APPROVAL_REQUIRED');
  const args = await f.prepareSupplement('no-provider');
  const missing = spawnSync(process.execPath, [cli, ...args], { cwd: f.cwd, encoding: 'utf8' });
  assert.equal(JSON.parse(missing.stdout.trim().split('\n').at(-1).slice(7)).error, 'EFFECT_APPROVAL_REQUIRED');
  for (const changed of [{ unit: 'another-unit' }, { userInputRef: 'relay' }, { effect: 'scope.amend' },
    { argsDigest: before.scopeAmendments[0].requestDigest }, { reason: 'another reason' }]) {
    const exactArgs = await f.prepareSupplement('wrong-approval');
    await writeFile(f.approvalFile, JSON.stringify({ ...await f.read(f.approvalFile), ...changed }));
    assert.equal(f.run(exactArgs).error, 'EFFECT_APPROVAL_REQUIRED');
    assert.deepEqual(await f.record(), before);
  }
  assert.equal(f.run(await f.prepareSupplement()).code, 0);
  const after = await f.record();
  assert.deepEqual(after.findings, before.findings);
  assert.equal(f.run(await f.prepareSupplement()).error, 'SCOPE_SUPPLEMENT_CONFLICT');
  assert.equal(f.run(await f.prepareSupplement('supplement-1', { expectedRevision: before.revision }, true, 'different-reference')).error, 'SCOPE_SUPPLEMENT_CONFLICT');
  assert.equal(f.run(await f.prepareSupplement('stale', { expectedRevision: before.revision })).error, 'SCOPE_SUPPLEMENT_STALE');
  assert.deepEqual(await f.record(), after);
  assert.equal(f.open('review').code, 0);
  const active = await f.record();
  assert.equal(f.run(await f.prepareSupplement('active-stage')).error, 'STAGE_ALREADY_OPEN');
  assert.deepEqual(await f.record(), active);
});

test('two public supplements against one revision serialize and an identical replay is unchanged', async t => {
  const f = await fixture(t); await f.implemented();
  assert.equal(f.run(await f.prepare(['agents/**'])).code, 0);
  const first = await f.prepareSupplement('supplement-a');
  const approval = await f.read(f.approvalFile);
  const second = await f.prepareSupplement('supplement-b');
  await writeFile(f.approvalFile, JSON.stringify([approval, await f.read(f.approvalFile)]));
  const before = await f.record();
  const outcomes = await runConcurrent(f, [first, second]);
  assert.deepEqual(outcomes.map(item => item.code).sort(), [0, 1]);
  assert.equal(outcomes.find(item => item.code !== 0).error, 'SCOPE_SUPPLEMENT_STALE');
  const after = await f.record();
  assert.equal(after.scopeAmendmentSupplements.length, 1);
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.scopeAmendments, before.scopeAmendments);
  const winner = outcomes[0].code === 0 ? first : second;
  assert.ok((await runConcurrent(f, [winner, winner])).every(item => item.supplement.duplicate === true));
  assert.deepEqual(await f.record(), after);
});

test('provenance supplementation also preserves an ongoing Implementing unit without adding paths', async t => {
  const f = await fixture(t); await f.start();
  assert.equal(f.open('scope').code, 0);
  assert.equal((await f.submit('scope', { acceptance: [{ id: 'AC-1', text: 'Verify the agent' }],
    scopePaths: ['agents'], openDecisions: [] })).code, 0);
  assert.equal(f.run(await f.prepare(['agents/**'])).code, 0);
  const before = await f.record(); assert.equal(before.state, 'Implementing');
  assert.equal(f.run(await f.prepareSupplement()).code, 0);
  const after = await f.record();
  assert.equal(after.state, before.state); assert.deepEqual(after.scopePaths, before.scopePaths);
  assert.deepEqual(after.stages, before.stages); assert.deepEqual(after.scopeAmendments, before.scopeAmendments);
});
