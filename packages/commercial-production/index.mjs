import {randomUUID} from "node:crypto";
import {GreenlightInputError, screenBatch} from "../greenlight/index.mjs";
import {canonical, digest, isHash, isId, isObject, isText, readGraybox, readLedger, readQuality} from "./evidence.mjs";
export {QUALITY_GATES, SCORE_AXES, qualityGatesFor} from "./evidence.mjs";

export class ProductionError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = "ProductionError";
    this.code = code;
    this.status = status;
  }
}

const wrong = (code, message, status) => { throw new ProductionError(code, message, status); };
const access = new Set(["owner", "operator", "reviewer", "worker", "auditor"]);
const first = "GRAYBOX_PENDING";
const nowISO = now => new Date(now).toISOString();

export function install(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gf_prod_batches (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, batch_id TEXT NOT NULL,
      submitted_by TEXT NOT NULL, batch_sha256 TEXT NOT NULL, source_snapshot TEXT NOT NULL,
      result TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(tenant_id,batch_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_prod_projects (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL CHECK(owner_epoch>0),
      batch_pk TEXT NOT NULL UNIQUE REFERENCES gf_prod_batches(id), candidate_id TEXT NOT NULL, title TEXT NOT NULL,
      coder_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), state TEXT NOT NULL,
      version_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gf_prod_projects_tenant ON gf_prod_projects(tenant_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS gf_prod_versions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES gf_prod_projects(id), tenant_id TEXT NOT NULL,
      version_number INTEGER NOT NULL CHECK(version_number>0), parent_id TEXT REFERENCES gf_prod_versions(id),
      completed_reworks INTEGER NOT NULL CHECK(completed_reworks BETWEEN 0 AND 2),
      payload TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(project_id,version_number)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_prod_evidence (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES gf_prod_projects(id),
      version_id TEXT NOT NULL REFERENCES gf_prod_versions(id), tenant_id TEXT NOT NULL,
      kind TEXT NOT NULL, evidence_key TEXT NOT NULL, evidence_sha256 TEXT NOT NULL, actor_id TEXT NOT NULL,
      payload TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(version_id,kind,evidence_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_prod_events (
      id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES gf_prod_projects(id),
      version_id TEXT NOT NULL REFERENCES gf_prod_versions(id), tenant_id TEXT NOT NULL,
      revision INTEGER NOT NULL, actor_id TEXT NOT NULL, event_type TEXT NOT NULL,
      payload TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(project_id,revision)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS gf_prod_batches_no_update BEFORE UPDATE ON gf_prod_batches
      BEGIN SELECT RAISE(ABORT,'greenlight batch is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_prod_batches_no_delete BEFORE DELETE ON gf_prod_batches
      BEGIN SELECT RAISE(ABORT,'greenlight batch is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_prod_evidence_no_update BEFORE UPDATE ON gf_prod_evidence
      BEGIN SELECT RAISE(ABORT,'production evidence is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS gf_prod_evidence_no_delete BEFORE DELETE ON gf_prod_evidence
      BEGIN SELECT RAISE(ABORT,'production evidence is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS gf_prod_events_no_update BEFORE UPDATE ON gf_prod_events
      BEGIN SELECT RAISE(ABORT,'production events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS gf_prod_events_no_delete BEFORE DELETE ON gf_prod_events
      BEGIN SELECT RAISE(ABORT,'production events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS gf_prod_versions_no_delete BEFORE DELETE ON gf_prod_versions
      BEGIN SELECT RAISE(ABORT,'production version history is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_prod_versions_freeze BEFORE UPDATE ON gf_prod_versions
      WHEN OLD.id<>NEW.id OR OLD.project_id<>NEW.project_id OR OLD.tenant_id<>NEW.tenant_id
        OR OLD.version_number<>NEW.version_number OR OLD.parent_id IS NOT NEW.parent_id
        OR OLD.created_at<>NEW.created_at OR NOT EXISTS (
          SELECT 1 FROM gf_prod_projects p
          WHERE p.id=OLD.project_id AND p.version_id=OLD.id AND p.tenant_id=OLD.tenant_id
        )
      BEGIN SELECT RAISE(ABORT,'frozen version cannot change'); END;
  `);
}

function versionRow(db, id) {
  return db.prepare("SELECT * FROM gf_prod_versions WHERE id=?").get(id);
}
function readVersion(v, details = true) {
  const data = JSON.parse(v.payload);
  return {
    id: v.id, number: v.version_number, parentId: v.parent_id,
    completedReworks: v.completed_reworks, createdAt: v.created_at,
    ...(details ? data : {}),
  };
}
function readProject(row, effectiveVersion) {
  const v = readVersion(effectiveVersion);
  const campaign=v.build?.campaign??v.blueprint?.campaign;
  return {
    id: row.id, title: row.title, candidateId: row.candidate_id, tenantId: row.tenant_id,
    ownerEpoch: row.owner_epoch, revision: row.revision, state: row.state, versionId: v.id,
    buildSha256: v.build?.buildSha256 ?? null, rulesetId: v.ledger?.rulesetId ?? null,
    artifactId: v.build?.artifactId ?? null,
    ...(v.assembly ? {promotedAssembly:v.assembly} : {}),
    ...(v.repair ? {repairProposalId:v.repair.proposalId} : {}),
    ...(campaign ? {campaign,campaignSha256:campaign.sha256} : {}),
    qualityStatus: v.quality?.verdict ?? null, qualityTotal: v.quality?.assessment.total ?? null,
    qualityScope: v.ledger?.qualityScope ?? (v.ledger ? "COMMERCIAL_REVIEW" : null),
    qualityId: v.quality?.id ?? null, decision: v.decision?.decision ?? null,
    approvalId: v.decision?.id ?? null, updatedAt: row.updated_at,
    coderId: effectiveVersion.tenant_id === row.tenant_id ? row.coder_id : null,
  };
}

export function lookupProject(db, projectId) {
  const r = db.prepare("SELECT * FROM gf_prod_projects WHERE id=?").get(projectId);
  return r ? readProject(r, versionRow(db, r.version_id)) : null;
}

/** Trusted root may resolve a QA plan only from the pre-registered, current ledger. */
export function lookupAutoQaLedger(db,projectId) {
  const row=db.prepare("SELECT * FROM gf_prod_projects WHERE id=? AND state='QUALITY_PENDING'").get(projectId);
  if(!row)return null;
  const version=readVersion(versionRow(db,row.version_id));
  if(!version.build?.artifactId||!version.ledger?.sourceDigest)return null;
  return {tenantId:row.tenant_id,ownerEpoch:row.owner_epoch,projectId:row.id,versionId:row.version_id,
    artifactId:version.build.artifactId,buildSha256:version.build.buildSha256,rulesetId:version.ledger.rulesetId,
    sourceDigest:version.ledger.sourceDigest,seeds:version.ledger.seeds.map(({seed})=>seed),
    ...(version.build.campaign?{campaign:version.build.campaign,campaignSha256:version.build.campaign.sha256}:{}),
    ...(version.assembly?{promotedAssembly:version.assembly}:{}),
    ...(version.repair?{repairProposalId:version.repair.proposalId}:{})};
}

function newPayload(reworkCause = null, changeNote = null) {
  return {reworkCause, changeNote, infraFailures:0, blueprint:null, graybox:null, ledger:null, build:null,
    quality:null, decision:null};
}
function insertVersion(db, row, payload) {
  db.prepare("INSERT INTO gf_prod_versions VALUES(?,?,?,?,?,?,?,?)").run(
    row.id,row.project_id,row.tenant_id,row.version_number,row.parent_id,row.completed_reworks,
    canonical(payload),row.created_at);
}

function addEvent(db, row, actorId, type, payload, when) {
  db.prepare(`INSERT INTO gf_prod_events
    (project_id,version_id,tenant_id,revision,actor_id,event_type,payload,created_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(row.id,row.version_id,row.tenant_id,row.revision,actorId,type,canonical(payload),when);
}
function addEvidence(ctx, row, version, kind, key, data, when) {
  if (ctx.db.prepare("SELECT id FROM gf_prod_evidence WHERE version_id=? AND kind=? AND evidence_key=?").get(version.id,kind,key)) {
    ctx.fail("PRODUCTION_DUPLICATE_EVIDENCE","此版本已记录相同证据",409);
  }
  const id = randomUUID();
  ctx.db.prepare("INSERT INTO gf_prod_evidence VALUES(?,?,?,?,?,?,?,?,?,?)").run(
    id,row.id,version.id,row.tenant_id,kind,key,digest(data),ctx.actor.userId,canonical(data),when);
  return id;
}

function role(ctx, ...allowed) {
  if (!allowed.includes(ctx.actor.role)) ctx.fail("PRODUCTION_ROLE_REQUIRED","当前角色不能执行此工步",403);
}
function validation(ctx, ok, message) {
  if (!ok) ctx.fail("PRODUCTION_INVALID_INPUT",message,422);
}
function ready(ctx, row, ...states) {
  if (!states.includes(row.state)) ctx.fail("PRODUCTION_STATE_CONFLICT",`当前状态 ${row.state} 不能执行此工步`,409);
}
function independent(ctx, ...actors) {
  if (actors.includes(ctx.actor.userId)) ctx.fail("PRODUCTION_INDEPENDENCE_REQUIRED","此工步必须由不同身份复核",403);
}
function owned(ctx, id) {
  validation(ctx,isId(id),"projectId 不合法");
  const row = ctx.db.prepare("SELECT * FROM gf_prod_projects WHERE id=? AND tenant_id=?").get(id,ctx.actor.tenantId);
  if (!row) ctx.fail("PRODUCTION_NOT_FOUND","找不到该制作项目",404);
  return row;
}

function loadWrite(ctx, b) {
  const row = owned(ctx,b.projectId);
  validation(ctx,Number.isSafeInteger(b.revision) && b.revision > 0 && isId(b.versionId),"缺少当前版本与修订号");
  if (row.revision !== b.revision || row.version_id !== b.versionId) {
    ctx.fail("PRODUCTION_REVISION_CONFLICT","制作版本或修订号已变化",409);
  }
  return {row,version:versionRow(ctx.db,row.version_id),when:nowISO(ctx.now)};
}

function buildRole(ctx, row) {
  role(ctx,"owner","operator","worker");
  if (ctx.actor.role==="worker" && row.coder_id!==ctx.actor.userId) {
    ctx.fail("PRODUCTION_ROLE_REQUIRED","不是此版本责任程序员",403);
  }
}
function resolveBlueprint(ctx,row,version,artifactId,purpose) {
  const request={artifactId,tenantId:row.tenant_id,projectId:row.id,versionId:version.id,
    candidateId:row.candidate_id,ownerEpoch:row.owner_epoch,purpose};
  return typeof ctx.resolveBlueprintArtifact==="function" ? ctx.resolveBlueprintArtifact(request) :
    typeof ctx.resolveRunnerResult==="function" ? ctx.resolveRunnerResult(artifactId) : null;
}
function boundResult(v,row,version) {
  return v && v.artifactBound===true && ["SUCCEEDED","COMPLETE","COMPLETED"].includes(v.state ?? v.status) &&
    v.tenantId===row.tenant_id && v.projectId===row.id && v.versionId===version.id &&
    isId(v.rulesetId) && isHash(v.buildSha256) && isHash(v.evidenceSha256);
}
function checkedCampaign(campaign,sourceDigest) {
  return isObject(campaign)&&Object.keys(campaign).sort().join(',')==='adMode,levels,schemaVersion,sha256'&&
    campaign.schemaVersion===1&&campaign.adMode==='none'&&isHash(campaign.sha256)&&campaign.sha256===sourceDigest&&
    Array.isArray(campaign.levels)&&campaign.levels.length>=3&&campaign.levels.length<=6&&
    new Set(campaign.levels.map(v=>v?.id)).size===campaign.levels.length&&campaign.levels.every(v=>isObject(v)&&
      Object.keys(v).sort().join(',')==='blueprintSha256,id'&&isId(v.id)&&isHash(v.blueprintSha256));
}
function readBlueprint(ctx,v,row,version,artifactId) {
  if (!boundResult(v,row,version) || v.kind!=="SAFE_BLUEPRINT_COMPILE" ||
      v.artifactId!==artifactId || v.candidateId!==row.candidate_id || v.ownerEpoch!==row.owner_epoch ||
      !isHash(v.sourceDigest) || v.sourceCommit!=null ||
      !isId(v.compilerId) || !isId(v.signatureKeyId) ||
      (v.campaign!==undefined&&!checkedCampaign(v.campaign,v.sourceDigest))) {
    ctx.fail("PRODUCTION_BLUEPRINT_UNVERIFIED","缺少本版本可信蓝图工件或签名绑定",409);
  }
  const checks = v.automatedChecks;
  if (!isObject(checks) || checks.schemaValidated!==true || checks.artifactSignatureVerified!==true ||
      checks.deterministicReplay!==true) {
    ctx.fail("PRODUCTION_BLUEPRINT_UNVERIFIED","尚未核对蓝图结构、签名及确定性重编",409);
  }
  // These are properties of the compiler and its immutable output, not human or channel checks.
  return {artifactId,sourceDigest:v.sourceDigest,buildSha256:v.buildSha256,rulesetId:v.rulesetId,
    evidenceSha256:v.evidenceSha256,compilerId:v.compilerId,signatureKeyId:v.signatureKeyId,
    automatedChecks:{schemaValidated:true,artifactSignatureVerified:true,deterministicReplay:true},
    kind:"SAFE_BLUEPRINT_COMPILE",verificationScope:"COMPILER_AND_ARTIFACT_ONLY",
    ...(v.campaign?{campaign:v.campaign}:{})};
}
const audioClips=['reference','reward','nonreward','idle','muted'];
function verifiedPcmClips(qa){
  return Array.isArray(qa.audioHashes)&&qa.audioHashes.length===audioClips.length&&
    audioClips.every(id=>qa.audioHashes.some(x=>x?.path==='audio-'+id+'.s16le'&&isHash(x.sha256)&&Number.isSafeInteger(x.bytes)&&x.bytes>0));
}
function ensurePromotedCampaignRights(ctx,row,version,v){
  if(!v.assembly||!v.build.campaign)return;
  const binding={tenantId:row.tenant_id,ownerEpoch:row.owner_epoch,projectId:row.id,versionId:version.id,
    rulesetId:v.ledger.rulesetId,buildSha256:v.build.buildSha256,artifactId:v.build.artifactId};
  const source=ctx.resolveCampaignSource?.(binding);
  if(!source?.campaign||digest(source.campaign)!==v.build.campaign.sha256){
    ctx.fail('PRODUCTION_CAMPAIGN_ART_UNVERIFIED','晋级包的素材许可或完整签名绑定已失效，不能继续批准。',409);
  }
}
function readCampaignQa(ctx,row,version,v,b) {
  const scored=b.assessment?.kind==='SCORED';
  if(b.autoQaRunId!==undefined)ctx.fail('PRODUCTION_CAMPAIGN_QA_REQUIRED','三关终评不能用单关旧采证替代。',409);
  if(b.campaignRunId===undefined){
    if(scored)ctx.fail('PRODUCTION_CAMPAIGN_QA_REQUIRED','需要此新包的三关浏览器与音频采证。',409);
    return null;
  }
  validation(ctx,isId(b.campaignRunId),'需要有效的三关采证作业 ID');
  const qa=typeof ctx.resolveCampaignReport==='function'?ctx.resolveCampaignReport(b.campaignRunId):null;
  const bind=qa?.binding,campaign=v.build.campaign;
  if(!qa||qa.runId!==b.campaignRunId||qa.scope!=='CHROMIUM_SYNTHETIC_CAMPAIGN'||
      qa.adjudication!=='INDEPENDENT_REVIEW_REQUIRED'||!isHash(qa.evidenceSha256)||!isHash(qa.receiptSha256)||
      bind?.projectId!==row.id||bind.tenantId!==row.tenant_id||bind.ownerEpoch!==row.owner_epoch||
      bind.versionId!==version.id||bind.buildSha256!==v.build.buildSha256||bind.rulesetId!==v.ledger.rulesetId||
      bind.artifactId!==v.build.artifactId||qa.sourceDigest!==campaign.sha256||qa.sourceDigest!==v.ledger.sourceDigest){
    ctx.fail('PRODUCTION_CAMPAIGN_QA_MISMATCH','三关证据必须锁定同一权属、版本、规则、源摘要和签名制品。',409);
  }
  if(scored){
    if(qa.status==='PASS_FOR_REVIEW')ensurePromotedCampaignRights(ctx,row,version,v);
    const levelCount=campaign.levels.length;
    const hashes=qa.levelEvidenceSha256;
    const codes=qa.failureCodes;
    const dateAndProgress=(values,valid)=>Array.isArray(values)&&values.length===levelCount&&values.every(valid);
    const num=n=>Number.isSafeInteger(n)&&Math.abs(n)<=100000;
    if(!['PASS_FOR_REVIEW','REWORK_RECOMMENDED'].includes(qa.status)||!Array.isArray(codes)||codes.length>30||
        !codes.every(code=>typeof code==='string'&&/^[A-Z0-9_]{1,70}$/.test(code))||
        (qa.status==='PASS_FOR_REVIEW'?codes.length!==0:codes.length===0)||
        !Array.isArray(hashes)||hashes.length!==levelCount||new Set(hashes).size!==levelCount||!hashes.every(isHash)||
        !dateAndProgress(qa.metrics?.firstRewardMs,n=>num(n)&&n>=0)||
        !dateAndProgress(qa.metrics?.skillNetProgress,num)||!dateAndProgress(qa.metrics?.randomNetProgress,num)||
        !Number.isSafeInteger(qa.metrics?.idleWins)||qa.metrics.idleWins<0||qa.metrics.idleWins>levelCount){
      ctx.fail('PRODUCTION_CAMPAIGN_QA_INCOMPLETE','缺少三关各自采证，或未完成可评分的整体玩法与数字音频采证。',409);
    }
    if(qa.status==='PASS_FOR_REVIEW'&&(qa.audio?.status!=='PASS'||qa.audio.scope!=='RENDERED_DIGITAL_LOOPBACK_ONLY'||
        qa.audio.location!=='CAMPAIGN_LAUNCH_LEVEL'||qa.audio.levelId!==campaign.levels[0].id||!verifiedPcmClips(qa))){
      ctx.fail('PRODUCTION_CAMPAIGN_AUDIO_REQUIRED','完整通过须有当前完整制品启动关的听觉数字回环采证。',409);
    }
  }
  return qa;
}
function readAutoQa(ctx,row,version,v,b) {
  if (b.autoQaRunId===undefined) {
    if ((v.assembly || v.repair || ctx.requireAutoQaEvidence===true && v.blueprint) && b.assessment?.kind==="SCORED") {
      ctx.fail("PRODUCTION_AUTOQA_REQUIRED","该构建的完整终评需要本版本的同包 Chromium 采证",409);
    }
    return null;
  }
  validation(ctx,isId(b.autoQaRunId),"需要有效的同包 QA 作业 ID");
  const qa=typeof ctx.resolveAutoQaReport==="function"?ctx.resolveAutoQaReport(b.autoQaRunId):null;
  const bind=qa?.binding;
  if (!qa||qa.runId!==b.autoQaRunId||qa.scope!=="CHROMIUM_SYNTHETIC_PLAY"||
    qa.adjudication!=="INDEPENDENT_REVIEW_REQUIRED"||!isHash(qa.evidenceSha256)||!isHash(qa.receiptSha256)||
    bind?.projectId!==row.id||bind.tenantId!==row.tenant_id||bind.ownerEpoch!==row.owner_epoch||
    bind.versionId!==version.id||bind.buildSha256!==v.build.buildSha256||bind.rulesetId!==v.ledger.rulesetId||
    bind.artifactId!==v.build.artifactId||qa.sourceDigest!==v.ledger.sourceDigest) {
    ctx.fail("PRODUCTION_AUTOQA_MISMATCH","未找到当前权属、版本、制品及规则绑定的可信采证",409);
  }
  const scored=b.assessment?.kind==="SCORED";
  if (scored && (!["PASS_FOR_REVIEW","REWORK_RECOMMENDED"].includes(qa.status)||!qa.metrics||
      !Array.isArray(qa.metrics.firstRewardMs)||qa.metrics.firstRewardMs.length!==3||
      qa.metrics.firstRewardMs.some(t=>!Number.isSafeInteger(t)||t<0))) {
    ctx.fail("PRODUCTION_AUTOQA_INCOMPLETE","采证故障或没有实际首奖时不能填完整终评；先重采或记录可复核失败",409);
  }
  if(scored&&(v.assembly||v.repair)){
    const a=qa.audio;
    const hasClips=verifiedPcmClips(qa);
    const noFixture=a?.status==="REWORK_RECOMMENDED"&&qa.status==="REWORK_RECOMMENDED"&&
      Array.isArray(a.failureCodes)&&a.failureCodes.includes("AUDIO_FIXTURE_MISSING");
    if(a?.scope!=="RENDERED_DIGITAL_LOOPBACK_ONLY"||
      (a.status==="PASS"?!hasClips:a.status!=="REWORK_RECOMMENDED"||qa.status!=="REWORK_RECOMMENDED"||(!hasClips&&!noFixture))){
      ctx.fail("PRODUCTION_AUTOQA_AUDIO_REQUIRED","组装晋级和自动修复的终评需要同包的数字音频因果采证",409);
    }
  }
  return qa;
}
function write(ctx, previous, version, payload, state, event, data) {
  const {row,when} = previous;
  const updated = {...row,state,revision:row.revision+1,version_id:version.id,updated_at:when};
  const stored = ctx.db.prepare(`UPDATE gf_prod_projects SET state=?,revision=?,version_id=?,updated_at=?
      WHERE id=? AND tenant_id=? AND revision=? AND version_id=?`).run(
    state,updated.revision,version.id,when,row.id,row.tenant_id,row.revision,row.version_id);
  if (stored.changes !== 1) ctx.fail("PRODUCTION_REVISION_CONFLICT","制作版本或修订号已变化",409);
  ctx.db.prepare("UPDATE gf_prod_versions SET completed_reworks=?,payload=? WHERE id=?").run(
    version.completed_reworks,canonical(payload),version.id);
  addEvent(ctx.db,updated,ctx.actor.userId,event,data,when);
  const saved = {...version,payload:canonical(payload)};
  return {project:readProject(updated,saved),version:readVersion(saved)};
}

function intake(ctx,b) {
  role(ctx,"owner","operator");
  validation(ctx,isId(b.batchId) && isId(b.coderId),"需要稳定批次键与责任程序员身份");
  if (b.coderId === ctx.actor.userId) ctx.fail("PRODUCTION_INDEPENDENCE_REQUIRED","选题签署人与责任程序员必须不同",403);
  if (ctx.db.prepare("SELECT id FROM gf_prod_batches WHERE tenant_id=? AND batch_id=?").get(ctx.actor.tenantId,b.batchId)) {
    ctx.fail("PRODUCTION_BATCH_LOCKED","批次已冻结，不能重排或递补",409);
  }
  let result;
  try { result = screenBatch(b.candidates); }
  catch(e) {
    if (e instanceof GreenlightInputError) ctx.fail(e.code,e.message,422);
    throw e;
  }
  // Store only declared candidate fields, not arbitrary unvalidated metadata.
  const snapshot = b.candidates.map(({id,title,pitch,mechanic,checks,scores,source}) => ({
    id,title,pitch,mechanic,
    checks:{ip:checks.ip,name:checks.name,template:checks.template},
    scores:{hook:scores.hook,micro:scores.micro,retention:scores.retention,feasibility:scores.feasibility},
    source:{kind:source.kind,reference:source.reference,observedAt:source.observedAt,
      observation:source.observation,assumption:source.assumption,experiment:source.experiment},
  })).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  const when = nowISO(ctx.now), batchPk = randomUUID(), batchSha256 = digest(snapshot);
  ctx.db.prepare("INSERT INTO gf_prod_batches VALUES(?,?,?,?,?,?,?,?)").run(
    batchPk,ctx.actor.tenantId,b.batchId,ctx.actor.userId,batchSha256,canonical(snapshot),canonical(result),when);
  const batch = {...result,batchId:b.batchId,batchSha256};
  if (!result.selectedId) return {batch,project:null,version:null};
  const selected = snapshot.find(({id})=>id===result.selectedId);
  const row = {
    id:randomUUID(),tenant_id:ctx.actor.tenantId,owner_epoch:1,batch_pk:batchPk,candidate_id:selected.id,
    title:selected.title,coder_id:b.coderId,revision:1,state:first,version_id:randomUUID(),created_at:when,updated_at:when,
  };
  ctx.db.prepare("INSERT INTO gf_prod_projects VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(
    row.id,row.tenant_id,row.owner_epoch,row.batch_pk,row.candidate_id,row.title,
    row.coder_id,row.revision,row.state,row.version_id,row.created_at,row.updated_at);
  const version = {id:row.version_id,project_id:row.id,tenant_id:row.tenant_id,version_number:1,parent_id:null,
    completed_reworks:0,created_at:when,payload:canonical(newPayload())};
  insertVersion(ctx.db,version,newPayload());
  addEvent(ctx.db,row,ctx.actor.userId,"production.intake",{batchId:b.batchId,batchSha256,selectedId:selected.id},when);
  return {batch,project:readProject(row,version),version:readVersion(version)};
}

function inspect(ctx,row) {
  const current = versionRow(ctx.db,row.version_id);
  const sameTenant = current.tenant_id === row.tenant_id;
  const versions = ctx.db.prepare("SELECT * FROM gf_prod_versions WHERE project_id=? AND tenant_id=? ORDER BY version_number")
    .all(row.id,row.tenant_id).map(row => readVersion(row));
  const events = ctx.db.prepare(`SELECT revision,event_type,payload,created_at FROM gf_prod_events
      WHERE project_id=? AND tenant_id=? ORDER BY revision DESC LIMIT 100`).all(row.id,row.tenant_id)
    .map(event => ({revision:event.revision,type:event.event_type,at:event.created_at,detail:JSON.parse(event.payload)}));
  const batchRow = sameTenant ? ctx.db.prepare(`SELECT batch_id,batch_sha256,source_snapshot,result,created_at FROM gf_prod_batches
      WHERE id=? AND tenant_id=?`).get(row.batch_pk,row.tenant_id) : null;
  return {project:readProject(row,current),version:readVersion(current,sameTenant),versions,events,
    batch:batchRow ? {id:batchRow.batch_id,sha256:batchRow.batch_sha256,
      candidates:JSON.parse(batchRow.source_snapshot),result:JSON.parse(batchRow.result),createdAt:batchRow.created_at} : null};
}

export function handle(ctx, action, b = {}) {
  if (!ctx.actor || !access.has(ctx.actor.role)) ctx.fail("PRODUCTION_ROLE_REQUIRED","当前角色没有产线权限",403);
  validation(ctx,isObject(b),"请求体必须是对象");
  if (action === "production.list") {
    const projects=ctx.db.prepare("SELECT * FROM gf_prod_projects WHERE tenant_id=? ORDER BY updated_at DESC,id LIMIT 100")
      .all(ctx.actor.tenantId).map(row=>readProject(row,versionRow(ctx.db,row.version_id)));
    const batches=ctx.db.prepare(`SELECT batch_id,batch_sha256,result,created_at FROM gf_prod_batches
      WHERE tenant_id=? ORDER BY created_at DESC,id LIMIT 100`).all(ctx.actor.tenantId)
      .map(row=>({batchId:row.batch_id,batchSha256:row.batch_sha256,createdAt:row.created_at,
        ...JSON.parse(row.result)}));
    return {projects,batches};
  }
  if (action === "production.get") return inspect(ctx,owned(ctx,b.projectId));
  if (action === "production.intake") return intake(ctx,b);
  const actions = ["production.register_blueprint","production.graybox","production.lock_ledger","production.register_build",
    "production.quality","production.decide","production.start_rework","production.promote_assembly"];
  if (!actions.includes(action)) ctx.fail("PRODUCTION_UNKNOWN_ACTION","未知产线操作",404);
  const previous = loadWrite(ctx,b), {row,version,when} = previous;
  const v = JSON.parse(version.payload);
  const record = (kind,key,data) => addEvidence(ctx,row,version,kind,key,data,when);
  const advance = (state,detail) => write(ctx,previous,version,v,state,action,detail);

  if (action === "production.register_blueprint") {
    buildRole(ctx,row);
    ready(ctx,row,first);
    validation(ctx,isId(b.artifactId),"需要可信蓝图工件 ID");
    if (v.blueprint) ctx.fail("PRODUCTION_BLUEPRINT_LOCKED","版本已绑定蓝图，不能替换",409);
    const verified=resolveBlueprint(ctx,row,version,b.artifactId,"GRAYBOX");
    const blueprint=readBlueprint(ctx,verified,row,version,b.artifactId);
    if(v.requiresCampaign&&!blueprint.campaign){
      ctx.fail('PRODUCTION_CAMPAIGN_REQUIRED','三关项目的返工不能改用单关制品跳过完整复核。',409);
    }
    if(v.repair&&v.repair.proposedSourceDigest!==blueprint.sourceDigest){
      ctx.fail("PRODUCTION_REPAIR_SOURCE_MISMATCH","此整改必须编译已批准的修复规范",409);
    }
    const id=record("BLUEPRINT_ARTIFACT",blueprint.evidenceSha256,blueprint);
    let automatedEvidenceId=null, automatedProof=null;
    // A compiler may supply separate, genuinely measured comparison evidence;
    // schema validation/deterministic compilation alone never creates this row.
    if (verified.proof!=null) {
      if (!isHash(verified.proofEvidenceSha256)) {
        ctx.fail("PRODUCTION_BLUEPRINT_UNVERIFIED","自动灰盒需独立的采证清单摘要",409);
      }
      const proof=readGraybox(verified.proof,ctx.fail);
      if (proof.artifactSha256!==blueprint.buildSha256) {
        ctx.fail("PRODUCTION_EVIDENCE_MISMATCH","自动灰盒与蓝图不是同一构建",409);
      }
      automatedProof={...proof,kind:"AUTOMATED_COMPARISON",evidenceSha256:verified.proofEvidenceSha256};
      automatedEvidenceId=record("AUTOMATED_GRAYBOX",verified.proofEvidenceSha256,automatedProof);
    }
    v.blueprint={id,...blueprint,recordedBy:ctx.actor.userId,automatedEvidenceId,automatedProof};
    return advance(first,{evidenceId:id,artifactId:blueprint.artifactId,automatedEvidenceId});
  }

  if (action === "production.graybox") {
    role(ctx,"reviewer");
    ready(ctx,row,first);
    independent(ctx,row.coder_id,v.blueprint?.recordedBy);
    let proof, automatedEvidenceId=null;
    if (b.automatedEvidenceId!==undefined) {
      validation(ctx,b.proof===undefined && isId(b.automatedEvidenceId),"人工证据与自动证据只能选择一种");
      if (!v.blueprint?.automatedProof || b.automatedEvidenceId!==v.blueprint.automatedEvidenceId) {
        ctx.fail("PRODUCTION_EVIDENCE_MISMATCH","找不到本版本已核验的自动灰盒",409);
      }
      automatedEvidenceId=b.automatedEvidenceId;
      proof=v.blueprint.automatedProof;
    } else {
      proof=readGraybox(b.proof,ctx.fail);
      if (v.blueprint && proof.artifactSha256!==v.blueprint.buildSha256) {
        ctx.fail("PRODUCTION_EVIDENCE_MISMATCH","灰盒必须对应本版本绑定的蓝图工件",409);
      }
      if (v.blueprint?.automatedProof?.pass===false && proof.pass) {
        ctx.fail("PRODUCTION_EVIDENCE_MISMATCH","已核验的自动灰盒有失败结果，不能用另一声明放行",409);
      }
    }
    const evidence={...proof,reviewedBy:ctx.actor.userId,automatedEvidenceId};
    const id = record("GRAYBOX",digest(evidence),evidence);
    v.graybox={id,by:ctx.actor.userId,proof,automatedEvidenceId};
    return advance(proof.pass?"LEDGER_PENDING":"GRAYBOX_REJECTED",{evidenceId:id,automatedEvidenceId,pass:proof.pass});
  }
  if (action === "production.lock_ledger") {
    role(ctx,"reviewer");
    ready(ctx,row,"LEDGER_PENDING");
    independent(ctx,row.coder_id);
    const ledger = readLedger(b.ledger,ctx.fail);
    if(v.repair){
      // Initial-state hashes legitimately change under the authorized repair.
      // The preregistered experiment seeds and their scenario labels must not.
      const seeds=ledger.seeds.map(({seed,scenario})=>({seed,scenario})).sort((a,b)=>a.seed-b.seed);
      if(canonical(seeds)!==canonical(v.repair.pinnedSeeds)){
        ctx.fail("PRODUCTION_REPAIR_SEEDS_CHANGED","同一修复实验不得替换原三个种子或局势标签",409);
      }
    }
    if(v.requiresCampaign&&!v.blueprint?.campaign){
      ctx.fail('PRODUCTION_CAMPAIGN_REQUIRED','三关项目的账本必须锁定完整签名规范。',409);
    }
    if (v.blueprint ? ledger.sourceDigest!==v.blueprint.sourceDigest ||
        ledger.rulesetId!==v.blueprint.rulesetId : ledger.sourceDigest!==null) {
      ctx.fail("PRODUCTION_EVIDENCE_MISMATCH","蓝图账本必须锁定本版本已绑定的源规范摘要与规则",409);
    }
    if (!ledger.seeds.every(({scenario})=>v.graybox.proof.scenarios.some(row=>row.id===scenario))) {
      ctx.fail("PRODUCTION_EVIDENCE_MISMATCH","账本种子必须覆盖已验证的两种灰盒局势",422);
    }
    const id = record("LEDGER",ledger.artifactSha256,ledger);
    v.ledger={...ledger,id,by:ctx.actor.userId};
    return advance("BUILD_PENDING",{ledgerId:id,rulesetId:ledger.rulesetId});
  }
  if (action === "production.register_build") {
    buildRole(ctx,row);
    ready(ctx,row,"BUILD_PENDING");
    const usingArtifact=b.artifactId!==undefined;
    validation(ctx,usingArtifact ? isId(b.artifactId) && b.jobId===undefined : isId(b.jobId),
      "需要一个可信蓝图工件 ID 或 Runner 作业键");
    const verified = usingArtifact ? resolveBlueprint(ctx,row,version,b.artifactId,"BUILD") :
      typeof ctx.resolveRunnerResult==="function" ? ctx.resolveRunnerResult(b.jobId) : null;
    if (!boundResult(verified,row,version) || verified.rulesetId!==v.ledger.rulesetId) {
      ctx.fail("PRODUCTION_BUILD_UNVERIFIED","尚未核验本租户、项目、版本与规则的不可变构建",409);
    }
    if (verified.sourceCommit && verified.sourceCommit!==v.ledger.sourceCommit) {
      ctx.fail("PRODUCTION_EVIDENCE_MISMATCH","构建不是锁定的源提交",409);
    }
    let blueprint=null;
    if (usingArtifact || v.blueprint || verified.kind==="SAFE_BLUEPRINT_COMPILE") {
      blueprint=readBlueprint(ctx,verified,row,version,b.artifactId ?? b.jobId);
      if (!v.blueprint || blueprint.artifactId!==v.blueprint.artifactId ||
          blueprint.sourceDigest!==v.ledger.sourceDigest ||
          blueprint.buildSha256!==v.graybox.proof.artifactSha256 ||
          blueprint.evidenceSha256!==v.blueprint.evidenceSha256 ||
          blueprint.compilerId!==v.blueprint.compilerId ||
          canonical(blueprint.campaign??null)!==canonical(v.blueprint.campaign??null) ||
          blueprint.signatureKeyId!==v.blueprint.signatureKeyId) {
        ctx.fail("PRODUCTION_EVIDENCE_MISMATCH","构建不是已绑定并完成灰盒的蓝图工件",409);
      }
    }
    if (version.parent_id) {
      const predecessor = readVersion(versionRow(ctx.db,version.parent_id));
      if (predecessor.build?.buildSha256 === verified.buildSha256) {
        ctx.fail("PRODUCTION_BUILD_UNCHANGED","整改版本不能用相同构建重新申报",409);
      }
    }
    const evidence={jobId:b.jobId ?? null,buildSha256:verified.buildSha256,evidenceSha256:verified.evidenceSha256,
      rulesetId:verified.rulesetId,sourceCommit:verified.sourceCommit ?? null,
      completedBy:isId(verified.completedBy)?verified.completedBy:null,
      kind:isId(verified.kind)?verified.kind:"VERIFIED_RUNNER_RESULT",
      ...(blueprint ? {...blueprint,compilerEvidenceId:v.blueprint.id} : {})};
    const id=record("BUILD",verified.buildSha256,evidence);
    v.build={...evidence,id,by:ctx.actor.userId};
    if (v.reworkCause==="QUALITY") version.completed_reworks++;
    return advance("QUALITY_PENDING",{evidenceId:id,buildSha256:evidence.buildSha256});
  }
  if (action === "production.quality") {
    role(ctx,"reviewer");
    ready(ctx,row,"QUALITY_PENDING");
    independent(ctx,row.coder_id,v.graybox?.by,v.ledger.by,v.build.by,v.build.completedBy,v.blueprint?.recordedBy,
      v.assembly?.promotedBy,v.assembly?.assembledBy);
    if (b.buildSha256!==v.build.buildSha256 || b.rulesetId!==v.ledger.rulesetId) {
      ctx.fail("PRODUCTION_EVIDENCE_MISMATCH","签发对象不是同一版本构建和规则",409);
    }
    const isCampaign=!!v.build.campaign;
    if(!isCampaign&&b.campaignRunId!==undefined)ctx.fail('PRODUCTION_CAMPAIGN_QA_MISMATCH','当前构建并非签名的三关制品。',409);
    const qa=isCampaign?readCampaignQa(ctx,row,version,v,b):readAutoQa(ctx,row,version,v,b);
    let source=b.assessment;
    if(qa&&source?.kind==="SCORED"){
      // Automatic metrics come only from the signed browser capture.
      // Independent human scoring and nontechnical gate evidence still must be supplied.
      source={...source,metrics:{...source.metrics,
        idleWins:qa.metrics.idleWins,firstRewardSeconds:Math.max(...qa.metrics.firstRewardMs)/1000,
        skillNetProgress:qa.metrics.skillNetProgress,randomNetProgress:qa.metrics.randomNetProgress}};
    }
    const assessment = readQuality(source,v.ledger,ctx.fail,isCampaign?v.build.campaign.levels.length:3);
    if(qa?.status==="REWORK_RECOMMENDED"&&assessment.kind==="SCORED"){
      assessment.failures=[...new Set([...assessment.failures,
        ...qa.failureCodes.map(code=>(isCampaign?'campaign_':'browser_')+code.toLowerCase())])];
      assessment.pass=false;
    }
    const capture=qa?{runId:qa.runId,status:qa.status,evidenceSha256:qa.evidenceSha256,receiptSha256:qa.receiptSha256}:null;
    const autoQa=isCampaign?null:capture;
    const campaignQa=isCampaign&&capture?{...capture,sourceDigest:qa.sourceDigest,levelEvidenceSha256:qa.levelEvidenceSha256??[],
      audioStatus:qa.audio?.status??null,scope:'ALL_SIGNED_LEVELS_AND_LAUNCH_DIGITAL_AUDIO'}:null;
    const verdict = assessment.kind==="INFRA_FAILURE" ? "RETRY_INFRA" :
      assessment.pass ? "PASS" : version.completed_reworks>=2 ? "KILL_QUALITY" : "REWORK";
    const id=record("QUALITY",assessment.evidenceSha256,
      {assessment,verdict,versionId:version.id,buildSha256:b.buildSha256,rulesetId:b.rulesetId,
        compilerEvidenceId:v.build.compilerEvidenceId ?? null,autoQa,...(isCampaign?{campaignQa}:{}),
        completedReworks:version.completed_reworks});
    v.quality={id,verdict,assessment,by:ctx.actor.userId,buildSha256:b.buildSha256,rulesetId:b.rulesetId,
      compilerEvidenceId:v.build.compilerEvidenceId ?? null,autoQa,...(isCampaign?{campaignQa}:{})};
    if (verdict==="RETRY_INFRA") v.infraFailures++;
    const next={
      RETRY_INFRA:v.infraFailures>=3?"NEEDS_ATTENTION":"QUALITY_PENDING",
      PASS:"WAITING_PLAYTEST",REWORK:"REWORK_REQUIRED",KILL_QUALITY:"KILLED_QUALITY",
    }[verdict];
    return advance(next,{qualityId:id,verdict});
  }
  if (action === "production.decide") {
    role(ctx,"owner");
    ready(ctx,row,"WAITING_PLAYTEST");
    const states={SELF_USE:"APPROVED_SELF",LISTING:"APPROVED_LISTING",REWORK:"REWORK_QUEUED",KILL:"ARCHIVED_KILLED"};
    validation(ctx,typeof b.decision==="string" && Object.hasOwn(states,b.decision) && isText(b.reason),
      "需要人工决策与理由");
    if (b.qualityId!==v.quality.id || b.buildSha256!==v.build.buildSha256 ||
        b.rulesetId!==v.ledger.rulesetId || v.quality.verdict!=="PASS") {
      ctx.fail("PRODUCTION_EVIDENCE_MISMATCH","人工审批必须绑定本版本同包通过裁决",409);
    }
    if(v.build.campaign){
      independent(ctx,v.quality.by);
      if(['SELF_USE','LISTING'].includes(b.decision))ensurePromotedCampaignRights(ctx,row,version,v);
    }
    if (b.decision==="LISTING" && v.quality.assessment.total<85) {
      ctx.fail("PRODUCTION_LISTING_QUALITY","挂牌要求同版本总分至少 85",409);
    }
    if (b.decision==="LISTING" && v.ledger.qualityScope==="INTERNAL_H5") {
      ctx.fail("PRODUCTION_LISTING_SCOPE","内部 H5 终评只放行内部试玩或自用，不授权挂牌",409);
    }
    if (b.decision==="SELF_USE") validation(ctx,isId(b.subjectId),"自用批准必须指定主体");
    v.decision={id:randomUUID(),decision:b.decision,reason:b.reason.trim(),qualityId:b.qualityId,
      buildSha256:b.buildSha256,rulesetId:b.rulesetId,by:ctx.actor.userId,at:when,
      subjectId:b.decision==="SELF_USE"?b.subjectId:null,ownerEpoch:row.owner_epoch};
    record("HUMAN_DECISION",v.decision.id,v.decision);
    return advance(states[b.decision],{approvalId:v.decision.id,decision:b.decision});
  }
  if (action === "production.promote_assembly") {
    role(ctx,"owner");
    ready(ctx,row,"APPROVED_SELF","APPROVED_LISTING");
    if(v.assembly)ctx.fail("PRODUCTION_ASSEMBLY_CYCLE","已晋级的组装制品不能作为另一组装晋级的原包",409);
    validation(ctx,isId(b.assemblyId)&&isHash(b.buildSha256)&&isText(b.changeNote),"需指定组装编号、新包摘要和变更说明");
    const ledger=v.ledger;
    if(!v.blueprint||v.quality?.verdict!=="PASS"||!v.decision?.id||!v.build?.artifactId||
        !isHash(ledger?.sourceDigest)||ledger.seeds.length!==3||b.buildSha256===v.build.buildSha256||
        typeof ctx.pinAssemblyPromotion!=="function"){
      ctx.fail("PRODUCTION_ASSEMBLY_UNVERIFIED","只有当前已核验并获批准的蓝图原包可以晋级",409);
    }
    const nextVersion={
      id:randomUUID(),project_id:row.id,tenant_id:row.tenant_id,version_number:version.version_number+1,
      parent_id:version.id,completed_reworks:version.completed_reworks,created_at:when,
    };
    const request={tenantId:row.tenant_id,ownerEpoch:row.owner_epoch,projectId:row.id,
      baseVersionId:version.id,baseBuildSha256:v.build.buildSha256,targetVersionId:nextVersion.id,
      assemblyId:b.assemblyId,buildSha256:b.buildSha256,rulesetId:ledger.rulesetId,sourceDigest:ledger.sourceDigest};
    const promoted=ctx.pinAssemblyPromotion(request);
    if(!isObject(promoted)||!
      Object.keys(request).every(k=>k==="targetVersionId"?promoted.versionId===request[k]:promoted[k]===request[k])||
      !isId(promoted.artifactId)||promoted.artifactId===v.build.artifactId||
      !isHash(promoted.promotionSha256)||!isHash(promoted.packageSha256)||!isHash(promoted.artManifestSha256)||
      canonical(promoted.campaign??null)!==canonical(v.build.campaign??null)||
      promoted.approvalInherited!==false||promoted.provenance?.promotedBy!==ctx.actor.userId||
      !isId(promoted.provenance.assembledBy)){
      ctx.fail("PRODUCTION_ASSEMBLY_UNVERIFIED","无法核对晋级后的版本、组装摘要和签名授权",409);
    }
    const nextPayload=newPayload(null,b.changeNote.trim());
    nextPayload.assembly={
      id:promoted.assemblyId,artifactId:promoted.artifactId,baseVersionId:request.baseVersionId,
      baseBuildSha256:request.baseBuildSha256,artManifestSha256:promoted.artManifestSha256,
      packageSha256:promoted.packageSha256,promotionSha256:promoted.promotionSha256,
      promotedBy:ctx.actor.userId,assembledBy:promoted.provenance.assembledBy,approvalInherited:false,
      ...(promoted.campaign?{campaign:promoted.campaign}:{}),
    };
    insertVersion(ctx.db,nextVersion,nextPayload);
    const {id:parentLedgerId,by:ledgerReviewer,...design}=ledger;
    // Carry the experiment design only, not an old test result, verdict, or human decision.
    // Fresh browser capture and a fresh independent reviewer are required on the derived bytes.
    const spec={...design,parentLedgerId,sourceVersionId:version.id,scope:"REUSED_DESIGN_NOT_INHERITED_APPROVAL"};
    const specId=addEvidence(ctx,row,nextVersion,"PROMOTED_DESIGN",digest(spec),spec,when);
    nextPayload.ledger={...spec,id:specId,by:ledgerReviewer};
    const evidence={...nextPayload.assembly,buildSha256:promoted.buildSha256,rulesetId:promoted.rulesetId,
      evidenceSha256:promoted.promotionSha256,kind:"SIGNED_ASSEMBLED_BUILD",completedBy:promoted.provenance.assembledBy};
    const buildId=addEvidence(ctx,row,nextVersion,"BUILD",promoted.buildSha256,evidence,when);
    nextPayload.build={...evidence,id:buildId,by:ctx.actor.userId};
    return write(ctx,previous,nextVersion,nextPayload,"QUALITY_PENDING",action,{
      parentVersionId:version.id,artifactId:promoted.artifactId,buildSha256:promoted.buildSha256,
      promotionSha256:promoted.promotionSha256,reviewRequired:true,approvalInherited:false,
    });
  }
  if (action === "production.start_rework") {
    role(ctx,"owner","operator");
    ready(ctx,row,"REWORK_REQUIRED","REWORK_QUEUED");
    validation(ctx,isText(b.changeNote),"整改需要说明");
    const isQuality = row.state==="REWORK_REQUIRED";
    const nextVersion={
      id:randomUUID(),project_id:row.id,tenant_id:row.tenant_id,version_number:version.version_number+1,
      parent_id:version.id,completed_reworks:isQuality?version.completed_reworks:0,created_at:when,
    };
    const nextPayload=newPayload(isQuality?"QUALITY":"HUMAN",b.changeNote.trim());
    if(v.build?.campaign)nextPayload.requiresCampaign=true;
    if(b.repairProposalId!==undefined){
      validation(ctx,isId(b.repairProposalId),"需要服务端批准的修复提案编号");
      const reference={proposalId:b.repairProposalId,projectId:row.id,versionId:version.id,buildSha256:v.build?.buildSha256,
        rulesetId:v.ledger?.rulesetId,sourceDigest:v.ledger?.sourceDigest,autoQaRunId:v.quality?.autoQa?.runId,
        tenantId:row.tenant_id,ownerEpoch:row.owner_epoch};
      const trusted=isQuality&&isHash(reference.sourceDigest)&&isId(reference.autoQaRunId)&&
        typeof ctx.resolveTrustedRepair==="function"?ctx.resolveTrustedRepair(reference):null;
      if(!isObject(trusted)||!Object.keys(reference).every(k=>trusted[k]===reference[k])||
        !isHash(trusted.proposedSourceDigest)||trusted.proposedSourceDigest===reference.sourceDigest){
        ctx.fail("PRODUCTION_REPAIR_UNVERIFIED","缺相同失败版本、原始采证与获权修复的绑定",409);
      }
      nextPayload.repair={...reference,proposedSourceDigest:trusted.proposedSourceDigest,
        pinnedSeeds:v.ledger.seeds.map(({seed,scenario})=>({seed,scenario})).sort((a,b)=>a.seed-b.seed)};
    }
    insertVersion(ctx.db,nextVersion,nextPayload);
    return write(ctx,previous,nextVersion,nextPayload,first,action,{fromVersionId:version.id,cause:nextPayload.reworkCause});
  }
  throw new Error("unreachable production dispatch");
}

/** Trusted marketplace caller only. Caller must CAS the order and this transfer in one transaction. */
export function transferProject(db, args) {
  const {projectId,fromTenantId,toTenantId,expectedOwnerEpoch,expectedRevision,versionId,buildSha256,orderId,now}=args;
  const row=db.prepare("SELECT * FROM gf_prod_projects WHERE id=? AND tenant_id=?").get(projectId,fromTenantId);
  if (!row) wrong("PRODUCTION_NOT_FOUND","找不到可交割项目",404);
  const current=versionRow(db,row.version_id), trusted=readProject(row,current);
  if (!isId(toTenantId) || !isId(orderId) || fromTenantId===toTenantId ||
      trusted.state!=="APPROVED_LISTING" || trusted.qualityStatus!=="PASS" || trusted.qualityScope!=="COMMERCIAL_REVIEW" || trusted.qualityTotal<85 ||
      trusted.decision!=="LISTING" || trusted.ownerEpoch!==expectedOwnerEpoch || trusted.revision!==expectedRevision ||
      trusted.versionId!==versionId || trusted.buildSha256!==buildSha256) {
    wrong("PRODUCTION_TRANSFER_CONFLICT","项目已变化，不能依据旧挂牌清单换主");
  }
  const when=nowISO(now);
  const updated=db.prepare(`UPDATE gf_prod_projects SET tenant_id=?,owner_epoch=owner_epoch+1,
    revision=revision+1,state='TRANSFERRED',updated_at=? WHERE id=? AND tenant_id=? AND owner_epoch=? AND revision=?`)
    .run(toTenantId,when,projectId,fromTenantId,expectedOwnerEpoch,expectedRevision);
  if (updated.changes!==1) wrong("PRODUCTION_TRANSFER_CONFLICT","换主发生冲突");
  const moved={...row,tenant_id:toTenantId,owner_epoch:row.owner_epoch+1,revision:row.revision+1,
    state:"TRANSFERRED",updated_at:when};
  addEvent(db,moved,"marketplace","production.transferred",{orderId,buildSha256,ownerEpoch:moved.owner_epoch},when);
  return readProject(moved,current);
}
