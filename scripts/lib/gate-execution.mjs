import { createGateSnapshot } from './gate-snapshot.mjs';
import { gateFingerprint } from './evidence.mjs';
import { link, lstat, mkdir, open, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

const invalid = message => Object.assign(new Error(message),{code:'GATE_SNAPSHOT_INVALID'});
const signature = stat => [stat.dev,stat.ino,stat.mode,stat.size,stat.ctimeNs].join(':');

// Capture live inputs independently of the provider, including metadata that survives a byte restore.
export async function captureGateInputs({ files, sourceRoot }) {
  if (!path.isAbsolute(sourceRoot ?? '') || !Array.isArray(files) || !files.length) throw invalid('gate input files and source root are required');
  const root = await realpath(sourceRoot);
  const observed = new Map();
  const seen = new Set();
  for (const file of files) {
    const name = file?.path;
    if (typeof name !== 'string' || !name || path.isAbsolute(name) || name.includes('\\') || name.includes('\0')
      || name.split('/').some(part => !part || part === '.' || part === '..') || seen.has(name) || file.content === undefined) throw invalid('gate input path or content is invalid');
    seen.add(name);
    const sourceFile = path.join(root, name);
    const mode = file.mode === undefined ? 0 : typeof file.mode === 'string' && /^[0-7]+$/.test(file.mode) ? parseInt(file.mode, 8) : file.mode;
    if (!Number.isSafeInteger(mode) || mode < 0) throw invalid('gate input mode is invalid');
    const expectedLink = (mode & 0o170000) === 0o120000;
    const before = await lstat(sourceFile, { bigint: true });
    if (await realpath(path.dirname(sourceFile)) !== path.dirname(sourceFile)
      || !expectedLink && await realpath(sourceFile) !== sourceFile) throw invalid('gate input traverses an undeclared symbolic link');
    if (expectedLink ? !before.isSymbolicLink() : !before.isFile() || before.nlink !== 1n) throw invalid('gate input type or link count differs from its declaration');
    const bytes = expectedLink ? Buffer.from(await readlink(sourceFile)) : await readFile(sourceFile);
    const after = await lstat(sourceFile, { bigint: true });
    if (signature(before) !== signature(after) || !bytes.equals(Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content)))
      || !expectedLink && (after.nlink !== 1n || file.mode !== undefined && (Number(after.mode) & 0o111) !== (mode & 0o111))) throw invalid('declared gate input differs from the live source');
    observed.set(sourceFile, signature(after));
    for (let directory = path.dirname(sourceFile);; directory = path.dirname(directory)) {
      const current = signature(await lstat(directory, { bigint: true }));
      if (observed.has(directory) && observed.get(directory) !== current) throw invalid('gate input directory changed during observation');
      observed.set(directory, current);
      if (directory === root) break;
    }
  }
  return async () => {
    for (const [file, expected] of observed) {
      if (signature(await lstat(file, { bigint: true })) !== expected) throw invalid('live gate input changed after observation');
    }
  };
}

