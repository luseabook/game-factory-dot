import {openSync,closeSync,fstatSync,readSync,constants} from 'node:fs';
import {verify} from 'node:crypto';
import {canonical} from '../../packages/commercial-isolation/index.mjs';
import {digestSafe,hash} from '../../packages/commercial-platform/index.mjs';

const fields=['listingId','artifactSha256','buildSha256','versionId','ownerEpoch','licenseSha256'];
const max=11*1024*1024;
export function verifyPreviewClipBundle(packet,{scope,pool,now}){
  try{
    const {manifest:m,frames,signature}=packet;
    if(!m||m.format!=='gf-buyer-public-clip-v1'||m.poolId!==pool.id||m.attestationSha256!==pool.attestationSha256||
      m.durationMs!==12000||m.width!==854||m.height!==480||m.validUntil<=now||m.validUntil>pool.validUntil||
      !Number.isSafeInteger(m.validUntil)||fields.some(k=>m[k]!==scope[k])||
      !Array.isArray(m.frames)||m.frames.length!==48||!Array.isArray(frames)||frames.length!==48||
      typeof signature!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(signature)||
      pool.pub?.asymmetricKeyType!=='ed25519')return null;
    const sig=Buffer.from(signature,'base64url');
    if(sig.toString('base64url')!==signature||
      !verify(null,Buffer.from('game-factory-public-clip-v1\n'+canonical(m)),pool.pub,sig))return null;
    let total=0;
    const rasters=frames.map((f,i)=>{
      const sha256=m.frames[i];
      if(!digestSafe(sha256)||typeof f!=='string'||f.length>350000)throw Error('Invalid frame manifest');
      const bytes=Buffer.from(f,'base64');total+=bytes.length;
      if(total>8*1024*1024||bytes.length>256*1024||bytes.toString('base64')!==f||hash(bytes)!==sha256)throw Error('Frame binding mismatch');
      return {sha256,bytes};
    });
    return {verified:true,...Object.fromEntries(fields.map(k=>[k,m[k]])),durationMs:12000,width:854,height:480,frames:rasters};
  }catch{return null;}
}
export function readBoundClipBundle(filename,digest){
  if(typeof filename!=='string'||!digestSafe(digest))return null;
  let fd;
  try{
    fd=openSync(filename,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size<16||stat.size>max)return null;
    const bytes=Buffer.alloc(stat.size+1);
    let size=0;while(size<bytes.length){const n=readSync(fd,bytes,size,bytes.length-size);if(n===0)break;size+=n;}
    const exact=bytes.subarray(0,size);
    if(size!==stat.size||hash(exact)!==digest)return null;
    return JSON.parse(exact.toString('utf8'));
  }catch{return null;}finally{if(fd!==undefined)closeSync(fd);}
}
