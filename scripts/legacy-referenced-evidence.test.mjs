import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,readdir,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createAdapters} from './lib/adapters.mjs';
import {runUnitCli} from './lib/unit-driver.mjs';
import {createUnitStateStore} from './lib/unit-state.mjs';
import {createLegacyCoreBackup} from './lib/legacy-backup.mjs';
import {createLegacyReferencedEvidence,verifyLegacyReferencedEvidence} from './lib/legacy-referenced-evidence.mjs';

const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
async function fixture(t){
 const dir=await realpath(await mkdtemp(path.join(os.tmpdir(),'legacy-evidence-')));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const sourceRoot=path.join(dir,'source'),out=path.join(dir,'retained');
 await mkdir(out,{mode:0o700});
 const put=async(rel,bytes)=>{
  const name=path.join(sourceRoot,rel);await mkdir(path.dirname(name),{recursive:true,mode:0o700});
  await writeFile(name,bytes,{mode:0o600});return name;
 };
 const failure='{"reason":"private recovery fact"}\n',gate='private captured gate\n',diagnostics='private stderr\n';
 const gateRel='units/active/gate-reports/'+hash(gate).slice(7)+'.log';
 const diagRel='units/active/gate-reports/'+hash(diagnostics).slice(7)+'.log';
 const failRel='units/active/failures/recovery.json';
 const expected=new Map([[failRel,failure],[gateRel,gate],[diagRel,diagnostics]]);
 for(const [rel,bytes] of expected)await put(rel,bytes);
 await put('units/active/failures/ignored.json','IGNORE_LEGACY_FILE');
 const failureRef={path:failRel,digest:hash(failure)};
 const evidence={gate:'tests',report:path.join(sourceRoot,gateRel),digest:hash(gate),
  execution:{kind:'isolated-snapshot-v1',diagnostics:{report:path.join(sourceRoot,diagRel),digest:hash(diagnostics)}}};
 const record={schema:'harness.unit/1',unit:'active',kind:'impl',state:'Implementing',revision:5,
  failures:[{path:'units/active/failures/ignored.json',digest:hash('IGNORE_LEGACY_FILE')},failureRef],
  gateRecovery:{baseline:evidence,failure:failureRef},evidence:[evidence],
  stages:[{name:'repair',attempts:[{endedAt:null,inputPath:'stages/unread.json'}]}]};
 const recordPath=await put('units/active/unit.json',JSON.stringify(record));
 const withQuiescedSource=async(root,run)=>{assert.equal(root,sourceRoot);return run(async()=>{});};
 const corePath=path.join(out,'core.json'),filename=path.join(out,'supplement.json');
 const backup=()=>createLegacyCoreBackup({sourceRoot,filename:corePath,withQuiescedSource});
 const core=await backup();
 return {dir,sourceRoot,corePath,coreDigest:core.digest,filename,withQuiescedSource,backup,core,record,recordPath,out,put,expected,failRel,gateRel};
}

