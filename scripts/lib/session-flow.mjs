import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { authorizeDelivery, validateAcceptedContent } from './delivery.mjs';
import { executeEffect, createLedgerStore } from './ledger.mjs';
import { formatUnitResult, prepareSuccessor, validateHandoffPacket, writeUnitResult } from './report.mjs';
import { resolvePolicy, prepareEffect } from './policy.mjs';
import { effectArgsDigest } from './approvals.mjs';
import { taskPackets, validateTaskReceipt } from './session-task.mjs';
import { commitTerminalClose, createProjectionQueue, projectTerminalUnit } from './tracker.mjs';
import { executeDelivery } from './delivery-flow.mjs';
import { readOnlyProfile, readyToClose, verifyProfileCompletion } from './profile-completion.mjs';

let temporarySequence = 0;

export function terminalSnapshot(record) {
  return { unit: record.unit, accepted: record.accepted, acceptance: record.acceptance ?? [],
    evidence: record.evidence ?? [], reviewDecision: record.reviewDecision ?? null,
    delivery: record.deliveryResult ?? null, managedGoal: record.managedGoal ?? null,
    ...(readOnlyProfile(record) ? { profileCompletion: record.profileCompletion ?? null, observations: record.observations ?? null,
      targetUnit: record.targetUnit ?? null } : {}),
    resultFields: record.managedResultFields ?? record.handoffAttempt?.resultFields ?? null };
}

function verifyHandoffSeal(record) {
  const seal = record?.handoffAttempt?.seal;
  return Boolean(seal && seal.digest === effectArgsDigest(seal.snapshot)
    && seal.digest === effectArgsDigest(terminalSnapshot(record)));
}

