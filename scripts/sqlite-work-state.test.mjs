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

const transfer={operation:'transfer-alpha',changes:[
  {kind:'unit',key:'alpha',expectedRevision:1,value:{owner:'incoming'}},
  {kind:'effect',key:'delivery',expectedRevision:0,value:{state:'reconciled'}},
  {kind:'receipt',key:'transfer',expectedRevision:0,value:{owner:'incoming',verified:true}},
]};

sqliteTest('a custody batch couples records and immutable retry evidence without exposing an old owner', async t=>{
  const filename=fixture(t);
  const store=await openSqliteWorkState(filename,{initialize:true});
  const observer=await openSqliteWorkState(filename);
  try{
    store.commit(input);
    const expected={operation:transfer.operation,revisions:transfer.changes.map(({kind,key,expectedRevision})=>({kind,key,revision:expectedRevision+1}))};
    assert.deepEqual(store.commitBatch(transfer),{...expected,replayed:false});
    for(const {kind,key,expectedRevision,value} of transfer.changes)
      assert.deepEqual(observer.read(kind,key),{revision:expectedRevision+1,value});
    assert.deepEqual(observer.commitBatch(transfer),{...expected,replayed:true});
    assert.throws(()=>observer.commit({...input,operation:transfer.operation}),{code:'SQLITE_STATE_OPERATION_CONFLICT'});
    assert.throws(()=>observer.commitBatch({...transfer,changes:[...transfer.changes].reverse()}),{code:'SQLITE_STATE_OPERATION_CONFLICT'});
    assert.throws(()=>observer.commitBatch({...transfer,operation:input.operation}),{code:'SQLITE_STATE_OPERATION_CONFLICT'});
  } finally{observer.close();store.close();}
  const reopened=await openSqliteWorkState(filename);
  try{assert.equal(reopened.commitBatch(transfer).replayed,true);}
  finally{reopened.close();}
});

sqliteTest('a stale member or failed late receipt never leaves other custody revisions or events',async t=>{
  const filename=fixture(t);
  const store=await openSqliteWorkState(filename,{initialize:true});
  const other=await openSqliteWorkState(filename);
  const probe=new DatabaseSync(filename);
  try{
    other.commit(input);
    const stale={...transfer,changes:transfer.changes.map((change,index)=>index===2?{...change,expectedRevision:1}:change)};
    assert.throws(()=>store.commitBatch(stale),{code:'SQLITE_STATE_STALE'});
    probe.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON work_event WHEN NEW.kind='receipt' BEGIN SELECT raise(ABORT, 'failed late receipt'); END");
    assert.throws(()=>store.commitBatch(transfer),/failed late receipt/);
    assert.deepEqual(other.read('unit','alpha'),{revision:1,value:input.value});
    assert.equal(other.read('effect','delivery'),null);
    assert.equal(other.read('receipt','transfer'),null);
    assert.equal(probe.prepare('SELECT count(*) AS n FROM work_event').get().n,1);
    probe.exec('DROP TRIGGER fail_receipt');
    assert.equal(store.commitBatch(transfer).replayed,false);
    assert.equal(probe.prepare('SELECT count(*) AS n FROM work_event').get().n,4);
    probe.prepare('DELETE FROM work_event WHERE kind=?').run('receipt');
    assert.throws(()=>other.commitBatch(transfer),{code:'SQLITE_STATE_INVALID'});
    probe.prepare('DELETE FROM work_event WHERE operation=?').run(transfer.operation);
    assert.throws(()=>other.commitBatch(transfer),{code:'SQLITE_STATE_INVALID'});
  }finally{probe.close();other.close();store.close();}
});

sqliteTest('invalid batch shapes do not write and read-only SQLite offers no batch capabilities',async t=>{
  const filename=fixture(t);
  const store=await openSqliteWorkState(filename,{initialize:true});
  const readOnly=await openSqliteWorkState(filename,{readOnly:true});
  try{
    for(const changes of [[],[input],[input,input],Array(65).fill(input),Array(2)]){
      assert.throws(()=>store.commitBatch({operation:'batch-validation',changes}),{code:'SQLITE_STATE_INVALID'});
    }
    assert.equal(readOnly.commitBatch,undefined);
    assert.equal(readOnly.read('unit','alpha'),null);
  } finally{readOnly.close();store.close();}
});


sqliteTest('an adjacent writer cannot partially admit an atomic batch',async t=>{
  const filename=fixture(t);
  const store=await openSqliteWorkState(filename,{initialize:true,busyMs:0});
  const writer=new DatabaseSync(filename);
  try{
    store.commit(input);
    writer.exec('BEGIN IMMEDIATE');
    assert.throws(()=>store.commitBatch(transfer),/locked/);
    writer.exec('ROLLBACK');
    assert.deepEqual(store.read('unit','alpha'),{revision:1,value:input.value});
    assert.equal(store.read('receipt','transfer'),null);
    assert.equal(store.commitBatch(transfer).replayed,false);
  }finally{writer.close();store.close();}
});


sqliteTest('orphan and surplus companions cannot be hidden by a smaller disjoint plan or single write',async t=>{
  const filename=fixture(t);
  const store=await openSqliteWorkState(filename,{initialize:true});
  const probe=new DatabaseSync(filename);
  try {
    store.commit(input);
    store.commitBatch(transfer);
    const receipts=probe.prepare("SELECT operation,kind,key,revision,input_digest FROM work_event WHERE operation LIKE '@batch:%' ORDER BY operation").all();
    assert.equal(receipts.length,2);
    const prefix=receipts[1].operation.slice(0,-1);
    const { input_digest }=receipts[1];
    probe.prepare('INSERT INTO work_event VALUES(?,?,?,?,?)').run(prefix+'63','unit','extra',1,input_digest);
    assert.throws(()=>store.commitBatch(transfer),{code:'SQLITE_STATE_INVALID'});
    probe.prepare('DELETE FROM work_event WHERE operation IN (?,?,?)').run(prefix+'63',receipts[0].operation,transfer.operation);
    const disjoint={operation:transfer.operation,changes:[
      {kind:'unit',key:'new',expectedRevision:0,value:{}},
      {kind:'receipt',key:'new',expectedRevision:0,value:{}},
    ]};
    assert.throws(()=>store.commitBatch(disjoint),{code:'SQLITE_STATE_INVALID'});
    assert.throws(()=>store.commit({...disjoint.changes[0],operation:transfer.operation}),{code:'SQLITE_STATE_INVALID'});
    assert.equal(store.read('unit','new'),null);
    assert.equal(store.read('receipt','new'),null);
    assert.equal(store.commitBatch({...disjoint,operation:transfer.operation+':derived'}).replayed,false);
  } finally {probe.close();store.close();}
});
