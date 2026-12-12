#!/usr/bin/env node
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAdapters } from './lib/adapters.mjs';
import { validateRuntimeProviders } from './lib/runtime-adapters.mjs';
import { authorizeGoalChange, createApprovedGoal, addGoalWork, createGoalStore, goalDigest, goalError, readGoalReference } from './lib/goal-store.mjs';
import { advanceGoal, resumeGoal, runGoalSupervisor, stopGoal } from './lib/goal-supervisor.mjs';
import { validateUnitResult } from './lib/report.mjs';

export async function runGoalCli(argv, { cwd = process.cwd(), signal, publish = () => {} } = {}) {
  let runtime;
  try {
    const [operation, id, ...rest] = argv;
    if (!['create', 'show', 'add-work', 'run', 'advance', 'recover', 'resume', 'stop'].includes(operation) || !id) throw goalError('CLI_USAGE', 'usage: goal <create|show|add-work|run|advance|recover|resume|stop> <id> --state-root <path> [--request <file>] [--adapters <module>]');
    const options = {};
    for (let n = 0; n < rest.length; n += 2) {
      if (!['--state-root', '--request', '--adapters'].includes(rest[n]) || !rest[n + 1] || options[rest[n]]) throw goalError('CLI_USAGE', 'invalid or duplicate goal option');
      options[rest[n]] = rest[n + 1];
    }
    if (!options['--state-root']) throw goalError('CLI_USAGE', 'an explicit --state-root is required');
    const stateRoot = path.resolve(cwd, options['--state-root']);
    const store = createGoalStore(stateRoot);
    const module = options['--adapters'] ? await import(pathToFileURL(path.resolve(cwd, options['--adapters'])).href) : null;
    async function adaptersForWork(work) {
      const core = createAdapters({ repositoryRoot: work.cwd });
      if (!module) return core;
      if (typeof module.createRuntimeAdapters !== 'function') throw goalError('ADAPTER_CONFIG_INVALID', 'adapter module must export createRuntimeAdapters');
      const providers = validateRuntimeProviders(await module.createRuntimeAdapters({ cwd: work.cwd, adapters: core }));
      return { ...core, ...providers };
    }
    let goal;
    if (operation === 'show') goal = await store.read(id);
    else if (['create', 'add-work', 'resume', 'stop'].includes(operation)) {
      if (!options['--request']) throw goalError('CLI_USAGE', 'this operation requires --request');
      const request = JSON.parse(await readFile(path.resolve(cwd, options['--request']), 'utf8'));
      const { provider } = await adaptersForWork({ cwd });
      if (operation === 'create') {
        if (request.id !== id) throw goalError('CLI_USAGE', 'request goal ID differs from command');
        goal = await createApprovedGoal({ store, request, provider });
      } else if (operation === 'add-work') goal = await addGoalWork({ store, goalId: id, request, provider });
      else if (operation === 'resume') goal = await resumeGoal({ store, goalId: id, reason: request.reason, approval: request.approval, provider });
      else goal = await stopGoal({ store, goalId: id, reason: request.reason, resumeCondition: request.resumeCondition, approval: request.approval, provider });
    } else {
      goal = await store.read(id);
      if (!goal) throw goalError('GOAL_NOT_FOUND', 'managed goal does not exist');
      let adapter;
      let verifiedRecovery;
      if (module?.createGoalAdapter) adapter = await module.createGoalAdapter({ stateRoot, goal, store, adaptersForWork });
      else {
        const policy = goal.policy?.session ?? goal.policy;
        if (policy?.provider === 'codex') {
          const { createCodexGoalRuntime } = await import('./lib/goal-codex-runtime.mjs');
          const { createGoalUnitAdapter } = await import('./lib/goal-unit-adapter.mjs');
          try {
            runtime = createCodexGoalRuntime({ stateRoot, model: policy.model, effort: policy.effort,
              command: policy.command ?? policy.argv?.[0] ?? 'codex',
              args: policy.args ?? (policy.argv?.length > 1 ? policy.argv.slice(1) : ['app-server']),
              sandbox: policy.sandbox ?? 'workspace-write', approvalPolicy: policy.approvalPolicy ?? 'on-request',
              authorizeRecovery: async ({ intent, threadId, userInputRef }) => {
                if (!verifiedRecovery || verifiedRecovery.intentId !== intent.id || verifiedRecovery.threadId !== threadId
                  || verifiedRecovery.userInputRef !== userInputRef) throw goalError('GOAL_RECOVERY_AUTH_REQUIRED', 'recovery requires exact verified user authorization');
                return { ...verifiedRecovery, authorized: true };
              },
              ...(policy.account ? { env: { ...process.env, CODEX_HOME: policy.account } } : {}) });
            adapter = createGoalUnitAdapter({ stateRoot, runtime, adaptersForWork, goalStore: store });
          } catch (error) {
            if (error.code !== 'GOAL_RUNTIME_CONFIG') throw error;
            adapter = { unavailableReason: error.message };
          }
        } else adapter = { unavailableReason: 'The configured provider has no captured goal runtime; configure an adapter with verified native goal and terminal-output ownership' };
      }
      adapter = { ...adapter, async executionContext(work) {
        const request = JSON.parse(await readGoalReference(work.request));
        const unitCli = fileURLToPath(new URL('./unit.mjs', import.meta.url));
        const skill = fileURLToPath(new URL('../skills/unit/SKILL.md', import.meta.url));
        const common = ['--state-root', stateRoot, '--project-root', work.projectRoot ?? work.cwd];
        const references = [{ path: unitCli, digest: goalDigest(await readFile(unitCli)) }];
        if (options['--adapters']) {
          const adapterPath = path.resolve(cwd, options['--adapters']);
          common.push('--adapters', adapterPath);
          references.push({ path: adapterPath, digest: goalDigest(await readFile(adapterPath)) });
        }
        const context = { cwd: work.cwd, unit: work.unit, kind: request.kind, driverSkill: skill, references,
          argvPrefix: [process.execPath, unitCli], commonArguments: common,
          progress: [process.execPath, unitCli, 'unit', 'progress', work.unit, ...common] };
        const suffix = ' Submit finish resultFields without successor or goalComplete. Append commonArguments to every control-plane invocation.';
        if (request.kind === 'ops') {
          if (!Array.isArray(request.observations) || !request.observations.length) throw goalError('GOAL_INVALID', 'ops requires approved observations');
          context.observations = [];
          const directory = path.join(stateRoot, 'managed-goals', goal.id, 'execution-inputs');
          await mkdir(directory, { recursive: true });
          for (const observation of request.observations) {
            const content = `${JSON.stringify({ id: observation.id })}\n`;
            const digest = goalDigest(content);
            const ref = { path: path.join(directory, `${digest.slice(7)}.json`), digest };
            try { await writeFile(ref.path, content, { flag: 'wx', mode: 0o600 }); }
            catch (error) { if (error.code !== 'EEXIST') throw error; await readGoalReference(ref); }
            references.push(ref);
            context.observations.push({ id: observation.id, args: ref,
              argv: [process.execPath, unitCli, 'unit', 'effect', work.unit, '--effect', 'file.read', '--args', ref.path, ...common] });
          }
          context.instruction = 'Read driverSkill, inspect progress and execute each approved observation argv. Ops finishes from actual file.read E0 receipts and does not run scope, acceptance gates or delivery.' + suffix;
        } else if (request.kind === 'review') {
          context.review = [process.execPath, unitCli, 'unit', 'stage', 'open', work.unit, 'review', ...common];
          context.instruction = 'Read driverSkill, inspect progress, open review and submit its independent StageOutput for the approved target. Review finishes from the applied review result and does not run acceptance gates or delivery.' + suffix;
        } else {
          context.scope = [process.execPath, unitCli, 'unit', 'stage', 'open', work.unit, 'scope', ...common];
          context.instruction = 'Read driverSkill, inspect progress, open the current stage, submit its StageOutput and run acceptance.' + suffix;
        }
        return context;
      } };
      if (operation === 'recover') {
        if (!options['--request']) throw goalError('CLI_USAGE', 'recover requires --request');
        const request = JSON.parse(await readFile(path.resolve(cwd, options['--request']), 'utf8'));
        const owner = await store.claim(id);
        try {
          goal = await store.read(id);
          const { provider } = await adaptersForWork({ cwd: goal.launch?.cwd ?? cwd });
          await authorizeGoalChange(provider, id, 'goal.recover', request);
          const requestDigest = goalDigest(request);
          if (!goal.history.some(h => h.action === 'recover' && h.digest === requestDigest)) {
            if (goal.state !== 'Stopped' || goal.launch?.status !== 'intent' || request.intentId !== goal.launch.id
              || request.expectedRevision !== undefined && request.expectedRevision !== goal.revision
              || typeof request.threadId !== 'string' || !request.threadId) throw goalError('GOAL_RECOVERY_INVALID', 'recovery requires the current stopped goal and its exact unresolved intent');
            if (typeof adapter.recoverThread !== 'function') throw goalError('GOAL_CAPABILITY_MISSING', 'configured runtime does not support verified native thread recovery');
            verifiedRecovery = { intentId: goal.launch.id, threadId: request.threadId, userInputRef: request.approval.userInputRef };
            const adopted = await adapter.recoverThread({ intent: goal.launch, threadId: request.threadId, userInputRef: request.approval.userInputRef });
            if (adopted?.adopted !== true || adopted.threadId !== request.threadId) throw goalError('GOAL_RECOVERY_UNVERIFIED', 'native thread recovery is unverified');
            owner.assertHeld();
            goal = await store.update(id, current => ({ ...current, revision: current.revision + 1,
              history: [...current.history, { action: 'recover', digest: requestDigest, intentId: request.intentId,
                threadId: request.threadId, approval: request.approval }] }), goal.revision);
          }
        } finally { await owner.close(); }
      } else goal = operation === 'advance' ? await advanceGoal({ store, goalId: id, adapter })
        : await runGoalSupervisor({ store, goalId: id, adapter, signal, onEvent: async event => {
          const report = ['unit-transferred', 'unit-finished'].includes(event.type)
            ? (await readGoalReference(event.resultRef)).toString('utf8') : null;
          if (report !== null) validateUnitResult(report);
          await publish(event, report);
        } });
    }
    if (!goal) throw goalError('GOAL_NOT_FOUND', 'managed goal does not exist');
    return { code: operation === 'recover' ? 0 : ['Stopped', 'Blocked'].includes(goal.state) || goal.publicationFailure ? 3 : 0,
      goal, ...(operation === 'recover' ? { nextAction: 'Resume the same approved goal through goal resume' } : {}) };
  } catch (error) {
    return { code: error.code === 'CLI_USAGE' ? 2 : 3, error: error.code ?? 'GOAL_FAILED', message: error.message };
  } finally { await runtime?.dispose?.(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const result = await runGoalCli(process.argv.slice(2), { signal: abort.signal,
    publish: (event, report) => process.stdout.write(`EVENT ${JSON.stringify(event)}\n${report === null ? '' : `${report.trimEnd()}\n`}`) });
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
  process.exitCode = result.code;
}
