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
import * as content from '../../packages/commercial-content/index.mjs';
import * as autoqa from '../../packages/commercial-autoqa/index.mjs';
import * as repair from '../../packages/commercial-repair/index.mjs';
import * as campaign from '../../packages/commercial-campaign/index.mjs';
import * as assembly from '../../packages/commercial-assembly/index.mjs';
import * as isolation from '../../packages/commercial-isolation/index.mjs';
import * as buyerpreview from '../../packages/commercial-buyer-preview/index.mjs';
import * as storefront from '../../packages/commercial-storefront/index.mjs';
import * as tenants from '../../packages/commercial-tenants/index.mjs';
import * as studio from '../../packages/commercial-studio/index.mjs';
import * as ops from '../../packages/commercial-ops/index.mjs';
import {createOidcVerifier} from '../../packages/commercial-isolation/identity.mjs';
import {canon,marketContext} from './authority.mjs';
import {installStripeBindings,configuredStripe,readStripeEvent} from './stripe.mjs';
import {verifyPreviewClipBundle,readBoundClipBundle} from './preview-clip.mjs';
import {installInstitutionBindings,configuredInstitution,readInstitutionEvent} from './institution.mjs';
import {collectBuild} from '../control-plane/builds.mjs';
import {RULESET_ID as builtInRule} from '../../packages/graybox/engine.mjs';

const root=fileURLToPath(new URL('../../', import.meta.url));
const path=(p,f)=>resolve(process.env[p]||resolve(root,f));
const settings=JSON.parse(readFileSync(path('FACTORY_COMMERCIAL_IDENTITIES','.factory/commercial-identities.json'),'utf8'));
const authority=process.env.FACTORY_COMMERCIAL_AUTHORITY?JSON.parse(readFileSync(path('FACTORY_COMMERCIAL_AUTHORITY',''),'utf8')):{};
const authenticateStatic=base.actorAuthenticator(settings);
const authenticateOidc=createOidcVerifier(authority.oidc);
const legacyTenantIds=new Set([
  ...settings.principals.map(p=>p.tenantId),
  ...(Array.isArray(authority.oidc?.issuers)?authority.oidc.issuers.flatMap(x=>Array.isArray(x.members)?x.members.map(m=>m.tenantId):[]):[])
]);
const managedConfig=authority.tenants&&typeof authority.tenants==='object'
  ? {...authority.tenants,workspaces:(Array.isArray(authority.tenants.workspaces)?authority.tenants.workspaces:[])
      .filter(x=>x&&!legacyTenantIds.has(x.tenantId))}
  : {};
