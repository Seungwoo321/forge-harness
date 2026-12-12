import { authorizeGoalChange, goalDigest, goalError, readGoalReference } from './goal-store.mjs';
import { validateUnitResult } from './report.mjs';

export const supervisorCapabilities = Object.freeze([
  'native-goal', 'exact-receipt', 'fresh-context', 'observe-turn-end', 'idempotent-launch', 'owned-terminal-output',
]);

function admit(adapter) {
  if (adapter?.contractVersion !== 'harness.goal-supervisor-adapter/1'
    || !supervisorCapabilities.every(c => adapter.capabilities?.includes(c))
    || !['start', 'observe', 'inspectUnit', 'verifyCompletion', 'finalizeUnit', 'suspend', 'wait'].every(k => typeof adapter[k] === 'function')) {
    throw goalError('GOAL_CAPABILITY_MISSING', adapter?.unavailableReason ?? 'managed continuation requires native goals, exact receipts, turn observation, idempotent launch and supervisor-owned terminal output');
  }
}

function validReceipt(observed, intent) {
  const r = observed?.receipt;
  if (!r || r.intentId !== intent.id || r.goalId !== intent.goalId || r.unit !== intent.unit || r.cwd !== intent.cwd
    || r.objectiveDigest !== intent.objectiveDigest || r.packetDigest !== intent.packet.digest || r.requestDigest !== intent.request.digest
    || !['active', 'complete'].includes(r.nativeStatus) || r.packetRead !== true || r.workStarted !== true
    || !['sessionId', 'incarnationId', 'nativeGoalId', 'nativeRequestId'].every(k => typeof r[k] === 'string' && r[k])
    || r.sessionId === intent.previous?.sessionId) throw goalError('GOAL_RECEIPT_UNVERIFIED', 'successor native goal, packet receipt or actual work start is unverified');
  return r;
}

function event(record, type, data) {
  return { id: `${record.id}:${record.revision + 1}:${type}`, type, ...data };
}

async function change(store, goal, mutate) {
  return store.update(goal.id, current => ({ ...mutate(current), revision: current.revision + 1 }), goal.revision);
}

async function stop(store, goal, reason, resumeCondition, state = 'Stopped') {
  return change(store, goal, current => ({ ...current, state, blocker: { reason, resumeCondition },
    suspension: current.suspension ?? (current.custody && goalDigest(current.quiesced?.receipt ?? null) !== goalDigest(current.custody)
      ? { id: `${current.id}:stop:${current.revision}`, receipt: current.custody, reason } : null),
    history: [...current.history, { action: 'stop', state, reason, resumeCondition }],
    events: [...current.events, event(current, 'goal-stopped', { reason, resumeCondition })] }));
}

async function verifyReferences(work) {
  await readGoalReference(work.packet);
  await readGoalReference(work.request);
}

function intentFor(goal, work, execution) {
  const objective = [goal.objective, ...goal.criteria.map(c => `${c.id}: ${c.text}`),
    `Current unit: ${work.unit}`, `Read handoff ${work.packet.path} (${work.packet.digest}).`,
    `Read approved request ${work.request.path} (${work.request.digest}).`,
    ...(execution ? [`Execution context (argv arrays, not shell text): ${JSON.stringify(execution)}`] : []),
    'Complete the current unit through the public control plane. Submit unit finish with resultFields and without successor or goalComplete; the goal supervisor owns successor launch and the final completion report.'].join('\n');
  const attempt = work.attempts + 1;
  const id = goalDigest({ goal: goal.id, unit: work.unit, attempt, request: work.request, packet: work.packet, execution });
  return { id, goalId: goal.id, goalRevision: goal.revision, unit: work.unit, cwd: work.cwd, attempt,
    objective, objectiveDigest: goalDigest(objective), request: work.request, packet: work.packet,
    policy: goal.policy, ...(execution ? { execution, executionDigest: goalDigest(execution) } : {}), previous: goal.custody, status: 'intent' };
}

