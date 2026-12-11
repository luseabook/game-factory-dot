import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {configuredInstitution,installInstitutionBindings,runInstitutionOperation} from '../apps/commercial-server/institution.mjs';

const [action,instructionId]=process.argv.slice(2);
if(!['prepare','dispatch','reconcile'].includes(action)||!instructionId||
   process.env.FACTORY_INSTITUTION_BRIDGE_ENABLED!=='operator-reviewed')
  throw Error('Institution bridge disabled until configured and enabled by a responsible operator.');
const config=JSON.parse(readFileSync(process.env.FACTORY_COMMERCIAL_AUTHORITY,'utf8'));
if(config.marketEnabled!==true)throw Error('Market is not enabled.');
const db=new DatabaseSync(process.env.FACTORY_COMMERCIAL_DB);
db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;');
installInstitutionBindings(db);
const signatureHeader='x-game-factory-institution-signature';
try{
  const transport=action==='prepare'?null:async({url,...options})=>{
    const u=new URL(url);
    if(u.protocol!=='https:'||u.origin!==config.institution?.origin||u.search||u.hash||
       !['/v1/custody/dispatch','/v1/custody/reconcile'].includes(u.pathname))
      throw Error('Destination outside the signed institution scope.');
    const response=await fetch(u,{...options,redirect:'error',signal:AbortSignal.timeout(12_000)});
    if(!response.ok){await response.body?.cancel();return {status:response.status};}
    if(response.headers.get('content-type')?.split(';')[0].toLowerCase()!=='application/json'||!response.body)
      throw Error('Institution response is not JSON.');
    const reader=response.body.getReader(),chunks=[];
    let size=0;
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      size+=value.byteLength;if(size>64*1024){await reader.cancel();throw Error('Institution response exceeds limit.');}
      chunks.push(value);
    }
    return {status:response.status,rawBody:Buffer.concat(chunks),signature:response.headers.get(signatureHeader)};
  };
  const institution=configuredInstitution(config,{transport});
  if(!institution)throw Error('Institution authorization not available.');
  const result=await runInstitutionOperation({db,authority:config,institution,instructionId,action});
  if(action==='prepare')console.log(JSON.stringify(result));
  else console.log(JSON.stringify({operationId:result.operationId,result:result.receipt.result,disposition:result.disposition}));
}catch(e){
  // Do not log accounts, keys, signed bodies, or provider response details.
  console.error(JSON.stringify({error:e.code||'INSTITUTION_CONFIGURATION_OR_TRANSPORT_ERROR',disposition:e.disposition||'NOT_SUBMITTED'}));
  process.exitCode=1;
}finally{db.close();}
