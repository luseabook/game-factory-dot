import {randomUUID} from 'node:crypto';
import {resolveArtFiles} from '../commercial-art/index.mjs';
import {ZIP_NAME,canon,digest,hex,key,unwrapBlueprint,compose,signManifest,verifyAssemblyArtifact,packageZip} from './compose.mjs';

export {verifyAssemblyArtifact, ZIP_NAME} from './compose.mjs';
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

export function handle(ctx,action,body={}){
  const {db,actor,now,fail}=ctx;
  const need=(condition,code,message,status=409)=>{if(!condition)fail(code,message,status);};
  need(actor&&readers.has(actor.role)&&key(actor.userId)&&key(actor.tenantId),'FORBIDDEN','需要获授权的工作室身份。',403);
  need(body&&typeof body==='object'&&!Array.isArray(body)&&key(body.projectId)&&key(body.versionId)&&hex(body.buildSha256)&&
    Number.isSafeInteger(now)&&now>=0,'BAD_INPUT','请指定当前项目、版本和已批准的原构建摘要。',422);
  const p=project(ctx,body.projectId);
  need(p,'NOT_FOUND','找不到所属工作室的项目。',404);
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