async function releasePrevious(store, goal, adapter) {
  const pending = goal.release;
  if (!pending || pending.awaitingSuccessor) return goal;
  const result = await adapter.finalizeUnit({ goalId: goal.id, unit: pending.unit, successorReceipt: pending.successor,
    completionProof: pending.completionProof, eventId: pending.id });
  if (result?.finalized !== true) return goal;
  const report = (await readGoalReference(result.resultRef)).toString('utf8');
  const { outcome } = validateUnitResult(report);
  if (pending.successor ? !outcome.endsWith(` · 다음: ${pending.successor.unit}`) : !outcome.startsWith('전체 목표 완료 — ')) {
    throw goalError('GOAL_RESULT_UNVERIFIED', 'published report outcome differs from the verified transfer or completion');
  }
  return change(store, goal, current => ({ ...current, release: null,
    work: current.work.map(w => w.unit === pending.unit ? { ...w, state: 'finished' } : w),
    events: [...current.events, event(current, pending.successor ? 'unit-transferred' : 'unit-finished',
      { unit: pending.unit, successor: pending.successor, result: pending.result, resultRef: result.resultRef })] }));
}

async function observeLaunch(store, goal, adapter, fresh = false) {
  const intent = goal.launch;
  let observed = await adapter.observe(intent);
  if (observed?.status === 'not-started' && observed.intentId === intent.id && observed.verified === true) {
    // A retry after uncertainty requires positive native proof of non-submission.
    await verifyReferences(goal.work.find(w => w.unit === intent.unit));
    for (const ref of intent.execution?.references ?? []) await readGoalReference(ref);
    const latest = await store.read(goal.id);
    if (latest.revision !== goal.revision || latest.state !== 'Active') return latest;
    observed = await adapter.start(intent);
  } else if (fresh && observed?.status === 'unknown') {
    // Persisted intent precedes every external call; unknown never licenses a launch.
    return goal;
  }
  if (observed?.status === 'stopped') return stop(store, goal, observed.reason, observed.resumeCondition);
  if (!['started', 'ended'].includes(observed?.status)) return goal;
  const receipt = validReceipt(observed, intent);
  return change(store, goal, current => {
    const pending = current.release?.awaitingSuccessor ? current.release : null;
    if (pending && pending.awaitingSuccessor !== receipt.unit) throw goalError('GOAL_RECEIPT_UNVERIFIED', 'recovered transfer requires the same approved successor work');
    const previous = current.work.find(w => w.state === 'ready' && (!pending || w.unit === pending.unit));
    const release = pending ? { id: pending.id, unit: pending.unit, successor: receipt, result: pending.result }
      : previous ? { id: `${intent.id}:release`, unit: previous.unit, successor: receipt, result: previous.result } : null;
    return { ...current, launch: { ...intent, status: 'started', receipt }, custody: receipt,
      work: current.work.map(w => w.unit === intent.unit ? { ...w, state: 'running', attempts: intent.attempt, receipt } : w),
      release,
      history: [...current.history, ...(pending ? [{ action: 'release-rebound', releaseId: pending.id, previous: pending.successor, successor: receipt }] : []),
        { action: 'started', intentId: intent.id, unit: intent.unit, receipt }] };
  });
}

async function completeGoal(store, goal, adapter) {
  const proof = await adapter.verifyCompletion(goal);
  const bindings = goal.work.flatMap(w => (w.criteria ?? []).map(c => ({ criterion: c.goalCriterion, unit: w.unit,
    ...(c.acceptanceRef !== undefined ? { acceptanceRef: c.acceptanceRef } : { evidenceRef: c.evidenceRef }) })));
  const proofKey = p => p && goalDigest({ criterion: p.criterion, unit: p.unit, acceptanceRef: p.acceptanceRef, evidenceRef: p.evidenceRef });
  if (!Array.isArray(proof) || proof.some(p => !p || typeof p !== 'object' || Array.isArray(p))
    || proof.length !== bindings.length || new Set(proof.map(proofKey)).size !== proof.length
    || goal.criteria.some(c => !proof.some(p => p.criterion === c.id))
    || bindings.some(binding => !proof.some(p => proofKey(p) === proofKey(binding)))
    || proof.some(p => !goal.work.some(w => w.unit === p.unit && ['finished', 'ready'].includes(w.state)))) {
    return stop(store, goal, 'Goal completion criteria lack current verified evidence', 'Provide valid evidence for every approved goal criterion', 'Blocked');
  }
  for (const p of proof) await readGoalReference(p.evidence);
  const last = goal.work.find(w => w.state === 'ready');
  if (last) {
    goal = await change(store, goal, current => ({ ...current, release: {
      id: `${current.id}:complete:${current.revision}`, unit: last.unit, result: last.result, completionProof: proof,
    } }));
    goal = await releasePrevious(store, goal, adapter);
    if (goal.release) return goal;
  }
  if (goal.work.some(w => w.state !== 'finished')) return goal;
  // Recheck after finalization, which may have changed the accepted target.
  const finalProof = await adapter.verifyCompletion(goal);
  if (goalDigest(finalProof) !== goalDigest(proof)) return stop(store, goal, 'Completion evidence changed during finalization', 'Revalidate goal completion evidence', 'Blocked');
  return change(store, goal, current => ({ ...current, state: 'Completed', launch: null,
    completion: { revision: current.revision + 1, proof },
    events: [...current.events, event(current, 'goal-completed', { proof })] }));
}

