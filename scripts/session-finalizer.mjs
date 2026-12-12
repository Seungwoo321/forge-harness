#!/usr/bin/env node
import { createUnitStateStore } from './lib/unit-state.mjs';
import { sessionFinalizationDigest } from './lib/session-finalization.mjs';
import { runPublicUnitCli } from './lib/runtime-adapters.mjs';
import { formatCliResult } from './lib/report.mjs';

const payload = JSON.parse(process.argv[2]);
const { unit, stateRoot, cwd, projectRoot, adapterModule, token, planDigest } = payload;
const store = createUnitStateStore(stateRoot);
let output;
try {
  // The launcher holds the unit lock until this exact child identity is durable.
  await store.withLock(unit, record => {
    const plan = record.sessionFinalization;
    if (!plan || plan.launch?.pid !== process.pid || plan.launch.token !== token
      || plan.launch.planDigest !== planDigest || sessionFinalizationDigest(plan) !== planDigest) {
      throw Object.assign(new Error('finalizer launch identity or plan changed'), { code: 'SESSION_FINALIZATION_STALE' });
    }
  });
  const argv = ['unit', 'finalize', unit, '--state-root', stateRoot, '--project-root', projectRoot];
  if (adapterModule) argv.push('--adapters', adapterModule);
  output = await runPublicUnitCli(argv, { cwd, finalizationPlanDigest: planDigest });
} catch (error) {
  output = formatCliResult({ code: 3, summary: 'Session finalization remains unverified',
    details: { error: error.code ?? 'FINALIZER_FAILED', message: error.message } });
}
const result = JSON.parse(output.slice(output.lastIndexOf('RESULT ') + 7));
await new Promise((resolve, reject) => process.stdout.write(`${output}\n`, error => error ? reject(error) : resolve()));
await store.update(unit, record => {
  const plan = record.sessionFinalization;
  if (plan?.launch?.token !== token || plan.launch.pid !== process.pid) return record;
  return { ...record, sessionFinalization: { ...plan, launch: { ...plan.launch,
    status: result.code === 0 ? 'completed' : 'pending', exitCode: result.code, result } } };
});
process.exitCode = result.code;
