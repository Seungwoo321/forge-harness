import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPackage } from './package.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function packageFiles(directory, relative = '') {
  const files = [];
  for (const entry of await readdir(path.join(directory, relative), { withFileTypes: true })) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...await packageFiles(directory, name));
    else files.push(name.split(path.sep).join('/'));
  }
  return files;
}

test('native plugin package preserves the control plane and omits unrelated engine and build output', async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'forge-package-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const destination = path.join(temporary, 'package');
  const tracked = new Set(['LICENSE','README.md','package.json']);
  for (const dir of ['.agents','.claude-plugin','.codex-plugin','assets','docs','examples','hooks','skills','scripts']) {
    for (const file of await packageFiles(root, dir)) tracked.add(file);
  }
  const first = await createPackage({ sourceRoot: root, destination, tracked });
  const originalManifest = await readFile(path.join(destination, 'package.json'));
  const metadata = JSON.parse(originalManifest);
  const invalidSource = path.join(temporary, 'invalid-source');
  await mkdir(invalidSource);
  await writeFile(path.join(invalidSource, 'package.json'), JSON.stringify(metadata));
  await assert.rejects(createPackage({ sourceRoot: invalidSource, destination, tracked:new Set(["LICENSE"]) }), /LICENSE/);
  assert.deepEqual(await readFile(path.join(destination, 'package.json')), originalManifest);
  const files = await packageFiles(first.packagePath);
  assert.equal(first.id, metadata.name);
  assert.equal(first.version, metadata.version);
  assert.ok(first.totalBytes < 20_000_000, `package unexpectedly large: ${first.totalBytes} bytes`);
  for (const required of [
    '.claude-plugin/plugin.json', '.codex-plugin/plugin.json',
    'docs/spec.md', 'scripts/unit.mjs', 'scripts/lib/unit-driver.mjs',
  ]) assert.ok(files.includes(required), `package omitted required runtime file ${required}`);
  assert.ok(!files.some(file => /(^|\/)(target|node_modules|\.git|\.local|dist|build|coverage|out|\.cache|test-results|tmp)(\/|$)/.test(file)));
  assert.ok(!files.some(file => file.startsWith('daemon/') || file === 'studio-plugin.json' || file.includes('selected-plugin-dispatch')));
  assert.ok(!files.some(file => file.startsWith('skills/design-author/') || file.startsWith('docs/design-templates/')));
  assert.ok(!files.some(file => file.endsWith('.test.mjs')));
  for (const provider of ['claude', 'codex']) {
    const native = JSON.parse(await readFile(path.join(first.packagePath, `.${provider}-plugin/plugin.json`), 'utf8'));
    assert.equal(native.name, metadata.name);
    assert.equal(native.version, metadata.version);
  }
});

test('packaging is deterministic and excludes unrelated sources and nested build output', async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'forge-package-fixture-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const source = path.join(temporary, 'source');
  const output = path.join(temporary, 'output');
  for (const relative of [
    '.agents/plugins', '.claude-plugin', '.codex-plugin', 'assets', 'docs', 'examples', 'hooks', 'skills', 'scripts',
    'daemon/src', 'scripts/dist',
  ]) await mkdir(path.join(source, relative), { recursive: true });
  await writeFile(path.join(source, 'daemon/src/main.rs'), 'unrelated engine');
  await writeFile(path.join(source, 'studio-plugin.json'), '{}');
  await writeFile(path.join(source, 'scripts/dist/bundle.js'), 'build output');
  for (const relative of [
    'docs/spec.md', 'scripts/unit.mjs', 'scripts/lib/unit-driver.mjs',
    'hooks/hooks.json', 'scripts/codex-hooks.json', 'scripts/continuity-hooks.json', 'skills/readme.md', 'assets/logo.svg', 'examples/first-run.mjs',
  ]) {
    await mkdir(path.dirname(path.join(source, relative)), { recursive: true });
    await writeFile(path.join(source, relative), relative.endsWith('.json') ? '{}' : relative);
  }
  const metadata = { name: 'forge-harness', version: '0.1.2' };
  for (const file of ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']) {
    await writeFile(path.join(source, file), JSON.stringify({plugins:[metadata]}));
  }
  await writeFile(path.join(source, 'package.json'), JSON.stringify(metadata));
  await writeFile(path.join(source, 'README.md'), 'readme');
  await writeFile(path.join(source, 'LICENSE'), 'license');
  for (const provider of ['claude', 'codex']) {
    await writeFile(path.join(source, `.${provider}-plugin/plugin.json`), JSON.stringify(metadata));
  }

  const tracked = new Set(await packageFiles(source));
  await mkdir(path.join(source, 'scripts/private'));
  await writeFile(path.join(source, 'scripts/private/note.txt'), 'private');
  await writeFile(path.join(source, 'docs/local.md'), 'local');
  const first = await createPackage({ sourceRoot: source, tracked, destination: output });
  await assert.rejects(access(path.join(output, 'scripts/private')));
  await assert.rejects(access(path.join(output, 'docs/local.md')));
  const missing = 'scripts/lib/runtime-adapters.mjs';
  await assert.rejects(createPackage({ sourceRoot:source, destination:output, tracked:new Set([...tracked, missing]) }),
    error => error.code === 'ENOENT' && error.path.endsWith('runtime-adapters.mjs'));
  await assert.rejects(createPackage({ sourceRoot: source, tracked, destination: source }), /overlaps/);
  await assert.rejects(createPackage({ sourceRoot: source, tracked, destination: path.join(source, 'scripts/pkg') }), /overlaps/);
  const second = await createPackage({ sourceRoot: source, tracked, destination: output });
  assert.equal(first.digest, second.digest);
  assert.equal(first.fileCount, second.fileCount);
  assert.ok(first.fileCount > 0);
  await assert.rejects(access(path.join(output, 'daemon')));
  await assert.rejects(access(path.join(output, 'studio-plugin.json')));
  await assert.rejects(access(path.join(output, 'scripts/dist/bundle.js')));
  await readFile(path.join(output, 'scripts/unit.mjs'));

  await writeFile(path.join(output, 'extra.txt'), 'keep');
  await assert.rejects(createPackage({ sourceRoot:source, tracked, destination:output }), /different content/);
  assert.equal(await readFile(path.join(output, 'extra.txt'), 'utf8'), 'keep');
  await writeFile(path.join(source, '.codex-plugin/plugin.json'), JSON.stringify({ ...metadata, version: 'different' }));
  await assert.rejects(createPackage({ sourceRoot: source, tracked, destination: output }), /must match package.json/);
  assert.equal(JSON.parse(await readFile(path.join(output, '.codex-plugin/plugin.json'), 'utf8')).version, metadata.version);
});
