import fs, { mkdtempSync, rmSync, existsSync, statSync, unlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { DatabaseSync } = await import('node:sqlite').catch(error => {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
  return {};
});
const sqliteSupported = DatabaseSync && supportsSqliteWorkStateNode(process.versions.node);
const sqliteTest = (label, body) => test(label, { skip: !sqliteSupported }, body);
import { openSqliteWorkState, sqliteNodeEngine, supportsSqliteWorkStateNode } from './lib/sqlite-work-state.mjs';

test('work-state runtime requirements equal the supported stable Node engine bands', () => {
  const manifest=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  assert.equal(manifest.engines.node,sqliteNodeEngine);
  for(const version of ['22.15.0','22.15.1','22.99.0','24.0.0','26.8.1'])
    assert.equal(supportsSqliteWorkStateNode(version),true,version);
  for(const version of ['21.20.0','22.14.99','23.0.0','23.99.0','24.0.0-rc.1','v24.0.0','24.0',''])
    assert.equal(supportsSqliteWorkStateNode(version),false,version);
});

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'work-state-sqlite-'));
  const filename = path.join(dir, 'state.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return filename;
}

const input = { kind: 'unit', key: 'alpha', expectedRevision: 0, operation: 'claim-alpha', value: { state: 'Scoped', scope: ['src'] } };

sqliteTest('initialization is explicit, private, and never takes over a foreign file', async t => {
  const filename = fixture(t);
  await assert.rejects(openSqliteWorkState(filename), { code: 'ENOENT' });
  assert.equal(existsSync(filename), false);
  const foreign = new DatabaseSync(filename);
  foreign.exec('CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES (\'preserve\')');
  foreign.close();
  await assert.rejects(openSqliteWorkState(filename), { code: 'SQLITE_STATE_UNSUPPORTED' });
  await assert.rejects(openSqliteWorkState(filename, { initialize: true }), { code: 'EEXIST' });
  const reopened = new DatabaseSync(filename);
  assert.equal(reopened.prepare('SELECT value FROM unrelated').get().value, 'preserve');
  reopened.close();

  const clean = path.join(path.dirname(filename), 'new.sqlite');
  const store = await openSqliteWorkState(clean, { initialize: true });
  if (process.platform !== 'win32') assert.equal(statSync(clean).mode & 0o777, 0o600);
  store.close();
});

sqliteTest('two connections preserve revision ordering and idempotence after reopen', async t => {
  const filename = fixture(t);
  const first = await openSqliteWorkState(filename, { initialize: true });
  const second = await openSqliteWorkState(filename);
  try {
    assert.equal(second.read('unit', 'alpha'), null);
    assert.deepEqual(first.commit(input), { operation: 'claim-alpha', revision: 1, replayed: false });
    assert.deepEqual(second.read('unit', 'alpha'), { revision: 1, value: input.value });
    assert.throws(() => second.commit({ ...input, operation: 'other-owner' }), { code: 'SQLITE_STATE_STALE' });
    assert.throws(() => second.commit({ ...input, value: { state: 'Closed' } }), { code: 'SQLITE_STATE_OPERATION_CONFLICT' });
    assert.deepEqual(second.commit({ ...input, expectedRevision: 1, operation: 'begin-alpha', value: { state: 'Implementing' } }),
      { operation: 'begin-alpha', revision: 2, replayed: false });
  } finally {
    second.close();
    first.close();
  }
  const third = await openSqliteWorkState(filename);
  try {
    assert.deepEqual(third.commit({ ...input, value: { scope: ['src'], state: 'Scoped' } }),
      { operation: 'claim-alpha', revision: 1, replayed: true });
    assert.deepEqual(third.read('unit', 'alpha'), { revision: 2, value: { state: 'Implementing' } });
  } finally { third.close(); }
});

sqliteTest('an event failure rolls back the record and the same input can retry', async t => {
  const filename = fixture(t);
  const store = await openSqliteWorkState(filename, { initialize: true });
  const observer = new DatabaseSync(filename);
  try {
    observer.exec("CREATE TRIGGER fail_event BEFORE INSERT ON work_event BEGIN SELECT raise(ABORT, 'simulated event failure'); END");
    assert.throws(() => store.commit(input), /simulated event failure/);
    assert.equal(store.read('unit', 'alpha'), null);
    assert.equal(observer.prepare('SELECT count(*) AS total FROM work_event').get().total, 0);
    observer.exec('DROP TRIGGER fail_event');
    assert.equal(store.commit(input).revision, 1);
    assert.equal(observer.prepare('SELECT count(*) AS total FROM work_event').get().total, 1);
  } finally {
    observer.close();
    store.close();
  }
});

sqliteTest('writer contention does not permit silent takeover or a partial write', async t => {
  const filename = fixture(t);
  const store = await openSqliteWorkState(filename, { initialize: true, busyMs: 0 });
  const writer = new DatabaseSync(filename);
  try {
    writer.exec('BEGIN IMMEDIATE');
    assert.throws(() => store.commit(input), /locked/);
    writer.exec('ROLLBACK');
    assert.equal(store.read('unit', 'alpha'), null);
    assert.equal(store.commit(input).revision, 1);
  } finally {
    writer.close();
    store.close();
  }
});

sqliteTest('an unknown schema is rejected and is not silently rewritten', async t => {
  const filename = fixture(t);
  const store = await openSqliteWorkState(filename, { initialize: true });
  store.commit(input);
  store.close();
  const observer = new DatabaseSync(filename);
  try {
    observer.exec('PRAGMA user_version = 2');
    await assert.rejects(openSqliteWorkState(filename), { code: 'SQLITE_STATE_UNSUPPORTED' });
    assert.equal(observer.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(observer.prepare('SELECT count(*) AS total FROM work_event').get().total, 1);
  } finally { observer.close(); }
});

sqliteTest('a path disappearing after stat is not recreated by the native opener', async t => {
  const source = fixture(t);
  const filename = path.join(path.dirname(source), 'state # with punctuation.sqlite');
  const store = await openSqliteWorkState(filename, { initialize: true });
  store.close();
  const lstat = fs.lstatSync;
  const race = t.mock.method(fs, 'lstatSync', (...args) => {
    const stat = lstat(...args);
    if (args[0] === filename) unlinkSync(filename);
    return stat;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(openSqliteWorkState(filename), { code: 'ERR_SQLITE_ERROR' });
  } finally {
    race.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(filename), false);
});