test('typed current evidence is backed up privately, read back against its pinned core and independently decoded',async t=>{
 const f=await fixture(t);
 const [a,b]=await Promise.all([createLegacyReferencedEvidence(f),createLegacyReferencedEvidence(f)]);
 assert.deepEqual([a.publication,b.publication].sort(),['already-present','created']);
 assert.equal(a.authority,'partial-evidence-only');
 assert.equal(a.sourceSeal,f.core.sourceSeal);
 assert.deepEqual(a.unsupported,['active-stage-input']);
 assert.equal(a.fileCount,3);
 assert.doesNotMatch(JSON.stringify(a),/private captured|ignored|\/source\//);
 const {publication,...proof}=a;
 assert.deepEqual(await verifyLegacyReferencedEvidence(f.filename,a),proof);
 const packed=JSON.parse(await readFile(f.filename,'utf8'));
 for(const item of packed.files){
  const restored=path.join(f.dir,'restore-fixture',item.path);
  await mkdir(path.dirname(restored),{recursive:true,mode:0o700});
  await writeFile(restored,Buffer.from(item.contents,'base64'),{flag:'wx',mode:0o600});
  assert.equal(hash(await readFile(restored)),item.digest);
  assert.equal(Buffer.from(item.contents,'base64').toString('utf8'),f.expected.get(item.path));
  assert.equal(item.digest,hash(f.expected.get(item.path)));
 }
 assert.deepEqual(await readdir(f.out),['core.json','supplement.json']);
 const corrupted=path.join(f.out,'corrupted.json');
 packed.files[0].contents=Buffer.from('tampered artifact').toString('base64');
 const wrong=JSON.stringify(packed);
 await writeFile(corrupted,wrong,{mode:0o600});
 await assert.rejects(verifyLegacyReferencedEvidence(corrupted,{...proof,archiveDigest:hash(wrong)}),/entry integrity/);

});

test('missing, mutated, linked evidence and wrong core seal never publish a restore claim',async t=>{
 const f=await fixture(t);
 await f.put(f.gateRel,'changed');
 await assert.rejects(createLegacyReferencedEvidence(f),/digest changed/);
 const filename=path.join(f.sourceRoot,f.gateRel);
 await rm(filename);await assert.rejects(createLegacyReferencedEvidence(f),{code:'ENOENT'});
 await symlink(path.join(f.sourceRoot,f.failRel),filename);
 await assert.rejects(createLegacyReferencedEvidence(f),/canonical regular/);
 await rm(filename);await f.put(f.gateRel,f.expected.get(f.gateRel));
 await writeFile(f.recordPath,JSON.stringify({...f.record,revision:6}));
 await assert.rejects(createLegacyReferencedEvidence(f),/core state no longer/);
 assert.deepEqual(await readdir(f.out),['core.json']);
});

test('a typed reference cannot escape its namespace; a lost hold leaves no staged archive',async t=>{
 const f=await fixture(t);
 await assert.rejects(createLegacyReferencedEvidence({...f,withQuiescedSource:async(_root,run)=>{
  let checked=0;return run(async()=>{if(++checked===2)throw Error('hold lost');});
 }}),/hold lost/);
 assert.deepEqual(await readdir(f.out),['core.json']);
 await rm(f.corePath);
 const outside={path:'../unexpected.json',digest:hash('private')};
 await writeFile(f.recordPath,JSON.stringify({...f.record,failures:[outside]}));
 const replacement=await f.backup();
 await assert.rejects(createLegacyReferencedEvidence({...f,coreDigest:replacement.digest}),/escaped its exact unit namespace/);
 assert.deepEqual(await readdir(f.out),['core.json']);
});

test('preserve a real v1 control-plane StageInput and independently verify its attempt and byte digests',async t=>{
 const folder=await realpath(await mkdtemp(path.join(os.tmpdir(),'legacy-stage-artifact-')));
 t.after(()=>rm(folder,{recursive:true,force:true}));
 const cwd=path.join(folder,'repo'),out=path.join(folder,'backup');
 await mkdir(cwd,{mode:0o700});await mkdir(out,{mode:0o700});
 const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
 git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 await writeFile(path.join(cwd,'code.txt'),'seed');git('add','code.txt');git('commit','-qm','regular fixture');
 const original=path.join(cwd,'.git','work-state'),store=createUnitStateStore(original);
 await store.create({schema:'harness.unit/1',unit:'actual',kind:'impl',state:'Implementing',request:'fixture',
  policy:{goal:{class:'task'}},scopePaths:['code.txt'],acceptance:[{id:'AC-1',text:'works',status:'open'}],
  head:git('rev-parse','HEAD'),contentFingerprint:'fixture-content',stages:[],evidence:[],findings:[],assumptions:[],openDecisions:[],canon:[],feedback:[]});
 const result=await runUnitCli(['unit','stage','open','actual','implement'],{cwd,stateRoot:original,
  contractsDir:fileURLToPath(new URL('../skills',import.meta.url)),adapters:createAdapters({repositoryRoot:cwd})});
 const opened=JSON.parse(result.trim().split('\n').at(-1).slice(7));
 assert.equal(opened.code,0,JSON.stringify(opened));
 const record=await store.read('actual'),attempt=record.stages[0].attempts[0];
 const input=await readFile(opened.input);
 const corePath=path.join(out,'core.json'),filename=path.join(out,'supplement.json');
 const withQuiescedSource=async(_root,run)=>run(async()=>{});
 await assert.rejects(createLegacyCoreBackup({sourceRoot:original,filename:corePath,withQuiescedSource}),{code:'LEGACY_BACKUP_UNFENCED'});
 // The real writer left an advisory guard inode even though its command completed.
 // A byte-exact disposable copy tests the reference type, not a native writer fence.
 const sourceRoot=path.join(folder,'frozen-input-fixture'), unitDir=path.join(sourceRoot,'units','actual');
 const copiedInput=path.join(unitDir,attempt.inputPath);
 await mkdir(path.dirname(copiedInput),{recursive:true,mode:0o700});
 await writeFile(path.join(unitDir,'unit.json'),await readFile(path.join(original,'units/actual/unit.json')),{mode:0o600});
 await writeFile(copiedInput,input,{mode:0o600});
 const core=await createLegacyCoreBackup({sourceRoot,filename:corePath,withQuiescedSource});
 const request={sourceRoot,corePath,coreDigest:core.digest,filename,withQuiescedSource};
 const proof=await createLegacyReferencedEvidence(request);
 assert.deepEqual(proof.unsupported,[]);
 const packed=JSON.parse(await readFile(filename,'utf8')), [artifact]=packed.files;
 assert.deepEqual(artifact.stageBinding,{checkpointHead:attempt.checkpointHead,inputDigest:attempt.inputDigest,inputRevision:attempt.inputRevision});
 assert.deepEqual(Buffer.from(artifact.contents,'base64'),input);
 assert.equal(artifact.digest,hash(input));
 assert.notEqual(artifact.digest,artifact.stageBinding.inputDigest);
 await verifyLegacyReferencedEvidence(filename,proof);
 const decoded=JSON.parse(input);decoded.data={...decoded.data,feedback:['substituted']};
 await writeFile(copiedInput,JSON.stringify(decoded));
 const invalid=path.join(out,'inconsistent.json');
 await assert.rejects(createLegacyReferencedEvidence({...request,filename:invalid}),/does not match its recorded attempt/);
 assert.deepEqual((await readdir(out)).sort(),['core.json','supplement.json']);
});
