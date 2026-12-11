import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

const root=fileURLToPath(new URL('../../',import.meta.url));
const sha=x=>createHash('sha256').update(x).digest('hex');
const secret=(prefix='gfr_')=>prefix+randomBytes(32).toString('base64url');
const pause=n=>new Promise(done=>setTimeout(done,n));
const shellEnv=Object.fromEntries(Object.entries(process.env)
  .filter(([k])=>!(/^(?:FACTORY_|COMMERCIAL_PORT$|PORT$|PREVIEW_PORT$|NODE_OPTIONS$)/).test(k)));
export const unsafeFixtureWrites=[
  'gf_prod_batches','gf_prod_projects','gf_prod_versions','gf_prod_evidence','gf_release_requests','gf_release_evidence',
  'market_listings','market_orders','market_instructions','market_receipts','comm_money_events','comm_hold','comm_vault','comm_gateway_jobs','delivery_grants','gf_tenant_access',
];
async function port(){
  const socket=createServer().listen(0,'127.0.0.1');await once(socket,'listening');
  const n=socket.address().port;await new Promise((ok,no)=>socket.close(e=>e?no(e):ok()));return n;
}
export async function startStudioFixture(){
  const dir=await mkdtemp(join(tmpdir(),'game-factory-studio-browser-'));
  const alpha={tenantId:'studio-alpha',userId:'studio-owner-a',name:'验收工作室甲',invite:secret(),reentry:secret('gfsr_')};
  const beta={tenantId:'studio-beta',userId:'studio-owner-b',name:'验收工作室乙',invite:secret()};
  const dbPath=join(dir,'state.sqlite'),identities=join(dir,'identities.json'),authority=join(dir,'authority.json');
  const p=await port(), origin='http://127.0.0.1:'+p;
  let child,log='';
  async function stop(){
    try{
      if(child?.exitCode===null&&child?.signalCode===null){child.kill('SIGTERM');await once(child,'exit').catch(()=>{});}
    }finally{await rm(dir,{recursive:true,force:true});}
  }
  const forbiddenActivity=()=>{
    const db=new DatabaseSync(dbPath,{readOnly:true});
    try{return Object.fromEntries(unsafeFixtureWrites.map(t=>[t,db.prepare('SELECT count(*) n FROM '+t).get().n]));}
    finally{db.close();}
  };
  try{
    const validUntil=Date.now()+3_600_000;
    const operatorAuthority={studioEnabled:true,tenants:{enabled:true,
      workspaces:[alpha,beta].map(x=>({tenantId:x.tenantId,ownerUserId:x.userId,workspaceName:x.name,
        enrollmentId:'browser:'+x.tenantId,codeSha256:sha(x.invite),validUntil,approved:true})),
    },studioAccessLinks:[{tenantId:alpha.tenantId,userId:alpha.userId,id:'reopen:'+alpha.tenantId,memberEpoch:1,
      codeSha256:sha(alpha.reentry),validUntil,approved:true}]};
    await Promise.all([
      writeFile(identities,JSON.stringify({principals:[{tenantId:'unused-test-fallback',userId:'unused-test-fallback',
        role:'owner',tokenHash:sha(randomBytes(32))}]}),{mode:0o600}),
      writeFile(authority,JSON.stringify(operatorAuthority),{mode:0o600}),
    ]);
    child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,
      env:{...shellEnv,COMMERCIAL_PORT:String(p),FACTORY_COMMERCIAL_DB:dbPath,FACTORY_COMMERCIAL_IDENTITIES:identities,
        FACTORY_COMMERCIAL_AUTHORITY:authority},stdio:['ignore','pipe','pipe']});
    for(const stream of [child.stderr,child.stdout])stream.on('data',b=>log=(log+b).slice(-3500));
    let health;
    for(let attempt=0;attempt<100;attempt++){
      try{
        const r=await fetch(origin+'/commercial/health',{signal:AbortSignal.timeout(250)});
        if(r.ok){health=await r.json();break;}
      }catch{}
      if(child.exitCode!==null)break;
      await pause(40);
    }
    assert.ok(health?.ok,'disposable Studio server did not start: '+log);
    return {origin,alpha,beta,stop,health,forbiddenActivity};
  }catch(e){await stop();throw e;}
}
