import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootFiles = ['LICENSE', 'README.md', 'package.json'];
const directories = [
  '.claude-plugin', '.codex-plugin', 'assets', 'docs', 'examples', 'hooks', 'skills',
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

async function copyFileEntry(sourceRoot, stagingRoot, relative, inventory) {
  if (!validRelativePath(relative)) throw new Error(`invalid allowlist path: ${relative}`);
  const source = path.join(sourceRoot, relative);
  const metadata = await lstat(source);
  if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error(`allowlist entry must be a regular file: ${relative}`);
  const destination = path.join(stagingRoot, relative);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
  const mode = metadata.mode & 0o111 ? '100755' : '100644';
  await chmod(destination, mode === '100755' ? 0o755 : 0o644);
  inventory.push({ path: relative.split(path.sep).join('/'), mode, bytes: await readFile(destination) });
}

async function copyDirectoryEntry(sourceRoot, stagingRoot, relative, inventory) {
  if (!validRelativePath(relative)) throw new Error(`invalid allowlist path: ${relative}`);
  const source = path.join(sourceRoot, relative);
  const metadata = await lstat(source);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new Error(`allowlist entry must be a real directory: ${relative}`);
  const destination = path.join(stagingRoot, relative);
  await mkdir(destination, { recursive: true });
  await walk(source, sourceRoot, stagingRoot, inventory);
}

async function walk(directory, sourceRoot, stagingRoot, inventory) {
  const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) => comparePaths(left.name, right.name));
  for (const entry of entries) {
    if (generatedDirectories.has(entry.name) || generatedFiles.has(entry.name) || entry.name.endsWith('.test.mjs')) continue;
    const source = path.join(directory, entry.name);
    const relative = path.relative(sourceRoot, source);
    const metadata = await lstat(source);
    if (metadata.isSymbolicLink()) throw new Error(`package source contains a symlink: ${relative}`);
    if (metadata.isDirectory()) {
      await mkdir(path.join(stagingRoot, relative), { recursive: true });
      await walk(source, sourceRoot, stagingRoot, inventory);
    } else if (metadata.isFile()) {
      await copyFileEntry(sourceRoot, stagingRoot, relative, inventory);
    } else {
      throw new Error(`package source contains a special file: ${relative}`);
    }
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
    '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'hooks/hooks.json',
    'docs/spec.md', 'scripts/unit.mjs', 'scripts/lib/unit-driver.mjs',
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

export async function createPackage({ sourceRoot = root, destination }) {
  const source = path.resolve(sourceRoot);
  const packageMetadata = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
  if (packageMetadata.name !== 'forge-harness' || typeof packageMetadata.version !== 'string' || !packageMetadata.version.trim()) {
    throw new Error('package metadata requires the Forge name and version');
  }
  const target = path.resolve(destination);
  await mkdir(path.dirname(target), { recursive: true });
  const staging = await mkdtemp(`${target}.staging-`);
  let backup;
  try {
    for (const file of rootFiles) await copyFileEntry(source, staging, file, []);
    const unusedInventory = [];
    for (const directory of directories) await copyDirectoryEntry(source, staging, directory, unusedInventory);
    for (const relative of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json']) {
      const native = JSON.parse(await readFile(path.join(staging, relative), 'utf8'));
      if (native.name !== packageMetadata.name || native.version !== packageMetadata.version) throw new Error(`${relative} must match package.json name and version`);
    }
    await assertPackageContent(staging);
    const entries = await inventoryPackage(staging);
    const { digest, totalBytes } = packageDigest(entries);
    try {
      const existing = await lstat(target);
      if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error('existing package destination must be a real directory');
      const existingManifest = JSON.parse(await readFile(path.join(target, 'package.json'), 'utf8'));
      if (existingManifest.name !== packageMetadata.name || existingManifest.version !== packageMetadata.version) {
        throw new Error('existing package destination has a different plugin identity or version');
      }
      backup = `${target}.previous-${randomUUID()}`;
      await rename(target, backup);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await rename(staging, target);
    } catch (error) {
      if (backup) {
        try {
          await rename(backup, target);
          backup = undefined;
        } catch (restoreError) {
          throw new Error(`package replacement failed; the previous package remains at ${backup}: ${restoreError.message}`, { cause: error });
        }
      }
      throw error;
    }
    if (backup) {
      try { await rm(backup, { recursive: true, force: true }); } catch {}
    }
    return { packagePath: target, id: packageMetadata.name, version: packageMetadata.version, digest, fileCount: entries.length, totalBytes };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    const destination = path.join(root, '.local', 'distribution', `${manifest.name}-${manifest.version}`);
    const result = await createPackage({ destination });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