export async function executeCapturedGate({gate,directory,sourceRoot,command,platform=process.platform}) {
  if (!Array.isArray(gate?.command) || !gate.command.length || gate.command.some(value=>typeof value !== 'string' || !value || value.includes('\0'))
    || !path.isAbsolute(sourceRoot ?? '') || typeof command !== 'function') throw Object.assign(new TypeError('snapshot execution requires an exact command and source root'),{code:'GATE_SNAPSHOT_INVALID'});
  const captured={...gate,command:[...gate.command],files:gate.files?.map(file=>({...file,content:Buffer.isBuffer(file.content) ? Buffer.from(file.content) : file.content})),...(gate.outputDirectories ? {outputDirectories:[...gate.outputDirectories]} : {})};
  const fingerprint = gateFingerprint(captured);
  if (!fingerprint) throw Object.assign(new TypeError('snapshot execution requires fingerprinted inputs'),{code:'GATE_SNAPSHOT_INVALID'});
  const source=await realpath(sourceRoot), parent=await realpath(directory);
  const relative=path.relative(source,parent);
  if (!relative || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) throw Object.assign(new Error('snapshot must be outside the live source tree'),{code:'GATE_SNAPSHOT_INVALID'});
  const temporaryDirectory='.forge-gate-tmp';
  if (captured.files.some(file=>file.path===temporaryDirectory || file.path.startsWith(`${temporaryDirectory}/`))) throw invalid('reserved gate temporary directory overlaps input');
  const snapshot=await createGateSnapshot({directory,files:captured.files,outputDirectories:[...(captured.outputDirectories ?? []),temporaryDirectory]});
  const isolatedRoot=await realpath(snapshot.root);
  try {
    const assertSource = await captureGateInputs({files:captured.files,sourceRoot:source});
    let binary,args;
    if (platform === 'darwin') {
      const runtimePaths=captured.config?.runtimePaths ?? [];
      if (!Array.isArray(runtimePaths) || runtimePaths.some(value=>typeof value!=='string' || !path.isAbsolute(value))) throw invalid('runtime paths must be absolute tool locations');
      const roots=[isolatedRoot,'/System','/usr','/bin','/sbin','/dev','/Library/Apple','/private/preboot','/private/var/db/dyld','/opt/homebrew/Cellar','/opt/homebrew/opt',path.dirname(path.dirname(await realpath(process.execPath)))];
      for (const value of runtimePaths) {
        const root=await realpath(value), relative=path.relative(root,source);
        if (!relative || relative!=='..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) throw invalid('runtime tool location contains the live source');
        roots.push(root);
      }
      const profile=`(version 1)(allow default)(deny file-read-data file-write*)(allow file-read-data (literal "/") ${roots.map(root=>`(subpath ${JSON.stringify(root)})`).join(' ')})(allow file-write* (literal "/dev/null") (subpath ${JSON.stringify(isolatedRoot)}))(deny file-read* file-write* (subpath ${JSON.stringify(source)}))`;
      binary='/usr/bin/sandbox-exec';args=['-p',profile,...captured.command];
    } else if (platform === 'linux') {
      binary='bwrap';args=['--die-with-parent','--unshare-all','--proc','/proc','--dev','/dev','--tmpfs','/tmp'];
      for (const root of ['/usr','/bin','/sbin','/lib','/lib64','/etc']) {
        try { await lstat(root); args.push('--ro-bind',root,root); } catch (error) { if (error.code!=='ENOENT') throw error; }
      }
      const runtimePaths=captured.config?.runtimePaths ?? [];
      if (!Array.isArray(runtimePaths) || runtimePaths.some(value=>typeof value!=='string' || !path.isAbsolute(value))) throw invalid('runtime paths must be absolute tool locations');
      for (const value of runtimePaths) {
        const root=await realpath(value), relative=path.relative(root,source);
        if (!relative || relative!=='..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) throw invalid('runtime tool location contains the live source');
        args.push('--ro-bind',root,root);
      }
      args.push('--tmpfs',source,'--bind',isolatedRoot,'/workspace','--chdir','/workspace','--',...captured.command);
    } else throw Object.assign(new Error('no supported snapshot isolation backend'),{code:'GATE_SNAPSHOT_UNSUPPORTED'});
    const result=await command(binary,args,{cwd:snapshot.root,env:{TMPDIR:platform==='linux'?`/workspace/${temporaryDirectory}`:path.join(snapshot.root,temporaryDirectory),OPENSSL_CONF:'/dev/null'}});
    await assertSource();
    await snapshot.assertUnchanged();
    return {...result,inputFingerprint:fingerprint};
  } finally { await snapshot.cleanup(); }
}

export function capturedGateReport({gate,execution,reportPath}) {
  if (!execution || execution.inputFingerprint !== gateFingerprint(gate) || typeof execution.stdout !== 'string'
    || typeof reportPath !== 'string' || !reportPath) throw invalid('captured gate execution does not match its input');
  let exit = Number.isInteger(execution.exitCode) && !execution.signal ? execution.exitCode : 2;
  let parsed={};
  if (gate.resultFormat === 'json') {
    try { parsed=JSON.parse(execution.stdout); } catch { parsed=null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || typeof parsed.ok !== 'boolean' || !Array.isArray(parsed.covers) || parsed.covers.some(id=>typeof id !== 'string' || !id)) {
      parsed={ok:false,covers:[],failureClass:'harness'};
      if (exit === 0) exit=1;
    }
  } else if (gate.resultFormat !== undefined && gate.resultFormat !== 'text') throw invalid('unsupported captured gate output format');
  return {exit,ok:exit === 0 && (gate.resultFormat === 'json' ? parsed.ok : true),report:execution.stdout,reportPath,
    covers:gate.resultFormat === 'json' && exit === 0 ? parsed.covers : [],
    ...(parsed.judge !== undefined ? {judge:parsed.judge} : {}),
    ...(exit !== 0 ? {failureClass:parsed.failureClass ?? 'unknown'} : {}),
    execution:{kind:'isolated-snapshot-v1',fingerprint:execution.inputFingerprint}};
}

export async function persistCapturedReport({stateRoot,unit,content}) {
  if (!path.isAbsolute(stateRoot ?? '') || typeof unit !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(unit)
    || unit === '..' || typeof content !== 'string') throw invalid('captured report path or content is invalid');
  const directory=path.join(stateRoot,'units',unit,'gate-reports');await mkdir(directory,{recursive:true,mode:0o700});
  const file=path.join(directory,`${createHash('sha256').update(content).digest('hex')}.log`);
  const temporary=`${file}.tmp-${randomUUID()}`;
  try {
    const handle=await open(temporary,'wx',0o600);
    try {await handle.writeFile(content);await handle.sync();} finally {await handle.close();}
    try { await link(temporary,file); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!(await lstat(file)).isFile() || await readFile(file,'utf8') !== content) throw invalid('existing captured report content differs');
    }
    const dir=await open(directory,'r');try {await dir.sync();} finally {await dir.close();}
  } finally {await rm(temporary,{force:true});}
  return file;
}
