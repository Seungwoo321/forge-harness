import { runWatchCli } from './lifecycle-watch-cli.mjs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { createAdapters } from './adapters.mjs';
import { formatCliResult } from './report.mjs';
import { inspectFreshJobStartupStatus } from './fresh-session-job.mjs';
import { openSqliteWorkState } from './sqlite-work-state.mjs';
import { inspectLegacyWriterCustody } from './legacy-writer-custody.mjs';
import { inventoryLegacyWorkState } from './work-state-inventory.mjs';
import { parseUnitArgs, runUnitCli } from './unit-driver.mjs';

const operations = { git: ['inspectUnit'], gates: ['describe'], tracker: ['read', 'project'], effect: ['execute', 'verify'], checkpoint: ['createCheckpoint', 'inspectChanges'] };

export async function runPublicUnitCli(argv, { cwd = process.cwd(), contractsDir } = {}) {
  try {
    if(argv[0]==='work-state'){
      const custodyUsage='Usage: work-state writer-custody --state-root <absolute-directory> (read-only rehearsal)';
      if(argv[1]==='writer-custody'){
        if(argv.length===3&&argv[2]==='--help')return formatCliResult({code:0,summary:custodyUsage});
        if(argv.length!==4||argv[2]!=='--state-root'||!path.isAbsolute(argv[3]))return formatCliResult({code:2,summary:custodyUsage});
        try{
          const writerCustody=await inspectLegacyWriterCustody(argv[3]);
          return formatCliResult({code:0,summary:'Observed writer evidence; custody remains unproven',details:{writerCustody}});
        }catch(error){
          const failure=error.code==='ENOENT'?'LEGACY_WRITER_CUSTODY_INPUT_MISSING':
            ['LEGACY_WRITER_CUSTODY_CHANGED','WORK_STATE_INVENTORY_CHANGED'].includes(error.code)?'LEGACY_WRITER_CUSTODY_CHANGED':
              ['LEGACY_WRITER_CUSTODY_INVALID','WORK_STATE_INVENTORY_INVALID'].includes(error.code)?'LEGACY_WRITER_CUSTODY_MALFORMED':
                'LEGACY_WRITER_CUSTODY_UNAVAILABLE';
          return formatCliResult({code:4,summary:'Writer custody rehearsal unavailable',details:{error:failure}});
        }
      }
      const startupUsage='Usage: work-state startup-status --state-db <absolute-file> --job-id <job-id> (read-only)';
      if(argv[1]==='startup-status'){
        if(argv.length===3 && argv[2]==='--help')return formatCliResult({code:0,summary:startupUsage});
        if(argv.length!==6 || argv[2]!=='--state-db' || !path.isAbsolute(argv[3]) || argv[4]!=='--job-id'
           || !/^job:[a-f0-9]{64}$/.test(argv[5]))return formatCliResult({code:2,summary:startupUsage});
        let store;
        try{
          store=await openSqliteWorkState(argv[3],{readOnly:true});
          const startup=inspectFreshJobStartupStatus(store,argv[5]);
          return formatCliResult({code:0,summary:'Observed recorded startup status without writes',details:{startup}});
        }catch(error){
          const failure=error.code==='ENOENT'?'WORK_STATE_STARTUP_DB_MISSING':
            error.code==='SQLITE_STATE_UNSUPPORTED'?'SQLITE_STATE_UNSUPPORTED':'WORK_STATE_STARTUP_STATUS_UNAVAILABLE';
          return formatCliResult({code:4,summary:'Startup status could not be verified',details:{error:failure}});
        }finally{store?.close();}
      }
      const usage='Usage: work-state inventory --state-root <absolute-directory> (read-only; does not initialize or migrate SQLite)';
      if(argv.length===2 && argv[1]==='--help')return formatCliResult({code:0,summary:usage,details:{startupStatus:startupUsage,writerCustody:custodyUsage}});
      if(argv.length!==4 || argv[1]!=='inventory' || argv[2]!=='--state-root' || !path.isAbsolute(argv[3]))return formatCliResult({code:2,summary:usage});
      try {
        const inventory=await inventoryLegacyWorkState(argv[3]);
        return formatCliResult({code:0,summary:'Observed legacy work state without writes',details:{inventory}});
      } catch(error) {
        const failure=error.code==='ENOENT'?'WORK_STATE_INVENTORY_ROOT_MISSING':error.code??'WORK_STATE_INVENTORY_INVALID';
        return formatCliResult({code:4,summary:'Legacy work-state observation failed',details:{error:failure}});
      }
    }
    const { options, positional } = parseUnitArgs(argv);
    if (positional[0] === 'unit' && positional[1] === 'watch') return await runWatchCli({positional,options,cwd});
    const core = createAdapters({ repositoryRoot: cwd });
    let providers = {};
    if (options.adapters) {
      const module = await import(pathToFileURL(path.resolve(cwd, options.adapters)).href);
      if (typeof module.createRuntimeAdapters !== 'function') throw new TypeError('adapter module must export createRuntimeAdapters');
      providers = await module.createRuntimeAdapters({ cwd, adapters: core, options, argv });
      if (!providers || typeof providers !== 'object' || Array.isArray(providers)
        || Object.keys(providers).some(key => !['git', 'gates', 'tracker', 'sessionRunner', 'repository', 'provider', 'effect', 'effectContext', 'processIdentity', 'checkpoint'].includes(key))) {
        throw new TypeError('runtime providers may register only git, gates, tracker, sessionRunner, repository, provider, effect, effectContext, processIdentity, and checkpoint');
      }
      if(providers.processIdentity!==undefined&&typeof providers.processIdentity!=='function')throw new TypeError('runtime processIdentity provider must be a function');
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
    }
    const { sessionRunner, ...injected } = providers;
    const session = createAdapters({ sessionRunner }).session;
    const output = await runUnitCli(argv, { cwd, contractsDir, adapters: Object.freeze({ ...core, ...injected, session }) });
    const result = JSON.parse(output.split(/\r?\n/).findLast(line => line.startsWith('RESULT ')).slice(7));
    // A finalize run inside the owner session cannot close it, so it hands the close to the same detached finalizer.
    // A bounded-wait finalize is already that survivor and keeps retrying itself.
    const handOff = argv[1] === 'finalize' && result.externalFinalizerRequired === true && options.wait === undefined;
    if (argv[0] === 'unit' && (['finish', 'session-stop', 'session-return'].includes(argv[1]) || handOff) && result.finalizePending && options.adapters) {
      const directory = path.join(result.stateRoot, 'units', argv[2]);
      await mkdir(directory, { recursive: true });
      // The detached finalizer keeps re-observing a pending delivery for up to two hours, so a busy owner still receives the
      // result and the finished session closes without someone rerunning finalize.
      const arguments_ = [fileURLToPath(new URL('../unit.mjs', import.meta.url)), 'unit', 'finalize', argv[2], '--adapters', path.resolve(cwd, options.adapters), '--wait', '7200', '--interval', '30'];
      for (const key of ['state-root', 'project-root']) if (options[key]) arguments_.push(`--${key}`, path.resolve(cwd, options[key]));
      await core.detach(process.execPath, arguments_, { cwd, logPath: path.join(directory, 'finalization.log') });
    }
    return output;
  } catch (error) {
    return formatCliResult({ code: error.code === 'CLI_USAGE' ? 2 : 4, summary: 'Runtime adapter configuration failed', details: { error: error.code ?? 'ADAPTER_CONFIG_INVALID', message: error.message } });
  }
}
