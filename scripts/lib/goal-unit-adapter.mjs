import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createGoalStore, goalDigest, goalError, readGoalReference } from './goal-store.mjs';
import { createUnitStateStore } from './unit-state.mjs';
import { runUnitCli } from './unit-driver.mjs';
import { publishVerifiedUnitResult, terminalSnapshot } from './session-flow.mjs';
import { validateAcceptedContent } from './delivery.mjs';
import { acceptanceCoverage, canReuseEvidence, gateFingerprint, hasInvalidEvidence } from './evidence.mjs';
import { captureGateInputs } from './gate-execution.mjs';
import { selectProfile } from './profile.mjs';
import { readOnlyProfile, readyToClose, verifyProfileCompletion } from './profile-completion.mjs';

// The runtime owns native processes; this adapter derives progress only from unit records and gate evidence.
export function createGoalUnitAdapter({ stateRoot, runtime, adaptersForWork,
  goalStore = createGoalStore(stateRoot), unitStore = createUnitStateStore(stateRoot) }) {
  if (typeof adaptersForWork !== 'function') throw new TypeError('adaptersForWork is required');
  async function context(goalId, unit) {
    const goal = await goalStore.read(goalId);
    const work = goal?.work.find(item => item.unit === unit);
    if (!work) throw goalError('GOAL_WORK_MISMATCH', 'unit is outside the approved goal');
    return { goal, work, adapters: await adaptersForWork(work) };
  }
  async function sealed(work, record) {
    if (!work.result) return false;
    const snapshot = JSON.parse(await readGoalReference(work.result));
    return goalDigest(snapshot) === goalDigest(terminalSnapshot(record));
  }
  async function accepted(goal, work, adapters, { historical = false } = {}) {
    const record = await unitStore.read(work.unit);
    if (!record || record.managedGoal?.id !== goal.id || record.managedGoal.definitionDigest !== goal.definitionDigest
      || record.managedGoal.requestDigest !== work.request.digest
      || (record.openDecisions ?? []).some(item => !item.answer)) return null;
    if (readOnlyProfile(record)) {
      if (!readyToClose(record) && record.state !== 'Closed' || historical && !await sealed(work, record)) return null;
      const profileProof = await verifyProfileCompletion({ stateRoot, record, adapters });
      return { record, profileProof, async recheck() {
        if (goalDigest(terminalSnapshot(await unitStore.read(work.unit))) !== goalDigest(terminalSnapshot(record))) return false;
        if (historical && !await sealed(work, record)) return false;
        return goalDigest(await verifyProfileCompletion({ stateRoot, record, adapters })) === goalDigest(profileProof);
      } };
    }
    if (!['Delivered', 'Closed'].includes(record.state)
      || !record.accepted || !record.deliveryResult || hasInvalidEvidence(record.evidence)
      || (record.acceptance ?? []).some(item => item.status === 'deferred')
      || (record.openDecisions ?? []).some(item => !item.answer)) return null;
    if (historical) {
      if (!await sealed(work, record)) return null;
    } else if (!validateAcceptedContent(record.accepted, await adapters.git.inspectUnit({ unit: work.unit, record })).valid) return null;
    const latest = [...new Map((record.evidence ?? []).map(item => [item.gate, item])).values()];
    if (selectProfile(record.kind).gates.some(gate => !latest.some(item => item.gate === gate))) return null;
    const checks = [];
    for (const evidence of latest) {
      const gate = await adapters.gates.describe(evidence.gate, { unit: work.unit, record });
      if (!canReuseEvidence(evidence, gateFingerprint(gate), gate, { enforceSnapshot: true })) return null;
      const report = { path: path.resolve(work.cwd, evidence.report), digest: evidence.digest };
      await readGoalReference(report);
      checks.push(await captureGateInputs({ files: gate.files, sourceRoot: work.cwd }));
    }
    if (!acceptanceCoverage(record.acceptance ?? [], latest).ok) return null;
    for (const check of checks) await check();
    if (!historical && !validateAcceptedContent(record.accepted, await adapters.git.inspectUnit({ unit: work.unit, record })).valid) return null;
    return { record, evidence: latest, async recheck() {
      for (const evidence of latest) await readGoalReference({ path: path.resolve(work.cwd, evidence.report), digest: evidence.digest });
      if (goalDigest(terminalSnapshot(await unitStore.read(work.unit))) !== goalDigest(terminalSnapshot(record))) return false;
      if (historical && !await sealed(work, record)) return false;
      for (const check of checks) await check();
      return historical || validateAcceptedContent(record.accepted, await adapters.git.inspectUnit({ unit: work.unit, record })).valid;
    } };
  }
  async function completion(goal) {
    const proof = [];
    const rechecks = [];
    for (const work of goal.work) {
      if (!['ready', 'finished'].includes(work.state)) return [];
      const { adapters } = await context(goal.id, work.unit);
      const checked = await accepted(goal, work, adapters, { historical: work.state === 'finished' });
      if (!checked) return [];
      rechecks.push(checked.recheck);
      for (const mapping of work.criteria ?? []) {
        if (mapping.evidenceRef) {
          const profile = checked.profileProof?.find(item => goalDigest(item.evidenceRef) === goalDigest(mapping.evidenceRef));
          if (!profile) return [];
          proof.push({ criterion: mapping.goalCriterion, unit: work.unit, evidenceRef: mapping.evidenceRef, evidence: profile.evidence });
          continue;
        }
        if (checked.profileProof) return [];
        if (!checked.record.acceptance.some(item => item.id === mapping.acceptanceRef && !['deferred', 'dropped'].includes(item.status))) return [];
        const evidence = checked.evidence.find(item => item.status === 'passed' && item.covers?.includes(mapping.acceptanceRef));
        if (!evidence) return [];
        proof.push({ criterion: mapping.goalCriterion, unit: work.unit, acceptanceRef: mapping.acceptanceRef,
          evidence: { path: path.resolve(work.cwd, evidence.report), digest: evidence.digest } });
      }
    }
    for (const check of rechecks) if (!await check()) return [];
    return proof;
  }
  const adapter = {
    ...runtime,
    contractVersion: 'harness.goal-supervisor-adapter/1',
    async start(intent) {
      const { goal, work, adapters } = await context(intent.goalId, intent.unit);
      if (goal.launch?.id !== intent.id) throw goalError('GOAL_WORK_MISMATCH', 'launch intent is not current');
      const request = JSON.parse(await readGoalReference(work.request));
      const invalidMapping = (work.criteria ?? []).some(mapping => request.kind === 'ops'
        ? mapping.evidenceRef?.kind !== 'observation' || !request.observations?.some(item => item.id === mapping.evidenceRef.id)
        : request.kind === 'review' ? mapping.evidenceRef?.kind !== 'review' || mapping.evidenceRef.targetUnit !== request.targetUnit
          : !mapping.acceptanceRef);
      if (invalidMapping) return { status: 'stopped', reason: 'Goal evidence mapping does not match the approved unit profile',
        resumeCondition: 'Approve mappings to the actual profile completion evidence' };
      for (const prior of goal.work.filter(item => item.state === 'ready')) {
        if (goal.release?.unit === prior.unit && goal.release.successor?.unit === work.unit
          && goalDigest(goal.release.result) === goalDigest(prior.result)) {
          if (!await sealed(prior, await unitStore.read(prior.unit))) throw goalError('GOAL_ACCEPTANCE_CHANGED', 'pending transfer seal changed before successor recovery');
          continue;
        }
        const checked = await accepted(goal, prior, await adaptersForWork(prior));
        if (!checked || !await sealed(prior, checked.record)) throw goalError('GOAL_ACCEPTANCE_CHANGED', 'predecessor acceptance changed before successor launch');
      }
      const existing = await unitStore.read(work.unit);
      const managedGoal = { id: goal.id, definitionDigest: goal.definitionDigest, requestDigest: work.request.digest };
      if (!existing) {
        const result = await runUnitCli(['unit', 'start', work.unit, '--request', work.request.path, '--non-interactive'],
          { stateRoot, cwd: work.cwd, adapters, managedGoal });
        const response = JSON.parse(result.split('\n').at(-1).slice('RESULT '.length));
        if (response.code !== 0) throw goalError('GOAL_UNIT_START_FAILED', response.summary);
      } else if (goalDigest(existing.managedGoal ?? null) !== goalDigest(managedGoal)) throw goalError('GOAL_WORK_MISMATCH', 'existing unit was not atomically created for this approved goal request');
      return runtime.start(intent);
    },
    async inspectUnit({ goal, work }) {
      const record = await unitStore.read(work.unit);
      if (['Stopped', 'Blocked'].includes(record?.state)) {
        const last = record.failures?.at(-1);
        let failure;
        if (last) failure = JSON.parse(await readGoalReference(last));
        const decision = record.openDecisions?.find(item => !item.answer);
        return { status: record.state.toLowerCase(), reason: failure?.reason ?? decision?.question ?? 'Unit is blocked',
          resumeCondition: failure?.resumeCondition ?? decision?.requiredAction?.resumeCondition ?? 'Resolve the recorded unit blocker and resume through the control plane' };
      }
      if (!readyToClose(record) && record?.state !== 'Closed' || !record?.managedResultFields && record?.state !== 'Closed') return { status: 'running', resolutionVerified: Boolean(record && ['blocked', 'stopped'].includes(work.state) && !record.blockedFrom && !record.stoppedFrom) };
      const { adapters } = await context(goal.id, work.unit);
      const checked = await accepted(goal, work, adapters);
      if (!checked || !record.managedResultFields) return { status: 'blocked', reason: 'Unit result or current acceptance evidence is missing', resumeCondition: 'Revalidate and finish the unit through the public control plane' };
      const content = JSON.stringify(terminalSnapshot(record));
      const digest = goalDigest(content);
      const directory = path.join(stateRoot, 'managed-goals', goal.id, 'unit-results');
      await mkdir(directory, { recursive: true });
      const file = path.join(directory, `${digest.slice(7)}.json`);
      try { await writeFile(file, content, { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code !== 'EEXIST' || await readFile(file, 'utf8') !== content) throw error; }
      return { status: 'completed', result: { path: file, digest } };
    },
    verifyCompletion: completion,
    async finalizeUnit({ goalId, unit, successorReceipt, completionProof, eventId }) {
      const { goal, work, adapters } = await context(goalId, unit);
      const verifyManagedClosure = async record => {
        const current = await goalStore.read(goalId);
        if (record.managedGoal?.id !== goalId || current?.release?.id !== eventId || current.release.unit !== unit) return false;
        const sealedWork = current.work.find(item => item.unit === unit);
        if (goalDigest(current.release.result) !== goalDigest(sealedWork.result) || !await sealed(sealedWork, record)) return false;
        if (readOnlyProfile(record)) await verifyProfileCompletion({ stateRoot, record, adapters, live: false });
        if (successorReceipt) {
          if (goalDigest(current.release.successor) !== goalDigest(successorReceipt) || current.launch?.id !== successorReceipt.intentId) return false;
          const observed = await runtime.observe(current.launch);
          return ['started', 'ended'].includes(observed?.status) && goalDigest({ ...observed.receipt, nativeStatus: null }) === goalDigest({ ...successorReceipt, nativeStatus: null });
        }
        return Array.isArray(completionProof) && completionProof.length === current.work.flatMap(item => item.criteria ?? []).length
          && goalDigest(await completion(current)) === goalDigest(completionProof);
      };
      const record = await unitStore.read(unit);
      if (!await verifyManagedClosure(record)) return { finalized: false };
      const outcome = successorReceipt ? { kind: 'next', path: goal.launch.packet.path, unit: successorReceipt.unit }
        : { kind: 'complete', goal: goal.objective };
      const published = await publishVerifiedUnitResult({ stateRoot, store: unitStore, unit,
        resultFields: record.managedResultFields, outcome, adapters, trackerAdapter: adapters.tracker,
        ...(successorReceipt ? { sessionStart: { status: 'completed', result: successorReceipt } } : {}), verifyManagedClosure });
      if (published.code !== 0) return { finalized: false };
      if (work.receipt && (await runtime.release(work.receipt))?.released !== true) return { finalized: false };
      return { finalized: true, resultRef: { path: published.resultPath, digest: published.resultDigest } };
    },
    async suspend(input) {
      return runtime.suspend(input);
    },
  };
  return Object.freeze(adapter);
}
