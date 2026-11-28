import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inventoryLegacyWorkState } from './work-state-inventory.mjs';
import { readVerifiedLegacyCoreBackup } from './legacy-backup.mjs';
import { supportsSqliteWorkStateNode } from './sqlite-work-state.mjs';

const applicationId=0x46534831; // Isolated shadow, never the actionable work DB.
const schema='harness.legacy-shadow/1';
const hash=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const fail=(message,code='LEGACY_SHADOW_INVALID')=>{throw Object.assign(new Error(message),{code});};

function project(inventory){
 const rows=new Map();
 const add=(kind,name,value)=>{
  const key=kind+':'+name;
  if(rows.has(key) || rows.size>=50000)fail('legacy shadow projection is ambiguous or exceeds its bound');
  rows.set(key,JSON.stringify(value));
 };
 for(const row of inventory.currentGoals)add('goal',row.id,row);
 for(const row of [...inventory.currentUnits,...inventory.closedDependencies]){
  if(!rows.has('unit:'+row.id))add('unit',row.id,row);
 }
 for(const row of inventory.planned)add('planned',row.goal+':'+row.unit,row);
 for(const row of inventory.pendingEffects)add('effect',row.unit+':'+row.seq,row);
 for(const row of inventory.pendingFinalizations)add('finalization',row.unit,row);
 for(const row of inventory.pendingWatches)add('watch-pending',row.watch,row);
 for(const row of inventory.liveWatches)add('watch-live',row.watch,row);
 for(const row of inventory.priorReceiptDomains)add('domain',row.record+':'+row.domain,row);
 add('inventory','reconciliation',{watchRunnerPresent:inventory.watchRunnerPresent,causeRegistryPresent:inventory.causeRegistryPresent,
  omitted:inventory.omitted});
 return [...rows].sort(([a],[b])=>a<b?-1:a>b?1:0);
}

function sqliteLocation(file,readOnly){
 const uri=pathToFileURL(file);
 uri.searchParams.set('mode',readOnly?'ro':'rw');
 return uri.href;
}

async function verifyShadow(DatabaseSync,filename,expected,rows){
 if(await realpath(filename)!==filename)fail('shadow file is not a canonical regular file');
 const before=await lstat(filename,{bigint:true});
 if(!before.isFile() || before.size>64n*1024n*1024n || (before.mode & 0o077n)!==0n)fail('shadow file must be private');
 const db=new DatabaseSync(sqliteLocation(filename,true),{readOnly:true});
 try{
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
  if(db.prepare('PRAGMA application_id').get().application_id!==applicationId ||
     db.prepare('PRAGMA user_version').get().user_version!==1 ||
     db.prepare('PRAGMA quick_check(1)').get().quick_check!=='ok')
   fail('existing file is not a valid shadow store');
  if(db.prepare('SELECT COUNT(*) AS count FROM projection').get().count!==rows.length ||
     db.prepare('SELECT COUNT(*) AS count FROM manifest').get().count!==1 ||
     db.prepare('SELECT body FROM manifest WHERE id=1').get()?.body!==expected)
   fail('existing shadow conflicts with verified input');
  const actual=db.prepare('SELECT value FROM projection WHERE key=?');
  for(const [key,value] of rows)if(actual.get(key)?.value!==value)fail('shadow records differ from verified source projection');
  const after=await lstat(filename,{bigint:true});
  if(['dev','ino','size','mtimeNs'].some(key=>before[key]!==after[key]))fail('shadow changed during readback');
 }finally{db.close();}
}

async function createShadow(DatabaseSync,filename,manifest,rows){
 await writeFile(filename,'',{flag:'wx',mode:0o600});
 const db=new DatabaseSync(sqliteLocation(filename,false));
 try{
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
  try{
   db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=1;
    CREATE TABLE manifest(id INTEGER PRIMARY KEY CHECK (id=1),body TEXT NOT NULL CHECK(json_valid(body))) STRICT;
    CREATE TABLE projection(key TEXT PRIMARY KEY,value TEXT NOT NULL CHECK(json_valid(value))) STRICT;`);
   db.prepare('INSERT INTO manifest VALUES(1,?)').run(manifest);
   const insert=db.prepare('INSERT INTO projection VALUES(?,?)');
   for(const row of rows)insert.run(...row);
   db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
 }finally{db.close();}
}

export async function importLegacyShadow({backupPath,backupDigest,destination}){
 if(!supportsSqliteWorkStateNode(process.versions.node))fail('native SQLite runtime is unsupported');
 if(!path.isAbsolute(destination??'') || path.basename(destination)!=='legacy-shadow.sqlite')
  fail('expected a dedicated legacy-shadow.sqlite destination');
 const parent=await realpath(path.dirname(destination));
 const parentStat=await lstat(parent,{bigint:true});
 if(path.join(parent,'legacy-shadow.sqlite')!==destination || (parentStat.mode & 0o077n)!==0n ||
    parentStat.uid!==BigInt(process.getuid?.()??-1))fail('shadow destination directory must be canonical and owner-only');
 const backup=await readVerifiedLegacyCoreBackup(backupPath,backupDigest);
 const {DatabaseSync}=await import('node:sqlite');
 const staging=await mkdtemp(path.join(parent,'.legacy-shadow-'));
 try{
  const source=path.join(staging,'source');
  await mkdir(source,{mode:0o700});
  for(const row of backup.files){
   const file=path.join(source,row.path); // The backup verifier allows only canonical core relative paths.
   await mkdir(path.dirname(file),{recursive:true,mode:0o700});
   await writeFile(file,row.content,{flag:'wx',mode:0o600});
  }
  const inventory=await inventoryLegacyWorkState(source);
  if(inventory.sourceSeal!==backup.sourceSeal || inventory.locks.length)
   fail('verified archive does not reconstruct the approved source seal');
  const rows=project(inventory);
  const receipt={schema,authority:'diagnostic-only',backupDigest,sourceSeal:inventory.sourceSeal,
   projectionDigest:hash(JSON.stringify(rows)),rowCount:rows.length};
  const manifest=JSON.stringify(receipt),file=path.join(staging,'candidate.sqlite');
  await createShadow(DatabaseSync,file,manifest,rows);
  await verifyShadow(DatabaseSync,file,manifest,rows);
  const currentParent=await lstat(parent,{bigint:true});
  if(await realpath(parent)!==parent || ['dev','ino','mode','uid'].some(key=>parentStat[key]!==currentParent[key]))
   fail('shadow destination directory changed');
  let publication='created';
  try{await link(file,destination);}
  catch(error){if(error.code!=='EEXIST')throw error;publication='already-present';}
  const directory=await open(parent,'r');
  try{await directory.sync();}finally{await directory.close();}
  await verifyShadow(DatabaseSync,destination,manifest,rows);
  return {...receipt,publication};
 }finally{await rm(staging,{recursive:true,force:true});}
}
