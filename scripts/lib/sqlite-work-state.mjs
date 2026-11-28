import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const applicationId = 0x46574832; // FWH2
const schemaVersion = 1;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,191}$/;
const kinds = new Set(['goal', 'unit', 'effect', 'receipt']);
const fail = (code, message) => Object.assign(new Error(message), { code });

function stable(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) return value;
  if (Array.isArray(value)) return Array.from(value, stable);
  if (value && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  }
  throw fail('SQLITE_STATE_INVALID', 'work state must consist of JSON values');
}

function coordinate(kind, key) {
  if (!kinds.has(kind) || typeof key !== 'string' || !identifier.test(key)) {
    throw fail('SQLITE_STATE_INVALID', 'invalid work-state coordinate');
  }
}

function transaction(db, body) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = body();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { if (db.isTransaction !== false) db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

export const sqliteNodeEngine = '^22.15.0 || >=24.0.0';

export function supportsSqliteWorkStateNode(version) {
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(version ?? '');
  if (!match) return false;
  const major = Number(match[1]), minor = Number(match[2]);
  return major >= 24 || (major === 22 && minor >= 15);
}

export async function openSqliteWorkState(filename, { initialize = false, readOnly = false, busyMs = 750 } = {}) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)
    || typeof initialize !== 'boolean' || typeof readOnly !== 'boolean' || (initialize && readOnly) || !Number.isInteger(busyMs) || busyMs < 0 || busyMs > 5000) {
    throw fail('SQLITE_STATE_INVALID', 'expected an absolute database path and a bounded busy timeout');
  }
  // SQLite file-URI flags are not available in early Node 22 releases. A path
  // string alone always permits SQLite to create a missing database.
  if (!supportsSqliteWorkStateNode(process.versions.node)) {
    throw fail('SQLITE_STATE_UNSUPPORTED', 'SQLite work state requires Node 22.15+ or Node 24+');
  }
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch (error) {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
    throw fail('SQLITE_STATE_UNSUPPORTED', 'this Node runtime does not expose its built-in SQLite module');
  }
  if (initialize) {
    closeSync(openSync(filename, 'wx', 0o600)); // Never adopt a foreign or ambiguous existing file.
  } else if (!lstatSync(filename).isFile()) {
    throw fail('SQLITE_STATE_INVALID', 'expected a regular database file');
  }
  let db;
  try {
    const location = pathToFileURL(filename);
    location.searchParams.set('mode', readOnly ? 'ro' : 'rw');
    db = new DatabaseSync(location.href, {readOnly}); // Must exist even if it disappeared after the file check.
    db.exec(`PRAGMA busy_timeout = ${busyMs}; PRAGMA trusted_schema = OFF;${readOnly ? ' PRAGMA query_only = ON' : ' PRAGMA synchronous = FULL'}`);
    if (initialize) transaction(db, () => db.exec(`
      PRAGMA application_id = ${applicationId};
      PRAGMA user_version = ${schemaVersion};
      CREATE TABLE work_record (
        kind TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0),
        value TEXT NOT NULL CHECK (json_valid(value)),
        PRIMARY KEY (kind, key)
      ) STRICT;
      CREATE TABLE work_event (
        operation TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0), input_digest TEXT NOT NULL,
        UNIQUE (kind, key, revision)
      ) STRICT
    `));
    if (db.prepare('PRAGMA application_id').get().application_id !== applicationId
      || db.prepare('PRAGMA user_version').get().user_version !== schemaVersion) {
      throw fail('SQLITE_STATE_UNSUPPORTED', 'unexpected work-state database identity or schema version');
    }
    const select = db.prepare('SELECT revision, value FROM work_record WHERE kind=? AND key=?');
    function read(kind, key) {
      coordinate(kind, key);
      const row = select.get(kind, key);
      return row ? { revision: row.revision, value: JSON.parse(row.value) } : null;
    }
    const close=()=>db.close();
    if(readOnly)return Object.freeze({read,close});
    const event = db.prepare('SELECT kind, key, revision, input_digest FROM work_event WHERE operation=?');
    const companionScan = db.prepare('SELECT operation FROM work_event WHERE operation>=? AND operation<? ORDER BY operation LIMIT 64');
    const insert = db.prepare('INSERT INTO work_record(kind,key,revision,value) VALUES (?,?,?,?)');
    const replace = db.prepare('UPDATE work_record SET revision=?,value=? WHERE kind=? AND key=? AND revision=?');
    const append = db.prepare('INSERT INTO work_event(operation,kind,key,revision,input_digest) VALUES (?,?,?,?,?)');
    const validOperation = operation => typeof operation === 'string' && identifier.test(operation);
    function prepareChange({kind,key,expectedRevision,value}={}) {
      coordinate(kind,key);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER)
        throw fail('SQLITE_STATE_INVALID','invalid expected revision');
      return {kind,key,expectedRevision,revision:expectedRevision+1,payload:JSON.stringify(stable(value))};
    }
    function requireRevision({kind,key,expectedRevision}) {
      if ((select.get(kind,key)?.revision ?? 0) !== expectedRevision)
        throw fail('SQLITE_STATE_STALE','work-state revision changed');
    }
    function apply({kind,key,expectedRevision,revision,payload},operation,digest) {
      if (expectedRevision===0) insert.run(kind,key,revision,payload);
      else if (replace.run(revision,payload,kind,key,expectedRevision).changes!==1)
        throw fail('SQLITE_STATE_STALE','work-state revision changed');
      append.run(operation,kind,key,revision,digest);
    }
    const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    // Hash the entire public ID to delimit its private namespace even when the ID contains ':'.
    const batchPrefix=operation=>'@batch:'+hash(operation)+':';
    const companions=prefix=>companionScan.all(prefix,prefix+'~');
    return Object.freeze({
      read,
      commit({kind,key,expectedRevision,operation,value}) {
        if (!validOperation(operation)) throw fail('SQLITE_STATE_INVALID','invalid operation ID');
        const change=prepareChange({kind,key,expectedRevision,value});
        // Preserve the persisted single-record operation digest and replay result.
        const digest=hash([kind,key,expectedRevision,change.payload]);
        return transaction(db,()=>{
          const prior=event.get(operation);
          if (prior) {
            if (prior.input_digest!==digest) throw fail('SQLITE_STATE_OPERATION_CONFLICT','operation ID is already bound to different input');
            if(companions(batchPrefix(operation)).length) throw fail('SQLITE_STATE_INVALID','batch replay evidence is incomplete');
            return {operation,revision:prior.revision,replayed:true};
          }
          if(companions(batchPrefix(operation)).length) throw fail('SQLITE_STATE_INVALID','batch replay evidence is incomplete');
          requireRevision(change);
          apply(change,operation,digest);
          return {operation,revision:change.revision,replayed:false};
        });
      },
      commitBatch({operation,changes}) {
        if (!validOperation(operation) || !Array.isArray(changes) || changes.length<2 || changes.length>64)
          throw fail('SQLITE_STATE_INVALID','expected an operation ID and 2–64 changes');
        const plan=Array.from(changes,change=>{
          if (!change || typeof change!=='object') throw fail('SQLITE_STATE_INVALID','invalid batch change');
          return prepareChange(change);
        });
        if (new Set(plan.map(({kind,key})=>kind+':'+key)).size!==plan.length)
          throw fail('SQLITE_STATE_INVALID','batch coordinates must be distinct');
        const digest=hash(['work-state/batch/1',plan.map(({kind,key,expectedRevision,payload})=>[kind,key,expectedRevision,payload])]);
        // The first event reserves the public operation ID. Other IDs start outside the
        // public identifier grammar and cannot collide with existing single-record events.
        const prefix=batchPrefix(operation);
        const eventId=index=>index===0?operation:prefix+index;
        const revisions=plan.map(({kind,key,revision})=>({kind,key,revision}));
        return transaction(db,()=>{
          const prior=event.get(operation);
          const related=companions(prefix);
          if (prior) {
            if (prior.input_digest!==digest) throw fail('SQLITE_STATE_OPERATION_CONFLICT','operation ID is already bound to different input');
            if (related.length!==plan.length-1) throw fail('SQLITE_STATE_INVALID','batch replay evidence is incomplete');
            for(const [index,change] of plan.entries()){
              const record=event.get(eventId(index));
              if(!record || record.kind!==change.kind || record.key!==change.key ||
                 record.revision!==change.revision || record.input_digest!==digest)
                throw fail('SQLITE_STATE_INVALID','batch replay evidence is incomplete');
            }
            return {operation,revisions,replayed:true};
          }
          if(related.length)
            throw fail('SQLITE_STATE_INVALID','batch replay evidence is incomplete');
          for(const change of plan) requireRevision(change);
          for(const [index,change] of plan.entries()) apply(change,eventId(index),digest);
          return {operation,revisions,replayed:false};
        });
      },
      close,
    });
  } catch (error) {
    db?.close();
    throw error;
  }
}
