import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { acquireGoalLock } from './goal-lock-adapter.mjs';
import { effectArgsDigest, verifyApprovalInput } from './approvals.mjs';

export const goalError = (code, message) => Object.assign(new Error(message), { code });
export const goalDigest = value => typeof value === 'string' || Buffer.isBuffer(value)
  ? `sha256:${createHash('sha256').update(value).digest('hex')}` : effectArgsDigest(value);
export const goalId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !['.', '..'].includes(value);
const nonempty = value => typeof value === 'string' && value.trim() && !value.includes('\0');
let sequence = 0;

function validCriterionSource(mapping) {
  if (Object.hasOwn(mapping, 'acceptanceRef')) return !Object.hasOwn(mapping, 'evidenceRef') && goalId(mapping.acceptanceRef);
  const ref = mapping.evidenceRef;
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return false;
  if (ref.kind === 'observation') return goalId(ref.id) && Object.keys(ref).every(key => ['kind', 'id'].includes(key));
  if (ref.kind === 'review') return goalId(ref.targetUnit) && Object.keys(ref).every(key => ['kind', 'targetUnit'].includes(key));
  return false;
}

export function validateGoalRecord(record) {
  if (record?.schema !== 'harness.managed-goal/1' || !goalId(record.id) || !nonempty(record.objective)
    || !Number.isSafeInteger(record.revision) || record.revision < 1
    || !['Active', 'Blocked', 'Stopped', 'Completed'].includes(record.state)) throw goalError('GOAL_INVALID', 'invalid managed goal');
  if (!Array.isArray(record.criteria) || !record.criteria.length || record.criteria.some(c => !goalId(c.id) || !nonempty(c.text))
    || new Set(record.criteria.map(c => c.id)).size !== record.criteria.length) throw goalError('GOAL_INVALID', 'goal criteria require distinct IDs and descriptions');
  if (!Array.isArray(record.work) || !record.work.length || record.work.some(w => !goalId(w.unit) || !path.isAbsolute(w.cwd ?? '')
    || !['pending', 'running', 'ready', 'finished', 'blocked', 'stopped'].includes(w.state)) || new Set(record.work.map(w => w.unit)).size !== record.work.length) throw goalError('GOAL_INVALID', 'goal work requires distinct units and absolute working directories');
  for (const work of record.work) {
    if (work.dependsOn !== undefined && (!Array.isArray(work.dependsOn) || work.dependsOn.some(unit => unit === work.unit || !record.work.some(w => w.unit === unit)))) throw goalError('GOAL_INVALID', 'work dependencies must refer to other approved units');
    if (work.criteria !== undefined && (!Array.isArray(work.criteria) || work.criteria.some(c => !c || !record.criteria.some(g => g.id === c.goalCriterion) || !validCriterionSource(c)))) throw goalError('GOAL_INVALID', 'work criterion mappings require an approved goal criterion and exactly one acceptance, observation, or review source');
    if (new Set(work.dependsOn ?? []).size !== (work.dependsOn ?? []).length
      || new Set((work.criteria ?? []).map(c => goalDigest({ goalCriterion: c.goalCriterion, acceptanceRef: c.acceptanceRef, evidenceRef: c.evidenceRef }))).size !== (work.criteria ?? []).length) throw goalError('GOAL_INVALID', 'work dependencies and criterion mappings cannot contain duplicates');
  }
  const retries = record.policy?.retry?.maxPerSignature;
  if (retries !== undefined && (!Number.isSafeInteger(retries) || retries < 1 || retries > 5)) throw goalError('GOAL_INVALID', 'retry limit must be between one and five');
  const visiting = new Set(), visited = new Set();
  const visit = unit => {
    if (visiting.has(unit)) throw goalError('GOAL_INVALID', 'work dependencies contain a cycle');
    if (visited.has(unit)) return;
    visiting.add(unit);
    for (const dependency of record.work.find(w => w.unit === unit).dependsOn ?? []) visit(dependency);
    visiting.delete(unit); visited.add(unit);
  };
  for (const work of record.work) visit(work.unit);
  if (!nonempty(record.approval?.userInputRef)) throw goalError('GOAL_INVALID', 'goal requires user approval provenance');
  if (!Array.isArray(record.events) || !Array.isArray(record.history)) throw goalError('GOAL_INVALID', 'goal audit history is missing');
  if (record.state === 'Completed' && (record.work.some(w => w.state !== 'finished') || !record.completion)) throw goalError('GOAL_INVALID', 'unfinished work cannot complete a goal');
  if (['Blocked', 'Stopped'].includes(record.state) && (!nonempty(record.blocker?.reason) || !nonempty(record.blocker?.resumeCondition))) throw goalError('GOAL_INVALID', 'a blocker requires a reason and resume condition');
  return record;
}

