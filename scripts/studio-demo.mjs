/** Disposable first-run rehearsal; never reads deployment credentials or an existing database. */
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const dir=await mkdtemp(join(tmpdir(),'game-factory-studio-demo-'));
const hash=x=>createHash('sha256').update(x).digest('hex');
const pause=ms=>new Promise(done=>setTimeout(done,ms));
let child,stopping=false;
const stop=()=>{stopping=true;if(child?.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');};
const signals=['SIGINT','SIGTERM'];
for(const sig of signals)process.on(sig,stop);
try {
  const socket=createServer().listen(0,'127.0.0.1');
  await once(socket,'listening');
  const {port}=socket.address();
  await new Promise((done,reject)=>socket.close(err=>err?reject(err):done()));
  const origin='http://127.0.0.1:'+port;
  const authority=join(dir,'authority.json'),identities=join(dir,'identities.json');
  const code='gfr_'+randomBytes(32).toString('base64url');
  await Promise.all([
    writeFile(identities,JSON.stringify({principals:[{userId:'disabled-fixture',tenantId:'unused-demo-admin',role:'owner',
      tokenHash:hash(randomBytes(32))}]}),{mode:0o600}),
    writeFile(authority,JSON.stringify({studioEnabled:true,tenants:{enabled:true,workspaces:[{
      tenantId:'studio-local-demo',ownerUserId:'studio-beginner',workspaceName:'我的试玩工作室',enrollmentId:'local-studio-first-visit',
      codeSha256:hash(code),validUntil:Date.now()+45*60*1000,approved:true,
    }]}}),{mode:0o600}),
  ]);
  if(stopping)throw Error('试玩已取消');
  const inherit=Object.fromEntries(Object.entries(process.env).filter(([name])=>!(/^(?:FACTORY_|COMMERCIAL_PORT$|PORT$|PREVIEW_PORT$|NODE_OPTIONS$)/).test(name)));
  child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,stdio:['ignore','ignore','pipe'],env:{
    ...inherit,COMMERCIAL_PORT:String(port),FACTORY_COMMERCIAL_DB:join(dir,'demo.sqlite'),
    FACTORY_COMMERCIAL_IDENTITIES:identities,FACTORY_COMMERCIAL_AUTHORITY:authority,
  }});
  let logs='';
  child.stderr.on('data',chunk=>{logs=(logs+chunk.toString()).slice(-1600);});
  const ended=once(child,'exit');
  void ended.catch(()=>{});
  let ready=false;
  for(let n=0;n<100&&!stopping&&child.exitCode===null;n++){
    try{
      const r=await fetch(origin+'/studio/',{redirect:'error',signal:AbortSignal.timeout(300)});
      if(r.ok){await r.body?.cancel();ready=true;break;}
    }catch{}
    await pause(40);
  }
  if(!ready)throw Error(stopping?'试玩已取消':'无法启动本地试玩工作区。'+logs);
  console.log('浏览器中打开一次性邀请（只限此本地演练，无真实账号或资金）：');
  console.log(origin+'/studio/#invite='+encodeURIComponent(code));
  console.log('退出命令后会删除这次演练的数据。正式环境使用运营签发的受控邀请。');
  const [exitCode]=await ended;
  if(!stopping&&exitCode!==0)process.exitCode=1;
} catch(e) {
  if(!stopping){console.error(e.message);process.exitCode=1;}
} finally {
  if(child?.exitCode===null&&child.signalCode===null){
    const ended=once(child,'exit').catch(()=>{});
    child.kill('SIGTERM');await ended;
  }
  for(const sig of signals)process.off(sig,stop);
  await rm(dir,{recursive:true,force:true});
}
