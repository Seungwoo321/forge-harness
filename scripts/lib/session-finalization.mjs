import { createLedgerStore, executeEffect } from './ledger.mjs';
import { prepareEffect, resolvePolicy } from './policy.mjs';
import { effectArgsDigest } from './approvals.mjs';
import { taskDigest, taskPackets, validateTaskReceipt } from './session-task.mjs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { formatUnitResult, writeUnitResult } from './report.mjs';
import { validateDecision } from './decisions.mjs';

const fail = message => { throw Object.assign(new Error(message), { code: 'SESSION_FINALIZATION_INVALID' }); };
const done = effect => ['completed', 'reconciled', 'duplicate'].includes(effect.status);

export const sessionFinalizationDigest = plan => effectArgsDigest({ owner: plan.owner, recipient: plan.recipient ?? null,
  mode: plan.mode, resultPath: plan.resultPath, resultDigest: plan.resultDigest, sessionInput: plan.sessionInput ?? null });

export async function finalizeSessionUnit({ stateRoot, store, unit, adapters, expectedPlanDigest }) {
  const record = await store.read(unit);
  const plan = record?.sessionFinalization;
  if (!plan || !['Closed', 'Stopped'].includes(record.state)) fail('a terminal unit and durable finalization plan are required');
  if (expectedPlanDigest && sessionFinalizationDigest(plan) !== expectedPlanDigest) fail('detached finalization plan changed');
  const { owner, recipient } = plan;
  if (owner?.closable !== true || !owner.sessionId || !owner.incarnationId || !owner.cwd
    || !owner.worker?.executable || !owner.worker.incarnationId || !owner.worker.threadId
    || !Number.isSafeInteger(owner.worker.pid) || owner.worker.pid < 1) fail('exact runtime-authorized worker ownership is required');
  if (!recipient && !(plan.mode === 'complete' && record.state === 'Closed' || plan.mode === 'stopped' && record.state === 'Stopped')) {
    fail('recipient-free finalization requires recorded completion or stop');
  }
  if (recipient && (recipient.sessionId === owner.sessionId || !recipient.incarnationId || !recipient.cwd)) fail('recipient identity is invalid');
  if (!adapters.session?.execute || !adapters.session?.verify) fail('session adapter is unavailable');
  await taskPackets(plan);
  const binding = sessionFinalizationDigest(plan);
  if (plan.closeReceipt) return { code: 0, state: record.state, resultPath: plan.resultPath, summary: 'Recorded owner closure is verified' };
  const { policy } = resolvePolicy({ unit: record.policyOverrides ?? {}, project: record.policy ?? {} }, { nonInteractive: true });
  const ledger = createLedgerStore(stateRoot);
  const pending = summary => ({ code: 3, state: record.state, finalizePending: true, summary });
  let deliveryKey = null;
  if (recipient) {
    if (plan.sessionInput) {
      const input = plan.sessionInput;
      const intent = await ledger.withLock(unit, entries => entries.read().then(rows => rows.find(row => row.event === 'intent'
        && row.effect === 'session.start' && row.key === input.key && row.seq === plan.sessionStart?.seq)));
      if (!intent || input.key !== prepareEffect('session.start', input.args).key
        || effectArgsDigest(intent.args) !== effectArgsDigest(input.args)) fail('successor observation must bind the original launch intent');
      const observed = await adapters.session.verify({ ...input, seq: intent.seq });
      if (observed?.status !== 'completed') return pending('Successor receipt cannot be reobserved');
      validateTaskReceipt(observed.result, input);
      if (observed.result.sessionId !== recipient.sessionId || observed.result.incarnationId !== recipient.incarnationId) fail('successor identity changed');
      if (input.args.resultPath === plan.resultPath && input.args.resultDigest === plan.resultDigest) deliveryKey = input.key;
    }
    if (!deliveryKey) {
      const args = { recipient, cwd: recipient.cwd, session: recipient.sessionId, incarnation: recipient.incarnationId,
        resultPath: plan.resultPath, resultDigest: plan.resultDigest };
      const validate = (value, input) => {
        validateTaskReceipt(value, input);
        if (value.sessionId !== recipient.sessionId || value.incarnationId !== recipient.incarnationId) fail('result recipient changed');
        return value;
      };
      const delivered = await executeEffect({ unit, effect: 'session.deliver', args, policy,
        context: { explicitUserInstruction: true, productOwned: true }, store: ledger,
        adapter: { now: adapters.now,
          async execute(input) { return validate(await adapters.session.execute(input), input); },
          async verify(input) {
            const value = await adapters.session.verify(input);
            if (value?.status === 'completed') validate(value.result, input);
            return value;
          },
        },
      });
      if (!done(delivered)) return pending('Result receipt and actual recipient start remain unverified');
      validate(delivered.result, { args, key: prepareEffect('session.deliver', args).key });
      deliveryKey = delivered.key;
    }
  }
  const beforeClose = await store.read(unit);
  if (beforeClose.state !== record.state || !beforeClose.sessionFinalization
    || sessionFinalizationDigest(beforeClose.sessionFinalization) !== binding) fail('finalization plan changed before owner closure');
  const args = { owner, recipient: recipient ?? null, session: owner.sessionId, incarnation: owner.incarnationId,
    resultDigest: plan.resultDigest, deliveryKey, terminalMode: recipient ? null : plan.mode };
  const validateClose = result => {
    if (result?.closed !== true || result.sessionId !== owner.sessionId || result.incarnationId !== owner.incarnationId) fail('exact owner closure is unverified');
    return result;
  };
  const effect = { unit, effect: 'session.close', args, policy,
    context: { explicitUserInstruction: true, productOwned: true }, store: ledger,
    adapter: { now: adapters.now,
      async execute(input) { return validateClose(await adapters.session.execute(input)); },
      async verify(input) {
        const value = await adapters.session.verify(input);
        if (value?.status === 'completed') validateClose(value.result);
        return value;
      },
    },
  };
  let closed = await executeEffect(effect);
  // A closing worker can lose its response; the surviving caller observes the same intent.
  if (closed.status === 'uncertain') closed = await executeEffect(effect);
  if (!done(closed)) return pending('Exact owner disappearance is unverified');
  const after = await adapters.session.verify({ effect: 'session.close', args, key: closed.key, seq: closed.seq });
  if (after?.status !== 'completed') return pending('Post-exit owner observation is unavailable');
  validateClose(after.result);
  await store.update(unit, current => {
    const value = current.sessionFinalization;
    if (current.state !== record.state || !value || sessionFinalizationDigest(value) !== binding) fail('finalization plan changed');
    return { ...current, sessionFinalization: { ...value, closeReceipt: closed } };
  });
  return { code: 0, state: record.state, resultPath: plan.resultPath, summary: 'Result receipt and exact owner closure are verified' };
}