export async function readGoalReference(ref) {
  if (!ref || !path.isAbsolute(ref.path ?? '') || !/^sha256:[a-f0-9]{64}$/.test(ref.digest ?? '')) throw goalError('GOAL_REFERENCE_INVALID', 'an immutable absolute file reference is required');
  const content = await readFile(ref.path);
  if (goalDigest(content) !== ref.digest) throw goalError('GOAL_REFERENCE_CHANGED', `goal input changed: ${ref.path}`);
  return content;
}

export function createGoalStore(stateRoot, { acquireLock = acquireGoalLock } = {}) {
  const root = path.resolve(stateRoot, 'managed-goals');
  function files(id) {
    if (!goalId(id)) throw goalError('GOAL_INVALID', 'invalid goal ID');
    const dir = path.join(root, id);
    return { dir, record: path.join(dir, 'goal.json'), lock: path.join(dir, '.lock'), supervisor: path.join(dir, '.supervisor-lock') };
  }
  async function read(id) {
    try {
      const record = validateGoalRecord(JSON.parse(await readFile(files(id).record, 'utf8')));
      if (record.id !== id) throw goalError('GOAL_INVALID', 'goal identity differs from its storage path');
      return record;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function update(id, mutate, expectedRevision) {
    const p = files(id);
    await mkdir(p.dir, { recursive: true });
    const lock = await acquireLock(p.lock);
    let temporary;
    try {
      const current = await read(id);
      if (expectedRevision !== undefined && current?.revision !== expectedRevision) throw goalError('GOAL_REVISION_CONFLICT', 'goal revision changed');
      const next = await mutate(current);
      if (next === current) return current;
      validateGoalRecord(next);
      if (next.id !== id || next.revision !== (current?.revision ?? 0) + 1) throw goalError('GOAL_REVISION_CONFLICT', 'goal update must advance exactly one revision');
      temporary = `${p.record}.tmp-${process.pid}-${++sequence}`;
      const out = await open(temporary, 'wx', 0o600);
      try { await out.writeFile(`${JSON.stringify(next, null, 2)}\n`); await out.sync(); } finally { await out.close(); }
      lock.assertHeld();
      await rename(temporary, p.record); temporary = null;
      const dir = await open(p.dir, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
      return next;
    } finally {
      if (temporary) await rm(temporary, { force: true });
      await lock.close();
    }
  }
  async function create(input) {
    const definition = { id: input.id, objective: input.objective, criteria: input.criteria, work: input.work,
      approval: input.approval, policy: input.policy };
    for (const work of input.work ?? []) {
      await readGoalReference(work.packet);
      await readGoalReference(work.request);
    }
    const definitionDigest = goalDigest(definition);
    return update(input.id, current => {
      if (current) {
        if (current.definitionDigest !== definitionDigest) throw goalError('GOAL_CONFLICT', 'goal already exists with a different approved definition');
        return current;
      }
      return { ...definition, schema: 'harness.managed-goal/1', revision: 1, state: 'Active', definitionDigest,
        work: input.work.map(w => ({ ...w, state: 'pending', attempts: 0 })), launch: null, custody: null,
        completion: null, blocker: null, events: [], publications: [], history: [{ action: 'create', approval: input.approval }] };
    });
  }
  async function claim(id) {
    const p = files(id);
    await mkdir(p.dir, { recursive: true });
    return acquireLock(p.supervisor);
  }
  return Object.freeze({ create, read, update, claim });
}

export async function authorizeGoalChange(provider, goalId, operation, request) {
  if (!request.approval?.userInputRef || !request.approval?.reason) throw goalError('GOAL_APPROVAL_REQUIRED', 'goal changes require user-input provenance and a reason');
  await verifyApprovalInput(provider, { goalId, operation, userInputRef: request.approval.userInputRef,
    reason: request.approval.reason, argsDigest: goalDigest(request) });
}

export async function createApprovedGoal({ store, request, provider }) {
  await authorizeGoalChange(provider, request.id, 'goal.create', request);
  return store.create(request);
}

export async function addGoalWork({ store, goalId, request, provider }) {
  await authorizeGoalChange(provider, goalId, 'goal.add-work', request);
  if (!Array.isArray(request.work) || !request.work.length) throw goalError('GOAL_INVALID', 'additional approved work is required');
  for (const work of request.work) { await readGoalReference(work.request); await readGoalReference(work.packet); }
  return store.update(goalId, current => {
    if (!current || current.state === 'Completed') throw goalError('GOAL_INVALID', 'new work requires an unfinished goal');
    const mutationDigest = goalDigest(request);
    if (current.history.some(h => h.action === 'add-work' && h.digest === mutationDigest)) return current;
    if (request.expectedRevision !== undefined && request.expectedRevision !== current.revision) throw goalError('GOAL_REVISION_CONFLICT', 'goal revision changed');
    return { ...current, revision: current.revision + 1,
      work: [...current.work, ...request.work.map(w => ({ ...w, state: 'pending', attempts: 0 }))],
      history: [...current.history, { action: 'add-work', previousRevision: current.revision, digest: mutationDigest, approval: request.approval }] };
  });
}
