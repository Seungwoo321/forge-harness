import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLegacyCoreBackup, verifyLegacyCoreBackup } from './lib/legacy-backup.mjs';
import { inventoryLegacyWorkState } from './lib/work-state-inventory.mjs';

async function fixture(t) {
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'legacy-backup-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const sourceRoot=path.join(root,'source'),destination=path.join(root,'retention');
 const filename=path.join(destination,'legacy.snapshot.json');
 await mkdir(path.join(sourceRoot,'units','work'),{recursive:true});
 await mkdir(destination,{mode:0o700});
 const unit=Buffer.from(JSON.stringify({schema:'harness.unit/1',unit:'work',state:'Implementing',kind:'impl',revision:3}));
 await writeFile(path.join(sourceRoot,'units/work/unit.json'),unit);
 await writeFile(path.join(sourceRoot,'history.md'),'ignored');
 await writeFile(path.join(sourceRoot,'causes.json'),'{}');
 const withQuiescedSource=async(root,action)=>{
  assert.equal(root,sourceRoot);
  return action(async()=>{});
 };
 return {root,sourceRoot,destination,filename,unit,withQuiescedSource};
}

test('one private artifact preserves exact core bytes and round trips to the same source seal',async t=>{
 const f=await fixture(t);
 const recordFile=path.join(f.sourceRoot,'units/work/unit.json'), unitDirectory=path.dirname(recordFile);
 await chmod(recordFile,0o400);
 await chmod(unitDirectory,0o500);
 f.withQuiescedSource=async(root,action)=>{
  assert.equal(root,f.sourceRoot);
  return action(async()=>{
   assert.equal((await lstat(recordFile)).mode & 0o777,0o400);
   assert.equal((await lstat(unitDirectory)).mode & 0o777,0o500);
   if(process.getuid?.()!==0){
    await assert.rejects(writeFile(recordFile,'racing write'),{code:'EACCES'});
    await assert.rejects(writeFile(path.join(unitDirectory,'new.json'),'racing create'),{code:'EACCES'});
   }
  });
 };
 try {
 const [one,two]=await Promise.all([createLegacyCoreBackup(f),createLegacyCoreBackup(f)]);
 assert.deepEqual([one.publication,two.publication].sort(),['already-present','created']);
 assert.deepEqual(await readdir(f.destination),['legacy.snapshot.json']);
 const {publication,...proof}=one;
 assert.deepEqual(await verifyLegacyCoreBackup(f.filename,one.digest),proof);
 const packed=JSON.parse(await readFile(f.filename,'utf8'));
 assert.deepEqual(packed.files.map(entry=>entry.path),['causes.json','units/work/unit.json']);
 assert.deepEqual(Buffer.from(packed.files[1].content,'base64'),f.unit);
 const restored=path.join(f.root,'synthetic-restore');
 for(const row of packed.files){
  const file=path.join(restored,row.path);
  await mkdir(path.dirname(file),{recursive:true});
  await writeFile(file,Buffer.from(row.content,'base64'));
 }
 assert.equal((await inventoryLegacyWorkState(restored)).sourceSeal,one.sourceSeal);
 const result=await createLegacyCoreBackup(f);
 assert.equal(result.publication,'already-present');
 assert.deepEqual(await readFile(recordFile),f.unit);
 }finally{await chmod(unitDirectory,0o700);await chmod(recordFile,0o600);}
});

test('a refused or interrupted held-source check leaves no final or temporary artifact',async t=>{
 const f=await fixture(t);
 await assert.rejects(createLegacyCoreBackup({...f,withQuiescedSource:null}),{code:'LEGACY_BACKUP_UNFENCED'});
 await assert.rejects(createLegacyCoreBackup({...f,withQuiescedSource:async(_root,backup)=>{
  let calls=0;
  return backup(async()=>{if(++calls===2)throw Error('native source lease was lost');});
 }}),/source lease was lost/);
 assert.deepEqual(await readdir(f.destination),[]);
 await writeFile(path.join(f.sourceRoot,'units/work/.lock'),'not proof');
 await assert.rejects(createLegacyCoreBackup(f),{code:'LEGACY_BACKUP_UNFENCED'});
 assert.deepEqual(await readdir(f.destination),[]);
});

test('an earlier artifact or symlink is never replaced; verification also validates entry bytes',async t=>{
 const f=await fixture(t);
 const original=await createLegacyCoreBackup(f);
 const entry=path.join(f.sourceRoot,'units/work/unit.json');
 await writeFile(entry,JSON.stringify({...JSON.parse(f.unit),revision:4}));
 await assert.rejects(createLegacyCoreBackup(f),/pinned digest/);
 await verifyLegacyCoreBackup(f.filename,original.digest);
 const corrupted=path.join(f.destination,'corrupted.json');
 const packed=JSON.parse(await readFile(f.filename,'utf8'));
 packed.files[1].content=Buffer.from('changed').toString('base64');
 const bytes=JSON.stringify(packed);
 await writeFile(corrupted,bytes,{mode:0o600});
 const pinned='sha256:'+createHash('sha256').update(bytes).digest('hex');
 await assert.rejects(verifyLegacyCoreBackup(corrupted,pinned),/entry failed integrity/);
 await mkdir(path.join(f.sourceRoot,'units','incomplete'));
 await assert.rejects(createLegacyCoreBackup(f),/incomplete record/);
 await rm(path.join(f.sourceRoot,'units','incomplete'),{recursive:true});
 const linked=path.join(f.destination,'linked.json');
 await symlink(f.filename,linked);
 await assert.rejects(createLegacyCoreBackup({...f,filename:linked}),/symbolic link/);
 await assert.rejects(createLegacyCoreBackup({...f,filename:path.join(f.sourceRoot,'restore.json')}),/outside the source/);
 assert.deepEqual((await readdir(f.destination)).sort(),['corrupted.json','legacy.snapshot.json','linked.json']);
});