export async function launchSessionFinalization({ stateRoot, store, unit, cwd, projectRoot, adapterModule, adapters }) {
  let result;
  await store.update(unit, async record => {
    const plan = record.sessionFinalization;
    if (!plan || plan.closeReceipt || !['Closed', 'Stopped'].includes(record.state)) {
      result = { status: 'unnecessary' }; return record;
    }
    const planDigest = sessionFinalizationDigest(plan), prior = plan.launch;
    if (prior?.status === 'running') {
      const check = await adapters.command('ps', ['-p', String(prior.pid), '-o', 'command=']);
      if (![0, 1].includes(check.exitCode)) fail('finalizer process inspection is unavailable');
      if (check.exitCode === 0 && check.stdout.includes('session-finalizer.mjs') && check.stdout.includes(prior.token)) {
        if (prior.planDigest !== planDigest) fail('a finalizer is already running for a different plan');
        result = { ...prior, reused: true }; return record;
      }
    }
    const token = adapters.id();
    if (!/^[A-Za-z0-9._-]+$/.test(token)) fail('finalizer token must be path safe');
    const logPath = path.join(stateRoot, 'units', unit, `finalization-${token}.log`);
    const payload = { unit, stateRoot, cwd, projectRoot, adapterModule, token, planDigest };
    try {
      const child = await adapters.launchFinalizer({ cwd, payload, logPath });
      if (!Number.isSafeInteger(child?.pid) || child.pid < 1) fail('finalizer launch did not return a process identity');
      result = { status: 'running', pid: child.pid, token, planDigest, logPath, startedAt: adapters.now() };
    } catch (error) {
      result = { status: 'failed', token, planDigest, logPath, error: error.code ?? 'FINALIZER_LAUNCH_FAILED', message: error.message };
    }
    return { ...record, sessionFinalization: { ...plan, launch: result } };
  });
  return result;
}

