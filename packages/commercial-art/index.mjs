import {createHash,randomUUID} from 'node:crypto';
import {inspectPng,MAX_BYTES} from './png.mjs';

const purpose=new Set(['ART_ANCHOR','ART_VARIANT']);
const starter=new Set(['owner','operator']);
const readers=new Set(['owner','operator','reviewer','auditor']);
const id=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/u.test(x);
const sha=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const filename=x=>typeof x==='string'&&/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,111}\.png$/u.test(x)&&!x.includes('..');
const int=x=>Number.isSafeInteger(x)&&x>=0;
const text=(x,n=500)=>typeof x==='string'&&x.trim().length>0&&x.length<=n;
const bindingKeys=['tenantId','ownerEpoch','projectId','versionId','buildSha256','rulesetId','qualityId','approvalId'];
const proofKeys=[...bindingKeys,'purpose','filename','sha256','rightsRef','anchorId'];
const hash=x=>createHash('sha256').update(x).digest('hex');
const canonical=x=>Array.isArray(x)?x.map(canonical):
  x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
const canonicalText=x=>JSON.stringify(canonical(x));
const parse=x=>x?JSON.parse(x.body):null;
const eq=(ks,a,b)=>ks.every(k=>a[k]===b[k]);
const assetLimit=32;

export function install(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS gf_art_assets (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      version_id TEXT NOT NULL, build_sha TEXT NOT NULL, sha TEXT NOT NULL, body TEXT NOT NULL,
      content BLOB NOT NULL, UNIQUE(tenant_id,project_id,owner_epoch,version_id,build_sha,sha)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_art_reviews (
      asset_id TEXT NOT NULL REFERENCES gf_art_assets(id), role TEXT NOT NULL CHECK(role IN ('owner','reviewer')),
      user_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(asset_id,role), UNIQUE(asset_id,user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_art_manifests (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      version_id TEXT NOT NULL, build_sha TEXT NOT NULL, sha TEXT NOT NULL, body TEXT NOT NULL,
      UNIQUE(tenant_id,project_id,owner_epoch,version_id,build_sha)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_art_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, version_id TEXT NOT NULL,
      build_sha TEXT NOT NULL, type TEXT NOT NULL, actor_id TEXT NOT NULL, at_ms INTEGER NOT NULL, body TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS gf_art_no_asset_update BEFORE UPDATE ON gf_art_assets
      BEGIN SELECT RAISE(ABORT,'artwork assets are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_no_asset_delete BEFORE DELETE ON gf_art_assets
      BEGIN SELECT RAISE(ABORT,'artwork assets are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_no_review_update BEFORE UPDATE ON gf_art_reviews
      BEGIN SELECT RAISE(ABORT,'artwork reviews are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_no_review_delete BEFORE DELETE ON gf_art_reviews
      BEGIN SELECT RAISE(ABORT,'artwork reviews are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_no_manifest_update BEFORE UPDATE ON gf_art_manifests
      BEGIN SELECT RAISE(ABORT,'artwork manifests are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_no_manifest_delete BEFORE DELETE ON gf_art_manifests
      BEGIN SELECT RAISE(ABORT,'artwork manifests are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_no_event_update BEFORE UPDATE ON gf_art_events
      BEGIN SELECT RAISE(ABORT,'artwork log is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_no_event_delete BEFORE DELETE ON gf_art_events
      BEGIN SELECT RAISE(ABORT,'artwork log is append-only'); END;
  `);
}
function binding(p){return {tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,
  buildSha256:p.buildSha256,rulesetId:p.rulesetId,qualityId:p.qualityId,approvalId:p.approvalId};}
function approvedProject(p) {
  return p&&[p.tenantId,p.id,p.versionId,p.rulesetId,p.qualityId,p.approvalId].every(id)&&
    p.ownerEpoch>0&&int(p.ownerEpoch)&&sha(p.buildSha256)&&p.qualityStatus==='PASS'&&int(p.qualityTotal)&&p.qualityTotal>=82&&p.qualityTotal<=100&&
    (p.state==='APPROVED_SELF'&&p.decision==='SELF_USE'||p.state==='APPROVED_LISTING'&&p.decision==='LISTING'&&p.qualityTotal>=85);
}
function rowsArgs(b){return [b.tenantId,b.projectId,b.ownerEpoch,b.versionId,b.buildSha256];}
function getAsset(db,x){return parse(db.prepare('SELECT body FROM gf_art_assets WHERE id=?').get(x));}
function getManifest(db,b){return parse(db.prepare(
  'SELECT body FROM gf_art_manifests WHERE tenant_id=? AND project_id=? AND owner_epoch=? AND version_id=? AND build_sha=?'
).get(...rowsArgs(b)));}
function reviews(db,x){return db.prepare('SELECT body FROM gf_art_reviews WHERE asset_id=? ORDER BY rowid').all(x).map(parse);}
function display(db,a){
  const evidence=reviews(db,a.id);
  const state=evidence.some(x=>x.decision==='REJECT')?'REJECTED':evidence.length===2?'APPROVED':'PENDING';
  return {...a,state,revision:evidence.length+1,reviews:evidence};
}
function matchRights(ctx,a){
  if(typeof ctx.verifyArtRights!=='function'||!int(ctx.now))return null;
  const input=Object.fromEntries(proofKeys.map(k=>[k,a[k]]));
  let p;try{p=ctx.verifyArtRights(input,ctx.actor,ctx.db);}catch{return null;}
  if(!p||p.verified!==true||!eq(proofKeys,p,input)||p.commercialUse!==true||p.distribution!==true||
    typeof p.derivatives!=='boolean'||typeof p.requiresAttribution!=='boolean'||!id(p.licenseId)||!id(p.issuerId)||
    !id(p.holderId)||!sha(p.evidenceSha256)||!int(p.validUntil)||p.validUntil<=ctx.now||
    (p.requiresAttribution&&(!text(p.attribution)||p.attribution!==p.attribution.trim()))||
    (p.attribution!==undefined&&p.attribution!==null&&(!text(p.attribution)||p.attribution!==p.attribution.trim())))return null;
  return {licenseId:p.licenseId,issuerId:p.issuerId,holderId:p.holderId,evidenceSha256:p.evidenceSha256,
    validUntil:p.validUntil,commerce:true,distribution:true,derivatives:p.derivatives,
    requiresAttribution:p.requiresAttribution,attribution:p.attribution??null};
}
function currentRights(ctx,a){const at=matchRights(ctx,a);return !!at&&canonicalText(at)===canonicalText(a.rights);}
function bytesOf(x){
  if(typeof x!=='string'||x.length<4||x.length>4*Math.ceil(MAX_BYTES/3)||x.length%4!==0||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(x))return null;
  const d=Buffer.from(x,'base64');
  return d.length<=MAX_BYTES&&d.toString('base64')===x?d:null;
}
function projectFor(ctx,projectId){
  if(!id(projectId)||typeof ctx.resolveProject!=='function')return null;
  const p=ctx.resolveProject(projectId);
  return p?.id===projectId?p:null;
}
function sourceJob(ctx,input){
  const d=ctx.db.prepare("SELECT * FROM comm_gateway_jobs WHERE id=? AND tenant=? AND purpose=? AND state='SUCCEEDED'")
    .get(input.gatewayJobId,ctx.actor.tenantId,input.purpose);
  if(!d||typeof d.result!=='string'||Buffer.byteLength(d.result)>2*1024*1024||
      !sha(d.result_sha)||hash(d.result)!==d.result_sha)return null;
  const x=JSON.parse(d.result);
  const a=x?.asset??x;
  if(!a||!eq(['projectId','versionId','buildSha256','ownerEpoch','filename','sha256'],a,input))return null;
  return {base64:a.base64,source:{kind:'GATEWAY',jobId:d.id,provider:d.provider,resultSha256:d.result_sha,requestedBy:d.requester}};
}
function event(ctx,a,type,change={}){
  ctx.db.prepare('INSERT INTO gf_art_events(tenant_id,project_id,version_id,build_sha,type,actor_id,at_ms,body) VALUES(?,?,?,?,?,?,?,?)')
    .run(a.tenantId,a.projectId,a.versionId,a.buildSha256,type,ctx.actor.userId,ctx.now,JSON.stringify(change));
}
function manifestItems(ctx,b,ids){
  if(!Array.isArray(ids)||ids.length<1||ids.length>assetLimit||!ids.every(id)||new Set(ids).size!==ids.length)return null;
  const chosen=ids.map(assetId=>getAsset(ctx.db,assetId));
  if(chosen.some(x=>!x||!eq(bindingKeys,b,x)))return null;
  const anchor=chosen.filter(a=>a.purpose==='ART_ANCHOR');
  if(anchor.length!==1)return null;
  if(chosen.some(a=>a.purpose==='ART_VARIANT'&&(a.anchorId!==anchor[0].id||!anchor[0].rights.derivatives)))return null;
  if(new Set(chosen.map(a=>a.filename.toLowerCase())).size!==ids.length)return null;
  const items=[];
  for(const a of chosen){
    const v=display(ctx.db,a);
    if(v.state!=='APPROVED'||!currentRights(ctx,a))return null;
    const bytes=ctx.db.prepare('SELECT content FROM gf_art_assets WHERE id=?').get(a.id)?.content;
    if(!bytes||hash(bytes)!==a.sha256)return null;
    items.push({assetId:a.id,anchorId:a.anchorId,purpose:a.purpose,filename:a.filename,sha256:a.sha256,
      width:a.width,height:a.height,byteLength:a.byteLength,source:a.source,rightsRef:a.rightsRef,rights:a.rights,
      reviews:v.reviews});
  }
  return items.sort((a,b)=>a.assetId<b.assetId?-1:1);
}

/** Authority verifier for an existing immutable manifest, not a supplier-success claim. */
export function resolveArtManifest(ctx,query){
  try{
    if(!query||!id(query.projectId)||!id(query.versionId)||!sha(query.buildSha256))return null;
    const p=projectFor(ctx,query.projectId);
    if(!approvedProject(p)||p.versionId!==query.versionId||p.buildSha256!==query.buildSha256)return null;
    const b=binding(p);
    const row=getManifest(ctx.db,b);
    if(!row||!eq(bindingKeys,row,b)||row.manifestSha256!==hash(canonicalText(row.document)))return null;
    const current=manifestItems(ctx,b,row.document.items.map(x=>x.assetId));
    if(!current||canonicalText(current)!==canonicalText(row.document.items))return null;
    return row;
  }catch{return null;}
}

export function handle(ctx,action,body={}){
  const {actor,db,now,fail}=ctx;
  const need=(condition,code,message,status=409)=>{if(!condition)fail(code,message,status);};
  need(actor&&readers.has(actor.role)&&id(actor.userId)&&id(actor.tenantId),'FORBIDDEN','需要获授权的工作室身份。',403);
  need(body&&typeof body==='object'&&!Array.isArray(body)&&int(now),'BAD_INPUT','美术账本请求不正确。',422);
  need(id(body.projectId)&&id(body.versionId)&&sha(body.buildSha256),'BAD_INPUT','需要当前项目、版本和精确构建摘要。',422);
  const p=projectFor(ctx,body.projectId);
  need(p&&p.tenantId===actor.tenantId,'NOT_FOUND','找不到所属工作室项目。',404);
  need(approvedProject(p),'ART_BUILD_NOT_APPROVED','项目尚无正式批准且通过终评的当前构建。');
  const b=binding(p);
  need(b.versionId===body.versionId&&b.buildSha256===body.buildSha256,'ART_BUILD_BINDING_MISMATCH','美术账本必须绑定到同一个已批准版本和构建。');
  const sealed=getManifest(db,b);
  switch(action){
    case 'art.list':{
      const assets=db.prepare(`SELECT body FROM gf_art_assets WHERE tenant_id=? AND project_id=? AND owner_epoch=?
          AND version_id=? AND build_sha=? ORDER BY rowid DESC LIMIT 100`).all(...rowsArgs(b)).map(parse)
        .filter(a=>eq(bindingKeys,a,b)).map(a=>display(db,a));
      return {assets,manifest:sealed?{...sealed,eligible:!!resolveArtManifest(ctx,b)}:null};
    }
    case 'art.register':{
      need(starter.has(actor.role),'FORBIDDEN','需工作室负责人或制作者登记。',403);
      need(!sealed,'ART_MANIFEST_FROZEN','同版本美术清单已锁定；改动需审批新的版本。');
      need(purpose.has(body.purpose)&&id(body.rightsRef)&&filename(body.filename)&&sha(body.sha256),'BAD_INPUT','需准确用途、许可来源编号、PNG 文件名及摘要。',422);
      need((body.base64===undefined)!==(body.gatewayJobId===undefined),'BAD_INPUT','从 PNG 数据或已完成生成作业选择一个来源。',422);
      const anchorId=body.anchorId??null;
      if(body.purpose==='ART_VARIANT'){
        need(id(anchorId),'BAD_INPUT','变体必须指定已复核的锚图。',422);
        const anchor=getAsset(db,anchorId);
        need(anchor&&eq(bindingKeys,b,anchor)&&anchor.purpose==='ART_ANCHOR'&&display(db,anchor).state==='APPROVED'&&
          anchor.rights.derivatives&&currentRights(ctx,anchor),'ART_ANCHOR_NOT_APPROVED','锚图需属于本版本、完成独立复核并获得依样制作许可。');
      }else need(anchorId===null,'BAD_INPUT','锚图本身不依附另一锚图。',422);
      const input={...b,purpose:body.purpose,filename:body.filename,sha256:body.sha256,rightsRef:body.rightsRef,anchorId};
      let payload=body.base64,source={kind:'UPLOAD'};
      if(body.gatewayJobId!==undefined){
        need(id(body.gatewayJobId),'BAD_INPUT','生成作业编号无效。',422);
        let r=null;try{r=sourceJob(ctx,{...input,gatewayJobId:body.gatewayJobId});}catch{}
        need(r,'ART_GATEWAY_RESULT_UNVERIFIED','没有匹配本工作室、项目、版本及用途的已核验生成结果。',403);
        payload=r.base64;source=r.source;
      }
      const binary=bytesOf(payload);
      need(binary&&hash(binary)===body.sha256,'ART_HASH_MISMATCH','PNG 字节与登记摘要不一致。',422);
      let dimensions=null;try{dimensions=inspectPng(binary);}catch{}
      need(dimensions,'ART_INVALID_PNG','仅接受有效、无嵌入元数据且不超过 2048×2048 的 PNG。',422);
      const rights=matchRights(ctx,input);
      need(rights,'ART_RIGHTS_UNVERIFIED','没有与构建、图片摘要及用途相符的有效商用授权。',403);
      const old=parse(db.prepare(`SELECT body FROM gf_art_assets WHERE tenant_id=? AND project_id=? AND owner_epoch=? AND
        version_id=? AND build_sha=? AND sha=?`).get(...rowsArgs(b),body.sha256));
      if(old){
        need(eq(proofKeys,input,old)&&canonicalText(rights)===canonicalText(old.rights)&&canonicalText(source)===canonicalText(old.source),
          'ART_ASSET_CONFLICT','同一字节摘要已登记不同来源或许可；不可覆盖。');
        return {asset:display(db,old)};
      }
      const count=db.prepare('SELECT count(*) AS n FROM gf_art_assets WHERE tenant_id=? AND project_id=? AND owner_epoch=? AND version_id=? AND build_sha=?').get(...rowsArgs(b)).n;
      need(count<assetLimit,'ART_ASSET_LIMIT','单版本候选素材数已达限制。');
      const asset={id:randomUUID(),...input,...dimensions,rights,source,registeredBy:actor.userId,registeredAt:now};
      db.prepare('INSERT INTO gf_art_assets VALUES(?,?,?,?,?,?,?,?,?)')
        .run(asset.id,b.tenantId,b.projectId,b.ownerEpoch,b.versionId,b.buildSha256,asset.sha256,JSON.stringify(asset),binary);
      event(ctx,asset,'ART_REGISTERED',{id:asset.id,sha256:asset.sha256,source:asset.source.kind});
      return {asset:display(db,asset)};
    }
    case 'art.review':{
      need(['owner','reviewer'].includes(actor.role),'FORBIDDEN','需独立负责人或复核人。',403);
      need(!sealed,'ART_MANIFEST_FROZEN','清单已经锁定。');
      need(id(body.assetId)&&['APPROVE','REJECT'].includes(body.decision)&&text(body.reason,800),'BAD_INPUT','需要素材、结论与说明。',422);
      const a=getAsset(db,body.assetId);
      need(a&&eq(bindingKeys,b,a),'NOT_FOUND','其他版本或工作室的素材不可访问。',404);
      const v=display(db,a);
      need(int(body.revision)&&body.revision===v.revision,'STALE_REVISION','素材已有新的复核记录。');
      need(v.state==='PENDING','ART_NOT_REVIEWABLE','素材已给出终态。');
      need(![a.registeredBy,a.rights.issuerId,a.rights.holderId,a.source.requestedBy,p.coderId].includes(actor.userId)&&
        !v.reviews.some(x=>x.role===actor.role||x.userId===actor.userId),'ART_REVIEW_NOT_INDEPENDENT','登记者、建设者、许可方或上一审批人不能兼任。',403);
      if(body.decision==='APPROVE')need(currentRights(ctx,a),'ART_RIGHTS_UNVERIFIED','当前授权不再可核验。',403);
      const review={userId:actor.userId,role:actor.role,decision:body.decision,reason:body.reason.trim(),at:now};
      db.prepare('INSERT INTO gf_art_reviews VALUES(?,?,?,?)').run(a.id,review.role,review.userId,JSON.stringify(review));
      event(ctx,a,'ART_REVIEW_RECORDED',{id:a.id,decision:review.decision,role:review.role});
      return {asset:display(db,a)};
    }
    case 'art.manifest':{
      need(actor.role==='owner','FORBIDDEN','仅负责人的授权可锁定素材清单。',403);
      need(Array.isArray(body.assetIds)&&body.assetIds.length<=assetLimit,'BAD_INPUT','需要选择要封存的素材编号。',422);
      const items=manifestItems(ctx,b,body.assetIds);
      need(items,'ART_MANIFEST_EVIDENCE_REQUIRED','需选择同版本可核验的成对审批素材、唯一锚图及其变体。');
      need(!items.some(x=>getAsset(db,x.assetId)?.registeredBy===actor.userId),
        'ART_REVIEW_NOT_INDEPENDENT','素材登记者不能独自封存其自有素材；需由独立负责人申请。',403);
      if(sealed){
        need(canonicalText(sealed.document.items)===canonicalText(items)&&resolveArtManifest(ctx,b),
          'ART_MANIFEST_FROZEN','不可覆盖同构建已封存的素材清单。');
        return {manifest:sealed};
      }
      const document={format:'GAME_FACTORY_ART_MANIFEST_V1',...b,items,sealedBy:actor.userId,sealedAt:now};
      const manifest={id:randomUUID(),...b,manifestSha256:hash(canonicalText(document)),document};
      db.prepare('INSERT INTO gf_art_manifests VALUES(?,?,?,?,?,?,?,?)')
        .run(manifest.id,b.tenantId,b.projectId,b.ownerEpoch,b.versionId,b.buildSha256,manifest.manifestSha256,JSON.stringify(manifest));
      event(ctx,manifest,'ART_MANIFEST_SEALED',{id:manifest.id,manifestSha256:manifest.manifestSha256});
      return {manifest};
    }
    default:fail('NOT_FOUND','未知美术账本动作。',404);
  }
}

/** Private retained PNG byte resolver for a trusted, same-tenant compiler only. */
export function resolveArtFiles(ctx,query) {
  try {
    const manifest=resolveArtManifest(ctx,query);
    if(!manifest||manifest.tenantId!==ctx.actor?.tenantId||!readers.has(ctx.actor.role))return null;
    const items=manifest.document.items.map(item=>{
      const stored=ctx.db.prepare('SELECT content FROM gf_art_assets WHERE id=?').get(item.assetId)?.content;
      const bytes=stored?Buffer.from(stored):null;
      return bytes&&hash(bytes)===item.sha256?{item,bytes}:null;
    });
    return items.every(Boolean)?{manifest,items}:null;
  }catch{return null;}
}
