#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const maxArchiveBytes=128n*1024n*1024n;
const commitPattern=/^[0-9a-f]{40}$/;
const digestPattern=/^[0-9a-f]{64}$/;
const reject=message=>{throw Object.assign(new Error(message),{code:'RELEASE_ARCHIVE_INVALID'});};

// Git SHA-1 tar archives place the commit in the first PAX global comment.
// This deliberately handles only Git's uncompressed ustar envelope, not arbitrary PAX or tar extraction.
function gitTarCommit(header) {
 const octal=(offset,end)=>{
  const field=/^ *([0-7]+)[\x00 ]*$/.exec(header.subarray(offset,end).toString('latin1'));
  return field?Number.parseInt(field[1],8):NaN;
 };
 if(header[156]!==0x67||!header.subarray(257,265).equals(Buffer.from('ustar\0'+'00')))
  return null;
 const size=octal(124,136), recorded=octal(148,156);
 let computed=0;
 for(let index=0;index<512;index++)computed+=index>=148&&index<156?32:header[index];
 if(recorded!==computed||!Number.isSafeInteger(size)||size<52||size>512)return null;
 const field=header.subarray(512,564).toString('latin1');
 return /^52 comment=([0-9a-f]{40})\n$/.exec(field)?.[1]??null;
}

export async function verifyReleaseArchive({archive,expectedCommit,expectedSha256}={}){
 if(typeof archive!=='string'||!path.isAbsolute(archive))reject('an absolute archive path is required');
 if(typeof expectedCommit!=='string'||!commitPattern.test(expectedCommit))reject('an exact 40-character Git commit is required');
 if(typeof expectedSha256!=='string'||!digestPattern.test(expectedSha256))reject('an exact SHA-256 digest is required');
 const file=await open(archive,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const before=await file.stat({bigint:true});
  if(!before.isFile()||before.size<1024n||before.size>maxArchiveBytes)
   reject('expected a regular Git tar archive no larger than 128 MiB');
  const sha=createHash('sha256');
  const header=Buffer.alloc(1024);
  const chunk=Buffer.alloc(64*1024);
  let size=0;
  while(size<Number(before.size)){
   const {bytesRead}=await file.read(chunk,0,Math.min(chunk.length,Number(before.size)-size),size);
   if(!bytesRead)reject('archive changed while it was read');
   if(size<header.length)chunk.copy(header,size,0,Math.min(bytesRead,header.length-size));
   sha.update(chunk.subarray(0,bytesRead));
   size+=bytesRead;
  }
  const after=await file.stat({bigint:true});
  if(after.size!==before.size||after.mtimeNs!==before.mtimeNs||after.ctimeNs!==before.ctimeNs)
   reject('archive changed while it was read');
  const sha256=sha.digest('hex');
  if(sha256!==expectedSha256)reject('archive bytes do not match the expected SHA-256');
  const commit=gitTarCommit(header);
  if(!commit)reject('archive lacks a readable Git commit header');
  if(commit!==expectedCommit)reject('archive commit does not match the expected Git commit');
  return {kind:'git-tar-candidate',commit,sha256,bytes:size};
 }finally{await file.close();}
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{
  const [archiveFlag,archive,commitFlag,expectedCommit,digestFlag,expectedSha256,...extra]=process.argv.slice(2);
  if(archiveFlag!=='--archive'||commitFlag!=='--expected-commit'||digestFlag!=='--expected-sha256'||extra.length)
   reject('Usage: verify-release-archive --archive <absolute-path> --expected-commit <sha> --expected-sha256 <digest>');
  console.log(JSON.stringify(await verifyReleaseArchive({archive,expectedCommit,expectedSha256})));
 }catch(error){
  console.error(error.code==='RELEASE_ARCHIVE_INVALID'?error.message:'Unable to verify the local release archive');
  process.exitCode=1;
 }
}