async function advance(store, goalId, adapter) {
  let goal = await store.read(goalId);
  if (!goal) throw goalError('GOAL_NOT_FOUND', 'managed goal does not exist');
  if (goal.suspension) {
    const suspended = await adapter.suspend(goal.suspension);
    if (suspended?.suspended !== true) return goal;
    goal = await change(store, goal, current => ({ ...current, quiesced: current.suspension, suspension: null }));
    if (suspended.stopped === true && goal.state !== 'Stopped') return stop(store, goal, suspended.reason, suspended.resumeCondition);
  }
  if (['Stopped', 'Completed'].includes(goal.state)) return goal;
  for (const work of goal.work.filter(w => w.state === 'blocked')) {
    const observed = await adapter.inspectUnit({ goal, work });
    if (observed?.status === 'completed') {
      await readGoalReference(observed.result);
      goal = await change(store, goal, current => ({ ...current, state: 'Active', blocker: null,
        work: current.work.map(w => w.unit === work.unit ? { ...w, state: 'ready', blocker: null, result: observed.result } : w) }));
      continue;
    }
    if (observed?.status !== 'running' || observed.resolutionVerified !== true) continue;
    goal = await change(store, goal, current => ({ ...current, state: 'Active', blocker: null,
      work: current.work.map(w => w.unit === work.unit ? { ...w, state: 'pending', blocker: null } : w) }));
  }
  if (goal.release && !goal.release.awaitingSuccessor) {
    goal = await releasePrevious(store, goal, adapter);
    if (goal.release) return goal;
  }
  if (goal.launch?.status === 'intent') return observeLaunch(store, goal, adapter);
  const current = goal.work.find(w => w.state === 'running');
  if (current) {
    // Native pause/limit/approval state takes precedence even when the unit delivered its result.
    const observed = await adapter.observe(goal.launch);
    if (observed?.status === 'stopped') return stop(store, goal, observed.reason, observed.resumeCondition);
    if (!['started', 'ended'].includes(observed?.status)) return goal;
    validReceipt(observed, goal.launch);
    const unit = await adapter.inspectUnit({ goal, work: current });
    if (unit?.status === 'stopped' || unit?.status === 'blocked') {
      if (!unit.reason || !unit.resumeCondition) throw goalError('GOAL_INVALID', 'unit blocker lacks reason or resume condition');
      goal = await change(store, goal, record => ({ ...record, launch: null,
        suspension: { id: `${record.launch.id}:suspend`, receipt: record.custody, reason: unit.reason },
        work: record.work.map(w => w.unit === current.unit ? { ...w, state: unit.status,
          blocker: { reason: unit.reason, resumeCondition: unit.resumeCondition } } : w) }));
      return goal;
    } else if (unit?.status === 'completed') {
      await readGoalReference(unit.result);
      goal = await change(store, goal, record => ({ ...record, launch: null,
        suspension: { id: `${record.launch.id}:ready`, receipt: record.custody, reason: 'Accepted unit is ready for transfer' },
        work: record.work.map(w => w.unit === current.unit ? { ...w, state: 'ready', result: unit.result } : w),
        history: [...record.history, { action: 'unit-ready', unit: current.unit, result: unit.result }] }));
      return goal;
    } else {
      if (observed?.status !== 'ended') return goal;
      const retryLimit = goal.policy?.retry?.maxPerSignature ?? 2;
      if (!Number.isSafeInteger(retryLimit) || retryLimit < 1 || retryLimit > 5) throw goalError('GOAL_INVALID', 'retry limit must be between one and five');
      if ((current.earlyEnds ?? 0) >= retryLimit) return stop(store, goal, 'The worker repeatedly ended before completing its unit', 'Resolve the premature worker termination and resume the same unit');
      goal = await change(store, goal, record => ({ ...record, launch: null,
        suspension: { id: `${record.launch.id}:early-end`, receipt: record.custody, reason: 'Resume incomplete unit after premature turn end' },
        work: record.work.map(w => w.unit === current.unit ? { ...w, state: 'pending', earlyEnds: (w.earlyEnds ?? 0) + 1 } : w),
        history: [...record.history, { action: 'early-turn-end', unit: current.unit, attempt: current.attempts }] }));
      return goal;
    }
  }
  const next = goal.work.find(w => w.state === 'pending' && (!goal.release?.awaitingSuccessor || w.unit === goal.release.awaitingSuccessor)
    && (w.dependsOn ?? []).every(id => goal.work.some(d => d.unit === id && ['ready', 'finished'].includes(d.state))));
  if (!next) {
    const blocked = goal.work.filter(w => ['blocked', 'stopped', 'pending'].includes(w.state));
    if (blocked.length) {
      const state = blocked.some(w => w.state === 'blocked') ? 'Blocked' : 'Stopped';
      if (goal.state === state) return goal;
      return stop(store, goal, blocked.filter(w => w.blocker).map(w => w.blocker.reason).join('; ') || 'Work dependencies are unresolved',
        blocked.filter(w => w.blocker).map(w => w.blocker.resumeCondition).join('; ') || 'Resolve the blocked work dependencies', state);
    }
    return completeGoal(store, goal, adapter);
  }
  await verifyReferences(next);
  const execution = await adapter.executionContext?.(next);
  const intent = intentFor(goal, next, execution);
  goal = await change(store, goal, record => ({ ...record, launch: intent,
    history: [...record.history, { action: 'launch-intent', intentId: intent.id, unit: intent.unit }] }));
  return observeLaunch(store, goal, adapter, true);
}

