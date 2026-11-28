import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createLegacyCoreBackup } from './lib/legacy-backup.mjs';
import { importLegacyShadow } from './lib/legacy-shadow-import.mjs';
import { openSqliteWorkState } from './lib/sqlite-work-state.mjs';
import { prepareEffect } from './lib/policy.mjs';

const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');

async function fixture(t){
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'shadow-import-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'), backupDir=path.join(root,'backups'), output=path.join(root,'output');
 await Promise.all([backupDir,output].map(dir=>mkdir(dir,{mode:0o700})));
 const put=async(rel,data)=>{
  const f=path.join(source,rel);await mkdir(path.dirname(f),{recursive:true,mode:0o700});
  await writeFile(f,typeof data==='string'?data:JSON.stringify(data),{mode:0o600});return f;
 };
 const goal={schema:'harness.goal/1',revision:6,goal:{id:'release',status:'active',objective:'DO_NOT_COPY_GOAL',criteria:['DO_NOT_COPY_CRITERIA'],remaining:['current','next']},
  policy:{runtime:'cmux',provider:'codex',account:path.join(root,'hidden-account'),model:'model',effort:'low',argv:['codex']}};
 const unit=(unit,state,rest)=>({schema:'harness.unit/1',unit,state,kind:'impl',revision:11,private:'DO_NOT_COPY_PAYLOAD',...rest});
 await put('goals/release/goal.json',goal);
 const unitRecord=await put('units/current/unit.json',unit('current','Implementing',{continuity:{goalId:'release'},targetUnit:'older'}));
 await put('units/older/unit.json',unit('older','Closed',{}));
 const fields={repo:'hidden-repo',branch:'hidden-branch',head:'observed-sha',private:'DO_NOT_COPY_EFFECT_BODY'};
 const key=prepareEffect('git.push',fields).key;
 await put('units/current/ledger.ndjson',JSON.stringify({event:'intent',unit:'current',seq:1,args:fields,effect:'git.push',key})+'\n');
 const backupPath=path.join(backupDir,'core.json');
 const frozen=[];
 async function freeze(directory){
  for(const ent of await readdir(directory,{withFileTypes:true})){
   const child=path.join(directory,ent.name);
   if(ent.isDirectory())await freeze(child);
   else{await chmod(child,0o400);frozen.push([child,0o600]);}
  }
  await chmod(directory,0o500);frozen.push([directory,0o700]);
 }
 await freeze(source);
 const withQuiescedSource=async(_root,run)=>run(async()=>{
  if(process.getuid?.()!==0){
   await assert.rejects(writeFile(unitRecord,'racer'),{code:'EACCES'});
   await assert.rejects(writeFile(path.join(source,'new-record.json'),'racer'),{code:'EACCES'});
  }
 });
 let archive;
 try{archive=await createLegacyCoreBackup({sourceRoot:source,filename:backupPath,withQuiescedSource});}
 finally{for(const [file,mode] of frozen.reverse())await chmod(file,mode);}
 return {root,source,unitRecord,backupPath,backupDigest:archive.digest,archive,key,output,destination:path.join(output,'legacy-shadow.sqlite')};
}

test('verified core archive imports one atomic current-state projection under concurrent retry, never into the live schema',async t=>{
 const f=await fixture(t);
 const sourceBytes=await readFile(f.unitRecord);
 const [a,b]=await Promise.all([importLegacyShadow(f),importLegacyShadow(f)]);
 assert.deepEqual([a.publication,b.publication].sort(),['already-present','created']);
 assert.equal(a.projectionDigest,b.projectionDigest);assert.equal(a.sourceSeal,f.archive.sourceSeal);
 assert.equal(a.authority,'diagnostic-only');
 assert.deepEqual(await readdir(f.output),['legacy-shadow.sqlite']);
 assert.deepEqual(await readFile(f.unitRecord),sourceBytes);
 await assert.rejects(openSqliteWorkState(f.destination),{code:'SQLITE_STATE_UNSUPPORTED'});
 const db=new DatabaseSync(f.destination,{readOnly:true});
 try {
  const read=key=>JSON.parse(db.prepare('SELECT value FROM projection WHERE key=?').get(key).value);
  assert.equal(read('goal:release').revision,6);
  assert.equal(read('unit:current').revision,11);
  assert.equal(read('unit:older').status,'Closed');
  assert.deepEqual(read('planned:release:next'),{goal:'release',unit:'next'});
  assert.equal(read('effect:current:1').key,f.key);
  const dump=JSON.stringify(db.prepare('SELECT value FROM projection').all());
  assert.doesNotMatch(dump,/DO_NOT_COPY|hidden-repo|hidden-account/);
 }finally{db.close();}
});

test('wrong source seal, foreign files and symlinks are not accepted or overwritten',async t=>{
 const f=await fixture(t);
 const raw=JSON.parse(await readFile(f.backupPath,'utf8'));
 raw.sourceSeal='sha256:'+'0'.repeat(64);
 const forged=path.join(f.root,'invalid.json');
 const data=JSON.stringify(raw);
 await writeFile(forged,data,{mode:0o600});
 await assert.rejects(importLegacyShadow({...f,backupPath:forged,backupDigest:hash(data)}),/reconstruct/);
 assert.deepEqual(await readdir(f.output),[]);
 await assert.rejects(importLegacyShadow({...f,backupDigest:hash(data)}),/pinned digest/);
 await writeFile(f.destination,'do-not-overwrite',{mode:0o600});
 await assert.rejects(importLegacyShadow(f));
 assert.equal(await readFile(f.destination,'utf8'),'do-not-overwrite');
 await rm(f.destination);
 await symlink(f.backupPath,f.destination);
 await assert.rejects(importLegacyShadow(f),/canonical/);
 assert.deepEqual(await readdir(f.output),['legacy-shadow.sqlite']);
});
