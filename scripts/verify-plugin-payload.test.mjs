import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { verifyPluginPayload } from './verify-plugin-payload.mjs';

const repo=fileURLToPath(new URL('../',import.meta.url));
const payloadInputs=['.agents','.claude-plugin','.codex-plugin','package.json','assets','hooks','scripts','skills'];

async function isolatedPayload(t){
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'isolated-plugin-payload-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await Promise.all(payloadInputs.map(name=>cp(path.join(repo,name),path.join(root,name),{
  recursive:true,filter:source=>!source.endsWith('.test.mjs'),
 })));
 return root;
}

test('standalone local package exercises actual SQLite CLI and exact capsule hook with no installed state',async t=>{
 const root=await isolatedPayload(t);
 const before=await readdir(root);
 const state=await verifyPluginPayload(root);
 assert.equal(state.kind,'offline-fixture');
 assert.equal(state.readOnly,true);
 assert.equal(state.nativeTrustObserved,false);
 assert.equal(state.installed,false);
 assert.equal(state.node,process.version);
 assert.ok(state.packetBytes>0&&state.packetBytes<=4096);
 assert.equal(state.explicitFixtureAcknowledgment,true);
 assert.deepEqual(await readdir(root),before);
});

test('payload rejects divergent versions, ambient activation and missing hook dependency',async t=>{
 const root=await isolatedPayload(t);
 const plugin=path.join(root,'.codex-plugin/plugin.json');
 const original=await readFile(plugin,'utf8');
 await writeFile(plugin,JSON.stringify({...JSON.parse(original),version:'0.0.0'}));
 await assert.rejects(verifyPluginPayload(root),/identity or version disagrees/);
 await writeFile(plugin,original);
 const config=path.join(root,'scripts/codex-hooks.json');
 const originalHooks=await readFile(config,'utf8');
 await writeFile(config,JSON.stringify({hooks:{SessionStart:[{hooks:[{type:'command',command:'node scripts/codex-startup-context-hook.mjs'}]}]}}));
 await assert.rejects(verifyPluginPayload(root),/separate opt-in/);
 await writeFile(config,originalHooks);
 await rm(path.join(root,'scripts/lib/fresh-session-job.mjs'));
 await assert.rejects(verifyPluginPayload(root),{code:'ENOENT'});
});

for(const missing of ['assets/icon.svg','skills/unit/SKILL.md','scripts/policy-startup-hook.mjs','scripts/continuity-stop-hook.mjs']){
 test(`payload rejects a missing declared or discovered file: ${missing}`,async t=>{
  const root=await isolatedPayload(t);
  await rm(path.join(root,missing));
  await assert.rejects(verifyPluginPayload(root),{code:'ENOENT'});
 });
}


test('release smoke refuses a coherent unintended version or an unpinned CLI invocation',async t=>{
 const root=await isolatedPayload(t);
 const actual=JSON.parse(await readFile(path.join(root,'package.json'),'utf8')).version;
 const unwanted=actual==='1.0.0'?'0.1.91':'1.0.0';
 const verifier=path.join(root,'scripts/verify-plugin-payload.mjs');
 const args=[verifier,'--plugin-root',root];
 const run=more=>spawnSync(process.execPath,[...args,...more],{encoding:'utf8',timeout:10000});
 const missing=run([]);
 assert.equal(missing.status,1);
 assert.match(missing.stderr,/--expected-version/);
 const mismatch=run(['--expected-version',unwanted]);
 assert.equal(mismatch.status,1);
 assert.equal(mismatch.stdout,'');
 assert.match(mismatch.stderr,/does not match the expected package version/);
 const exact=run(['--expected-version',actual]);
 assert.equal(exact.status,0,exact.stderr);
 assert.equal(JSON.parse(exact.stdout).version,actual);
});