export async function advanceGoal({ store, goalId, adapter }) {
  const owner = await store.claim(goalId);
  try {
    owner.assertHeld();
    try { admit(adapter); } catch (error) {
      const goal = await store.read(goalId);
      if (goal && !['Stopped', 'Completed'].includes(goal.state)) return await stop(store, goal, error.message, 'Configure a goal adapter with the required verified capabilities');
      throw error;
    }
    return await advance(store, goalId, adapter);
  } finally { await owner.close(); }
}

export async function runGoalSupervisor({ store, goalId, adapter, signal, onEvent = () => {} }) {
  const owner = await store.claim(goalId);
  try {
    try { admit(adapter); } catch (error) {
      const goal = await store.read(goalId);
      if (goal && !['Stopped', 'Completed'].includes(goal.state)) return await stop(store, goal, error.message, 'Configure a goal adapter with the required verified capabilities');
      throw error;
    }
    while (true) {
      owner.assertHeld();
      let goal = await store.read(goalId);
      let unresolvedStop = false;
      if (!goal) throw goalError('GOAL_NOT_FOUND', 'managed goal does not exist');
      if (signal?.aborted && ['Active', 'Blocked'].includes(goal.state)) goal = await stop(store, goal, 'User stopped goal supervision', 'Resume the approved goal');
      if (['Active', 'Blocked'].includes(goal.state) || goal.suspension) {
        try { goal = await advance(store, goalId, adapter); }
        catch (error) {
          const suspending = Boolean(goal.suspension);
          goal = await store.read(goalId);
          if (error.code !== 'GOAL_REVISION_CONFLICT') {
            const signature = goalDigest({ code: error.code ?? 'GOAL_EXECUTION_ERROR', message: error.message });
            goal = await change(store, goal, current => ({ ...current,
              supervisorFailures: [...(current.supervisorFailures ?? []), { signature, code: error.code ?? 'GOAL_EXECUTION_ERROR', message: error.message,
                intentId: current.launch?.id ?? null, suspensionId: current.suspension?.id ?? null }] }));
            const occurrences = goal.supervisorFailures.filter(f => f.signature === signature).length;
            if (occurrences > (goal.policy?.retry?.maxPerSignature ?? 2)) {
              goal = await stop(store, goal, `Supervisor recovery limit reached: ${error.code ?? 'GOAL_EXECUTION_ERROR'}: ${error.message}`,
                'Resolve the recorded failure and reconcile the existing launch or suspension intent before resuming');
              unresolvedStop = suspending;
            }
          }
        }
      }
      for (const item of goal.events) {
        if (!(goal.publications ?? []).includes(item.id)) {
          // Consumers deduplicate stable event IDs if a crash interrupts acknowledgement.
          try { await onEvent(item); }
          catch (error) {
            goal = await store.read(goalId);
            if (goal.state === 'Completed') {
              return change(store, goal, current => ({ ...current, publicationFailure: { eventId: item.id,
                reason: error.message, resumeCondition: 'Restore the result consumer and replay the pending event ID' } }));
            }
            goal = await stop(store, goal, `Goal result publication failed: ${error.message}`,
              'Restore the result consumer, deduplicate the pending event ID and resume the approved goal');
            if (goal.suspension) {
              try { await advance(store, goalId, adapter); } catch { /* Preserve the unresolved suspension for recovery. */ }
            }
            return await store.read(goalId);
          }
          goal = await store.update(goalId, current => ({ ...current, revision: current.revision + 1,
            publicationFailure: current.publicationFailure?.eventId === item.id ? null : current.publicationFailure ?? null,
            publications: [...new Set([...(current.publications ?? []), item.id])] }));
        }
      }
      if (unresolvedStop || ['Stopped', 'Completed'].includes(goal.state) && !goal.suspension) return goal;
      try { await adapter.wait({ goal, signal }); }
      catch (error) {
        if (!signal?.aborted) {
          goal = await stop(store, await store.read(goalId), `Supervisor observation is unavailable: ${error.message}`,
            'Restore runtime observation and reconcile the recorded worker before resuming');
          if (goal.suspension) {
            try { await advance(store, goalId, adapter); } catch { /* The durable suspension remains unresolved. */ }
          }
          return await store.read(goalId);
        }
      }
    }
  } finally { await owner.close(); }
}

