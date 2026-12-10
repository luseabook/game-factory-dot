import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes,randomUUID,createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { install as installProduction } from '../commercial-production/index.mjs';
import { collectBuild } from '../../apps/control-plane/builds.mjs';
import { fileURLToPath } from 'node:url';

const app=new URL('../../',import.meta.url),sha=bytes=>createHash('sha256').update(bytes).digest('hex');

test('registered built-in round reaches a real PNG and result over the authenticated commercial HTTP route', {timeout:12_000}, async t=>{
  const d=await mkdtemp(join(tmpdir(),'factory-stream-http-'));
  const filename=join(d,'stream.sqlite'),identities=join(d,'identities.json');
  const reserve=createServer().listen(0,'127.0.0.1');await once(reserve,'listening');
  const {port}=reserve.address();await new Promise(resolve=>reserve.close(resolve));
  const built=collectBuild(fileURLToPath(new URL('../graybox/',import.meta.url)));
  const subject={tenantId:'stream-test-studio',userId:'stream-reviewer',role:'reviewer'};
  const other={...subject,userId:'other-reviewer'};
  const firstToken=randomBytes(32).toString('base64url'),otherToken=randomBytes(32).toString('base64url');
  await writeFile(identities,JSON.stringify({principals:[{...subject,tokenHash:sha(firstToken)},{...other,tokenHash:sha(otherToken)}]}),{mode:0o600});
  // The approval here is a deliberate authority fixture for route smoke, not external evidence.
  const db=new DatabaseSync(filename);db.exec('PRAGMA foreign_keys=ON');installProduction(db);
  const buildSha256=built.sha256, projectId='stream-test-project', versionId='stream-test-version', joined='2026-01-01T00:00:00.000Z';
  db.prepare('INSERT INTO gf_prod_batches VALUES(?,?,?,?,?,?,?,?)').run('test-batch',subject.tenantId,'stream-batch','test-owner','f'.repeat(64),'{}','{}',joined);
  db.prepare('INSERT INTO gf_prod_projects VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(projectId,subject.tenantId,1,'test-batch','candidate-b','Test QA only','test-coder',2,'WAITING_PLAYTEST',versionId,joined,joined);
  db.prepare('INSERT INTO gf_prod_versions VALUES(?,?,?,?,?,?,?,?)').run(versionId,projectId,subject.tenantId,1,null,0,JSON.stringify({build:{buildSha256},ledger:{rulesetId:'route-switch-1'},quality:{id:'test-quality',verdict:'PASS',assessment:{total:87}}}),joined);
  db.close();
  const env={...process.env,COMMERCIAL_PORT:String(port),FACTORY_COMMERCIAL_DB:filename,FACTORY_COMMERCIAL_IDENTITIES:identities};
  delete env.FACTORY_COMMERCIAL_AUTHORITY;delete env.FACTORY_BLUEPRINT_KEY_FILE;
  const child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:app,env,stdio:['ignore','pipe','pipe']});
  let log='';for(const s of [child.stdout,child.stderr])s.on('data',b=>{log=(log+b).slice(-3000);});child.on('error',e=>{log+=e.message;});
  const finish=once(child,'close');
  async function stop(){if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await finish;}
  t.after(async()=>{await stop();await rm(d,{recursive:true,force:true});});
  const origin=`http://127.0.0.1:${port}`;
  let ready=false;
  for(let i=0;i<70;i++){
    if(child.exitCode!==null)break;
    try{if((await fetch(origin+'/commercial/health',{signal:AbortSignal.timeout(150)})).ok){ready=true;break;}}catch{ /* startup */ }
    await delay(40);
  }
  assert.ok(ready,`commercial service did not start: ${log}`);
  async function call(action,body,token=firstToken,key=randomUUID()){
    const res=await fetch(origin+'/commercial/api',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,Origin:origin,'Idempotency-Key':key},body:JSON.stringify({action,body}),signal:AbortSignal.timeout(3500)});
    return {status:res.status,cache:res.headers.get('Cache-Control'),data:await res.json()};
  }
  const opened=await call('stream.open',{projectId,versionId,buildSha256,scenario:'B'});
  assert.equal(opened.status,200,JSON.stringify(opened.data.error));
  const sessionId=opened.data.session.id;
  const context={sessionId};
  assert.equal((await call('stream.frame',context,otherToken)).status,404);
  const fKey=randomUUID(),sKey=randomUUID();
  const first=await call('stream.frame',context,firstToken,fKey);
  assert.equal(first.status,200);assert.equal(first.cache,'no-store');
  assert.equal(first.data.frame.mimeType,'image/png');
  const pressed=await call('stream.input',{...context,seq:1,action:'BANK'});
  assert.equal(pressed.data.session.phase,'ANIMATING');
  await delay(1250);
  const landed=await call('stream.frame',context,firstToken,sKey);
  assert.equal(landed.status,200);assert.equal(landed.data.result.won,true);assert.equal(landed.data.result.reason,'docked');
  assert.notEqual(landed.data.frame.sha256,first.data.frame.sha256);
  assert.equal(landed.data.frame.sha256,sha(Buffer.from(landed.data.frame.data,'base64')));
  assert.equal((await call('stream.close',context)).data.session.phase,'CLOSED');
  assert.equal((await call('stream.frame',context)).data.frame,null);
  await stop();
  const persisted=new DatabaseSync(filename);
  try{
    assert.equal(persisted.prepare('SELECT count(*) n FROM commercial_receipt WHERE operation_key IN (?,?)').get(fKey,sKey).n,0);
    assert.equal(persisted.prepare("SELECT count(*) n FROM comm_audit WHERE action='stream.frame'").get().n,0);
    assert.deepEqual(persisted.prepare('SELECT kind FROM stream_audit WHERE session_id=? ORDER BY seq').all(sessionId).map(row=>row.kind),['OPENED','INPUT','CLOSED']);
  } finally{persisted.close();}
});
