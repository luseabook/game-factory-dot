import http from 'node:http';
import {createPrivateKey,createPublicKey} from 'node:crypto';
import {readFileSync,mkdirSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import * as base from '../../packages/commercial-platform/index.mjs';
import * as production from '../../packages/commercial-production/index.mjs';
import * as runner from '../../packages/commercial-runner/index.mjs';
import * as delivery from '../../packages/commercial-delivery/index.mjs';
import * as gateway from '../../packages/commercial-gateway/index.mjs';
import * as market from '../../packages/commercial-market/index.mjs';
import * as blueprints from '../../packages/commercial-blueprints/index.mjs';
import * as stream from '../../packages/commercial-stream/index.mjs';
import * as release from '../../packages/commercial-release/index.mjs';
import * as art from '../../packages/commercial-art/index.mjs';
import {canon,marketContext} from './authority.mjs';
import {collectBuild} from '../control-plane/builds.mjs';
import {RULESET_ID as builtInRule} from '../../packages/graybox/engine.mjs';

const root=fileURLToPath(new URL('../../', import.meta.url));
const path=(p,f)=>resolve(process.env[p]||resolve(root,f));
const settings=JSON.parse(readFileSync(path('FACTORY_COMMERCIAL_IDENTITIES','.factory/commercial-identities.json'),'utf8'));
const authority=process.env.FACTORY_COMMERCIAL_AUTHORITY?JSON.parse(readFileSync(path('FACTORY_COMMERCIAL_AUTHORITY',''),'utf8')):{};
const authenticate=base.actorAuthenticator(settings);
const signingKey=process.env.FACTORY_BLUEPRINT_KEY_FILE?createPrivateKey(readFileSync(resolve(process.env.FACTORY_BLUEPRINT_KEY_FILE))):null;
if(signingKey&&signingKey.asymmetricKeyType!=='ed25519')throw Error('Blueprint signing requires an Ed25519 private key');
const verificationKey=signingKey?createPublicKey(signingKey):null;
const vaultKey=base.digestSafe(process.env.FACTORY_VAULT_KEY)?Buffer.from(process.env.FACTORY_VAULT_KEY,'hex'):undefined;
process.umask(0o077);
const dbPath=path('FACTORY_COMMERCIAL_DB','.factory/commercial.sqlite');
mkdirSync(dirname(dbPath),{recursive:true,mode:0o700});
const db=new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=4000;');
for(const pkg of [base,production,runner,delivery,market,gateway,blueprints,stream,release,art])pkg.install(db);
db.exec(`CREATE TABLE IF NOT EXISTS commercial_receipt(
  tenant TEXT NOT NULL,user TEXT NOT NULL,operation_key TEXT NOT NULL,digest TEXT NOT NULL,body TEXT NOT NULL,
  PRIMARY KEY (tenant,user,operation_key)
) STRICT;`);
const parse=JSON.parse;
const at='127.0.0.1',port=Number(process.env.COMMERCIAL_PORT||4180);
if(!Number.isSafeInteger(port)||port<1024||port>65535)throw new Error('Invalid commercial port');
const target='http://'+at+':'+port;
const fail=(code,message,status=409)=>{throw Object.assign(new Error(message),{code,status});};
const readOnly=new Set(['account.me','account.audit','account.templates','gateway.list','gateway.result','billing.balance','billing.ledger','vault.list','production.list','production.get','runner.list','runner.get','delivery.list','materials.list','market.list','market.status','blueprint.list','blueprint.get','stream.frame','stream.status','release.list','release.status','art.list']);
const nonReceipt=new Set(['delivery.ticket','delivery.redeem','runner.claim']);
const modules={production,runner,delivery,materials:delivery,market,gateway,blueprint:blueprints,stream,release,art,account:base,billing:base,vault:base};
const jwtConfig={
  project:(sql,id)=>production.lookupProject(sql,id),
  history:(sql,id)=>delivery.deliveryHistory(sql,id),
  releaseCheck:(sql,p,actor)=>release.isReleaseAllowed({db:sql,actor,now:Date.now(),release:releaseAuthority,
      resolveProject:id=>production.lookupProject(sql,id)},{
      projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,scope:'MARKETPLACE',destination:authority.marketDestination}),
  transfer:(sql,order,actor)=>{
    if(typeof production.transferProject!=='function')return false;
    const terms=order.manifest?.terms;
    if(!terms)return false;
    const moved=production.transferProject(sql,{projectId:terms.projectId,fromTenantId:order.sellerTenantId,toTenantId:order.buyerTenantId,
      buildSha256:terms.buildSha256,versionId:terms.versionId,expectedOwnerEpoch:terms.ownerEpoch,
      expectedRevision:terms.projectRevision,orderId:order.id,now:Date.now()});
    return moved?.tenantId===order.buyerTenantId&&moved.ownerEpoch>terms.ownerEpoch;
  },
};
const marketAdapter=marketContext(authority,jwtConfig);
const releaseAuthority={
  enabled:authority.releaseEnabled===true,
  allowScope(input){return Array.isArray(authority.releaseScopes)&&authority.releaseScopes.some(r=>r.approved===true&&
    ['tenantId','projectId','ownerEpoch','versionId','buildSha256','rulesetId','qualityId','approvalId','scope','destination'].every(k=>r[k]===input[k]));},
  verifyEvidence(input,actor){const r=typeof input.reference==='string'&&authority.releaseEvidence&&Object.hasOwn(authority.releaseEvidence,input.reference)?authority.releaseEvidence[input.reference]:null;
    if(!r||r.tenantId!==input.tenantId||r.verified!==true)return null;
    if(!['projectId','versionId','buildSha256','kind','destination','reference','digest'].every(k=>r[k]===input[k]))return null;
    if(r.kind==='ARTWORK_RIGHTS'&&r.source==='FILE_MANIFEST'){
      const verified=art.resolveArtManifest({db,actor:{...actor,tenantId:input.tenantId},now:Date.now(),
        resolveProject:id=>production.lookupProject(db,id),verifyArtRights},{
          projectId:input.projectId,versionId:input.versionId,buildSha256:input.buildSha256});
      if(!verified||verified.manifestSha256!==r.digest)return null;
    }
    return {...r};
  },
};
const builtIn=collectBuild(resolve(root,'packages/graybox'));
const knownBuiltInSha='9436cf8ee3194b81c2024b131507d30e6402ca26028fb4967db1116bbb139dd5';
const builtInSource='4e9e83efb373df34ee1c7888b2d5f158cb95de56';
function verifyRunnerInput(input,actor){
  if(!input||typeof input!=='object'||!base.digestSafe(input.buildSha256))return false;
  const p=production.lookupProject(db,input.projectId);
  if(!p||p.tenantId!==actor.tenantId||p.versionId!==input.versionId)return false;
  return input.kind==='graybox-probe'&&p.candidateId==='candidate-b'&&input.buildSha256===builtIn.sha256&&builtIn.sha256===knownBuiltInSha;
}
function body(req){
  return (async()=>{
    if(!String(req.headers['content-type']||'').startsWith('application/json'))fail('BAD_INPUT','需要 JSON 请求',422);
    let bytes=0,parts=[];
    for await(const chunk of req){bytes+=chunk.length;if(bytes>9*1024*1024)fail('TOO_LARGE','请求超过限制',413);parts.push(chunk);}
    let parsed;try{parsed=parse(Buffer.concat(parts).toString('utf8'));}catch{fail('BAD_INPUT','无效 JSON',422);}
    return parsed;
  })();
}
function json(res,status,payload){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});res.end(JSON.stringify(payload));}
function begin(fn){
  db.exec('BEGIN IMMEDIATE');
  try{const out=fn();if(out&&typeof out.then==='function')throw Error('Async transaction forbidden');db.exec('COMMIT');return out;}
  catch(e){db.exec('ROLLBACK');throw e;}
}
function knownArtifact({project,kind,sha256,sourceSnapshotSha256,sourceRanges,sourceLineCount,filename}){
  if(kind==='PLAYABLE_PACKAGE'&&project.candidateId==='candidate-b'&&project.buildSha256===knownBuiltInSha&&builtIn.sha256===knownBuiltInSha&&sha256===knownBuiltInSha&&filename==='switchlane-h5-manifest.json')return true;
  const a=authority.artifacts?.find(x=>x.projectId===project.id&&x.tenantId===project.tenantId&&x.ownerEpoch===project.ownerEpoch&&x.buildSha256===project.buildSha256&&x.kind===kind&&x.sha256===sha256&&x.filename===filename);
  return !!a&&(!sourceSnapshotSha256||a.sourceSnapshotSha256===sourceSnapshotSha256)&&(!sourceRanges||(a.sourceLineCount===sourceLineCount&&canon(a.sourceRanges)===canon(sourceRanges)));
}
function verifyArtRights(input){
  const r=typeof input.rightsRef==='string'&&authority.artRights&&Object.hasOwn(authority.artRights,input.rightsRef)?authority.artRights[input.rightsRef]:null;
  if(!r||r.verified!==true||!['tenantId','ownerEpoch','projectId','versionId','buildSha256','rulesetId','qualityId','approvalId','purpose','filename','sha256','rightsRef','anchorId'].every(k=>r[k]===input[k]))return null;
  return {...r};
}
function processAction(actor,req,{action,body:b}={}){
  if(typeof action!=='string'||!/^[a-z]{1,20}\.[a-z][a-zA-Z0-9_-]{0,65}$/.test(action)||!b||typeof b!=='object'||Array.isArray(b))fail('BAD_INPUT','无效操作',422);
  const pkg=modules[action.split('.')[0]];
  if(!pkg)fail('NOT_FOUND','未知操作',404);
  const ctx={db,actor,now:Date.now(),fail,market:marketAdapter,vaultKey,
    creditEnabled:authority.creditEnabled===true,routes:authority.routes,gatewayReconciliation:authority.gatewayReconciliation,allowedProviders:Array.isArray(authority.allowedProviders)?authority.allowedProviders:[],
    resolveProject:id=>jwtConfig.project(db,id),
    verifyRunnerInput,
    resolveRunnerResult:id=>{
      const proven=runner.lookupResult?.(db,id,actor.tenantId);
      return proven?.artifactBound&&proven.buildSha256===knownBuiltInSha&&builtIn.sha256===knownBuiltInSha?{...proven,sourceCommit:builtInSource}:null;
    },
    deliveryApproved:p=>['APPROVED_SELF','APPROVED_LISTING'].includes(p.state)&&p.qualityStatus==='PASS',
    blueprintSigningKey:signingKey,blueprintVerificationKey:verificationKey,release:releaseAuthority,verifyArtRights,
    verifyStreamProject:(p,a)=>!!p&&p.tenantId===a.tenantId&&p.candidateId==='candidate-b'&&p.buildSha256===knownBuiltInSha&&
      p.buildSha256===builtIn.sha256&&p.qualityStatus==='PASS'&&['WAITING_PLAYTEST','APPROVED_SELF','APPROVED_LISTING'].includes(p.state),
    verifyArtifact:x=>knownArtifact(x)||blueprints.verifyDeliverable(ctx,x),
    verifyRecipient:ref=>settings.principals.some(p=>p.tenantId===ref.tenantId&&p.userId===ref.userId),
    assertDeliveryAllowed:(project,scope)=>{if(typeof market.assertDeliveryAllowed==='function')market.assertDeliveryAllowed(db,project,scope);else if(marketAdapter.enabled)fail('MARKET_AUTHORITY_UNAVAILABLE','交易权属待核实',409);}
  };
  ctx.resolveBlueprintArtifact=input=>blueprints.verifiedArtifact(ctx,input);
  ctx.registerDelivery=input=>delivery.handle(ctx,'delivery.register',input);
  const baseRunnerResolver=ctx.resolveRunnerResult;
  ctx.resolveRunnerResult=id=>baseRunnerResolver(id)||blueprints.verifiedArtifact(ctx,id);
  if(action==='account.templates')return {templates:[{candidateId:'candidate-b',title:'折光航道',buildSha256:builtIn.sha256,rulesetId:builtInRule,sourceCommit:builtIn.sha256===knownBuiltInSha?builtInSource:null}]};
  if(readOnly.has(action))return begin(()=>pkg.handle(ctx,action,b));
  const k=req.headers['idempotency-key'];
  if(typeof k!=='string'||k.length<8||!base.keySafe(k))fail('IDEMPOTENCY_REQUIRED','请提供稳定业务键',422);
  const fingerprint=base.hash(canon([actor.role,action,b]));
  return begin(()=>{
    if(!nonReceipt.has(action)){
      const r=db.prepare('SELECT digest,body FROM commercial_receipt WHERE tenant=? AND user=? AND operation_key=?').get(actor.tenantId,actor.userId,k);
      if(r){
        if(r.digest!==fingerprint)fail('IDEMPOTENCY_CONFLICT','业务键已用于另一操作',409);
        const prior=parse(r.body);
        if(/^(?:production|delivery|materials|blueprint|release|art)\./.test(action)){
          const id=b.projectId??prior.project?.id??prior.artifact?.projectId??prior.release?.projectId??prior.evidence?.projectId??prior.asset?.projectId;
          if(id&&production.lookupProject(db,id)?.tenantId!==actor.tenantId)fail('NOT_FOUND','当前主体无权获取旧回执',404);
        }
        if(action.startsWith('release.')&&prior.release?.id)return release.handle(ctx,'release.status',{releaseId:prior.release.id});
        return prior;
      }
    }
    if(action.startsWith('production.')&&typeof b.projectId==='string'&&market.marketLineageLock(db,{projectId:b.projectId}))
      fail('MARKET_PRODUCTION_FROZEN','挂牌或锁单期间冻结本项目的修改',409);
    const result=pkg.handle(ctx,action,b);
    if(result===undefined)fail('NOT_FOUND','未知操作',404);
    db.prepare('INSERT INTO comm_audit(tenant,actor,action,status,at) VALUES(?,?,?,?,?)').run(actor.tenantId,actor.userId,action,'RECORDED',ctx.now);
    if(!nonReceipt.has(action))db.prepare('INSERT INTO commercial_receipt VALUES(?,?,?,?,?)').run(actor.tenantId,actor.userId,k,fingerprint,JSON.stringify(result));
    return result;
  });
}
function sendStatic(res,filename){
  const f=resolve(root,'apps/commercial-console',filename);
  let bytes;try{bytes=readFileSync(f);}catch(e){if(e.code==='ENOENT')return json(res,404,{error:{code:'NOT_FOUND'}});throw e;}
  res.writeHead(200,{'Content-Type':({html:'text/html',mjs:'text/javascript',js:'text/javascript',css:'text/css',svg:'image/svg+xml'}[filename.split('.').at(-1)]||'text/plain')+'; charset=utf-8',
    'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Referrer-Policy':'no-referrer'});res.end(bytes);
}
const server=http.createServer(async(req,res)=>{
  try{
    if(![at+':'+port,'localhost:'+port].includes(req.headers.host))fail('FORBIDDEN','本地工作台不可公开访问',403);
    const u=new URL(req.url,target);
    if(req.method==='GET'&&['/','/commercial'].includes(u.pathname)){res.writeHead(302,{Location:'/commercial/'});return res.end();}
    if(req.method==='GET'&&u.pathname==='/commercial/health')return json(res,200,{ok:true,stage:'COMMERCIAL_STAGING',
      capabilities:{tenantAuth:true,production:true,blueprint:!!signingKey,stream:true,release:releaseAuthority.enabled,art:true,billing:true,billingCredit:authority.creditEnabled===true,materials:true,runner:true,byok:!!vaultKey,delivery:true,market:marketAdapter.enabled,providerReceipts:marketAdapter.enabled,externalSandbox:false,liveModel:false,modelGatewayConfigured:!!vaultKey&&Array.isArray(authority.routes)&&authority.routes.length>0,livePayment:false,productionDeployment:false}});
    if(req.method==='GET'&&u.pathname==='/commercial/')return sendStatic(res,'index.html');
    const asset=/^\/commercial\/([a-zA-Z0-9_.-]+\.(?:m?js|css|svg))$/.exec(u.pathname);
    if(req.method==='GET'&&asset&&asset[1]!=='server.mjs')return sendStatic(res,asset[1]);
    if(req.method==='POST'&&u.pathname==='/commercial/api'){
      if(req.headers.origin&&![target,'http://localhost:'+port].includes(req.headers.origin))fail('FORBIDDEN','不接受跨来源写入',403);
      const actor=authenticate(req.headers.authorization);
      if(!actor)fail('AUTH_REQUIRED','需要已授权的工作室凭据',401);
      const b=await body(req);
      return json(res,200,processAction(actor,req,b));
    }
    return json(res,404,{error:{code:'NOT_FOUND',message:'未找到'}});
  }catch(e){if(!e.status)console.error('Unexpected commercial failure',e.code||e.name,e.stack?.split('\n').slice(1,3).join(' '));
   if(!res.headersSent)json(res,e.status||500,{error:{code:e.status?e.code:'SERVER_ERROR',message:e.status?e.message:'服务端处理失败'}});else res.end();}
});
server.listen(port,at,()=>console.log('Game Factory 商业预生产入口 '+target+'/commercial/'));
function shutdown(){server.close(()=>db.close());}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