function lineValue(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required`);
  return value.trim();
}

async function writeHandoff(stateRoot, slug, content) {
  const directory = path.join(path.resolve(stateRoot), 'handoff');
  const file = path.join(directory, `${slug}.md`);
  await mkdir(directory, { recursive: true });
  temporarySequence += 1;
  const temporary = `${file}.tmp-${process.pid}-${temporarySequence}`;
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(`${content.replace(/\r\n/g, '\n').replace(/\n*$/, '\n')}`);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, file);
    const dir = await open(directory, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  } catch (error) {
    if (handle) await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  const digest = `sha256:${createHash('sha256').update(await readFile(file)).digest('hex')}`;
  return { path: file, digest };
}

export async function finishSessionUnit({
  stateRoot, store, unit, resultFields, handoffContent, successor = null, goalComplete = false,
  parentSessionId, parentRuntime, requestedDelivery, delivery, trackerAdapter, sessionAdapter, adapters,
}) {
  let record = await store.read(unit);
  requestedDelivery ??= readOnlyProfile(record) ? 'none' : record?.policyOverrides?.delivery ?? record?.policy?.delivery ?? 'none';
  const binding = effectArgsDigest({ resultFields, handoffContent: handoffContent ?? null, successor,
    goalComplete, parentSessionId: parentSessionId ?? null, parentRuntime: parentRuntime ?? null, requestedDelivery, delivery: delivery ?? null });
  if (record?.state === 'Closed' && record.handoffAttempt?.binding === binding && record.pendingCompletion) {
    return publishVerifiedUnitResult({ stateRoot, store, unit, resultFields, outcome: record.handoffAttempt.outcome,
      adapters, trackerAdapter, ...record.pendingCompletion });
  }
  if (!record || !['Accepted', 'Delivering', 'Delivered'].includes(record.state) && !readyToClose(record)) throw Object.assign(new Error('session finish requires verified completion for the unit profile'), { code: 'INVALID_TRANSITION' });
  if (!adapters || typeof adapters.now !== 'function') throw new TypeError('session flow adapters are required');
  if (!['execute', 'verify'].every(name => typeof sessionAdapter?.[name] === 'function')) {
    if (successor?.approved) throw Object.assign(new Error('session start adapter is unavailable'), { code: 'ADAPTER_MISSING' });
  }
  const entries = await createLedgerStore(stateRoot).withLock(unit, ledger => ledger.read());
  const complete = new Set(entries.filter(row => row.event === 'result').map(row => row.seq));
  const unresolved = entries.filter(row => row.event === 'intent' && !complete.has(row.seq));
  const existingStart = entries.findLast(row => row.event === 'intent' && row.effect === 'session.start' && row.args?.unit !== unit);
  const pendingSessionStart = successor?.approved && unresolved.length === 1
    && unresolved[0].effect === 'session.start'
    && unresolved[0].args?.unit === successor.unit
    && unresolved[0].args?.role === (successor.role ?? 'implementation')
    && unresolved[0].args?.attempt === (successor.attempt ?? 1)
    && unresolved[0].args?.cwd === successor.cwd;
  const pendingDelivery = record.state === 'Delivering' && unresolved.every(row => ['git.commit', 'git.push', 'git.integrate', 'pr.create', 'pr.merge'].includes(row.effect));
  if (unresolved.length && !pendingSessionStart && !pendingDelivery) {
    throw Object.assign(new Error('unresolved effect intent prevents session handoff'), { code: 'EFFECT_UNCERTAIN' });
  }
  if (record.handoffAttempt && record.handoffAttempt.binding !== binding) {
    throw Object.assign(new Error('existing session finish requires its original handoff, result and delivery request'), { code: 'EFFECT_UNCERTAIN' });
  }
  let handoff = record.next?.handoff ?? null;
  if (existingStart) {
    if (!record.handoffAttempt || !successor?.approved || existingStart.args.unit !== successor.unit
      || existingStart.args.cwd !== successor.cwd || handoff?.path !== existingStart.args.handoffPath
      || handoff?.digest !== existingStart.args.handoffDigest) {
      throw Object.assign(new Error('existing session start requires its original handoff and result'), { code: 'EFFECT_UNCERTAIN' });
    }
    await taskPackets(existingStart.args);
  }
  const { policy } = resolvePolicy({ unit: record.policyOverrides ?? {}, project: record.policy ?? {} }, { nonInteractive: true });
  const authorized = authorizeDelivery(policy, requestedDelivery);
  if (!readOnlyProfile(record) && requestedDelivery !== policy.delivery) throw Object.assign(new Error('delivery level differs from the current policy; record a policy change first'), { code: 'POLICY_CHANGE_REQUIRED' });
  const verifyCurrentTarget = async current => {
    if (readOnlyProfile(current)) {
      if (requestedDelivery !== 'none' || delivery !== undefined) throw Object.assign(new Error('read-only profiles do not deliver changes'), { code: 'DELIVERY_DENIED' });
      await verifyProfileCompletion({ stateRoot, record: current, adapters });
      return true;
    }
    return validateAcceptedContent(current.accepted, await adapters.git.inspectUnit({ unit, record: current })).valid;
  };
  if (record.managedGoal) {
    if (successor || goalComplete) throw Object.assign(new Error('managed goal continuation and completion belong to its supervisor'), { code: 'GOAL_SUPERVISOR_REQUIRED' });
    formatUnitResult({ ...resultFields, outcome: { kind: 'complete', goal: resultFields.objective } });
    const delivered = readOnlyProfile(record) ? { code: await verifyCurrentTarget(record) ? 0 : 1 }
      : await executeDelivery({ stateRoot, store, unit, requestedDelivery, delivery, adapters });
    if (delivered.code !== 0) return delivered;
    await store.update(unit, current => ({ ...current, managedResultFields: resultFields }));
    return { code: 0, state: (await store.read(unit)).state, summary: 'Unit result verified; goal supervisor owns continuation' };
  }
  if (!successor?.approved && !goalComplete) throw Object.assign(new Error('session finish requires an approved successor or confirmed goal completion'), { code: 'USER_DECISION_REQUIRED' });
  formatUnitResult({ ...resultFields, outcome: { kind: 'complete' } });
  if (parentRuntime !== undefined) {
    if (!parentRuntime || typeof parentRuntime.sessionId !== 'string' || !parentRuntime.sessionId
      || typeof parentRuntime.cwd !== 'string' || !path.isAbsolute(parentRuntime.cwd)
      || (parentRuntime.incarnationId !== undefined && (typeof parentRuntime.incarnationId !== 'string' || !parentRuntime.incarnationId))
      || (parentSessionId !== undefined && parentSessionId !== parentRuntime.sessionId)) {
      throw Object.assign(new Error('parentRuntime requires an exact session identity and absolute cwd'), { code: 'SESSION_OWNER_MISMATCH' });
    }
    parentSessionId = parentRuntime.sessionId;
  }
  if ((record.openDecisions ?? []).length) throw Object.assign(new Error('unresolved decisions prevent session finish'), { code: 'USER_DECISION_REQUIRED' });
  let observedOwner = null;
  const observeParent = async () => {
    const parentCwd = parentRuntime?.cwd ?? successor?.cwd;
    const owner = await sessionAdapter.observe({ cwd: parentCwd, targetCwd: successor?.cwd ?? parentCwd });
    if (owner?.sessionId !== parentSessionId || owner?.cwd !== parentCwd
      || (parentRuntime?.incarnationId !== undefined && owner?.incarnationId !== parentRuntime.incarnationId)
      || (owner?.targetCwd !== undefined && owner.targetCwd !== (successor?.cwd ?? parentCwd))) {
      throw Object.assign(new Error('current session owner does not match the requested cwd and parent'), { code: 'SESSION_OWNER_MISMATCH' });
    }
    observedOwner = owner;
    return owner;
  };
  if (!successor?.approved && parentRuntime && typeof sessionAdapter?.observe === 'function') await observeParent();
  if (successor?.approved) {
    validateHandoffPacket(handoffContent);
    lineValue(successor.unit, 'successor unit');
    lineValue(successor.cwd, 'successor cwd');
    if (!path.isAbsolute(successor.cwd)) throw Object.assign(new Error('successor cwd must be absolute'), { code: 'SESSION_OWNER_MISMATCH' });
    if (successor.sessionId && successor.sessionId === parentSessionId) throw new Error('successor must run in a new session');
    if (typeof sessionAdapter?.observe !== 'function') throw Object.assign(new Error('current session owner cannot be verified'), { code: 'ADAPTER_MISSING' });
    await observeParent();
  }
  if (!readOnlyProfile(record) && typeof adapters.git?.inspectUnit !== 'function') throw Object.assign(new Error('delivery requires Git inspection'), { code: 'ADAPTER_MISSING' });
  const delivered = existingStart && verifyHandoffSeal(record) ? { code: 0 }
    : readOnlyProfile(record) ? { code: await verifyCurrentTarget(record) ? 0 : 1 }
      : await executeDelivery({ stateRoot, store, unit, requestedDelivery, delivery, adapters });
  if (delivered.code !== 0) return delivered;
  record = await store.read(unit);
  handoff ??= successor?.approved ? await writeHandoff(stateRoot, unit, handoffContent) : null;
  const outcome = successor?.approved
    ? { kind: 'next', path: handoff.path, unit: lineValue(successor.unit, 'successor unit') }
    : { kind: 'complete', goal: resultFields.objective };
  if (!record.handoffAttempt) await store.update(unit, current => ({
    ...current, handoffAttempt: { binding, resultFields, outcome },
    next: handoff ? { unit: successor.unit, handoff } : null,
  }));
  if (!(await store.read(unit)).handoffAttempt.seal) await store.update(unit, async current => {
    if (!await verifyCurrentTarget(current)) {
      throw Object.assign(new Error('accepted target changed before the handoff seal'), { code: 'ACCEPTANCE_SEAL_CHANGED' });
    }
    const snapshot = terminalSnapshot(current);
    return { ...current, handoffAttempt: { ...current.handoffAttempt, seal: { snapshot, digest: effectArgsDigest(snapshot) } } };
  });
  if (!verifyHandoffSeal(await store.read(unit))) throw Object.assign(new Error('handoff acceptance seal changed'), { code: 'ACCEPTANCE_SEAL_CHANGED' });
  if (!successor?.approved) return publishVerifiedUnitResult({ stateRoot, store, unit, resultFields, outcome, adapters, trackerAdapter, owner: observedOwner });
  const current = await store.read(unit);
  const preparation = prepareSuccessor({
    record: { ...current, tracker: current.tracker ? { ...current.tracker, projected: true } : null },
    handoff: handoffContent,
    successor: { ...successor, handoffPath: handoff.path, handoffDigest: handoff.digest }, parentSessionId,
  });

  const validateWorker = (result, input) => {
    if (typeof result?.sessionId !== 'string' || !result.sessionId || result.sessionId === parentSessionId
      || (result.cwd !== undefined && result.cwd !== successor.cwd)) {
      throw Object.assign(new Error('successor runtime identity or cwd is unverified'), { code: 'SESSION_OBSERVATION_INVALID' });
    }
    return validateTaskReceipt(result, input);
  };
  const startArgs = { unit: preparation.unit, role: successor.role ?? 'implementation', attempt: successor.attempt ?? 1, cwd: successor.cwd, handoffPath: handoff.path, handoffDigest: handoff.digest, ...(successor.goalPath ? { goalPath: successor.goalPath, goalDigest: successor.goalDigest } : {}) };
  const started = await executeEffect({
    unit,
    effect: 'session.start',
    args: startArgs,
    policy,
    context: { explicitUserInstruction: true, productOwned: true },
    approvalRef: successor.approvalRef ?? null,
    store: createLedgerStore(stateRoot),
    adapter: {
      now: () => adapters.now(),
      async execute(input) {
        await observeParent();
        const target = await store.read(unit);
        if (!verifyHandoffSeal(target) || !await verifyCurrentTarget(target)) {
          throw Object.assign(new Error('accepted target changed before successor launch'), { code: 'ACCEPTANCE_SEAL_CHANGED' });
        }
        return validateWorker(await sessionAdapter.execute(input), input);
      },
      async verify(input) {
        const verified = await sessionAdapter.verify(input);
        if (verified?.status === 'completed') {
          try { validateWorker(verified.result, input); } catch { return { status: 'unknown' }; }
        }
        return verified;
      },
    },
  });
  const sessionId = started.result?.sessionId;
  if (!['completed', 'duplicate', 'reconciled'].includes(started.status) || typeof sessionId !== 'string' || !sessionId || sessionId === parentSessionId
    || (started.result?.cwd !== undefined && started.result.cwd !== successor.cwd)) {
    return { code: 3, state: record.state, handoff, delivery: authorized, successor: preparation, session: started, summary: 'Successor native receipt is unresolved; unit has not ended' };
  }
  return publishVerifiedUnitResult({ stateRoot, store, unit, resultFields, outcome, adapters, trackerAdapter,
    sessionStart: started, sessionInput: { effect: 'session.start', args: startArgs, key: prepareEffect('session.start', startArgs).key },
    handoff, delivery: authorized, successor: preparation, owner: observedOwner });
}

// Only callers holding a verified native receipt can publish a transfer outcome.
export async function publishVerifiedUnitResult({ stateRoot, store, unit, resultFields, outcome, adapters, trackerAdapter,
  sessionStart, sessionInput, handoff = null, delivery = 'none', successor = null, owner = null, verifyManagedClosure }) {
  if (verifyManagedClosure) {
    if (!(await verifyManagedClosure(await store.read(unit)))) throw Object.assign(new Error('managed completion proof is invalid'), { code: 'GOAL_RECEIPT_UNVERIFIED' });
  } else if (outcome.kind === 'next') {
    if (!['completed', 'duplicate', 'reconciled'].includes(sessionStart?.status)) throw Object.assign(new Error('successor start is pending'), { code: 'SUCCESSOR_PENDING' });
    validateTaskReceipt(sessionStart.result, sessionInput);
    await taskPackets(sessionInput.args);
  }
  const existing = await store.read(unit);
  const verifyTerminalSeal = verifyManagedClosure ?? (existing?.handoffAttempt?.seal ? verifyHandoffSeal : undefined);
  if (verifyTerminalSeal && !(await verifyTerminalSeal(existing))) throw Object.assign(new Error('sealed completion target changed'), { code: 'ACCEPTANCE_SEAL_CHANGED' });
  const resultContent = formatUnitResult({ ...resultFields, outcome });
  if (existing?.state === 'Closed') {
    if (existing.pendingCompletion?.resultContent !== resultContent) throw Object.assign(new Error('completed result is immutable'), { code: 'EFFECT_UNCERTAIN' });
    return publishResult();
  }
  const projected = await projectTerminalUnit({ store, unit, adapter: trackerAdapter,
    queue: createProjectionQueue(stateRoot, adapters), now: () => adapters.now(), git: adapters.git, verifyTerminalSeal });
  if (!projected.projected) return { code: 3, state: existing.state, handoff, delivery, successor,
    summary: 'Final tracker projection is queued; unit has not ended' };
  await store.update(unit, current => ({ ...current, pendingCompletion: { resultContent, sessionStart, sessionInput, owner } }));
  const closed = await commitTerminalClose({ store, unit, git: adapters.git, sessionStart, sessionInput, verifyManagedClosure, verifyTerminalSeal });
  if (closed.state !== 'Closed') return { code: 1, state: closed.state, summary: 'Acceptance changed before completion' };
  return publishResult();
  async function publishResult() {
  const resultPath = await writeUnitResult(stateRoot, unit, resultContent);
  const resultDigest = `sha256:${createHash('sha256').update(await readFile(resultPath)).digest('hex')}`;
  const updated = await store.update(unit, current => ({ ...current, result: resultContent, resultRef: { path: resultPath, digest: resultDigest },
    ...(owner?.closable === true ? { sessionFinalization: current.sessionFinalization ?? { owner, recipient: sessionStart?.result ?? null,
      mode: outcome.kind === 'next' ? 'handoff' : 'complete', sessionStart, sessionInput, resultPath, resultDigest,
      ...(handoff ? {handoffPath:handoff.path,handoffDigest:handoff.digest} : {}) } } : {}) }));
  const finalizePending = owner?.closable === true && !updated.sessionFinalization?.closeReceipt;
  return { code: finalizePending ? 3 : 0, state: 'Closed', resultPath, resultDigest, handoff, delivery, successor,
    ...(finalizePending ? { finalizePending: true } : {}),
    ...(sessionStart ? { sessionId: sessionStart.result.sessionId } : {}),
    summary: finalizePending ? 'Verified result recorded; prior worker closure is pending' : outcome.kind === 'next' ? 'Successor received the handoff and started; unit ended' : 'Unit completed' };
  }
}
