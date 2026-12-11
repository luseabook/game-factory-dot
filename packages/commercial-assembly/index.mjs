import {randomUUID} from 'node:crypto';
import {resolveArtFiles,resolveArtManifest} from '../commercial-art/index.mjs';
import * as engine from '../blueprint-engine/index.mjs';
import {PROMOTION_FORMAT,PROMOTED_PACKAGE_FORMAT,decodePromotedAssemblyArtifact,sealPromotion,unpackSignedAssembly,verifyPromotion} from './promotion.mjs';
import {ZIP_NAME,canon,digest,hex,key,checkedCampaign,unwrapBlueprint,compose,signManifest,verifyAssemblyArtifact,packageZip} from './compose.mjs';

export {verifyAssemblyArtifact, ZIP_NAME} from './compose.mjs';
export {decodePromotedAssemblyArtifact,PROMOTED_PACKAGE_FORMAT} from './promotion.mjs';
const readers=new Set(['owner','operator','reviewer','auditor']);
const builders=new Set(['owner','operator']);
const parse=row=>row?JSON.parse(row.body):null;
const bindingKeys=['tenantId','ownerEpoch','projectId','versionId','baseBuildSha256','rulesetId','qualityId','approvalId'];
const same=(a,b)=>bindingKeys.every(k=>a[k]===b[k]);
const fields=p=>({tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,
  baseBuildSha256:p.buildSha256,rulesetId:p.rulesetId,qualityId:p.qualityId,approvalId:p.approvalId});
const args=b=>[b.tenantId,b.projectId,b.ownerEpoch,b.versionId,b.baseBuildSha256];
const stageReady=p=>p&&[p.id,p.tenantId,p.versionId,p.rulesetId,p.qualityId,p.approvalId].every(key)&&
  Number.isSafeInteger(p.ownerEpoch)&&p.ownerEpoch>=1&&hex(p.buildSha256)&&p.qualityStatus==='PASS'&&
  Number.isSafeInteger(p.qualityTotal)&&p.qualityTotal<=100&&(
    p.state==='APPROVED_SELF'&&p.decision==='SELF_USE'&&p.qualityTotal>=82||
    p.state==='APPROVED_LISTING'&&p.decision==='LISTING'&&p.qualityTotal>=85
  );

