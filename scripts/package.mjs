import { createHash } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdapters } from './lib/adapters.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootFiles = ['LICENSE', 'README.md', 'package.json'];
const directories = [
  '.agents', '.claude-plugin', '.codex-plugin', 'assets', 'docs', 'examples', 'hooks', 'skills',
  'scripts',
];
const generatedDirectories = new Set([
  '.git', '.local', '.cache', '.next', '.pytest_cache', '.turbo', '__pycache__',
  'build', 'coverage', 'dist', 'node_modules', 'out', 'target', 'test-results', 'tmp',
]);
const generatedFiles = new Set(['.DS_Store']);

function comparePaths(left, right) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function validRelativePath(relative) {
  return relative && !path.isAbsolute(relative)
    && relative.split(path.sep).every(part => part && part !== '.' && part !== '..');
}

// Use the tracked list as the inventory. Walking the working tree would silently
// omit deleted tracked files and might copy private files next to the sources.
function distributionPaths(tracked) {
  const files = new Set(rootFiles);
  for (const relative of tracked) {
    const parts = relative.split('/');
    if (!directories.includes(parts[0])) continue;
    if (parts.some(name => generatedDirectories.has(name)) ||
        generatedFiles.has(parts.at(-1)) || relative.endsWith('.test.mjs')) continue;
    files.add(relative);
  }
  return [...files].sort(comparePaths);
}

async function copyInputs(sourceRoot, stagingRoot, tracked) {
  const checked = new Set();
  for (const relative of distributionPaths(tracked)) {
    const parts = relative.split('/');
    if (!validRelativePath(parts.join(path.sep))) throw new Error(`invalid package path: ${relative}`);
    if (!tracked.has(relative)) throw new Error(`untracked package input: ${relative}`);
    let parent = sourceRoot;
    for (const part of parts.slice(0, -1)) {
      parent = path.join(parent, part);
      if (checked.has(parent)) continue;
      if (!(await lstat(parent)).isDirectory()) throw new Error(`expected real directory: ${relative}`);
      checked.add(parent);
    }
    const source = path.join(sourceRoot, ...parts);
    const metadata = await lstat(source);
    if (!metadata.isFile()) throw new Error(`expected regular file: ${relative}`);
    const destination = path.join(stagingRoot, ...parts);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(source, destination);
    await chmod(destination, metadata.mode & 0o111 ? 0o755 : 0o644);
  }
}

async function requirePackagePath(packageRoot, raw, wantsDirectory) {
  const relative = raw.replace(/\/$/, '');
  if (!validRelativePath(relative)) throw new Error(`invalid manifest package path: ${raw}`);
  const file = path.join(packageRoot, relative);
  const metadata = await lstat(file);
  if (metadata.isSymbolicLink() || (wantsDirectory ? !metadata.isDirectory() : !metadata.isFile())) {
    throw new Error(`manifest package path missing or has wrong type: ${raw}`);
  }
}

async function assertPackageContent(packageRoot) {
  for (const item of directories) await requirePackagePath(packageRoot, item, true);
  for (const item of [
    '.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'hooks/hooks.json',
    'scripts/codex-hooks.json', 'scripts/continuity-hooks.json', 'docs/spec.md', 'scripts/unit.mjs', 'scripts/lib/unit-driver.mjs',
  ]) await requirePackagePath(packageRoot, item, false);
}

async function inventoryPackage(packageRoot) {
  const entries = [];
  async function collect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const relative = path.relative(packageRoot, file).split(path.sep).join('/');
      const metadata = await lstat(file);
      if (metadata.isSymbolicLink()) throw new Error(`staged package contains a symlink: ${relative}`);
      if (metadata.isDirectory()) {
        if (generatedDirectories.has(entry.name)) throw new Error(`staged package contains build output: ${relative}`);
        await collect(file);
      } else if (metadata.isFile()) {
        if (generatedFiles.has(entry.name) || entry.name.endsWith('.test.mjs')) throw new Error(`staged package contains test/build output: ${relative}`);
        entries.push({ path: relative, mode: metadata.mode & 0o111 ? '100755' : '100644', bytes: await readFile(file) });
      } else throw new Error(`staged package contains a special file: ${relative}`);
    }
  }
  await collect(packageRoot);
  entries.sort((left, right) => comparePaths(left.path, right.path));
  return entries;
}

function packageDigest(entries) {
  const digest = createHash('sha256');
  let totalBytes = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path);
    const mode = Buffer.from(entry.mode);
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(name.length));
    digest.update(size).update(name).update(mode);
    size.writeBigUInt64BE(BigInt(entry.bytes.length));
    digest.update(size).update(entry.bytes);
    totalBytes += entry.bytes.length;
  }
  return { digest: digest.digest('hex'), totalBytes };
}

export async function createPackage({ sourceRoot = root, destination, tracked }) {
  if (!(tracked instanceof Set)) throw new Error('tracked package inputs are required');
  const source = await realpath(sourceRoot);
  const packageMetadata = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
  if (packageMetadata.name !== 'forge-harness' || typeof packageMetadata.version !== 'string' || !packageMetadata.version.trim()) {
    throw new Error('package metadata requires the Forge name and version');
  }
  const target = path.resolve(destination);
  if (target === source || directories.some(dir => target.startsWith(path.join(source, dir) + path.sep))) {
    throw new Error('package output overlaps source inputs');
  }
  await mkdir(path.dirname(target), { recursive: true });
  const resolved = path.join(await realpath(path.dirname(target)), path.basename(target));
  if (resolved === source || source.startsWith(resolved + path.sep)
      || directories.some(dir => resolved === path.join(source, dir) || resolved.startsWith(path.join(source, dir) + path.sep))) {
    throw new Error('package output overlaps source inputs');
  }
  const staging = await mkdtemp(`${target}.staging-`);
  try {
    await copyInputs(source, staging, tracked);
    for (const relative of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json']) {
      const native = JSON.parse(await readFile(path.join(staging, relative), 'utf8'));
      if (native.name !== packageMetadata.name || native.version !== packageMetadata.version) throw new Error(`${relative} must match package.json name and version`);
    }
    for (const relative of ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']) {
      const market = JSON.parse(await readFile(path.join(staging, relative), 'utf8'));
      if (!market.plugins?.some(item => item.name === packageMetadata.name && item.version === packageMetadata.version)) {
        throw new Error(`${relative} must match package.json name and version`);
      }
    }
    await assertPackageContent(staging);
    const entries = await inventoryPackage(staging);
    const { digest, totalBytes } = packageDigest(entries);
    const existing = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing) {
      if (!existing.isDirectory() || packageDigest(await inventoryPackage(target)).digest !== digest) {
        throw new Error('package destination contains different content; choose a new destination');
      }
    } else {
      await rename(staging, target);
    }
    return { packagePath: target, id: packageMetadata.name, version: packageMetadata.version, digest, fileCount: entries.length, totalBytes };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error('invalid version');
    const listed = await createAdapters().command('git', ['ls-files', '-z'], {cwd:root});
    if (listed.exitCode !== 0) throw new Error('cannot identify tracked plugin files');
    const tracked = new Set(listed.stdout.split('\0').filter(Boolean));
    const destination = path.join(root, '.local', 'tmp', 'forge-harness-' + manifest.version);
    const result = await createPackage({ destination, tracked });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