async function recordedStop(record, stateRoot) {
  const deferred = (record.acceptance ?? []).filter(item => item.status === 'deferred').map(item => item.id).sort();
  if (['Scoped', 'Implementing'].includes(record.stoppedFrom) && deferred.length
    && record.acceptance.every(item => ['deferred', 'dropped'].includes(item.status))) {
    const blockers = (record.openDecisions ?? []).filter(item => item.answer == null && item.notifiedAt
      && (item.blocks ?? []).some(id => deferred.includes(id))).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    const decisionRefs = blockers.map(item => {
      const { decision, refs, canonByPath } = validateDecision(record, item.id);
      return { id: decision.id, blocks: decision.blocks.filter(id => deferred.includes(id)).sort(), notifiedAt: decision.notifiedAt,
        canon: refs.map(canonPath => ({ path: canonPath, digest: canonByPath.get(canonPath) })) };
    });
    if (decisionRefs.length && deferred.every(id => decisionRefs.some(item => item.blocks.includes(id)))) {
      const ids = decisionRefs.map(item => item.id).join(', ');
      return { classification: 'user-domain',
        reason: `Unresolved decisions ${blockers.map(item => `${item.id}: ${item.question.replace(/\s+/g, ' ').trim()}`).join('; ')} defer acceptance criteria ${deferred.join(', ')}`,
        resumeCondition: `Answer decisions ${ids} through the recorded decision flow and clear deferrals for acceptance criteria ${deferred.join(', ')}`,
        decisionRefs, acceptanceIds: deferred };
    }
  }
  const reference = record.failures?.at(-1);
  if (reference) {
    const file = path.resolve(stateRoot, reference.path);
    if (!file.startsWith(`${path.resolve(stateRoot)}${path.sep}`)) fail('failure reference escaped its state root');
    const content = await readFile(file, 'utf8');
    if (taskDigest(content) !== reference.digest) fail('recorded stop evidence changed');
    const failure = JSON.parse(content);
    if (failure.unit !== record.unit) fail('failure belongs to a different unit');
    if (['stop', 'defer'].includes(failure.action)) {
      if (!failure.resumeCondition) throw Object.assign(new Error('recorded stop requires an objective resume condition'), { code: 'RESUME_CONDITION_REQUIRED' });
      return { classification: failure.class, reason: failure.reason, resumeCondition: failure.resumeCondition, reference };
    }
  }
  const decision = record.openDecisions?.find(item => item.answer == null && item.requiredAction);
  if (decision) return { classification: 'user-domain', reason: decision.question,
    resumeCondition: decision.requiredAction.resumeCondition, decisionId: decision.id };
  fail('a durable stop reason and resume condition are required');
}

export async function publishStoppedSessionUnit({ stateRoot, store, unit, resultFields, parentRuntime, adapters }) {
  const record = await store.read(unit);
  if (record?.state !== 'Stopped') fail('only an already Stopped unit may publish a stopped result');
  if (record.managedGoal) throw Object.assign(new Error('managed goal stop belongs to its supervisor'), { code: 'GOAL_SUPERVISOR_REQUIRED' });
  const stop = await recordedStop(record, stateRoot);
  const binding = effectArgsDigest({ stop, resultFields, parentRuntime: parentRuntime ?? null });
  if (record.stoppedResult && record.stoppedResult.binding !== binding) fail('stopped result is immutable');
  let owner = record.sessionFinalization?.owner ?? null;
  if (!record.stoppedResult && parentRuntime !== undefined) {
    if (!parentRuntime?.sessionId || !parentRuntime.incarnationId || !path.isAbsolute(parentRuntime.cwd ?? '')
      || typeof adapters.session?.observe !== 'function') fail('stopped owner requires an observable exact runtime identity');
    owner = await adapters.session.observe({ cwd: parentRuntime.cwd, targetCwd: parentRuntime.cwd });
    if (owner?.sessionId !== parentRuntime.sessionId || owner.incarnationId !== parentRuntime.incarnationId
      || owner.cwd !== parentRuntime.cwd) fail('stopped owner identity changed');
  }
  const content = formatUnitResult({ ...resultFields, remainingRisk: stop.reason, nextFirstAction: stop.resumeCondition,
    outcome: { kind: 'stopped', classification: stop.classification, resumeCondition: stop.resumeCondition } });
  const updated = await store.update(unit, async current => {
    if (current.state !== 'Stopped' || effectArgsDigest(await recordedStop(current, stateRoot)) !== effectArgsDigest(stop)) fail('stop evidence changed before publication');
    if (current.stoppedResult) {
      if (current.stoppedResult.binding !== binding) fail('stopped result is immutable');
      return current;
    }
    const resultPath = await writeUnitResult(stateRoot, unit, content);
    const resultDigest = taskDigest(await readFile(resultPath, 'utf8'));
    return { ...current, result: content, resultRef: { path: resultPath, digest: resultDigest },
      stoppedResult: { binding, stop },
      ...(owner?.closable === true ? { sessionFinalization: { owner, recipient: null, mode: 'stopped', resultPath, resultDigest } } : {}) };
  });
  return { code: 3, state: 'Stopped', resultPath: updated.resultRef.path, resultDigest: updated.resultRef.digest,
    finalizePending: Boolean(updated.sessionFinalization && !updated.sessionFinalization.closeReceipt),
    summary: 'Stopped unit result and objective resume condition are recorded' };
}
