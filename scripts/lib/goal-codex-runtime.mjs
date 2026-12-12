import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createJsonRpcProcess } from './adapters.mjs';
import { acquireGoalLock } from './goal-lock-adapter.mjs';
import { goalDigest, goalError, goalId, readGoalReference } from './goal-store.mjs';

let sequence = 0;
const text = value => typeof value === 'string' && value.trim();
const workTypes = new Set(['agentMessage', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch']);
const ended = new Set(['completed', 'interrupted', 'failed']);
const receiptIdentity = ({ nativeStatus, ...identity }) => identity;

// Only this captured connection can publish its workers' terminal results.
export function createCodexGoalRuntime({ stateRoot, command = 'codex', args = ['app-server'],
  model, effort, env, sandbox = 'workspace-write', approvalPolicy = 'on-request',
  timeoutMs = 15000, pollMs = 1000, authorizeRecovery,
} = {}) {
  if (!path.isAbsolute(stateRoot ?? '') || !text(model) || !text(effort)) {
    throw goalError('GOAL_RUNTIME_CONFIG', 'captured Codex requires an absolute stateRoot and selected model and effort');
  }
  const notifications = new Map();
  const loaded = new Set();
  const blockers = new Map();
  let connection;
  let modelVerified = false;
  const root = path.join(stateRoot, 'managed-goals');

  function location(intent) {
    if (!goalId(intent?.goalId) || !/^sha256:[a-f0-9]{64}$/.test(intent?.id ?? '')) throw goalError('GOAL_RUNTIME_BINDING', 'invalid native intent identity');
    const directory = path.join(root, intent.goalId, 'native');
    return { directory, file: path.join(directory, `${intent.id.slice(7)}.json`), lock: path.join(directory, `${intent.id.slice(7)}.lock`) };
  }
  function binding(intent) {
    return goalDigest({ id: intent.id, goalId: intent.goalId, unit: intent.unit, cwd: intent.cwd,
      objectiveDigest: intent.objectiveDigest, packet: intent.packet, request: intent.request, model, effort, sandbox, approvalPolicy,
      command, args, accountHome: env?.CODEX_HOME ?? process.env.CODEX_HOME ?? null });
  }
  async function read(intent) {
    try {
      const journal = JSON.parse(await readFile(location(intent).file, 'utf8'));
      if (journal.schema !== 'harness.codex-goal-runtime/1' || journal.binding !== binding(intent)) throw goalError('GOAL_RUNTIME_BINDING', 'native intent configuration changed');
      return journal;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function write(intent, journal) {
    const p = location(intent);
    const temporary = `${p.file}.tmp-${process.pid}-${++sequence}`;
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(journal)}\n`); await handle.sync();
    } finally { await handle.close(); }
    try {
      await rename(temporary, p.file);
      const directory = await open(p.directory, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temporary, { force: true }); }
  }
  async function locked(intent, action) {
    const p = location(intent);
    await mkdir(p.directory, { recursive: true });
    const lock = await acquireGoalLock(p.lock);
    try { return await action(await read(intent)); } finally { await lock.close(); }
  }
  async function client() {
    if (connection && (await connection).isClosed()) { (await connection).close(); connection = null; loaded.clear(); }
    if (!connection) {
      loaded.clear();
      connection = createJsonRpcProcess(command, args, {
        env, timeoutMs,
        onNotification(method, params) {
          if (!params?.threadId) return;
          const observed = notifications.get(params.threadId) ?? [];
          if (['turn/started', 'turn/completed', 'item/completed', 'thread/archived'].includes(method)) {
            observed.push({ method, params }); notifications.set(params.threadId, observed);
          }
        },
        onRequest(method, params) {
          blockers.set(params?.threadId ?? '*', { method, reason: 'The native worker requires user input or approval' });
          throw goalError('GOAL_USER_INPUT_REQUIRED', 'Native worker approval requires an explicit user decision');
        },
      }).catch(error => { connection = null; throw error; });
    }
    return connection;
  }
  async function verifyModel(rpc) {
    if (modelVerified) return;
    let cursor = null;
    const seen = new Set();
    do {
      const page = await rpc.request('model/list', { cursor, includeHidden: true });
      const selected = page.data?.find(candidate => candidate.model === model);
      if (selected) {
        if (!selected.supportedReasoningEfforts?.some(option => option.reasoningEffort === effort)) {
          throw goalError('GOAL_MODEL_UNAVAILABLE', 'selected effort is not supported by the current model');
        }
        modelVerified = true; return;
      }
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw goalError('GOAL_NATIVE_UNVERIFIED', 'model pagination did not progress');
      seen.add(cursor);
    } while (cursor);
    throw goalError('GOAL_MODEL_UNAVAILABLE', 'selected model is absent from the current native catalog');
  }
  async function ensureLoaded(intent, journal, rpc, requireEmpty = false) {
    if (loaded.has(journal.threadId)) return;
    const verify = thread => {
      if (thread?.id !== journal.threadId || thread.cwd !== intent.cwd
        || thread.model && thread.model !== model || requireEmpty && (thread.turns?.length || thread.status?.type === 'active')) {
        throw goalError('GOAL_NATIVE_UNVERIFIED', 'saved native thread cannot be loaded with changed identity, model or unsubmitted work');
      }
    };
    const before = await rpc.request('thread/read', { threadId: journal.threadId, includeTurns: true });
    verify(before.thread);
    if (before.thread.status?.type === 'active') throw goalError('GOAL_NATIVE_UNVERIFIED', 'another live native execution owns the saved thread');
    const resumed = await rpc.request('thread/resume', { threadId: journal.threadId });
    verify(resumed.thread);
    if (resumed.model !== model) throw goalError('GOAL_NATIVE_UNVERIFIED', 'resumed native model differs from the selected model');
    loaded.add(journal.threadId);
  }
  async function nativeInput(intent) {
    if (goalDigest(intent.objective) !== intent.objectiveDigest || !path.isAbsolute(intent.cwd ?? '')) throw goalError('GOAL_RUNTIME_BINDING', 'native objective or cwd is invalid');
    const packet = await readGoalReference(intent.packet);
    const request = await readGoalReference(intent.request);
    return `Current assignment: complete unit ${intent.unit} through its public control plane, then return. The external goal supervisor owns the next unit.\n\n${intent.objective}\n\nLaunch intent: ${intent.id}\n\nImmutable handoff (${intent.packet.digest}):\n${packet.toString('utf8')}\n\nApproved request (${intent.request.digest}):\n${request.toString('utf8')}\n\nEnd of immutable input.`.trim();
  }
  function blocked(reason) {
    return { status: 'stopped', reason, resumeCondition: 'Resolve the native approval, authentication, limit or configuration condition and resume the same goal' };
  }
  async function observeSaved(intent, journal, rpc) {
    if (!journal) return { status: 'not-started', intentId: intent.id, verified: true };
    if (!journal.threadId) return { status: 'stopped', reason: 'Native thread creation is uncertain; no goal or work was submitted', resumeCondition: 'Provide verified user authority to adopt an exact idle native thread, then resume this goal' };
    if (journal.phase === 'thread-created') return { status: 'not-started', intentId: intent.id, verified: true };
    const input = await nativeInput(intent);
    const [{ thread }, { goal }] = await Promise.all([
      rpc.request('thread/read', { threadId: journal.threadId, includeTurns: true }),
      rpc.request('thread/goal/get', { threadId: journal.threadId }),
    ]);
    if (thread?.id !== journal.threadId || thread.cwd !== intent.cwd
      || goal?.threadId !== journal.threadId || goal.objective !== input) throw goalError('GOAL_NATIVE_UNVERIFIED', 'native thread, cwd or goal differs from the saved launch');
    const blocker = blockers.get(journal.threadId) ?? blockers.get('*');
    if (journal.receiptFailure) {
      const settled = await quiesce(intent, journal, rpc, `${intent.id}:unresolved-receipt`, journal.receiptFailure.reason);
      return settled.suspended ? { status: 'stopped', ...journal.receiptFailure } : { status: 'unknown', intentId: intent.id };
    }
    if (blocker || !['active', 'complete'].includes(goal.status)) {
      const reason = blocker ? `${blocker.reason}: ${blocker.method}` : `Native goal is ${goal.status}`;
      const result = await quiesce(intent, journal, rpc, `${intent.id}:blocked`, reason);
      return result.suspended ? blocked(reason) : { status: 'unknown', intentId: intent.id };
    }
    let turns = thread.turns ?? [];
    const matchesInput = turn => turn.items?.some(item => item.type === 'userMessage'
      && item.clientId === journal.clientId && item.content?.some(part => part.type === 'text' && part.text === input));
    if (!turns.some(matchesInput)) {
      const page = await rpc.request('thread/turns/list', { threadId: journal.threadId, itemsView: 'full', limit: 100 });
      turns = page.data ?? [];
    }
    const matches = turns.filter(matchesInput);
    if (matches.length !== 1) {
      if (turns.length && turns.every(turn => ended.has(turn.status)) && ['idle', 'notLoaded'].includes(thread.status?.type)) {
        const receiptFailure = {
          reason: 'Native submission ended without an exact request receipt; the saved launch cannot be verified',
          resumeCondition: 'Resolve and settle the recorded native launch through verified recovery before resuming this goal',
        };
        journal = { ...journal, receiptFailure, unresolvedTurnIds: turns.map(turn => turn.id) };
        await write(intent, journal);
        const settled = await quiesce(intent, journal, rpc, `${intent.id}:unresolved-receipt`, receiptFailure.reason);
        return settled.suspended ? { status: 'stopped', ...receiptFailure } : { status: 'unknown', intentId: intent.id };
      }
      return { status: 'unknown', intentId: intent.id };
    }
    const turn = matches[0];
    if (journal.turnId && journal.turnId !== turn.id) throw goalError('GOAL_NATIVE_UNVERIFIED', 'native request identity changed');
    const inputIndex = turn.items.findIndex(item => item.type === 'userMessage' && item.clientId === journal.clientId);
    const items = turn.items.slice(inputIndex + 1);
    const observed = notifications.get(journal.threadId) ?? [];
    for (const notification of observed) {
      if (notification.method === 'item/completed' && notification.params.turnId === turn.id
        && !items.some(item => item.id === notification.params.item?.id)) items.push(notification.params.item);
    }
    const workStarted = items.some(item => workTypes.has(item?.type));
    journal = { ...journal, turnId: turn.id, phase: 'started', output: items.filter(item => item?.type === 'agentMessage'),
      turnStatus: turn.status, nativeStatus: goal.status };
    await write(intent, journal);
    if (!workStarted) {
      if (ended.has(turn.status)) {
        const reason = 'Native turn ended without verifiable assistant or tool activity';
        const settled = await quiesce(intent, journal, rpc, `${intent.id}:no-work`, reason);
        return settled.suspended ? { status: 'stopped', reason, resumeCondition: 'Resolve the native turn failure and authorize recovery of this recorded launch before resuming' } : { status: 'unknown', intentId: intent.id };
      }
      return { status: 'unknown', intentId: intent.id };
    }
    const receipt = {
      intentId: intent.id, goalId: intent.goalId, unit: intent.unit, cwd: intent.cwd,
      objectiveDigest: intent.objectiveDigest, packetDigest: intent.packet.digest, requestDigest: intent.request.digest,
      // Native thread UUIDs are stable; start/read timestamps can differ for the same thread.
      sessionId: journal.threadId, incarnationId: journal.threadId,
      nativeGoalId: journal.threadId, nativeRequestId: turn.id, nativeStatus: goal.status,
      packetRead: true, workStarted: true, nativeObjectiveDigest: goalDigest(input), clientUserMessageId: journal.clientId,
    };
    await write(intent, { ...journal, verifiedReceipt: receipt });
    return { status: ended.has(turn.status) ? 'ended' : 'started', receipt };
  }
  async function observe(intent) {
    return locked(intent, async journal => {
      if (!journal || !journal.threadId || journal.phase === 'thread-created') return observeSaved(intent, journal, null);
      try { return await observeSaved(intent, journal, await client()); }
      catch (error) {
        if (['NATIVE_REQUEST_UNCERTAIN', 'NATIVE_CONNECTION_CLOSED'].includes(error.code)) return { status: 'unknown', intentId: intent.id };
        throw error;
      }
    });
  }
  async function start(intent) {
    return locked(intent, async journal => {
      const rpc = await client();
      if (journal && journal.phase !== 'thread-created') return observeSaved(intent, journal, rpc);
      const input = await nativeInput(intent);
      await verifyModel(rpc);
      if (!journal) {
        journal = { schema: 'harness.codex-goal-runtime/1', binding: binding(intent), intent, phase: 'creating', clientId: intent.id.slice(7) };
        await write(intent, journal);
        try {
          const response = await rpc.request('thread/start', { cwd: intent.cwd, model, config: { model_reasoning_effort: effort }, approvalPolicy, sandbox, ephemeral: false });
          const thread = response.thread;
          if (!text(thread?.id) || thread.cwd !== intent.cwd || !Number.isSafeInteger(thread.createdAt)
            || response.model !== model) throw goalError('GOAL_NATIVE_UNVERIFIED', 'created native thread is not bound to the selected cwd and model');
          journal = { ...journal, phase: 'thread-created', threadId: thread.id, createdAt: thread.createdAt };
          await write(intent, journal);
          loaded.add(journal.threadId);
        } catch (error) {
          if (error.code === 'NATIVE_REQUEST_UNCERTAIN' || error.code === 'NATIVE_CONNECTION_CLOSED') return observeSaved(intent, journal, null);
          throw error;
        }
      }
      await ensureLoaded(intent, journal, rpc, true);
      await rpc.request('thread/goal/set', { threadId: journal.threadId, objective: input, status: 'active', origin: 'user' });
      const { goal } = await rpc.request('thread/goal/get', { threadId: journal.threadId });
      if (goal?.objective !== input || goal.threadId !== journal.threadId || goal.status !== 'active') throw goalError('GOAL_NATIVE_UNVERIFIED', 'native goal creation is unverified');
      journal = { ...journal, phase: 'submitting' };
      await write(intent, journal);
      try {
        const response = await rpc.request('turn/start', { threadId: journal.threadId, model, effort,
          clientUserMessageId: journal.clientId, input: [{ type: 'text', text: input, text_elements: [] }] });
        if (!text(response.turn?.id)) throw goalError('GOAL_NATIVE_UNVERIFIED', 'native turn identity is missing');
        journal = { ...journal, turnId: response.turn.id };
        await write(intent, journal);
      } catch (error) {
        if (!['NATIVE_REQUEST_UNCERTAIN', 'NATIVE_CONNECTION_CLOSED'].includes(error.code)) throw error;
      }
      try { return await observeSaved(intent, journal, rpc); }
      catch (error) {
        if (['NATIVE_REQUEST_UNCERTAIN', 'NATIVE_CONNECTION_CLOSED'].includes(error.code)) return { status: 'unknown', intentId: intent.id };
        throw error;
      }
    });
  }
  async function owned(receipt, action) {
    const p = location({ goalId: receipt.goalId, id: receipt.intentId });
    const stored = JSON.parse(await readFile(p.file, 'utf8'));
    return locked(stored.intent, async journal => {
      if (journal.threadId !== receipt.sessionId || journal.threadId !== receipt.incarnationId
        || !journal.verifiedReceipt || goalDigest(receiptIdentity(journal.verifiedReceipt)) !== goalDigest(receiptIdentity(receipt))) throw goalError('GOAL_NATIVE_UNVERIFIED', 'cannot control a different native session or unverified receipt');
      return action(stored.intent, journal);
    });
  }
  async function quiesce(intent, journal, rpc, id, reason, controlStop) {
    await ensureLoaded(intent, journal, rpc);
    const input = await nativeInput(intent);
    const { goal } = await rpc.request('thread/goal/get', { threadId: journal.threadId });
    if (goal?.threadId !== journal.threadId || goal.objective !== input) throw goalError('GOAL_NATIVE_UNVERIFIED', 'cannot suspend an altered native goal');
    await write(intent, { ...journal, suspension: { id, reason, state: 'intent', ...(controlStop ? { controlStop } : {}) } });
    if (goal.status === 'active') await rpc.request('thread/goal/set', { threadId: journal.threadId, status: 'paused', origin: 'automatic' });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const { thread } = await rpc.request('thread/read', { threadId: journal.threadId, includeTurns: true });
      if (thread?.id !== journal.threadId || thread.cwd !== intent.cwd) throw goalError('GOAL_NATIVE_UNVERIFIED', 'cannot suspend an altered native session');
      const active = (thread.turns ?? []).filter(turn => turn.status === 'inProgress');
      if (!active.length && ['idle', 'notLoaded'].includes(thread.status?.type)) {
        const current = await rpc.request('thread/goal/get', { threadId: journal.threadId });
        if (current.goal?.status === 'active') throw goalError('GOAL_NATIVE_UNVERIFIED', 'native goal remained active during suspension');
        await write(intent, { ...journal, suspension: { id, reason, state: 'suspended', ...(controlStop ? { controlStop } : {}) } });
        return { suspended: true };
      }
      for (const turn of active) await rpc.request('turn/interrupt', { threadId: journal.threadId, turnId: turn.id });
      await delay(Math.min(pollMs, 100));
    }
    return { suspended: false };
  }
  async function suspend({ id, receipt, reason }) {
    if (!text(id) || !text(reason)) throw goalError('GOAL_RUNTIME_BINDING', 'suspension requires an id and reason');
    return owned(receipt, async (intent, journal) => {
      const rpc = await client();
      const { goal } = await rpc.request('thread/goal/get', { threadId: journal.threadId });
      const externalStop = !['active', 'complete'].includes(goal?.status) && journal.suspension?.id !== id;
      const controlStop = journal.suspension?.id === id ? journal.suspension.controlStop : externalStop
        ? { stopped: true, reason: `Native goal is ${goal?.status}`,
          resumeCondition: 'Resolve the native pause or limit and explicitly resume the approved goal' } : null;
      const result = await quiesce(intent, journal, rpc, id, reason, controlStop);
      return result.suspended && controlStop ? { ...result, ...controlStop } : result;
    });
  }
  async function release(receipt) {
    return owned(receipt, async (intent, journal) => {
      if (journal.suspension?.state !== 'suspended') throw goalError('GOAL_NATIVE_UNVERIFIED', 'release requires a quiescent worker');
      if (journal.released === true) return { released: true };
      const rpc = await client();
      await ensureLoaded(intent, journal, rpc);
      await write(intent, { ...journal, releaseIntent: true });
      await rpc.request('thread/archive', { threadId: journal.threadId });
      const { thread } = await rpc.request('thread/read', { threadId: journal.threadId, includeTurns: true });
      if (thread?.id !== journal.threadId || thread.cwd !== intent.cwd || thread.status?.type !== 'notLoaded'
        || thread.turns?.some(turn => turn.status === 'inProgress')) return { released: false };
      await write(intent, { ...journal, released: true });
      notifications.delete(journal.threadId); blockers.delete(journal.threadId); loaded.delete(journal.threadId);
      return { released: true };
    });
  }
  async function recoverThread({ intent, threadId, userInputRef }) {
    if (typeof authorizeRecovery !== 'function') throw goalError('GOAL_RECOVERY_AUTH_REQUIRED', 'native session adoption requires a configured user-provenance verifier');
    const authorization = await authorizeRecovery({ intent, threadId, userInputRef });
    if (authorization?.authorized !== true || authorization.threadId !== threadId || authorization.intentId !== intent.id
      || authorization.userInputRef !== userInputRef || !text(userInputRef)) throw goalError('GOAL_RECOVERY_AUTH_REQUIRED', 'native adoption is not authorized for this exact intent and thread');
    return locked(intent, async journal => {
      if (journal?.recovery?.kind === 'authorized-idle-thread-adoption' && journal.recovery.threadId === threadId
        && journal.recovery.userInputRef === userInputRef && journal.threadId === threadId) return { adopted: true, threadId };
      if (!journal || journal.phase !== 'creating' || journal.threadId) throw goalError('GOAL_RUNTIME_BINDING', 'only an uncertain thread creation can adopt an idle thread');
      const rpc = await client();
      const [{ thread }, { goal }] = await Promise.all([
        rpc.request('thread/read', { threadId, includeTurns: true }), rpc.request('thread/goal/get', { threadId }),
      ]);
      if (thread?.id !== threadId || thread.cwd !== intent.cwd || thread.model !== model || !Number.isSafeInteger(thread.createdAt)
        || !['idle', 'notLoaded'].includes(thread.status?.type) || !Array.isArray(thread.turns) || thread.turns.length || goal !== null) {
        throw goalError('GOAL_NATIVE_UNVERIFIED', 'adoption requires the exact authorized idle thread without a goal or previous turns');
      }
      await write(intent, { ...journal, phase: 'thread-created', threadId, createdAt: thread.createdAt,
        recovery: { kind: 'authorized-idle-thread-adoption', threadId, userInputRef } });
      return { adopted: true, threadId };
    });
  }
  async function dispose() {
    const current = connection;
    connection = null; loaded.clear();
    if (current) (await current).close();
  }
  return Object.freeze({
    contractVersion: 'harness.goal-supervisor-adapter/1',
    capabilities: ['native-goal', 'exact-receipt', 'fresh-context', 'observe-turn-end', 'idempotent-launch', 'owned-terminal-output'],
    async start(intent) {
      try { return await start(intent); }
      catch (error) {
        if (['NATIVE_RPC_ERROR', 'GOAL_MODEL_UNAVAILABLE', 'ENOENT'].includes(error.code)) return blocked(error.message);
        throw error;
      }
    },
    async observe(intent) {
      try { return await observe(intent); }
      catch (error) {
        if (['NATIVE_RPC_ERROR', 'ENOENT'].includes(error.code)) return blocked(error.message);
        throw error;
      }
    },
    suspend, release, recoverThread, dispose, close: dispose,
    async wait({ signal } = {}) { try { await delay(pollMs, undefined, { signal }); } catch (error) { if (error.name !== 'AbortError') throw error; } },
  });
}
