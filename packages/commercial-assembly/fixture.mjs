// Self-contained test material only: synthetic PNG pixels, keys and authority.
import {createHash,generateKeyPairSync} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {deflateSync} from 'node:zlib';
import {compileBlueprint,blueprintExamples} from '../blueprint-engine/index.mjs';
import * as art from '../commercial-art/index.mjs';
import {pngCRC} from '../commercial-art/png.mjs';
import * as assembly from './index.mjs';
import {canon,digest} from './compose.mjs';

const who=(role,userId,tenantId='art-studio')=>({role,userId,tenantId});
export const owner=who('owner','review-owner');
export const reviewer=who('reviewer','independent-reviewer');
export const operator=who('operator','art-registering-operator');
export const outsider=who('owner','unrelated-owner','other-studio');
const at=1_700_000_000_000;
const imgHeader=Buffer.from([137,80,78,71,13,10,26,10]);
const tones=[[160,65,145],[208,156,92],[220,64,45],[60,180,200],[102,180,100],[84,75,198]];
function chunk(type,data){
  const len=Buffer.alloc(4),crc=Buffer.alloc(4),any=Buffer.concat([Buffer.from(type),data]);
  len.writeUInt32BE(data.length);crc.writeUInt32BE(pngCRC(any));return Buffer.concat([len,any,crc]);
}
function texture(i){
  const n=24,m=8,ih=Buffer.alloc(13),uncompressed=Buffer.alloc((n*4+1)*m);
  ih.writeUInt32BE(n,0);ih.writeUInt32BE(m,4);ih[8]=8;ih[9]=6;
  for(let y=0;y<m;y++)for(let x=0;x<n;x++){
    const p=(n*4+1)*y+1+4*x, tone=tones[i],shift=(x%6)*3+(y%3)*2;
    uncompressed[p]=tone[0]+shift;uncompressed[p+1]=tone[1]+shift;uncompressed[p+2]=tone[2]+shift;uncompressed[p+3]=255;
  }
  return Buffer.concat([imgHeader,chunk('IHDR',ih),chunk('IDAT',deflateSync(uncompressed)),chunk('IEND',Buffer.alloc(0))]);
}
export function fixture({family='route-choice',assets=['cover','course','hazard','panel','player','target']}={}){
  const db=new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');art.install(db);assembly.install(db);
  const blueprintKey=generateKeyPairSync('ed25519'),assemblyKey=generateKeyPairSync('ed25519');
  const base=compileBlueprint(blueprintExamples[family],{signingKey:blueprintKey.privateKey});
  const document=Buffer.from(canon({format:'game-factory-signed-h5-package-v1',manifest:base.manifest,
    signature:base.signature,files:Object.fromEntries(Object.entries(base.files).map(([k,v])=>[k,v.toString('base64')]))}));
  const envelope={base64:document.toString('base64'),sha256:digest(document)};
  const p={id:'production-art-demo',tenantId:operator.tenantId,ownerEpoch:1,versionId:'template-v1',
    rulesetId:base.manifest.rulesetId,buildSha256:base.manifest.buildSha256,qualityStatus:'PASS',qualityTotal:86,qualityId:'review-proof-1',approvalId:'approved-1',
    state:'APPROVED_SELF',decision:'SELF_USE',coderId:'project-coder'};
  const query={projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256};
  const rules=new Map(),inputs=[];
  const adapter={
    now:at,resolveProject:id=>id===p.id?p:null,blueprintVerificationKey:blueprintKey.publicKey,
    assemblySigningKey:assemblyKey.privateKey,assemblyVerificationKey:assemblyKey.publicKey,
    resolveAssemblyBlueprint:x=>x.artifactId==='verified-blueprint'&&x.projectId===p.id&&x.versionId===p.versionId&&x.buildSha256===p.buildSha256?envelope:null,
    verifyArtRights:x=>rules.get(x.rightsRef)??null,
  };
  const ctx=(actor=owner)=>({db,actor,fail:(code,message,status)=>{throw Object.assign(new Error(message),{code,status});},...adapter});
  function invoke(pkg,actor,name,extra={}){
    db.exec('BEGIN IMMEDIATE');
    try{const result=pkg.handle(ctx(actor),name,{...query,...extra});db.exec('COMMIT');return result;}
    catch(err){db.exec('ROLLBACK');throw err;}
  }
  const placements=[];
  let anchorId=null;
  for(const [index,slot] of assets.entries()){
    const png=texture(index),purpose=slot==='cover'?'ART_ANCHOR':'ART_VARIANT';
    const input={filename:'art-'+slot+'.png',sha256:createHash('sha256').update(png).digest('hex'),purpose,
      rightsRef:'rights-'+slot,anchorId:slot==='cover'?null:anchorId};
    rules.set(input.rightsRef,{...query,...input,tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,qualityId:p.qualityId,
      approvalId:p.approvalId,rulesetId:p.rulesetId,verified:true,commercialUse:true,distribution:true,
      derivatives:true,licenseId:'license-'+slot,issuerId:'licensed-evidence-authority',holderId:'licensed-creator',evidenceSha256:'f'.repeat(64),
      validUntil:at+24*3600*1000,requiresAttribution:true,attribution:slot==='cover'?'合成样例 <safe>':slot+' fixture'});
    const created=invoke(art,operator,'art.register',{...input,base64:png.toString('base64')}).asset;
    const half=invoke(art,reviewer,'art.review',{assetId:created.id,revision:1,decision:'APPROVE',reason:'测试夹具，非真实授权'}).asset;
    invoke(art,owner,'art.review',{assetId:created.id,revision:half.revision,decision:'APPROVE',reason:'测试夹具，无商用声明'});
    if(slot==='cover')anchorId=created.id;
    placements.push({slot,assetId:created.id,...(slot==='panel'?{nineSlice:{top:2,right:3,bottom:2,left:3}}:{})});
    inputs.push({...input,png});
  }
  const artResult=invoke(art,owner,'art.manifest',{assetIds:placements.map(x=>x.assetId)}).manifest;
  const build={blueprintArtifactId:'verified-blueprint',artManifestSha256:artResult.manifestSha256,placements};
  const run=(actor,action,extra={})=>invoke(assembly,actor,'assembly.'+action,extra);
  return {db,base,envelope,p,ctx,query,artResult,build,run,inputs,rules,adapter};
}