const studioConfig={enabled:authority.studioEnabled===true,accessLinks:authority.studioAccessLinks};
const studioEnabled=studio.enabled(studioConfig,managedConfig);
const authenticate=header=>{
  if(tenants.isManagedAuthorization(header)){
    const actor=tenants.authenticate(db,header,Date.now(),managedConfig);
    return actor&&!legacyTenantIds.has(actor.tenantId)?actor:null;
  }
  const actor=authenticateOidc(header)||authenticateStatic(header);
  return actor&&!tenants.isManagedTenant(db,actor.tenantId)?actor:null;
};
const signingKey=process.env.FACTORY_BLUEPRINT_KEY_FILE?createPrivateKey(readFileSync(resolve(process.env.FACTORY_BLUEPRINT_KEY_FILE))):null;
if(signingKey&&signingKey.asymmetricKeyType!=='ed25519')throw Error('Blueprint signing requires an Ed25519 private key');
const verificationKey=signingKey?createPublicKey(signingKey):null;
const vaultKey=base.digestSafe(process.env.FACTORY_VAULT_KEY)?Buffer.from(process.env.FACTORY_VAULT_KEY,'hex'):undefined;
process.umask(0o077);
const dbPath=path('FACTORY_COMMERCIAL_DB','.factory/commercial.sqlite');
mkdirSync(dirname(dbPath),{recursive:true,mode:0o700});
const db=new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=4000;');
for(const pkg of [base,production,runner,delivery,market,gateway,blueprints,stream,release,art,content,autoqa,campaign,repair,assembly,isolation,buyerpreview])pkg.install(db);
installStripeBindings(db);
installInstitutionBindings(db);
tenants.install(db);
studio.install(db);
storefront.install(db);
ops.install?.(db);
const stripeWebhook=process.env.FACTORY_STRIPE_WEBHOOK_ENABLED==='operator-reviewed'?configuredStripe(authority):null;
const institutionWebhook=process.env.FACTORY_INSTITUTION_WEBHOOK_ENABLED==='operator-reviewed'?configuredInstitution(authority):null;
const externalProvider=[authority.institution,authority.stripe].some(x=>x?.enabled===true&&x.providerId===authority.provider?.id);
db.exec(`CREATE TABLE IF NOT EXISTS commercial_receipt(
  tenant TEXT NOT NULL,user TEXT NOT NULL,operation_key TEXT NOT NULL,digest TEXT NOT NULL,body TEXT NOT NULL,
  PRIMARY KEY (tenant,user,operation_key)
) STRICT;`);
const parse=JSON.parse;
const at='127.0.0.1',port=Number(process.env.COMMERCIAL_PORT||4180);
if(!Number.isSafeInteger(port)||port<1024||port>65535)throw new Error('Invalid commercial port');
const target='http://'+at+':'+port;
const fail=(code,message,status=409)=>{throw Object.assign(new Error(message),{code,status});};
const readOnly=new Set(['account.me','account.audit','account.templates','gateway.list','gateway.result','billing.balance','billing.ledger','vault.list','production.list','production.get','runner.list','runner.get','delivery.list','materials.list','market.list','market.status','blueprint.list','blueprint.get','stream.frame','stream.status','release.list','release.status','art.list','content.prompt','content.list','content.get','autoqa.list','autoqa.get','autoqa.rework','autoqa.evidence','campaign.list','campaign.get','campaign.evidence','assembly.list','assembly.get','assembly.get_promoted','repair.get','repair.list','isolation.list','buyerpreview.clip','buyerpreview.frame','buyerpreview.status','ops.summary','storefront.purchases','storefront.purchase','tenants.me','tenants.list','tenants.audit']);
const nonReceipt=new Set(['delivery.ticket','delivery.redeem','runner.claim','isolation.claim','tenants.invite','tenants.rotate_access']);
const modules={production,runner,delivery,materials:delivery,market,gateway,blueprint:blueprints,stream,release,art,content,autoqa,campaign,repair,assembly,isolation,buyerpreview,storefront,tenants,account:base,ops,billing:base,vault:base};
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
const marketAdapter=marketContext(authority,jwtConfig,{externalProvider,externalReady:!!institutionWebhook||stripeWebhook?.mode==='TEST'});
const storefrontEnabled=authority.storefrontEnabled===true&&marketAdapter.enabled;
function verifyStorefrontListing({listing,terms},now){
  return storefrontEnabled&&Array.isArray(authority.storefrontListings)&&authority.storefrontListings.some(x=>
    x.approved===true&&x.validUntil>now&&x.listingId===listing.id&&x.tenantId===terms.sellerTenantId&&
    ['projectId','versionId','ownerEpoch','buildSha256'].every(k=>x[k]===terms[k]));
}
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
      if(!verified||verified.manifestSha256!==r.digest){
        const p=production.lookupProject(db,input.projectId);
        if(!p?.promotedAssembly||p.tenantId!==input.tenantId||p.versionId!==input.versionId||p.buildSha256!==input.buildSha256)return null;
        const ctx=makeContext({tenantId:p.tenantId,role:'auditor',userId:'release-art-verify'});
        const rebound=assembly.resolvePromotedAssembly(ctx,{projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,rulesetId:p.rulesetId});
        if(!rebound||rebound.promotion.artManifestSha256!==r.digest)return null;
      }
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
function begin(fn,{write=true}={}){
  db.exec(write?'BEGIN IMMEDIATE':'BEGIN');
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
function buyerListing({listingId,actor,purpose,proofRef}){
  if(!base.keySafe(listingId)||authority.buyerPreviewEnabled!==true)return null;
  const row=db.prepare("SELECT body FROM market_listings WHERE id=? AND state='ACTIVE'").get(listingId);
  const listing=row&&parse(row.body),terms=listing?.terms;
  if(!terms)return null;
  const p=production.lookupProject(db,terms.projectId);
  if(!p||p.ownerEpoch!==terms.ownerEpoch||p.versionId!==terms.versionId||p.buildSha256!==terms.buildSha256||
     !jwtConfig.releaseCheck(db,p,{tenantId:p.tenantId,role:'buyer',userId:'approved-preview-gateway'}))return null;
  const license=Array.isArray(authority.previewRights)?authority.previewRights.find(x=>x.listingId===listingId&&x.tenantId===p.tenantId&&x.ownerEpoch===p.ownerEpoch&&x.buildSha256===p.buildSha256&&
    x.licensed===true&&base.digestSafe(x.licenseSha256)&&x.validUntil>Date.now()):null;
  if(!license||purpose==='publish'&&(actor?.tenantId!==p.tenantId||proofRef!==license.reference))return null;
  const eligible=purpose!=='buyer'||(Array.isArray(authority.previewBuyers)&&authority.previewBuyers.some(x=>x.listingId===listingId&&x.tenantId===actor?.tenantId&&
    x.userId===actor?.userId&&x.eligible===true&&x.reference===proofRef&&x.validUntil>Date.now()));
  const bound={listingId,sellerTenantId:p.tenantId,versionId:p.versionId,buildSha256:p.buildSha256,ownerEpoch:p.ownerEpoch,state:'ACTIVE',
    licensed:true,licenseSha256:license.licenseSha256,eligible};
  if(knownBuiltInSha===p.buildSha256&&builtIn.sha256===knownBuiltInSha)return {...bound,kernel:'switchlane-v1'};
  if((purpose==='buyer'&&!eligible)||license.versionId!==p.versionId||license.artifactId!==p.artifactId||!base.digestSafe(license.artifactSha256))return null;
  // Reopen only a current seller-owned signed artifact inside the authority
  // resolver. The caller receives only verified raster pages, never this object.
  const internal=makeContext({tenantId:p.tenantId,role:'auditor',userId:'preview-binding-verifier'});
  const input={projectId:p.id,versionId:p.versionId,artifactId:p.artifactId,buildSha256:p.buildSha256,rulesetId:p.rulesetId};
  const packaged=p.promotedAssembly?assembly.getPromotedAssemblyPackage(internal,input):blueprints.getVerifiedPackage(internal,p,p.artifactId);
  if(packaged?.sha256!==license.artifactSha256)return null;
  const source=internal.resolveRepairBlueprint(input);
  if(!source?.blueprint||!base.digestSafe(source.artifact.sourceDigest))return null;
  return {...bound,kernel:'blueprint-h5-v1',preview:{verified:true,artifactId:p.artifactId,artifactSha256:packaged.sha256,
    blueprintSha256:source.artifact.sourceDigest,rulesetId:p.rulesetId,blueprint:source.blueprint}};
}
function configuredBuyerPool(ctx,args){
  for(const p of Array.isArray(ctx.pools)?ctx.pools:[]){
    if(args.poolId&&p.id!==args.poolId)continue;
    const approved=isolation.approvedPool(ctx,p.id,'BUYER_PREVIEW');
    const dest=Array.isArray(authority.previewPools)&&authority.previewPools.find(x=>x.poolId===p.id&&x.attestationSha256===p.attestationSha256);
    if(!approved||!dest?.endpoint||!dest?.cleanupEndpoint||!dest?.token||args.attestationSha256&&args.attestationSha256!==p.attestationSha256)continue;
    return {poolId:p.id,attestationSha256:p.attestationSha256,expiresAt:p.validUntil,healthy:true,dedicated:true,isolated:true,capacity:Math.min(4,p.capacity)};
  }
  return null;
}
const frameFlights=new Map();
async function prefetchBuyerFrame(ctx,b){
  const req=buyerpreview.prepareBuyerFrame(ctx,b);
  if(!req||frameFlights.size>=32)return null;
  const p=isolation.approvedPool(ctx,req.poolId,'BUYER_PREVIEW');
  const dest=Array.isArray(authority.previewPools)?authority.previewPools.find(x=>x.poolId===req.poolId):null;
  if(!p||!dest||dest.attestationSha256!==req.attestationSha256)return null;
  if(frameFlights.has(req.requestSha256))return frameFlights.get(req.requestSha256);
  const pending=isolation.requestVerifiedFrame({request:req,pool:p,endpoint:dest.endpoint,token:dest.token}).finally(()=>frameFlights.delete(req.requestSha256));
  frameFlights.set(req.requestSha256,pending);
  return pending;
}
async function prefetchBuyerCleanup(ctx,b){
  const req=buyerpreview.prepareBuyerCleanup(ctx,b);
  if(!req)return;
  const p=isolation.approvedPool(ctx,req.poolId,'BUYER_PREVIEW');
  const dest=Array.isArray(authority.previewPools)?authority.previewPools.find(x=>x.poolId===req.poolId&&x.attestationSha256===req.attestationSha256):null;
  const output=p&&dest?await isolation.requestVerifiedCleanup({request:req,pool:p,endpoint:dest.cleanupEndpoint,token:dest.token}):null;
  if(!output)return;
  const old=ctx.confirmBuyerCleanup;
  ctx.confirmBuyerCleanup=x=>Object.keys(x).every(k=>x[k]===output[k])||old(x);
}
function makeContext(actor){
  const ctx={db,actor,now:Date.now(),fail,market:marketAdapter,vaultKey,
    tenants:managedConfig,storefrontEnabled,
    verifyStorefrontListing:input=>verifyStorefrontListing(input,ctx.now),
    institutionOps:institutionWebhook?{tenantId:authority.provider.tenantId,providerId:institutionWebhook.providerId,mode:institutionWebhook.mode,
      orderIds:(Array.isArray(authority.institutionOpsGrants)?authority.institutionOpsGrants:[]).filter(x=>
        x.approved===true&&x.validUntil>Date.now()&&x.tenantId===actor.tenantId&&x.userId===actor.userId&&
        x.providerId===institutionWebhook.providerId&&x.mode===institutionWebhook.mode&&base.keySafe(x.orderId)).map(x=>x.orderId).slice(0,100)}:null,
    authorizeInstitutionOps:({actor:a,orderId,sellerTenantId,buyerTenantId})=>
      Array.isArray(authority.institutionOpsGrants)&&authority.institutionOpsGrants.some(x=>
        x.approved===true&&x.validUntil>ctx.now&&x.tenantId===a.tenantId&&x.userId===a.userId&&x.orderId===orderId&&
        x.sellerTenantId===sellerTenantId&&x.buyerTenantId===buyerTenantId&&x.providerId===institutionWebhook?.providerId&&x.mode===institutionWebhook?.mode),
    creditEnabled:authority.creditEnabled===true,routes:authority.routes,gatewayReconciliation:authority.gatewayReconciliation,allowedProviders:Array.isArray(authority.allowedProviders)?authority.allowedProviders:[],
    resolveProject:id=>jwtConfig.project(db,id),
    pools:authority.isolationPools,isolationEnabled:authority.isolationEnabled===true,isolationAttestationKey:authority.isolationAttestationKey,
    resolveIsolatedInput:({project,kind})=>Array.isArray(authority.isolatedInputs)?authority.isolatedInputs.find(x=>x.tenantId===actor.tenantId&&x.projectId===project.id&&x.versionId===project.versionId&&x.buildSha256===project.buildSha256&&x.kind===kind):null,
    resolveBuyerPreview:buyerListing,
    resolveBuyerPreviewClip:scope=>{
      if(actor.role!=='owner')return null;
      const row=Array.isArray(authority.previewClipBundles)&&authority.previewClipBundles.find(x=>
        x.enabled===true&&x.tenantId===actor.tenantId&&x.listingId===scope.listingId&&x.versionId===scope.versionId&&x.artifactSha256===scope.artifactSha256);
      if(!row)return null;
      const pool=isolation.approvedPool(ctx,row.poolId,'BUYER_PREVIEW');
      if(!pool)return null;
      return verifyPreviewClipBundle(readBoundClipBundle(row.file,row.bundleSha256),{scope,pool,now:ctx.now});
    },resolveBuyerPool:args=>configuredBuyerPool(ctx,args),resolveIsolatedBuyerFrame:()=>null,
    confirmBuyerCleanup:binding=>Array.isArray(authority.isolatedCleanup)&&authority.isolatedCleanup.some(x=>x.verified===true&&x.poolId===binding.poolId&&x.attestationSha256===binding.attestationSha256&&x.sessionId===binding.sessionId&&x.generation===binding.generation),
    requireAutoQaEvidence:authority.requireAutoQaEvidence===true,requireAutoQaAudio:authority.requireAutoQaAudio===true,autoQaVerificationKey:authority.autoQaVerificationKey,
    verifyRunnerInput,
    resolveRunnerResult:id=>{
      const proven=runner.lookupResult?.(db,id,actor.tenantId);
      return proven?.artifactBound&&proven.buildSha256===knownBuiltInSha&&builtIn.sha256===knownBuiltInSha?{...proven,sourceCommit:builtInSource}:null;
    },
    deliveryApproved:p=>['APPROVED_SELF','APPROVED_LISTING'].includes(p.state)&&p.qualityStatus==='PASS',
    blueprintSigningKey:signingKey,blueprintVerificationKey:verificationKey,assemblySigningKey:signingKey,assemblyVerificationKey:verificationKey,release:releaseAuthority,verifyArtRights,
    verifyStreamProject:(p,a)=>!!p&&p.tenantId===a.tenantId&&p.candidateId==='candidate-b'&&p.buildSha256===knownBuiltInSha&&
      p.buildSha256===builtIn.sha256&&p.qualityStatus==='PASS'&&['WAITING_PLAYTEST','APPROVED_SELF','APPROVED_LISTING'].includes(p.state),
    verifyArtifact:x=>x.project.promotedAssembly&&x.kind==='PLAYABLE_PACKAGE'
      ? assembly.verifyPromotedDeliverable(ctx,x)
      : knownArtifact(x)||blueprints.verifyDeliverable(ctx,x),
    verifyRecipient:ref=>settings.principals.some(p=>p.tenantId===ref.tenantId&&p.userId===ref.userId)||
      !legacyTenantIds.has(ref.tenantId)&&tenants.isActiveRecipient(db,ref),
    assertDeliveryAllowed:(project,scope)=>{
      if(project.promotedAssembly&&!assembly.resolvePromotedAssembly({...ctx,actor:{tenantId:project.tenantId,role:'auditor',userId:'delivery-art-verify'}},
        {projectId:project.id,versionId:project.versionId,artifactId:project.artifactId,buildSha256:project.buildSha256,rulesetId:project.rulesetId}))
        fail('DELIVERY_UNAVAILABLE','组装件权利已经失效或无法核实',403);
      if(typeof market.assertDeliveryAllowed==='function')market.assertDeliveryAllowed(db,project,scope);
      else if(marketAdapter.enabled)fail('MARKET_AUTHORITY_UNAVAILABLE','交易权属待核实',409);
    }
  };
  ctx.authorizeAssemblyDownload=(record,a)=>Array.isArray(authority.assemblyExports)&&authority.assemblyExports.some(x=>
    x.approved===true&&x.validUntil>ctx.now&&x.userId===a.userId&&x.tenantId===a.tenantId&&
    ['projectId','versionId','baseBuildSha256','buildSha256','packageSha256','promotionSha256'].every(k=>x[k]===record[k]));
  ctx.resolveBlueprintArtifact=input=>blueprints.verifiedArtifact(ctx,input);
  ctx.resolveContentInput=input=>content.resolveBuildInput(ctx,input);
  ctx.resolveAssemblyBlueprint=input=>blueprints.getVerifiedPackage(ctx,production.lookupProject(db,input.projectId),input.artifactId);
  ctx.resolveAssemblyBlueprintSource=input=>blueprints.verifiedBlueprintSource(ctx,input);
  ctx.pinAssemblyPromotion=input=>assembly.pinAssemblyPromotion(ctx,input);
  ctx.resolveAutoQaReport=runId=>autoqa.lookupReport(db,runId);
  ctx.resolveCampaignReport=runId=>campaign.lookupReport(db,runId);
  ctx.resolveCampaignSource=input=>blueprints.verifiedBlueprintSource(ctx,input)??assembly.resolvePromotedAssembly(ctx,input);
  ctx.resolveRepairBlueprint=input=>{
    const source=blueprints.verifiedBlueprintSource(ctx,input);
    if(source)return source;
    const promoted=assembly.resolvePromotedAssembly(ctx,input);
    if(!promoted)return null;
    const {promotion:p}=promoted;
    const artifact={...Object.fromEntries(['tenantId','ownerEpoch','projectId','versionId','artifactId','buildSha256','rulesetId','sourceDigest'].map(k=>[k,p[k]])),artifactBound:true};
    return {artifact,blueprint:promoted.blueprint};
  };
  ctx.resolveAutoQaInput=input=>{
    const source=blueprints.verifiedBlueprintSource(ctx,input)??assembly.resolvePromotedAssembly?.(ctx,input);
    if(!source||source.campaign)return null;
    const ledger=production.lookupAutoQaLedger(db,input.projectId);
    const pinned=repair.lookupRepairSeeds(db,input);
    if(pinned&&canon([...pinned].sort((a,b)=>a-b))!==canon([...(ledger?.seeds??[])].sort((a,b)=>a-b)))return null;
    const seeds=ledger?.seeds;
    return seeds?.length===3?{blueprint:source.blueprint,seeds}:null;
  };
  ctx.registerDelivery=input=>delivery.handle(ctx,'delivery.register',input);
  const baseRunnerResolver=ctx.resolveRunnerResult;
  ctx.resolveRunnerResult=id=>baseRunnerResolver(id)||blueprints.verifiedArtifact(ctx,id);
  return ctx;
}
async function processAction(actor,req,{action,body:b}={}){
  if(typeof action!=='string'||!/^[a-z]{1,20}\.[a-z][a-zA-Z0-9_-]{0,65}$/.test(action)||!b||typeof b!=='object'||Array.isArray(b))fail('BAD_INPUT','无效操作',422);
  if(actor.rotationPending===true&&action!=='tenants.confirm_access')fail('ACCESS_CONFIRMATION_REQUIRED','须先确认新凭据。',403);
  const pkg=modules[action.split('.')[0]];
  if(!pkg)fail('NOT_FOUND','未知操作',404);
  const ctx=makeContext(actor);
  if(action==='autoqa.create'||action==='autoqa.retry'){
    const p=base.keySafe(b.projectId)?production.lookupProject(db,b.projectId):null;
    if(p?.tenantId===actor.tenantId&&(p.promotedAssembly||repair.lookupRepairSeeds(db,{
      tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId
    })))ctx.requireAutoQaAudio=true;
  }
  if(action==='buyerpreview.status'||action==='buyerpreview.close')await prefetchBuyerCleanup(ctx,b);
  if(action==='buyerpreview.frame'){
    const result=await prefetchBuyerFrame(ctx,b);
    ctx.now=Date.now();
    ctx.resolveIsolatedBuyerFrame=request=>result?.requestSha256===request.requestSha256?result:null;
  }
  if(action==='autoqa.worker_input'||action==='campaign.worker_input'){
    if(actor.role!=='worker')fail('FORBIDDEN','需要指定的隔离采集身份',403);
    return begin(()=>{
      const {run}=pkg.handle(ctx,action.split('.')[0]+'.get',{projectId:b.projectId,runId:b.runId});
      const p=production.lookupProject(db,run.projectId);
      const allowed=Array.isArray(authority.autoQaWorkerExports)&&authority.autoQaWorkerExports.some(x=>
        x.approved===true&&x.validUntil>ctx.now&&x.userId===actor.userId&&x.tenantId===actor.tenantId&&x.runId===run.id&&
        x.buildSha256===run.buildSha256&&x.projectId===run.projectId&&x.versionId===run.versionId);
      if(!allowed||run.state!=='NEEDS_CAPTURE'||!p||p.state!=='QUALITY_PENDING'||p.versionId!==run.versionId||p.buildSha256!==run.buildSha256)
        fail('FORBIDDEN','采集工作包未授权或不在当前终评版本',403);
      const artifact=blueprints.getVerifiedPackage(ctx,p,run.artifactId)??assembly.getPromotedAssemblyPackage?.(ctx,run.plan.binding);
      if(!artifact)fail('NOT_FOUND','签名包不可用',404);
      db.prepare('INSERT INTO comm_audit(tenant,actor,action,status,at) VALUES(?,?,?,?,?)')
        .run(actor.tenantId,actor.userId,action,'RECORDED',ctx.now);
      return {plan:run.plan,artifact};
    });
  }
  if(action==='account.templates')return {templates:[{candidateId:'candidate-b',title:'折光航道',buildSha256:builtIn.sha256,rulesetId:builtInRule,sourceCommit:builtIn.sha256===knownBuiltInSha?builtInSource:null}]};
  if(readOnly.has(action))return begin(()=>pkg.handle(ctx,action,b));
  const k=req.headers['idempotency-key'];
  if(typeof k!=='string'||k.length<8||!base.keySafe(k))fail('IDEMPOTENCY_REQUIRED','请提供稳定业务键',422);
  const fingerprint=base.hash(canon([actor.role,action,b]));
  return begin(()=>{
    if(!nonReceipt.has(action)&&!action.startsWith('tenants.')){
      const r=db.prepare('SELECT digest,body FROM commercial_receipt WHERE tenant=? AND user=? AND operation_key=?').get(actor.tenantId,actor.userId,k);
      if(r){
        if(r.digest!==fingerprint)fail('IDEMPOTENCY_CONFLICT','业务键已用于另一操作',409);
        const prior=parse(r.body);
        if(/^(?:production|delivery|materials|blueprint|release|art|content|autoqa|campaign|repair|assembly|isolation)\./.test(action)){
          const id=b.projectId??prior.project?.id??prior.artifact?.projectId??prior.release?.projectId??prior.evidence?.projectId??prior.asset?.projectId??prior.plan?.projectId??prior.run?.projectId??prior.assembly?.projectId??prior.job?.projectId;
          if(id&&production.lookupProject(db,id)?.tenantId!==actor.tenantId)fail('NOT_FOUND','当前主体无权获取旧回执',404);
        }
        if(action.startsWith('release.')&&prior.release?.id)return release.handle(ctx,'release.status',{releaseId:prior.release.id});
        return prior;
      }
    }
    if((action.startsWith('production.')||action==='repair.apply')&&typeof b.projectId==='string'&&market.marketLineageLock(db,{projectId:b.projectId}))
      fail('MARKET_PRODUCTION_FROZEN','挂牌或锁单期间冻结本项目的修改',409);
    let result;
    if(action==='repair.apply'){
      const proposal=repair.validateRepairProposal(ctx,b);
      const expected={
        proposalId:proposal.id,projectId:proposal.binding.projectId,versionId:proposal.binding.versionId,buildSha256:proposal.binding.buildSha256,
        rulesetId:proposal.binding.rulesetId,sourceDigest:proposal.capture.sourceDigest,autoQaRunId:proposal.capture.runId,
        tenantId:actor.tenantId,ownerEpoch:proposal.binding.ownerEpoch
      };
      // Only this atomic internal action may supply a trusted repair proof.
      ctx.resolveTrustedRepair=bind=>canon(bind)===canon(expected)?{...expected,proposedSourceDigest:proposal.newSourceDigest}:null;
      const opened=production.handle(ctx,'production.start_rework',{projectId:b.projectId,versionId:b.versionId,revision:b.revision,
        changeNote:'由已签名失败证据和固定规则生成的约束修复，必须重新独立验收。',repairProposalId:proposal.id}).project;
      const binding={projectId:opened.id,versionId:opened.versionId,revision:opened.revision};
      const {artifact}=blueprints.handle(ctx,'blueprint.register',{...binding,blueprint:proposal.blueprint});
      const linked=production.handle(ctx,'production.register_blueprint',{...binding,artifactId:artifact.id});
      const lineage=repair.linkRepairVersion(ctx,{projectId:opened.id,versionId:opened.versionId,proposalId:proposal.id,artifactId:artifact.id});
      result={project:linked.project,artifact,lineage};
    }else result=pkg.handle(ctx,action,b);
    if(result===undefined)fail('NOT_FOUND','未知操作',404);
    db.prepare('INSERT INTO comm_audit(tenant,actor,action,status,at) VALUES(?,?,?,?,?)').run(actor.tenantId,actor.userId,action,'RECORDED',ctx.now);
    if(!nonReceipt.has(action)&&!action.startsWith('tenants.'))db.prepare('INSERT INTO commercial_receipt VALUES(?,?,?,?,?)').run(actor.tenantId,actor.userId,k,fingerprint,JSON.stringify(result));
    return result;
  });
}
const consoleAssets=new Set([
  'app.mjs','style.css','ui-tokens.css','client.mjs','commands.mjs','presentation.mjs','stream-player.mjs','buyer-player.mjs',
  'project-workflow.mjs','project-workflow.css','storefront.mjs','storefront.css','tenants.mjs','tenants.css',
  'ops-dashboard.mjs','ops-dashboard.css','workspace-home.mjs'
]);
function sendStatic(res,filename){
  const f=resolve(root,'apps/commercial-console',filename);
  let bytes;try{bytes=readFileSync(f);}catch(e){if(e.code==='ENOENT')return json(res,404,{error:{code:'NOT_FOUND'}});throw e;}
  res.writeHead(200,{'Content-Type':({html:'text/html',mjs:'text/javascript',js:'text/javascript',css:'text/css',svg:'image/svg+xml'}[filename.split('.').at(-1)]||'text/plain')+'; charset=utf-8',
    'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Referrer-Policy':'no-referrer'});res.end(bytes);
}
const enrollBuckets=new Map();
function limitEnrollment(req,now){
  const interval=Math.floor(now/(10*60*1000)), peer=req.socket.remoteAddress??'loopback';
  for(const [k,v] of enrollBuckets)if(v.interval!==interval)enrollBuckets.delete(k);
  if(!enrollBuckets.has(peer)&&enrollBuckets.size>=128)fail('RATE_LIMITED','当前请求过多，请稍后再试',429);
  const used=enrollBuckets.get(peer)??{interval,n:0};
  if(used.n>=12)fail('RATE_LIMITED','当前请求过多，请稍后再试',429);
  used.n++;enrollBuckets.set(peer,used);
}
async function readEnrollment(req){
  let bytes=0;const parts=[];
  if(String(req.headers['content-type']||'').split(';')[0].trim()!=='application/json'||
     Number(req.headers['content-length']||0)>2048)fail('BAD_INPUT','无效开通请求',422);
  for await(const part of req){bytes+=part.length;if(bytes>2048)fail('TOO_LARGE','开通请求超限',413);parts.push(part);}
  try{const b=parse(Buffer.concat(parts).toString('utf8'));
    if(!b||Array.isArray(b)||Object.keys(b).length!==1||typeof b.inviteCode!=='string')throw Error('schema');
    return b;
  }catch{fail('BAD_INPUT','无效开通请求',422);}
}
const tenantHistoryTables=[
  ['gf_prod_projects','tenant_id'],['gf_prod_batches','tenant_id'],['comm_wallet','tenant'],['comm_money_events','tenant'],
  ['comm_hold','tenant'],['comm_vault','tenant'],['comm_audit','tenant'],['commercial_receipt','tenant'],
  ['market_listings','seller_id'],['market_orders','seller_id'],['market_orders','buyer_id'],['iso_jobs','tenant'],
  ['buyer_preview_sessions','tenant_id']
];
function isReservedTenant(id){
  return legacyTenantIds.has(id)||tenantHistoryTables.some(([table,column])=>
    !!db.prepare('SELECT 1 FROM '+table+' WHERE '+column+'=? LIMIT 1').get(id));
}
const crossOrigin=req=>req.headers.origin&&![target,'http://localhost:'+port].includes(req.headers.origin);
const studioAssets=new Set(['index.html','studio.css','studio.mjs']);
const studioPermissions='camera=(), microphone=(), geolocation=(), payment=(), usb=()';
function studioStatic(res,filename){
  if(!studioAssets.has(filename))return json(res,404,{error:{code:'NOT_FOUND',message:'未找到'}});
  let bytes;
  try{bytes=readFileSync(resolve(root,'apps/tenant-studio',filename));}
  catch(e){if(e.code==='ENOENT')return json(res,404,{error:{code:'NOT_FOUND',message:'未找到'}});throw e;}
  const mime=filename.endsWith('.html')?'text/html; charset=utf-8':filename.endsWith('.css')?'text/css; charset=utf-8':'text/javascript; charset=utf-8';
  res.writeHead(200,{'Content-Type':mime,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
    'Permissions-Policy':studioPermissions,'Cross-Origin-Resource-Policy':'same-origin',
    'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
  return res.end(bytes);
}
function studioFrame(res,value){
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    'Referrer-Policy':'no-referrer','Permissions-Policy':studioPermissions,'Content-Security-Policy':value.contentSecurityPolicy});
  return res.end(value.bytes);
}
async function studioBody(req){
  const rawType=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
  if(rawType!=='application/json')fail('STUDIO_BAD_INPUT','需要小型 JSON 表单。',422);
  if(Number(req.headers['content-length']||0)>4096)fail('TOO_LARGE','工作室表单超过限制。',413);
  const chunks=[];let size=0;
  for await(const part of req){size+=part.length;if(size>4096)fail('TOO_LARGE','工作室表单超过限制。',413);chunks.push(part);}
  try{const raw=parse(Buffer.concat(chunks).toString('utf8'));if(raw===null||typeof raw!=='object'||Array.isArray(raw))throw Error('Expected object');return raw;}
  catch{fail('STUDIO_BAD_INPUT','无法读取工作室表单。',422);}
}
async function studioRequest(req,res,u){
  if(!studioEnabled)fail('NOT_FOUND','此环境尚未开放入门工作室。',404);
  const p=u.pathname,method=req.method;
  if(method==='GET'&&p==='/studio'){res.writeHead(302,{Location:'/studio/','Cache-Control':'no-store'});return res.end();}
  if(method==='GET'&&(p==='/studio/'||p==='/studio/index.html')){
    if(u.search){res.writeHead(303,{Location:'/studio/','Cache-Control':'no-store','Referrer-Policy':'no-referrer'});return res.end();}
    return studioStatic(res,'index.html');
  }
  if(method==='GET'&&/^\/studio\/[a-z.]+$/u.test(p))return studioStatic(res,p.slice('/studio/'.length));
  if(!p.startsWith('/studio/api/')||!['GET','POST','DELETE'].includes(method))fail('NOT_FOUND','未找到',404);
  if(u.search)fail('STUDIO_BAD_INPUT','工作室接口不接收查询参数。',422);
  if(req.headers.authorization)fail('STUDIO_SESSION_REQUIRED','请使用工作室的独立会话。',401);
  const requestOrigin='http://'+req.headers.host, fetchSite=req.headers['sec-fetch-site'];
  if(req.headers.origin&&req.headers.origin!==requestOrigin||fetchSite&&fetchSite!=='same-origin'&&fetchSite!=='none'||
     method!=='GET'&&(req.headers.origin!==requestOrigin||fetchSite&&fetchSite!=='same-origin'))
    fail('FORBIDDEN','不接受跨来源的工作室操作。',403);
  const ctx=()=>({db,now:Date.now(),studio:studioConfig,tenants:managedConfig,fail,isReservedTenant,isLegacyTenant:id=>legacyTenantIds.has(id)});
  const value=studio.readCookie(req.headers.cookie);
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  if(p==='/studio/api/session'){
    if(method==='GET')return json(res,200,begin(()=>studio.getSession(ctx(),value),{write:false}));
    if(method==='POST'){
      limitEnrollment(req,Date.now());
      const b=await studioBody(req),out=begin(()=>studio.createSession(ctx(),b,value));
      res.setHeader('Set-Cookie',studio.cookie(out.sessionValue));
      return json(res,201,out.data);
    }
    if(req.headers['transfer-encoding']||Number(req.headers['content-length']||0)>0)fail('STUDIO_BAD_INPUT','退出请求不需要正文。',422);
    const out=begin(()=>studio.signOut(ctx(),value));
    res.setHeader('Set-Cookie',studio.cookie());return json(res,200,out);
  }
  if(method==='GET'&&p==='/studio/api/templates')return json(res,200,begin(()=>studio.handle(ctx(),value,'templates'),{write:false}));
  const preset=/^\/studio\/api\/templates\/([a-z-]{1,30})\/play$/u.exec(p);
  if(method==='GET'&&preset){
    const frame=begin(()=>studio.handle(ctx(),value,'templatePlay',{id:preset[1]}),{write:false});
    return studioFrame(res,frame);
  }
  if(p==='/studio/api/drafts'){
    if(method==='GET')return json(res,200,begin(()=>studio.handle(ctx(),value,'list'),{write:false}));
    if(method==='POST'){
      const b=await studioBody(req),key=req.headers['idempotency-key'];
      return json(res,201,begin(()=>studio.handle(ctx(),value,'create',{body:b,key})));
    }
  }
  const draft=/^\/studio\/api\/drafts\/([a-f0-9-]{36})(?:\/(play|feedback))?$/u.exec(p);
  if(draft){
    const [,id,extra]=draft;
    if(method==='GET'&&!extra)return json(res,200,begin(()=>studio.handle(ctx(),value,'detail',{id}),{write:false}));
    if(method==='GET'&&extra==='play'){
      const frame=begin(()=>studio.handle(ctx(),value,'play',{id}),{write:false});
      return studioFrame(res,frame);
    }
    if(method==='POST'&&extra==='feedback'){
      const b=await studioBody(req),key=req.headers['idempotency-key'];
      return json(res,201,begin(()=>studio.handle(ctx(),value,'feedback',{id,body:b,key})));
    }
  }
  fail('NOT_FOUND','未找到',404);
}
const server=http.createServer(async(req,res)=>{
  try{
    if(![at+':'+port,'localhost:'+port].includes(req.headers.host))fail('FORBIDDEN','本地工作台不可公开访问',403);
    const u=new URL(req.url,target);
    if(req.method==='GET'&&['/','/commercial'].includes(u.pathname)){
      res.writeHead(302,{Location:u.pathname==='/'&&studioEnabled?'/studio/':'/commercial/'});return res.end();}
    if(u.pathname==='/studio'||u.pathname.startsWith('/studio/'))return await studioRequest(req,res,u);
    if(req.method==='GET'&&u.pathname==='/commercial/health')return json(res,200,{ok:true,stage:'COMMERCIAL_STAGING',
      capabilities:{tenantAuth:true,production:true,blueprint:!!signingKey,stream:true,release:releaseAuthority.enabled,art:true,billing:true,billingCredit:authority.creditEnabled===true,materials:true,runner:true,byok:!!vaultKey,delivery:true,market:marketAdapter.enabled,providerReceipts:marketAdapter.enabled,institutionSettlement:marketAdapter.enabled&&!!institutionWebhook,externalSandbox:authority.isolationEnabled===true&&Array.isArray(authority.isolationPools)&&authority.isolationPools.length>0,oidc:!!authority.oidc?.issuers?.length,productionContent:true,autoqa:true,autoQaAudioRequired:authority.requireAutoQaAudio===true,assembly:!!signingKey,buyerPreview:authority.buyerPreviewEnabled===true,storefront:storefrontEnabled,tenantEnrollment:tenants.enabled(managedConfig),liveModel:false,modelGatewayConfigured:!!vaultKey&&Array.isArray(authority.routes)&&authority.routes.length>0,livePayment:false,productionDeployment:false}});
    if(req.method==='GET'&&u.pathname==='/commercial/')return sendStatic(res,'index.html');
    if(req.method==='GET'&&['/storefront','/storefront/'].includes(u.pathname))return sendStatic(res,'storefront.html');
    if(req.method==='GET'&&(u.pathname==='/storefront/api/listings'||u.pathname.startsWith('/storefront/api/listings/'))){
      const ctx=makeContext({tenantId:'storefront-public',userId:'storefront-public',role:'buyer'});
      if(u.pathname==='/storefront/api/listings')
        return json(res,200,begin(()=>storefront.listPublicListings(ctx,u.searchParams),{write:false}));
      const id=u.pathname.slice('/storefront/api/listings/'.length);
      if(!base.keySafe(id))fail('NOT_FOUND','没有可浏览的挂牌',404);
      if(u.searchParams.size)fail('BAD_INPUT','挂牌详情不接收筛选参数',422);
      return json(res,200,begin(()=>storefront.getPublicListing(ctx,id),{write:false}));
    }
    if(req.method==='POST'&&u.pathname==='/commercial/enroll'){
      if(!tenants.enabled(managedConfig))fail('NOT_FOUND','开通尚未开放',404);
      if(crossOrigin(req))fail('FORBIDDEN','不接受跨来源开通',403);
      limitEnrollment(req,Date.now());
      const b=await readEnrollment(req);
      return json(res,200,begin(()=>tenants.enroll({db,now:Date.now(),tenants:managedConfig,fail,isReservedTenant},b)));
    }

    if(req.method==='GET'&&u.pathname==='/commercial/preview/clip'){
      if(authority.buyerPublicEnabled!==true)fail('NOT_FOUND','没有公开预告',404);
      const ctx=makeContext({tenantId:'anonymous',userId:'anonymous',role:'buyer'});
      const out=begin(()=>buyerpreview.handle(ctx,'buyerpreview.clip',{listingId:u.searchParams.get('listingId')}));
      const clip=out?.clip;if(clip?.mimeType!=='image/apng'||typeof clip.data!=='string')fail('NOT_FOUND','没有公开预告',404);
      res.writeHead(200,{'Content-Type':'image/apng','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});return res.end(Buffer.from(clip.data,'base64'));
    }
    const asset=/^\/commercial\/([a-zA-Z0-9_.-]+\.(?:m?js|css|svg))$/.exec(u.pathname);
    if(req.method==='GET'&&asset&&consoleAssets.has(asset[1]))return sendStatic(res,asset[1]);
    const stripePath=u.pathname==='/commercial/provider/stripe-webhook';
    const institutionPath=u.pathname==='/commercial/provider/institution-webhook';
    if(req.method==='POST'&&(stripePath||institutionPath)){
      if(!marketAdapter.enabled||!(stripePath?stripeWebhook?.mode==='TEST':institutionWebhook))fail('NOT_FOUND','未找到',404);
      const signature=req.headers[stripePath?'stripe-signature':'x-game-factory-institution-signature'];
      if(typeof signature!=='string'||signature.length>512||String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase()!=='application/json')
        fail('PAYMENT_RECEIPT_INVALID','机构回执不符合要求',400);
      const chunks=[];let bytes=0;const max=stripePath?256*1024:64*1024;
      for await(const part of req){bytes+=part.length;if(bytes>max)fail('TOO_LARGE','回执超过限制',413);chunks.push(part);}
      const actor={tenantId:authority.provider.tenantId,userId:stripePath?'stripe-webhook':'institution-webhook',role:'provider'};
      const ctx=makeContext(actor);
      begin(()=>{
        const packet={db,authority,body:Buffer.concat(chunks),signature};
        const receipt=stripePath?readStripeEvent({...packet,stripe:stripeWebhook}):readInstitutionEvent({...packet,institution:institutionWebhook});
        if(!receipt)fail('PAYMENT_RECEIPT_INVALID','签名、对象或冻结业务绑定未核实',400);
        ctx.market={...marketAdapter,verifyReceipt:(input,who)=>input.payload===receipt&&who===actor?receipt:null};
        const result=market.handle(ctx,'market.receipt',{payload:receipt});
        if(!result.replayed)db.prepare('INSERT INTO comm_audit(tenant,actor,action,status,at) VALUES(?,?,?,?,?)')
          .run(actor.tenantId,actor.userId,'market.receipt','RECORDED',ctx.now);
      });
      return json(res,200,{accepted:true});
    }
    if(req.method==='POST'&&u.pathname==='/commercial/api'){
      if(crossOrigin(req))fail('FORBIDDEN','不接受跨来源写入',403);
      const actor=authenticate(req.headers.authorization);
      if(!actor)fail('AUTH_REQUIRED','需要已授权的工作室凭据',401);
      const b=await body(req);
      return json(res,200,await processAction(actor,req,b));
    }
    return json(res,404,{error:{code:'NOT_FOUND',message:'未找到'}});
  }catch(e){if(!e.status)console.error('Unexpected commercial failure',e.code||e.name,e.stack?.split('\n').slice(1,3).join(' '));
   if(!res.headersSent)json(res,e.status||500,{error:{code:e.status?e.code:'SERVER_ERROR',message:e.status?e.message:'服务端处理失败'}});else res.end();}
});
server.listen(port,at,()=>console.log('Game Factory 商业预生产入口 '+target+'/commercial/'));
function shutdown(){server.close(()=>db.close());}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
