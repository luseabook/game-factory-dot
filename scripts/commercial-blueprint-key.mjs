import {generateKeyPairSync} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
const path=resolve(process.argv[2]||'.factory/blueprint-signing.pem');
mkdirSync(dirname(path),{recursive:true,mode:0o700});
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
writeFileSync(path,privateKey.export({format:'pem',type:'pkcs8'}),{flag:'wx',mode:0o600});
writeFileSync(path+'.pub',publicKey.export({format:'pem',type:'spki'}),{flag:'wx',mode:0o644});
console.log('Created private signing key and separate public verification key; do not commit the private key.');
