import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {actorAuthenticator,digestSafe} from '../packages/commercial-platform/index.mjs';
import {processOne} from '../packages/commercial-gateway/index.mjs';

const authFile=process.env.FACTORY_COMMERCIAL_IDENTITIES;
const cfgFile=process.env.FACTORY_COMMERCIAL_AUTHORITY;
const dbFile=process.env.FACTORY_COMMERCIAL_DB;
const vaultEnv=process.env.FACTORY_VAULT_KEY;
if(!authFile||!cfgFile||!dbFile||!digestSafe(vaultEnv||'')||process.env.FACTORY_ENABLE_GATEWAY_DISPATCH!=='operator-approved')
  throw Error('Use the explicit operator-approved gateway environment, with separate private configuration files');
const authenticate=actorAuthenticator(JSON.parse(readFileSync(authFile,'utf8')));
const received=process.env.COMMERCIAL_WORKER_TOKEN||(!process.stdin.isTTY?readFileSync(0,'utf8').trim():'');
const actor=authenticate('Bearer '+received);
if(actor?.role!=='worker')throw Error('Authorized worker identity required');
const config=JSON.parse(readFileSync(cfgFile,'utf8'));
if(config.dispatchEnabled!==true)throw Error('Provider egress is disabled by deployment configuration');
const db=new DatabaseSync(dbFile);
db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;');
try{
  const result=await processOne({db,actor,now:Date.now(),routes:config.routes,allowedProviders:config.allowedProviders,
    dispatchEnabled:true,vaultKey:Buffer.from(vaultEnv,'hex'),fail:(code,message)=>{throw Object.assign(new Error(message),{code});}});
  console.log(JSON.stringify({id:result.job?.id||null,state:result.job?.state||'EMPTY'}));
}finally{db.close();}