export function install(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS gf_art_assemblies (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      version_id TEXT NOT NULL, base_sha TEXT NOT NULL, build_sha TEXT NOT NULL, package_sha TEXT NOT NULL,
      body TEXT NOT NULL, package_bytes BLOB NOT NULL,
      UNIQUE(tenant_id,project_id,owner_epoch,version_id,base_sha)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_art_assembly_promotions (
      artifact_id TEXT PRIMARY KEY, assembly_id TEXT NOT NULL UNIQUE REFERENCES gf_art_assemblies(id),
      tenant_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL, project_id TEXT NOT NULL, target_version_id TEXT NOT NULL UNIQUE,
      reverse_source_version_id TEXT NOT NULL, build_sha TEXT NOT NULL, body TEXT NOT NULL,
      CHECK(target_version_id<>reverse_source_version_id)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS gf_art_assembly_promotions_no_update BEFORE UPDATE ON gf_art_assembly_promotions
      BEGIN SELECT RAISE(ABORT,'assembly promotion is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_assembly_promotions_no_delete BEFORE DELETE ON gf_art_assembly_promotions
      BEGIN SELECT RAISE(ABORT,'assembly promotion is immutable'); END;
    CREATE TABLE IF NOT EXISTS gf_art_assembly_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, assembly_id TEXT NOT NULL REFERENCES gf_art_assemblies(id),
      type TEXT NOT NULL, actor_id TEXT NOT NULL, tenant_id TEXT NOT NULL, at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS gf_art_assemblies_no_update BEFORE UPDATE ON gf_art_assemblies
      BEGIN SELECT RAISE(ABORT,'assembled build is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_assemblies_no_delete BEFORE DELETE ON gf_art_assemblies
      BEGIN SELECT RAISE(ABORT,'assembled build is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_assembly_events_no_update BEFORE UPDATE ON gf_art_assembly_events
      BEGIN SELECT RAISE(ABORT,'assembly events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS gf_art_assembly_events_no_delete BEFORE DELETE ON gf_art_assembly_events
      BEGIN SELECT RAISE(ABORT,'assembly events are append-only'); END;
  `);
}
function find(db,b){
  return db.prepare(`SELECT * FROM gf_art_assemblies WHERE tenant_id=? AND project_id=? AND owner_epoch=? AND
        version_id=? AND base_sha=?`).get(...args(b));
}
function project(ctx,id){
  if(typeof ctx.resolveProject!=='function'||!key(id)||!ctx.actor||!readers.has(ctx.actor.role))return null;
  const p=ctx.resolveProject(id);
  return p?.id===id&&p.tenantId===ctx.actor.tenantId?p:null;
}
function event(ctx,id,type){
  ctx.db.prepare('INSERT INTO gf_art_assembly_events(assembly_id,type,actor_id,tenant_id,at_ms) VALUES(?,?,?,?,?)')
    .run(id,type,ctx.actor.userId,ctx.actor.tenantId,ctx.now);
}
function normalizedSource(source,descriptor){
  if(descriptor===undefined){
    if(source?.campaign!==undefined)throw Error('Campaign source used for a non-campaign build');
    const blueprint=engine.validateBlueprint(source?.blueprint);
    return {blueprint,sourceDigest:digest(canon(blueprint))};
  }
  const manifest=checkedCampaign(descriptor);
  const campaign=engine.validateCampaign(source?.campaign??source?.blueprint);
  const sourceDigest=digest(canon(campaign));
  const facts=campaign.levels.map(({id,blueprint})=>({id,blueprintSha256:digest(canon(blueprint))}));
  if(sourceDigest!==manifest.sha256||canon(facts)!==canon(manifest.levels))throw Error('Campaign source and three-level signed manifest differ');
  const blueprint=campaign.levels[0].blueprint;
  if(source?.campaign!==undefined&&source?.blueprint!==undefined&&canon(blueprint)!==canon(engine.validateBlueprint(source.blueprint)))
    throw Error('Launch blueprint is not the first campaign level');
  return {blueprint,campaign,sourceDigest};
}
function inputs(ctx,b,blueprintArtifactId,artManifestSha256){
  if(!key(blueprintArtifactId)||typeof ctx.resolveAssemblyBlueprint!=='function'||!ctx.blueprintVerificationKey)
    throw Object.assign(Error(),{code:'ASSEMBLY_BLUEPRINT_UNVERIFIED'});
  const q={projectId:b.projectId,versionId:b.versionId,buildSha256:b.baseBuildSha256};
  const source=ctx.resolveAssemblyBlueprint({...q,artifactId:blueprintArtifactId,tenantId:b.tenantId,ownerEpoch:b.ownerEpoch},ctx.actor,ctx.db);
  const base=unwrapBlueprint(source,ctx.blueprintVerificationKey,b.baseBuildSha256);
  const art=resolveArtFiles(ctx,q);
  if(!art||art.manifest.manifestSha256!==artManifestSha256)
    throw Object.assign(Error(),{code:'ASSEMBLY_ART_UNVERIFIED'});
  return {base,art};
}
function recipe(x){
  if(!Array.isArray(x)||x.length===0||x.length>6||x.some(v=>!v||typeof v.slot!=='string'))
    throw Object.assign(Error(),{code:'ASSEMBLY_ART_COVERAGE'});
  return [...x].sort((a,b)=>a.slot<b.slot?-1:a.slot>b.slot?1:0);
}
const messages={
  ASSEMBLY_BLUEPRINT_UNVERIFIED:'没有同一已批准版本的已签名蓝图包。',
  ASSEMBLY_ART_UNVERIFIED:'当前素材清单、字节或许可证不再可核验。',
  ASSEMBLY_ART_COVERAGE:'每个已封存素材须落到唯一槽位；不可漏用、重复或加塞。',
  ASSEMBLY_OWNED_ANCHOR_REQUIRED:'封面必须为该版本的锚图，其他槽位必须用其受许可变体。',
  ASSEMBLY_UNEXPECTED_SLICE:'只有面板槽位可声明九宫格。',
  ASSEMBLY_SLICE_RIGHTS_REQUIRED:'面板必须有九宫格边距与改编权限。',
  ASSEMBLY_SLICE_OUT_OF_BOUNDS:'九宫格边距必须在原图范围内，中心不得为空。',
  ASSEMBLY_RUNTIME_TEMPLATE_CHANGED:'蓝图运行模板不符合固定组装规则。',
  ASSEMBLY_SIGNING_REQUIRED:'没有可用的 Ed25519 组装签名配置。',
  ASSEMBLY_ASSET_SIZE:'组装文件超过受控包体边界。',
  ASSEMBLY_INVALID_BYTES:'组装包内有无效或超限字节。',
};
function verifiedRow(ctx,r,b,request){
  if(!r||!ctx.assemblyVerificationKey)return null;
  const v=parse(r);
  if(!v||!same(v,b)||v.buildSha256!==r.build_sha||r.package_sha!==v.packageSha256||
    (request.assemblyId!==undefined&&request.assemblyId!==v.id)||
    (request.buildSha256!==undefined&&request.buildSha256!==v.buildSha256))return null;
  const {base,art}=inputs(ctx,b,v.blueprintArtifactId,v.artManifestSha256);
  const result=compose(base,art,recipe(v.placements),digest(canon(b)));
  if(canon(result.manifest)!==canon(v.manifest)||result.manifest.buildSha256!==v.buildSha256||
      !verifyAssemblyArtifact({...result,signature:v.signature},{verificationKey:ctx.assemblyVerificationKey}))return null;
  const zip=packageZip({...result,signature:v.signature});
  if(digest(zip)!==v.packageSha256||zip.length!==v.packageBytes||!Buffer.from(r.package_bytes).equals(zip))return null;
  return {assembly:v,files:result.files,zip};
}

/** Same-tenant internal verifier; query buildSha256, if supplied, denotes the derived build. */
export function resolveAssembly(ctx,query){
  try{
    if(!query||!key(query.projectId)||!key(query.versionId)||
        (query.baseBuildSha256!==undefined&&!hex(query.baseBuildSha256))||
        (query.buildSha256!==undefined&&!hex(query.buildSha256))||
        (query.assemblyId!==undefined&&!key(query.assemblyId)))return null;
    const p=project(ctx,query.projectId);
    if(!stageReady(p)||p.versionId!==query.versionId||
        (query.baseBuildSha256!==undefined&&p.buildSha256!==query.baseBuildSha256))return null;
    const b=fields(p);
    return verifiedRow(ctx,find(ctx.db,b),b,query);
  }catch{return null;}
}


/** Pin verified bytes while the parent is still current. The caller must move
 * the production pointer in this same transaction or roll the pin back. */
export function pinAssemblyPromotion(ctx,input){
  const {actor,db,now,fail}=ctx;
  const stop=(code,message,status=409)=>fail(code,message,status);
  if(actor.role!=='owner'||actor.tenantId!==input?.tenantId)stop('ASSEMBLY_PROMOTION_FORBIDDEN','只有项目负责人可发起美术组装晋级。',403);
  if(!input||![input.projectId,input.baseVersionId,input.targetVersionId,input.assemblyId,input.rulesetId].every(key)||
      ![input.baseBuildSha256,input.buildSha256,input.sourceDigest].every(hex)||
      input.baseVersionId===input.targetVersionId||input.baseBuildSha256===input.buildSha256)
    stop('ASSEMBLY_PROMOTION_BAD_INPUT','组装晋级必须产生新的版本和不同的包体。',422);
  const p=project(ctx,input.projectId);
  if(!stageReady(p)||p.promotedAssembly||p.versionId!==input.baseVersionId||p.buildSha256!==input.baseBuildSha256||
      p.ownerEpoch!==input.ownerEpoch||p.rulesetId!==input.rulesetId)
    stop('ASSEMBLY_PROMOTION_BASE_MISMATCH','组装的原生产版本已变化，或试图用已组装件再组装。');
  const live=resolveAssembly(ctx,{projectId:p.id,versionId:p.versionId,baseBuildSha256:p.buildSha256,
      buildSha256:input.buildSha256,assemblyId:input.assemblyId});
  if(!live)stop('ASSEMBLY_PROMOTION_UNVERIFIED','组装素材权利、原始制品或签名不可核验。');
  if(db.prepare('SELECT 1 FROM gf_art_assembly_promotions WHERE assembly_id=? OR target_version_id=?').get(live.assembly.id,input.targetVersionId))
    stop('ASSEMBLY_ALREADY_PROMOTED','此组装件已占用唯一晋级绑定。');
  let source,normalized;
  const a=live.assembly,art=resolveArtManifest(ctx,{projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256});
  if(!art||art.manifestSha256!==a.artManifestSha256)stop('ASSEMBLY_PROMOTION_UNVERIFIED','当前许可清单已失效。');
  try {
    source=ctx.resolveAssemblyBlueprintSource?.({
      artifactId:a.blueprintArtifactId,projectId:p.id,tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,
      versionId:p.versionId,buildSha256:p.buildSha256,rulesetId:p.rulesetId,
    });
    normalized=normalizedSource(source,a.manifest.campaign);
  }catch{}
  const evidence=source?.artifact;
  if(!normalized||!evidence?.artifactBound||evidence.artifactId!==a.blueprintArtifactId||
      evidence.tenantId!==p.tenantId||evidence.projectId!==p.id||evidence.ownerEpoch!==p.ownerEpoch||
      evidence.versionId!==p.versionId||evidence.rulesetId!==p.rulesetId||evidence.buildSha256!==p.buildSha256||
      evidence.sourceDigest!==input.sourceDigest||normalized.sourceDigest!==input.sourceDigest||
      a.manifest.campaign!==undefined&&canon(evidence.campaign??null)!==canon(a.manifest.campaign))
    stop('ASSEMBLY_PROMOTION_BLUEPRINT_UNVERIFIED','组装源蓝图及规则未绑定到已核验的原始制品。');
  const original=Object.fromEntries(['id','tenantId','ownerEpoch','versionId','buildSha256','rulesetId','qualityId','approvalId',
    'qualityStatus','qualityTotal','decision','state'].map(k=>[k,p[k]]));
  const record={
    format:PROMOTION_FORMAT,scope:'FRESH_TARGET_VERSION_REVIEW_REQUIRED',approvalInherited:false,
    tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:input.targetVersionId,
    artifactId:randomUUID(),buildSha256:a.buildSha256,rulesetId:p.rulesetId,sourceDigest:input.sourceDigest,
    baseVersionId:p.versionId,baseBuildSha256:p.buildSha256,assemblyId:a.id,artManifestSha256:a.artManifestSha256,
    assemblyManifestSha256:digest(canon(a.manifest)),packageSha256:a.packageSha256,
    authority:original.approvalId,original,
    provenance:{assembledBy:a.createdBy,promotedBy:actor.userId,promotedAt:now,blueprintArtifactId:a.blueprintArtifactId},
  };
  let warrant;
  try{warrant=sealPromotion(record,ctx.assemblySigningKey);}catch{stop('ASSEMBLY_PROMOTION_SIGNING_REQUIRED','需要可信美术组装晋级签名。');}
  if(!verifyPromotion(warrant,{verificationKey:ctx.assemblyVerificationKey,binding:record,sourceDigest:input.sourceDigest}))
    stop('ASSEMBLY_PROMOTION_SIGNING_REQUIRED','晋级签名不可核验。');
  db.prepare('INSERT INTO gf_art_assembly_promotions VALUES(?,?,?,?,?,?,?,?,?)').run(record.artifactId,record.assemblyId,record.tenantId,
    record.ownerEpoch,record.projectId,record.versionId,record.baseVersionId,record.buildSha256,JSON.stringify({warrant,...normalized}));
  event(ctx,a.id,'ASSEMBLY_PROMOTION_PINNED');
  return {...record,promotionSha256:digest(canon(warrant)),...(a.manifest.campaign?{campaign:a.manifest.campaign}:{})};
}

/** Current child only. Source build history is never exposed as current or
 * authorized again; its sealed authority fields are used only to revalidate
 * the original PNG rights under the same tenant and ownership epoch. */
export function resolvePromotedAssembly(ctx,query){
  try {
    if(!query||!readers.has(ctx.actor?.role)&&ctx.actor?.role!=='worker'||!key(query.projectId)||!key(query.versionId))return null;
    const p=ctx.resolveProject?.(query.projectId);
    if(!p||p.id!==query.projectId||p.tenantId!==ctx.actor.tenantId||p.versionId!==query.versionId||!p.promotedAssembly||
        !key(p.artifactId)||!hex(p.buildSha256)||
        (query.artifactId!==undefined&&query.artifactId!==p.artifactId)||
        (query.buildSha256!==undefined&&query.buildSha256!==p.buildSha256)||
        (query.rulesetId!==undefined&&query.rulesetId!==p.rulesetId))return null;
    const row=ctx.db.prepare('SELECT * FROM gf_art_assembly_promotions WHERE artifact_id=? AND target_version_id=? AND tenant_id=? AND project_id=? AND owner_epoch=?')
      .get(p.artifactId,p.versionId,p.tenantId,p.id,p.ownerEpoch);
    if(!row)return null;
    const stored=JSON.parse(row.body),{warrant}=stored,w=warrant.manifest;
    const archived=ctx.db.prepare('SELECT * FROM gf_art_assemblies WHERE id=? AND tenant_id=? AND project_id=? AND owner_epoch=? AND version_id=? AND base_sha=?')
      .get(row.assembly_id,p.tenantId,p.id,p.ownerEpoch,row.reverse_source_version_id,w.baseBuildSha256);
    const a=parse(archived);
    if(!a)return null;
    const normalized=normalizedSource(stored,a.manifest.campaign),{sourceDigest}=normalized;
    const binding={tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,
      artifactId:p.artifactId,buildSha256:p.buildSha256,rulesetId:p.rulesetId};
    if(!verifyPromotion(warrant,{verificationKey:ctx.assemblyVerificationKey,binding,sourceDigest})||
      p.promotedAssembly.promotionSha256!==digest(canon(warrant))||row.build_sha!==w.buildSha256||row.assembly_id!==w.assemblyId||
      row.reverse_source_version_id!==w.baseVersionId||!stageReady(w.original)||w.original.id!==p.id||
      w.original.tenantId!==p.tenantId||w.original.ownerEpoch!==p.ownerEpoch||w.original.versionId!==w.baseVersionId||
      w.original.buildSha256!==w.baseBuildSha256||w.original.approvalId!==w.authority)return null;
    if(!a||a.artManifestSha256!==w.artManifestSha256||a.buildSha256!==w.buildSha256||
      digest(canon(a.manifest))!==w.assemblyManifestSha256||archived.package_sha!==w.packageSha256||
      canon(a.manifest.campaign??null)!==canon(p.campaign??null))return null;
    const art=resolveArtManifest({...ctx,resolveProject:id=>id===w.original.id?w.original:null},
      {projectId:p.id,versionId:w.baseVersionId,buildSha256:w.baseBuildSha256});
    if(!art||art.manifestSha256!==w.artManifestSha256)return null;
    const zip=Buffer.from(archived.package_bytes);
    if(digest(zip)!==w.packageSha256)return null;
    const files=unpackSignedAssembly(zip,a.manifest,a.signature);
    if(!files||!verifyAssemblyArtifact({...a,files},{verificationKey:ctx.assemblyVerificationKey}))return null;
    return {assembly:a,promotion:w, promotionSha256:digest(canon(warrant)),warrant,...normalized,files,zip};
  }catch{return null;}
}

export function getPromotedAssemblyPackage(ctx,input){
  const r=resolvePromotedAssembly(ctx,input);
  if(!r)return null;
  const bytes=Buffer.from(canon({format:PROMOTED_PACKAGE_FORMAT,manifest:r.assembly.manifest,signature:r.assembly.signature,
    promotion:r.warrant,files:Object.fromEntries(Object.entries(r.files).map(([k,v])=>[k,v.toString('base64')]))}));
  return {filename:'promoted-art-h5.json',sha256:digest(bytes),base64:bytes.toString('base64')};
}

export function verifyPromotedDeliverable(ctx,{project,kind,filename,sha256,bytes}={}){
  if(!stageReady(project)||!project.promotedAssembly||kind!=='PLAYABLE_PACKAGE'||filename!==ZIP_NAME||
      !Buffer.isBuffer(bytes)||!hex(sha256))return false;
  const r=resolvePromotedAssembly(ctx,{projectId:project.id,versionId:project.versionId,artifactId:project.artifactId,
    buildSha256:project.buildSha256,rulesetId:project.rulesetId});
  return !!r&&r.promotion.packageSha256===sha256&&digest(bytes)===sha256&&r.zip.equals(bytes);
}

export function handle(ctx,action,body={}){
  const {db,actor,now,fail}=ctx;
  const need=(condition,code,message,status=409)=>{if(!condition)fail(code,message,status);};
  need(actor&&readers.has(actor.role)&&key(actor.userId)&&key(actor.tenantId),'FORBIDDEN','需要获授权的工作室身份。',403);
  need(body&&typeof body==='object'&&!Array.isArray(body)&&key(body.projectId)&&key(body.versionId)&&hex(body.buildSha256)&&
    Number.isSafeInteger(now)&&now>=0,'BAD_INPUT','请指定当前项目、版本和已批准的原构建摘要。',422);
  const p=project(ctx,body.projectId);
  need(p,'NOT_FOUND','找不到所属工作室的项目。',404);
  if(action==='assembly.get_promoted'){
    const r=resolvePromotedAssembly(ctx,{projectId:body.projectId,versionId:body.versionId,buildSha256:body.buildSha256});
    need(r,'ASSEMBLY_PROMOTION_UNAVAILABLE','新版本组装件不存在、素材权利不可核实或签名失效。',404);
    const output={promotion:r.promotion,promotionSha256:r.promotionSha256,manifest:r.assembly.manifest};
    if(body.download!==true)return output;
    const record={...r.assembly,versionId:p.versionId,buildSha256:p.buildSha256,promotionSha256:r.promotionSha256};
    need(stageReady(p)&&actor.role==='owner'&&typeof ctx.authorizeAssemblyDownload==='function'&&
      ctx.authorizeAssemblyDownload(record,actor,db)===true,'ASSEMBLY_DOWNLOAD_FORBIDDEN','只有新版本独立批准后才可申请该 ZIP 导出。',403);
    event(ctx,r.assembly.id,'PROMOTED_PLAYABLE_PACKAGE_EXPORTED');
    return {...output,package:{filename:ZIP_NAME,sha256:r.promotion.packageSha256,base64:r.zip.toString('base64')}};
  }

  need(stageReady(p)&&p.versionId===body.versionId&&p.buildSha256===body.buildSha256,
    'ASSEMBLY_BUILD_BINDING_MISMATCH','组装请求必须对应目前已批准的版本和原构建。');
  const b=fields(p);
  const raw=find(db,b);
  const existing=parse(raw);
  const query={projectId:b.projectId,versionId:b.versionId,baseBuildSha256:b.baseBuildSha256};
  if(action==='assembly.list'){
    return {assemblies:existing&&same(existing,b)?[{...existing,eligible:!!resolveAssembly(ctx,query)}]:[]};
  }
  if(action==='assembly.get'){
    need(body.assemblyId===undefined||key(body.assemblyId),'BAD_INPUT','组装编号无效。',422);
    const live=resolveAssembly(ctx,{...query,...(body.assemblyId?{assemblyId:body.assemblyId}:{})});
    need(live,'ASSEMBLY_PACKAGE_UNAVAILABLE','组装件不存在、素材权利不可核实或签名失效。',404);
    if(body.download!==true)return {assembly:live.assembly};
    need(actor.role==='owner'&&typeof ctx.authorizeAssemblyDownload==='function'&&
      ctx.authorizeAssemblyDownload(live.assembly,actor,db)===true,'ASSEMBLY_DOWNLOAD_FORBIDDEN','未授权内部发行包导出。',403);
    event(ctx,live.assembly.id,'PLAYABLE_PACKAGE_EXPORTED');
    return {assembly:live.assembly,package:{filename:ZIP_NAME,sha256:live.assembly.packageSha256,base64:live.zip.toString('base64')}};
  }
  need(action==='assembly.build','NOT_FOUND','未知组装动作。',404);
  need(builders.has(actor.role),'FORBIDDEN','需工作室负责人或制作者发起。',403);
  need(key(body.blueprintArtifactId)&&hex(body.artManifestSha256),'BAD_INPUT','缺签名蓝图编号或确切美术清单摘要。',422);
  const report=(e)=>{
    const code=Object.hasOwn(messages,e.code??e.message)?e.code??e.message:'ASSEMBLY_COMPILE_FAILED';
    fail(code,messages[code]??'组装失败，未写入可玩包。',409);
  };
  let bundle,placements,zip;
  try{
    placements=recipe(body.placements);
    if(existing){
      if(!same(existing,b)||existing.blueprintArtifactId!==body.blueprintArtifactId||
        existing.artManifestSha256!==body.artManifestSha256||canon(existing.placements)!==canon(placements))
        throw Object.assign(Error(),{code:'ASSEMBLY_FROZEN'});
      const checked=resolveAssembly(ctx,query);
      if(!checked)throw Object.assign(Error(),{code:'ASSEMBLY_ART_UNVERIFIED'});
      return {assembly:checked.assembly};
    }
    const {base,art}=inputs(ctx,b,body.blueprintArtifactId,body.artManifestSha256);
    const result=compose(base,art,placements,digest(canon(b)));
    const signature=signManifest(result.manifest,ctx.assemblySigningKey);
    bundle={...result,signature};
    if(!verifyAssemblyArtifact(bundle,{verificationKey:ctx.assemblyVerificationKey}))
      throw Object.assign(Error(),{code:'ASSEMBLY_SIGNING_REQUIRED'});
    zip=packageZip(bundle);
  }catch(error){
    if(error.code==='ASSEMBLY_FROZEN')fail(error.code,'该版本的组装结果已冻结；重新组装需新版本。',409);
    report(error);
  }
  const assembly={id:randomUUID(),...b,blueprintArtifactId:body.blueprintArtifactId,artManifestSha256:body.artManifestSha256,
    placements,manifest:bundle.manifest,signature:bundle.signature,buildSha256:bundle.manifest.buildSha256,
    packageSha256:digest(zip),packageBytes:zip.length,filename:ZIP_NAME,createdAt:now,createdBy:actor.userId,
    approvalInherited:false,releaseReady:false};
  db.prepare('INSERT INTO gf_art_assemblies VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(assembly.id,...args(b),assembly.buildSha256,assembly.packageSha256,JSON.stringify(assembly),zip);
  event(ctx,assembly.id,'ASSEMBLY_SIGNED');
  return {assembly};
}
