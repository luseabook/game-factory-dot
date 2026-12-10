import {randomBytes} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {hash,roles,keySafe} from '../packages/commercial-platform/index.mjs';

const [path='.factory/commercial-identities.json',...entries]=process.argv.slice(2);
const configured=entries.length?entries:['studio:founder:owner','studio:maker:operator','studio:graybox-review:reviewer','studio:ledger-review:reviewer','studio:quality:reviewer','studio:runner:worker'];
const credentials=configured.map(row=>{
  const [tenantId,userId,role,...rest]=row.split(':');
  if(rest.length||!keySafe(tenantId)||!keySafe(userId)||!roles.has(role))throw Error('Use tenant:user:role');
  const token=randomBytes(32).toString('base64url');
  return {tenantId,userId,role,token};
});
const file=resolve(path);
mkdirSync(dirname(file),{recursive:true,mode:0o700});
writeFileSync(file,JSON.stringify({principals:credentials.map(({token,...p})=>({...p,tokenHash:hash(token)}))},null,2)+'\n',{mode:0o600,flag:'wx'});
console.error('Access tokens (use private vault; never commit):');
console.log(JSON.stringify(credentials,null,2));
