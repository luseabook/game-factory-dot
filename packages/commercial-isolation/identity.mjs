import {createPublicKey,verify} from 'node:crypto';
const decode=text=>{
  if(typeof text!=='string'||!/^[A-Za-z0-9_-]+$/.test(text)||text.length>12000)throw Error('invalid base64url');
  const b=Buffer.from(text,'base64url');if(b.toString('base64url')!==text)throw Error('non-canonical encoding');return b;
};
const roles=new Set(['owner','operator','reviewer','worker','buyer','provider','auditor']);
export function createOidcVerifier(config,{clock=()=>Math.floor(Date.now()/1000)}={}){
  if(!config?.issuers?.length)return ()=>null;
  const trusted=new Map();
  for(const row of config.issuers){
    const url=new URL(row.issuer);
    if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||
      typeof row.audience!=='string'||!row.audience||!Array.isArray(row.keys)||!Array.isArray(row.members))throw Error('Invalid OIDC issuer or pinned keys');
    if(trusted.has(row.issuer))throw Error('Duplicate issuer');
    const keys=new Map();
    for(const k of row.keys){
      if(typeof k.kid!=='string'||keys.has(k.kid)||!['RS256','EdDSA'].includes(k.alg))throw Error('Invalid pinned issuer key');
      const pub=createPublicKey(k.publicKey);
      if((k.alg==='RS256'&&pub.asymmetricKeyType!=='rsa')||(k.alg==='EdDSA'&&pub.asymmetricKeyType!=='ed25519'))throw Error('Key type does not match pinned algorithm');
      keys.set(k.kid,{alg:k.alg,pub});
    }
    const members=new Map();
    for(const m of row.members){
      if(!m?.sub||!m.tenantId||!m.userId||!roles.has(m.role)||members.has(m.sub))throw Error('Invalid OIDC membership');
      members.set(m.sub,{tenantId:m.tenantId,userId:m.userId,role:m.role});
    }
    trusted.set(row.issuer,{audience:row.audience,keys,members});
  }
  return auth=>{
    try{
      const token=/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(auth||'')?.[1];
      if(!token||token.length>18000)return null;
      const [a,b,c]=token.split('.');
      const header=JSON.parse(decode(a)), claims=JSON.parse(decode(b));
      const provider=trusted.get(claims.iss), key=provider?.keys.get(header.kid);
      if(!key||key.alg!==header.alg||header.jwk||header.jku||header.x5u||header.crit)return null;
      const aud=Array.isArray(claims.aud)?claims.aud:[claims.aud];
      if(!aud.includes(provider.audience)||(aud.length>1&&claims.azp!==provider.audience))return null;
      const now=clock();
      if(!Number.isSafeInteger(claims.exp)||!Number.isSafeInteger(claims.iat)||claims.exp<=now||claims.iat>now+30||
        now-claims.iat>900||claims.exp-claims.iat>3600||
        (claims.nbf!==undefined&&(!Number.isSafeInteger(claims.nbf)||claims.nbf>now+15)))return null;
      if(!verify(key.alg==='RS256'?'RSA-SHA256':null,Buffer.from(a+'.'+b),key.pub,decode(c)))return null;
      return provider.members.get(claims.sub)||null;
    }catch{return null;}
  };
}
