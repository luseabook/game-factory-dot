import {readFileSync,readdirSync,mkdirSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';

export const sha256 = input => createHash('sha256').update(input).digest('hex');
export const frame = files => JSON.stringify(Object.entries(files).sort(([a],[b])=>a<b?-1:a>b?1:0));
export const isHash = x => typeof x==='string' && /^[a-f0-9]{64}$/.test(x);
export const isAsset = x => /^[a-zA-Z0-9._-]+\.(html|m?js|css|svg)$/.test(x);

export function collectBuild(dir) {
  // Only checked-in, operator-trusted source is eligible; no tenant code execution.
  const files={};
  for(const entry of readdirSync(dir,{withFileTypes:true})){
    if(!entry.isFile()||!isAsset(entry.name)||/(^|\.)test\./.test(entry.name))continue;
    files[entry.name]=readFileSync(join(dir,entry.name)).toString('base64');
  }
  if(!files['index.html']||!files['engine.mjs']||!files['probe.mjs']) throw Error('Greybox incomplete');
  const manifest=frame(files);
  return {sha256:sha256(manifest),manifest,rulesetId:'graybox-v1',files:Object.keys(files).sort()};
}
export function readBuild(row,sha) {
  if(!row||sha256(row.files)!==sha) throw Error('Build digest verification failed');
  const entries=JSON.parse(row.files);
  if(!Array.isArray(entries)||entries.some(([n])=>!isAsset(n)))throw Error('Invalid artifact manifest');
  return Object.fromEntries(entries);
}
export async function loadBuildModule(files,sha,filename,root) {
  if(!isHash(sha)||!['engine.mjs','probe.mjs'].includes(filename))throw Error('Invalid build import');
  const dir=resolve(root,sha);
  mkdirSync(dir,{recursive:true});
  for(const [name,value] of Object.entries(files)){
    const target=join(dir,name),bytes=Buffer.from(value,'base64');
    try { writeFileSync(target,bytes,{flag:'wx',mode:0o600}); }
    catch(e) { if(e.code!=='EEXIST'||!readFileSync(target).equals(bytes)) throw Error('Build cache verification failed'); }
  }
  return import(pathToFileURL(join(dir,filename)).href);
}
