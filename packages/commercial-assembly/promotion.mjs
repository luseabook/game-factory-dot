import {createPrivateKey,createPublicKey,sign,verify} from 'node:crypto';
import {canon,digest,hex,key,verifyAssemblyArtifact,packageZip} from './compose.mjs';

export const PROMOTION_FORMAT='game-factory-art-promotion-v1';
export const PROMOTED_PACKAGE_FORMAT='game-factory-promoted-art-h5-v1';
const domain=Buffer.from('game-factory-art-promotion-sign-v1\0');
const payload=m=>Buffer.concat([domain,Buffer.from(canon(m))]);
const id=k=>digest(k.export({type:'spki',format:'der'}));
const boundKeys=['tenantId','ownerEpoch','projectId','versionId','artifactId','buildSha256','rulesetId'];
const maxFiles=64,maxTotal=14*1024*1024;
const members=['authority','provenance','original','baseVersionId','baseBuildSha256','artManifestSha256','assemblyManifestSha256',
  'assemblyId','packageSha256','sourceDigest','approvalInherited','format','scope',...boundKeys].sort();
export function sealPromotion(manifest,signingKey){
  const p=signingKey?.type==='private'?signingKey:createPrivateKey(signingKey);
  if(p.asymmetricKeyType!=='ed25519')throw Error('Untrusted promotion signer');
  const keyId=id(createPublicKey(p));
  return {manifest,signature:{algorithm:'Ed25519',keyId,value:sign(null,payload(manifest),p).toString('base64url')}};
}
export function verifyPromotion(warrant,{verificationKey,binding,sourceDigest}={}){
  try{
    const {manifest:m,signature:s}=warrant;
    if(Object.keys(m).sort().join(',')!==members.join(',')||
      m.format!==PROMOTION_FORMAT||m.scope!=='FRESH_TARGET_VERSION_REVIEW_REQUIRED'||m.approvalInherited!==false||
      ![m.tenantId,m.projectId,m.versionId,m.artifactId,m.rulesetId,m.baseVersionId,m.assemblyId].every(key)||
      !Number.isSafeInteger(m.ownerEpoch)||m.ownerEpoch<1||m.baseVersionId===m.versionId||
      ![m.buildSha256,m.baseBuildSha256,m.artManifestSha256,m.assemblyManifestSha256,m.packageSha256,m.sourceDigest].every(hex)||
      m.baseBuildSha256===m.buildSha256||!binding||!boundKeys.every(k=>m[k]===binding[k])||
      !hex(sourceDigest)||m.sourceDigest!==sourceDigest||s?.algorithm!=='Ed25519'||!hex(s.keyId)||
      typeof s.value!=='string'||!/^[a-zA-Z0-9_-]{86}$/u.test(s.value))return false;
    const pub=verificationKey?.type==='public'?verificationKey:createPublicKey(verificationKey);
    const sig=Buffer.from(s.value,'base64url');
    return pub.asymmetricKeyType==='ed25519'&&id(pub)===s.keyId&&sig.length===64&&
      sig.toString('base64url')===s.value&&verify(null,payload(m),pub,sig);
  }catch{return false;}
}

function bytes(x,max=2*1024*1024){
  if(Buffer.isBuffer(x))return x.length<=max?x:null;
  if(typeof x!=='string'||x.length<4||x.length>4*Math.ceil(max/3)||x.length%4!==0||!/^[a-zA-Z0-9+/]+={0,2}$/u.test(x))return null;
  const b=Buffer.from(x,'base64');
  return b.length<=max&&b.toString('base64')===x?b:null;
}
/** Verify the full assembly, package bytes and target-version warrant before browser execution. */
export function decodePromotedAssemblyArtifact(input,{verificationKey,binding,sourceDigest}={}){
  try{
    let source=input;
    if(typeof input==='string')source=JSON.parse(input);
    if(source?.base64){
      const raw=bytes(source.base64,20*1024*1024);
      if(!raw||!hex(source.sha256)||digest(raw)!==source.sha256)return null;
      source=JSON.parse(raw.toString('utf8'));
    }
    if(source?.format!==PROMOTED_PACKAGE_FORMAT||!source.files||
      Object.keys(source.files).length>maxFiles||!verifyPromotion(source.promotion,{verificationKey,binding,sourceDigest}))return null;
    let total=0;
    const files=Object.fromEntries(Object.entries(source.files).map(([k,v])=>{
      const b=bytes(v);
      if(!b||!b.length||(total+=b.length)>maxTotal)throw Error('Unverified package bytes');
      return [k,b];
    }));
    const artifact={manifest:source.manifest,signature:source.signature,files};
    const w=source.promotion.manifest;
    if(!verifyAssemblyArtifact(artifact,{verificationKey})||w.assemblyManifestSha256!==digest(canon(artifact.manifest))||
        w.buildSha256!==artifact.manifest.buildSha256||w.baseBuildSha256!==artifact.manifest.baseBuildSha256||
        w.artManifestSha256!==artifact.manifest.artManifestSha256||w.packageSha256!==digest(packageZip(artifact))||
        artifact.manifest.campaign!==undefined&&(w.sourceDigest!==artifact.manifest.campaign.sha256||
          w.rulesetId!==artifact.manifest.rulesetId))return null;
    return {...artifact,format:PROMOTED_PACKAGE_FORMAT,promotion:source.promotion};
  }catch{return null;}
}
/** Read only the deterministic local entries of our immutable ZIP, then compare a canonical rebuild. */
export function unpackSignedAssembly(zip,manifest,signature){
  try{
    const known=new Set([...manifest.files.map(x=>x.path),'assembly.manifest.json','assembly.signature.json']);
    if(!Buffer.isBuffer(zip)||zip.length<22||zip.length>maxTotal||known.size>maxFiles)return null;
    const end=zip.length-22;
    if(zip.readUInt32LE(end)!==0x06054b50||zip.readUInt16LE(end+10)!==known.size)return null;
    const boundary=zip.readUInt32LE(end+16);
    if(boundary<30||boundary>end)return null;
    const files=Object.create(null);
    let pos=0;
    while(pos<boundary){
      if(boundary-pos<30||zip.readUInt32LE(pos)!==0x04034b50||zip.readUInt16LE(pos+6)!==0||
          zip.readUInt16LE(pos+8)!==0||zip.readUInt16LE(pos+28)!==0)return null;
      const len=zip.readUInt32LE(pos+18),nameBytes=zip.readUInt16LE(pos+26),start=pos+30+nameBytes;
      if(len<1||len>2*1024*1024||zip.readUInt32LE(pos+22)!==len||nameBytes<1||nameBytes>120||start+len>boundary)return null;
      const name=zip.toString('ascii',pos+30,start);
      if(!known.delete(name))return null;
      const content=zip.subarray(start,start+len);
      if(!name.startsWith('assembly.'))files[name]=content;
      pos=start+len;
    }
    if(known.size||pos!==boundary)return null;
    const reconstructed=packageZip({manifest,signature,files});
    // Covers original sidecars, CRCs, padding, directory entries and entry ordering.
    return reconstructed.equals(zip)?files:null;
  }catch{return null;}
}
