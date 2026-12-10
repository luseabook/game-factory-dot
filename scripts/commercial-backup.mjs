import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,existsSync,openSync,closeSync,unlinkSync,mkdirSync,copyFileSync,constants,createReadStream} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {DatabaseSync,backup} from 'node:sqlite';

const [action,source,out]=process.argv.slice(2);
const sha=async path=>{const h=createHash('sha256');for await(const chunk of createReadStream(path))h.update(chunk);return h.digest('hex');};
const inspect=path=>{
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    const rows=db.prepare('PRAGMA integrity_check').all();
    if(rows.length!==1||rows[0].integrity_check!=='ok')throw Error('SQLite integrity check failed');
    if(db.prepare('PRAGMA foreign_key_check').get())throw Error('SQLite foreign-key check failed');
  } finally {db.close();}
};
process.umask(0o077);
if(action==='create'&&source&&out){
  const target=resolve(out),meta=target+'.json';
  if(existsSync(target)||existsSync(meta)||target===resolve(source))throw Error('Backup destination already exists');
  mkdirSync(dirname(target),{recursive:true,mode:0o700});
  const temp=target+'.partial';
  closeSync(openSync(temp,'wx',0o600));
  const db=new DatabaseSync(resolve(source),{readOnly:true});
  try{
    await backup(db,temp);inspect(temp);
    const manifest={version:1,algorithm:'SHA256',sha256:await sha(temp),recordedAt:new Date().toISOString(),integrity:'ok'};
    // Refuse overwrite. This tool never swaps or edits a live database.
    copyFileSync(temp,target,constants.COPYFILE_EXCL);
    writeFileSync(meta,JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
    console.log(JSON.stringify(manifest));
  } finally {db.close();unlinkSync(temp);}
} else if(action==='verify'&&source){
  const target=resolve(source),manifest=JSON.parse(readFileSync(target+'.json','utf8'));
  if(manifest.version!==1||manifest.algorithm!=='SHA256'||(await sha(target))!==manifest.sha256)throw Error('Backup hash does not match manifest');
  inspect(target);
  if(out){const restore=resolve(out);if(restore===target||existsSync(restore))throw Error('Use a new non-live restore database');copyFileSync(target,restore,constants.COPYFILE_EXCL);inspect(restore);}
  console.log(JSON.stringify({verified:true,sha256:manifest.sha256,restoredCopy:!!out}));
} else throw Error('Usage: commercial-backup.mjs create SOURCE NEW_BACKUP | verify BACKUP [NEW_RESTORE_COPY]');
