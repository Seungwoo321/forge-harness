import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { verifyReleaseArchive } from './verify-release-archive.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const cli=fileURLToPath(new URL('./verify-release-archive.mjs',import.meta.url));

async function fixture(t){
 const repo=await mkdtemp(path.join(os.tmpdir(),'release-archive-'));
 t.after(()=>rm(repo,{recursive:true,force:true}));
 const git=(...args)=>{
  const child=spawnSync('git',args,{cwd:repo,timeout:5000});
  assert.equal(child.status,0,child.stderr.toString());
  return child.stdout;
 };
 git('init','-q','--object-format=sha1');
 await writeFile(path.join(repo,'version'),'first');
 git('add','version');
 git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','first');
 const first=git('rev-parse','HEAD').toString().trim();
 await writeFile(path.join(repo,'version'),'second');
 git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qam','second');
 const expectedCommit=git('rev-parse','HEAD').toString().trim();
 const archive=path.join(repo,'candidate.tar');
 const make=ref=>git('archive','--format=tar',ref);
 const bytes=make(expectedCommit);
 await writeFile(archive,bytes);
 return {archive,expectedCommit,expectedSha256:digest(bytes),first,make};
}

test('actual exported Git tar is checked against separate pins through the documented CLI',async t=>{
 const f=await fixture(t);
 const before=await readFile(f.archive);
 const result=spawnSync(process.execPath,[cli,'--archive',f.archive,'--expected-commit',f.expectedCommit,
  '--expected-sha256',f.expectedSha256],{encoding:'utf8',timeout:10000});
 assert.equal(result.status,0,result.stderr);
 assert.deepEqual(JSON.parse(result.stdout),{kind:'git-tar-candidate',commit:f.expectedCommit,sha256:f.expectedSha256,bytes:before.length});
 assert.deepEqual(await readFile(f.archive),before);
});

test('artifact bytes and embedded commit must both match external pins',async t=>{
 const f=await fixture(t);
 const other=f.make(f.first);
 await writeFile(f.archive,other);
 await assert.rejects(verifyReleaseArchive(f),/archive bytes do not match/);
 await assert.rejects(verifyReleaseArchive({...f,expectedSha256:digest(other)}),/archive commit does not match/);
 const tree=f.make('HEAD^{tree}');
 await writeFile(f.archive,tree);
 await assert.rejects(verifyReleaseArchive({...f,expectedSha256:digest(tree)}),/lacks a readable Git commit header/);
});

test('malformed pins and unsafe file shapes are not valid release evidence',async t=>{
 const f=await fixture(t);
 await assert.rejects(verifyReleaseArchive({...f,expectedCommit:'HEAD'}),/exact 40-character/);
 await assert.rejects(verifyReleaseArchive({...f,expectedSha256:undefined}),/exact SHA-256/);
 await assert.rejects(verifyReleaseArchive({...f,archive:path.dirname(f.archive)}),/regular Git tar/);
 const alias=f.archive+'.symlink';
 await symlink(f.archive,alias);
 await assert.rejects(verifyReleaseArchive({...f,archive:alias}));
});


test('verification is self-contained even when caller PATH has no usable commands',async t=>{
 const f=await fixture(t);
 const bin=path.join(path.dirname(f.archive),'bin');
 await mkdir(bin);
 await writeFile(path.join(bin,'git'),'#!/bin/sh\nexit 55\n',{mode:0o700});
 const result=spawnSync(process.execPath,[cli,'--archive',f.archive,'--expected-commit',f.expectedCommit,
  '--expected-sha256',f.expectedSha256],{env:{...process.env,PATH:bin},encoding:'utf8',timeout:10000});
 assert.equal(result.status,0,result.stderr);
 assert.equal(JSON.parse(result.stdout).commit,f.expectedCommit);
});


test('an externally pinned archive with a malformed Git header still fails closed',async t=>{
 const f=await fixture(t);
 const bytes=await readFile(f.archive);
 for(const [offset,replacement] of [[156,0x78],[148,0x38],[257,0x00],[512,0x30]]){
  const damaged=Buffer.from(bytes);
  damaged[offset]=replacement;
  await writeFile(f.archive,damaged);
  await assert.rejects(verifyReleaseArchive({...f,expectedSha256:digest(damaged)}),/lacks a readable Git commit header/);
 }
});
