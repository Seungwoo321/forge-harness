import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { acquireContinuityLock } from './lib/continuity-lock.mjs';
import { inspectLegacyWriterCustody } from './lib/legacy-writer-custody.mjs';

const program=fileURLToPath(new URL('./unit.mjs',import.meta.url));
function cli(...args){return spawnSync(process.execPath,[program,'work-state','writer-custody',...args],{encoding:'utf8'});}
const payload=result=>JSON.parse(result.stdout.trim().split('\n').at(-1).slice(7));

async function fixture(t){
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'writer-custody-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const put=async(name,data)=>{
  const filename=path.join(root,name);
  await mkdir(path.dirname(filename),{recursive:true,mode:0o700});
  await writeFile(filename,JSON.stringify(data),{mode:0o600});
  return filename;
 };
 return {root,put};
}

test('empty rehearsal explicitly blocks writer custody, not only malformed evidence',async t=>{
 const {root}=await fixture(t);
 const result=cli('--state-root',root);
 assert.equal(result.status,0);
 const {writerCustody:value}=payload(result);
 assert.equal(value.writerFenceVerified,false);
 assert.equal(value.disposition,'blocked-writer-custody-unproven');
 assert.equal(value.observed.markerPresence,'not-observed');
 assert.equal(value.observed.watchRunnerRecord,'not-observed');
 assert.ok(value.notVerified.includes('account-receiver-and-external-schedulers'));
 assert.ok(value.notVerified.includes('one-writer-retirement-and-authority-switch'));
 assert.deepEqual(await readdir(root),[]);
 assert.equal(cli('--state-root',root,'--cutover').status,2);
});

test('actual native advisory guard stays unverified both held and released; operator inputs unchanged',async t=>{
 const {root,put}=await fixture(t);
 await put('units/current/unit.json',{schema:'harness.unit/1',unit:'current',state:'Implementing',kind:'impl',revision:2});
 const file=path.join(root,'units/current/.lock.guard');
 // This is an owned native lock in the disposable fixture only. The rehearsal
 // does not launch lockf/flock itself and does not try acquiring this guard.
 const held=await acquireContinuityLock(file);
 const before=await readFile(file);
 let whileHeld;
 try{
  whileHeld=await inspectLegacyWriterCustody(root);
  assert.equal(whileHeld.observed.markerPresence,'present');
  assert.deepEqual(whileHeld.observed.markers,[{domain:'unit-state',kind:'advisory-inode',shape:'not-inspected-advisory-ownership',count:1}]);
  assert.equal(whileHeld.writerFenceVerified,false);
 }finally{await held.close();}
 assert.deepEqual(await inspectLegacyWriterCustody(root),whileHeld);
 assert.deepEqual(await readFile(file),before);
});

test('local marker and policy presence are classed separately and do not expose sensitive bodies or PIDs',async t=>{
 const {root,put}=await fixture(t);
 await put('units/current/unit.json',{schema:'harness.unit/1',unit:'current',state:'Implementing',kind:'impl',revision:2});
 const marker=await put('units/current/.lock',{pid:123456,private:'DO_NOT_EXPOSE'});
 await put('units/current/.ledger.lock',{pid:null});
 await put('watches/store.json',{schema:'harness.watches/1',runner:{pid:789101,private:'DO_NOT_EXPOSE'},watches:[]});
 const policy=await put('policy.json',{private:'DO_NOT_EXPOSE'});
 const result=cli('--state-root',root);
 assert.equal(result.status,0,result.stderr+result.stdout);
 assert.doesNotMatch(result.stdout,/DO_NOT_EXPOSE|123456|789101/);
 assert.ok(!result.stdout.includes(root));
 const value=payload(result).writerCustody;
 assert.deepEqual(value.observed.markers,[
  {domain:'effect-ledger',kind:'operation-marker',shape:'malformed-or-incomplete',count:1},
  {domain:'unit-state',kind:'operation-marker',shape:'pid-marker-present-unverified',count:1},
 ]);
 assert.equal(value.observed.watchRunnerRecord,'present-unverified');
 assert.deepEqual(value.observed.projectPolicyArtifacts,['policy.json']);
 assert.match(await readFile(marker,'utf8'),/DO_NOT_EXPOSE/);
 await symlink(policy,path.join(root,'policy-changes.ndjson'));
 const malformed=cli('--state-root',root);
 assert.equal(malformed.status,4);
 assert.equal(payload(malformed).error,'LEGACY_WRITER_CUSTODY_MALFORMED');
 const absent=cli('--state-root',path.join(root,'missing'));
 assert.equal(absent.status,4);
 assert.equal(payload(absent).error,'LEGACY_WRITER_CUSTODY_INPUT_MISSING');
});
