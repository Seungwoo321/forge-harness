import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAdapters } from './adapters.mjs';
import { formatCliResult } from './report.mjs';
import { getStateRoot, parseUnitArgs, runUnitCli } from './unit-driver.mjs';
import { createUnitStateStore } from './unit-state.mjs';
import { launchSessionFinalization } from './session-finalization.mjs';

const operations = { git: ['inspectUnit'], gates: ['describe'], tracker: ['read', 'project'], effect: ['execute', 'verify'] };

export function validateRuntimeProviders(providers) {
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)
    || Object.keys(providers).some(key => !['git', 'gates', 'tracker', 'sessionRunner', 'repository', 'provider', 'effect', 'effectContext'].includes(key))) {
    throw new TypeError('runtime providers may register only git, gates, tracker, sessionRunner, repository, provider, effect, and effectContext');
  }
  if ((providers.effect !== undefined || providers.effectContext !== undefined)
    && (!providers.effect || typeof providers.effectContext !== 'function')) {
    throw new TypeError('runtime effect and effectContext must be registered together');
  }
  for (const [name, methods] of Object.entries(operations)) {
    if (providers[name] !== undefined && !methods.every(method => typeof providers[name]?.[method] === 'function')) {
      throw new TypeError(`runtime ${name} provider requires ${methods.join(', ')}`);
    }
  }
  if (providers.provider !== undefined && typeof providers.provider?.verifyUserInput !== 'function') {
    throw new TypeError('runtime provider requires verifyUserInput');
  }
  return providers;
}

export async function runPublicUnitCli(argv, { cwd = process.cwd(), contractsDir, finalizationPlanDigest } = {}) {
  try {
    const { options, positional } = parseUnitArgs(argv);
    const core = createAdapters({ repositoryRoot: cwd });
    let providers = {};
    if (options.adapters) {
      const module = await import(pathToFileURL(path.resolve(cwd, options.adapters)).href);
      if (typeof module.createRuntimeAdapters !== 'function') throw new TypeError('adapter module must export createRuntimeAdapters');
      providers = validateRuntimeProviders(await module.createRuntimeAdapters({ cwd, adapters: core }));
    }
    const { sessionRunner, ...injected } = providers;
    const session = createAdapters({ sessionRunner }).session;
    const adapters = Object.freeze({ ...core, ...injected, session });
    const launchFinalizer = async unit => {
      const stateRoot = await getStateRoot(options, cwd, adapters);
      return launchSessionFinalization({ stateRoot, store: createUnitStateStore(stateRoot), unit, cwd,
        projectRoot: path.resolve(cwd, options['project-root'] ?? '.'),
        adapterModule: options.adapters ? path.resolve(cwd, options.adapters) : undefined, adapters });
    };
    if (!finalizationPlanDigest && positional[0] === 'unit' && positional[1] === 'finalize' && positional.length === 3) {
      const stateRoot = await getStateRoot(options, cwd, adapters);
      const record = await createUnitStateStore(stateRoot).read(positional[2]);
      if (record?.sessionFinalization && !record.sessionFinalization.closeReceipt && ['Closed', 'Stopped'].includes(record.state)) {
        const finalizer = await launchFinalizer(positional[2]);
        return formatCliResult({ code: 3, summary: finalizer.status === 'running'
          ? 'Exact owner closure is supervised by a separate process' : 'Exact owner closure remains pending',
          details: { state: record.state, finalizePending: true, finalizer } });
      }
    }
    const output = await runUnitCli(argv, { cwd, contractsDir, adapters, finalizationPlanDigest });
    const response = JSON.parse(output.slice(output.lastIndexOf('RESULT ') + 7));
    if (!finalizationPlanDigest && response.finalizePending === true && positional[0] === 'unit') {
      const unit = positional[1] === 'stage' ? positional[3] : positional[2];
      const finalizer = await launchFinalizer(unit);
      const { code, summary, ...details } = response;
      return formatCliResult({ code, summary, details: { ...details, finalizer } });
    }
    return output;
  } catch (error) {
    return formatCliResult({ code: error.code === 'CLI_USAGE' ? 2 : 4, summary: 'Runtime adapter configuration failed', details: { error: error.code ?? 'ADAPTER_CONFIG_INVALID', message: error.message } });
  }
}