export async function resumeGoal({ store, goalId, reason, approval, provider }) {
  if (typeof reason !== 'string' || !reason.trim() || !approval?.userInputRef) throw goalError('GOAL_INVALID', 'resume requires resolution evidence and user provenance');
  await authorizeGoalChange(provider, goalId, 'goal.resume', { reason, approval });
  const goal = await store.read(goalId);
  if (!goal || !['Blocked', 'Stopped'].includes(goal.state)) throw goalError('GOAL_INVALID', 'only a blocked or stopped goal can resume');
  if (goal.suspension) throw goalError('GOAL_STOP_PENDING', 'reconcile the existing worker suspension before resuming');
  const restart = goal.launch?.status === 'started' && goal.custody && goalDigest(goal.quiesced?.receipt ?? null) === goalDigest(goal.custody);
  if (restart && goal.release?.successor && goal.release.successor.intentId !== goal.launch.id) throw goalError('GOAL_RECEIPT_UNVERIFIED', 'pending transfer differs from the suspended successor');
  return change(store, goal, record => ({ ...record, state: 'Active', blocker: null,
    launch: restart ? null : record.launch,
    release: restart && record.release?.successor ? { ...record.release, awaitingSuccessor: record.launch.unit } : record.release,
    work: record.work.map(w => ['blocked', 'stopped'].includes(w.state) || restart && w.unit === record.launch.unit ? { ...w, state: 'pending', blocker: null } : w),
    history: [...record.history, { action: 'resume', reason, approval,
      ...(restart ? { restartIntentId: record.launch.id, replacedReceipt: record.custody,
        ...(record.release?.successor ? { pendingReleaseId: record.release.id } : {}) } : {}) }] }));
}

export async function stopGoal({ store, goalId, reason, resumeCondition, approval, provider }) {
  if (![reason, resumeCondition, approval?.userInputRef].every(value => typeof value === 'string' && value.trim() && !value.includes('\0'))) {
    throw goalError('GOAL_INVALID', 'stop requires a reason, an objective resume condition and user provenance');
  }
  await authorizeGoalChange(provider, goalId, 'goal.stop', { reason, resumeCondition, approval });
  const goal = await store.read(goalId);
  if (!goal || goal.state === 'Completed') throw goalError('GOAL_INVALID', 'cannot stop a missing or completed goal');
  return stop(store, goal, reason, resumeCondition);
}
