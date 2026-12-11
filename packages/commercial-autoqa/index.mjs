import {randomUUID} from "node:crypto";
import {
  CAPTURE_SCOPE,canonical,digest,evaluateCapture,int,isHash,isId,isObject,makePlan,sameBinding,
} from "./plan.mjs";
import {ReceiptError,verifyReceipt} from "./receipt.mjs";
export {CAPTURE_SCOPE,PLAN_VERSION,makePlan,expectedReplay,chooseAction,visibleState} from "./plan.mjs";
export {createReceipt,verifyReceipt} from "./receipt.mjs";

const readRoles=new Set(["owner","operator","reviewer","worker","auditor"]);
const planRoles=new Set(["owner","operator","reviewer"]);
const submitRoles=new Set([...planRoles,"worker"]);
const parse=JSON.parse;

export function install(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS gf_autoqa_runs(
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      project_id TEXT NOT NULL, version_id TEXT NOT NULL, build_sha TEXT NOT NULL,
      ruleset_id TEXT NOT NULL, artifact_id TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 3),
      parent_id TEXT REFERENCES gf_autoqa_runs(id), state TEXT NOT NULL,
      plan TEXT NOT NULL, report TEXT, receipt TEXT, recorder_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(tenant_id,project_id,owner_epoch,version_id,build_sha,ruleset_id,attempt),
      CHECK(state IN ('NEEDS_CAPTURE','PASS_FOR_REVIEW','REWORK_RECOMMENDED','RETRY_INFRA','NEEDS_ATTENTION'))
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS gf_autoqa_no_delete BEFORE DELETE ON gf_autoqa_runs
      BEGIN SELECT RAISE(ABORT,'autoqa history is retained'); END;
    CREATE TRIGGER IF NOT EXISTS gf_autoqa_seal BEFORE UPDATE ON gf_autoqa_runs
      WHEN OLD.state<>'NEEDS_CAPTURE' OR NEW.state='NEEDS_CAPTURE' OR NEW.id<>OLD.id
        OR NEW.tenant_id<>OLD.tenant_id OR NEW.owner_epoch<>OLD.owner_epoch
        OR NEW.project_id<>OLD.project_id OR NEW.version_id<>OLD.version_id OR NEW.build_sha<>OLD.build_sha
        OR NEW.ruleset_id<>OLD.ruleset_id OR NEW.artifact_id<>OLD.artifact_id
        OR NEW.attempt<>OLD.attempt OR NEW.parent_id IS NOT OLD.parent_id OR NEW.plan<>OLD.plan
        OR NEW.recorder_id<>OLD.recorder_id OR NEW.created_at<>OLD.created_at
      BEGIN SELECT RAISE(ABORT,'autoqa capture is immutable after completion'); END;
  `);
}
const rowFor=(db,id)=>db.prepare("SELECT * FROM gf_autoqa_runs WHERE id=?").get(id);
export function lookupReport(db,runId){
  if(!isId(runId))return null;
  const row=rowFor(db,runId);
  if(!row||row.state==="NEEDS_CAPTURE"||!row.report||!row.receipt)return null;
  const report=parse(row.report), receipt=parse(row.receipt), plan=parse(row.plan);
  if(report.runId!==row.id||report.status!==row.state||!sameBinding(report.binding,plan.binding)||
    report.receiptSha256!==digest({manifest:receipt.manifest,signature:receipt.signature})||
    report.evidenceSha256!==digest(receipt.manifest))return null;
  return report;
}
function project(ctx,projectId){
  if(!isId(projectId))ctx.fail("AUTOQA_BAD_INPUT","需要项目编号",422);
  const p=ctx.resolveProject?.(projectId);
  if(!p||p.id!==projectId||p.tenantId!==ctx.actor.tenantId)ctx.fail("AUTOQA_NOT_FOUND","未找到本租户项目",404);
  if(!int(p.ownerEpoch,1,Number.MAX_SAFE_INTEGER))ctx.fail("AUTOQA_BUILD_NOT_READY","项目权属未核验",409);
  return p;
}
function ownedRun(ctx,p,runId){
  if(!isId(runId))ctx.fail("AUTOQA_BAD_INPUT","需要 QA 作业编号",422);
  const row=rowFor(ctx.db,runId);
  if(!row||row.project_id!==p.id||row.tenant_id!==p.tenantId||row.owner_epoch!==p.ownerEpoch) {
    ctx.fail("AUTOQA_NOT_FOUND","未找到本租户作业",404);
  }
  return row;
}
function view(row,includePlan=true){
  const report=row.report?parse(row.report):null;
  return {id:row.id,state:row.state,attempt:row.attempt,parentRunId:row.parent_id,createdAt:row.created_at,
    projectId:row.project_id,versionId:row.version_id,buildSha256:row.build_sha,rulesetId:row.ruleset_id,
    artifactId:row.artifact_id,report,...(includePlan?{plan:parse(row.plan)}:{})};
}
function requireRole(ctx,allowed){
  if(!allowed.has(ctx.actor.role))ctx.fail("AUTOQA_FORBIDDEN","当前身份不可执行此 QA 操作",403);
}
function checkActive(ctx,p,bind){
  if(p.state!=="QUALITY_PENDING"||p.id!==bind.projectId||p.tenantId!==bind.tenantId||
    p.ownerEpoch!==bind.ownerEpoch||p.versionId!==bind.versionId||p.buildSha256!==bind.buildSha256||
    p.rulesetId!==bind.rulesetId||(p.artifactId&&p.artifactId!==bind.artifactId)) {
    ctx.fail("AUTOQA_BUILD_NOT_READY","需要等待同一版本不可变构建进入终评",409);
  }
}
function insert(ctx,p,binding,blueprint,seeds,parent=null,audioRequired=false){
  const runId=randomUUID(), attempt=parent?parent.attempt+1:1;
  let plan;
  try{plan=makePlan({binding,blueprint,seeds,runId,createdAt:ctx.now,attempt,parentRunId:parent?.id??null,audioRequired});}
  catch{ctx.fail("AUTOQA_PLAN_INVALID","蓝图或预登记的三个可复现种子无效",422);}
  ctx.db.prepare(`INSERT INTO gf_autoqa_runs
    (id,tenant_id,owner_epoch,project_id,version_id,build_sha,ruleset_id,artifact_id,attempt,
      parent_id,state,plan,report,receipt,recorder_id,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    runId,p.tenantId,p.ownerEpoch,p.id,p.versionId,p.buildSha256,p.rulesetId,binding.artifactId,attempt,
    parent?.id??null,"NEEDS_CAPTURE",canonical(plan),null,null,ctx.actor.userId,ctx.now);
  return {run:view(rowFor(ctx.db,runId))};
}
const reasonFor=Object.freeze({
  BROWSER_UNAVAILABLE:"配置可启动的 Chromium 和独立签名采集器，用相同计划重采。",
  CAPTURE_TIMEOUT:"核对浏览器、字体与运行时后，在相同构建和种子上重采。",
  COLLECTOR_FAILED:"先修复环境或可见读数采集；未采得证据不能给作品低分。",
  SCREENSHOT_FAILED:"确认捕获权限及磁盘预算，保留同一版本并重采真实画面。",
  AUDIO_CAPTURE_UNAVAILABLE:"专用 PulseAudio 数字输出采不到 PCM；重新配置浏览器音频与监视器，不给作品记低分。",
});

export function handle(ctx,action,b={}){
  if(!ctx.actor||!readRoles.has(ctx.actor.role))ctx.fail("AUTOQA_FORBIDDEN","当前角色没有 QA 权限",403);
  if(!isObject(b)||!isId(ctx.actor.userId)||!isId(ctx.actor.tenantId)||!int(ctx.now,0,Number.MAX_SAFE_INTEGER))
    ctx.fail("AUTOQA_BAD_INPUT","请求或身份格式无效",422);
  const p=project(ctx,b.projectId);
  if(action==="autoqa.list"){
    const rows=ctx.db.prepare(`SELECT * FROM gf_autoqa_runs WHERE project_id=? AND tenant_id=? AND owner_epoch=?
      ORDER BY created_at DESC,attempt DESC LIMIT 40`).all(p.id,p.tenantId,p.ownerEpoch);
    return {runs:rows.map(row=>view(row,false))};
  }
  if(action==="autoqa.create"){
    requireRole(ctx,planRoles);
    if(!isId(b.versionId)||!isId(b.artifactId)||!isHash(b.buildSha256)||!isId(b.rulesetId))
      ctx.fail("AUTOQA_BAD_INPUT","需要版本、规则、工件 ID 与构建 SHA-256",422);
    if(b.audioRequired!==undefined&&typeof b.audioRequired!=="boolean")
      ctx.fail("AUTOQA_BAD_INPUT","audioRequired 必须是真假值",422);
    const binding={tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:b.versionId,
      artifactId:b.artifactId,buildSha256:b.buildSha256,rulesetId:b.rulesetId};
    checkActive(ctx,p,binding);
    if(ctx.db.prepare(`SELECT 1 FROM gf_autoqa_runs WHERE tenant_id=? AND project_id=? AND owner_epoch=? AND
      version_id=? AND build_sha=? AND ruleset_id=?`).get(p.tenantId,p.id,p.ownerEpoch,p.versionId,p.buildSha256,p.rulesetId)){
      ctx.fail("AUTOQA_ALREADY_PLANNED","已锁定此版本 QA；只允许从采证失败记录重试",409);
    }
    if(typeof ctx.resolveAutoQaInput!=="function")ctx.fail("AUTOQA_NOT_CONFIGURED","没有可信蓝图/账本解析器",409);
    const inputs=ctx.resolveAutoQaInput(binding);
    if(!isObject(inputs)||!isObject(inputs.blueprint)||!Array.isArray(inputs.seeds))
      ctx.fail("AUTOQA_EVIDENCE_UNBOUND","没有找到可信构建或预登记种子",409);
    if(inputs.sourceDigest!==undefined&&inputs.sourceDigest!==digest(inputs.blueprint))
      ctx.fail("AUTOQA_EVIDENCE_UNBOUND","输入蓝图摘要与核验制品不一致",409);
    return insert(ctx,p,binding,inputs.blueprint,inputs.seeds,null,ctx.requireAutoQaAudio===true||b.audioRequired===true);
  }
  const row=ownedRun(ctx,p,b.runId);
  if(action==="autoqa.get")return {run:view(row)};
  if(action==="autoqa.evidence"){
    const report=lookupReport(ctx.db,row.id);
    if(!report)ctx.fail("AUTOQA_NOT_FOUND","此作业没有已验采证",404);
    return {receipt:parse(row.receipt),receiptSha256:report.receiptSha256};
  }
  if(action==="autoqa.rework"){
    const report=lookupReport(ctx.db,row.id);
    if(!report||report.status!=="REWORK_RECOMMENDED")ctx.fail("AUTOQA_REWORK_NOT_READY","没有可以复盘的实包质量问题",409);
    return {rework:{runId:row.id,scope:CAPTURE_SCOPE,buildSha256:row.build_sha,versionId:row.version_id,
      findings:report.findings,mismatches:report.mismatches,requiresNewVersion:true,humanAction:"REVIEW_AND_AUTHORIZE_REWORK"}};
  }
  const plan=parse(row.plan);
  checkActive(ctx,p,plan.binding);
  if(action==="autoqa.retry"){
    requireRole(ctx,planRoles);
    if(row.state!=="RETRY_INFRA"||row.attempt>=3)ctx.fail("AUTOQA_RETRY_NOT_ALLOWED","只允许有限次数的同包采证重试",409);
    if(ctx.db.prepare("SELECT 1 FROM gf_autoqa_runs WHERE parent_id=?").get(row.id)) {
      ctx.fail("AUTOQA_RETRY_NOT_ALLOWED","此失败记录已派过重采",409);
    }
    return insert(ctx,p,plan.binding,plan.blueprint,plan.seeds,row,plan.audioRequired===true);
  }
  if(action==="autoqa.submit"){
    requireRole(ctx,submitRoles);
    if(row.state!=="NEEDS_CAPTURE")ctx.fail("AUTOQA_CAPTURE_LOCKED","此作业已有不可变采证回执",409);
    if(typeof ctx.resolveAutoQaVerificationKey!=="function"&&!ctx.autoQaVerificationKey) {
      ctx.fail("AUTOQA_NOT_CONFIGURED","尚未配置可信独立采集签名公钥",409);
    }
    const keyId=b.receipt?.signature?.keyId;
    const key=isHash(keyId)&& (typeof ctx.resolveAutoQaVerificationKey==="function"?
      ctx.resolveAutoQaVerificationKey(keyId,plan.binding):ctx.autoQaVerificationKey);
    let verified;
    try{verified=verifyReceipt(b.receipt,{plan,verificationKey:key,now:ctx.now});}
    catch(e){
      if(e instanceof ReceiptError || e instanceof TypeError || e instanceof RangeError)
        ctx.fail("AUTOQA_RECEIPT_UNVERIFIED","签名、同包绑定或真实 PNG 证据无效",422);
      throw e;
    }
    const failure=verified.manifest.failure;
    let measured=failure?{
      status:row.attempt>=3?"NEEDS_ATTENTION":"RETRY_INFRA",scope:CAPTURE_SCOPE,
      machineScore:null,failureCodes:[failure.code],findings:[{code:failure.code,title:"采证未完成",next:reasonFor[failure.code]}],
      metrics:null,notMeasured:["browser_gameplay","human_fun","platform_or_legal_approval"],
    }:evaluateCapture(plan,verified.manifest.runs);
    const audio=verified.audio;
    if(!failure&&audio?.status==="RETRY_INFRA"&&measured.status!=="REWORK_RECOMMENDED"){
      measured={...measured,status:row.attempt>=3?"NEEDS_ATTENTION":"RETRY_INFRA",
        machineScore:null,failureCodes:[...audio.failureCodes],findings:[...audio.findings]};
    }else if(!failure&&audio?.status==="REWORK_RECOMMENDED"){
      measured={...measured,status:"REWORK_RECOMMENDED",failureCodes:[...new Set([...measured.failureCodes,...audio.failureCodes])],
        findings:[...measured.findings,...audio.findings]};
    }
    if(audio?.status==="PASS"||audio?.status==="REWORK_RECOMMENDED"&&audio.measures)
      measured.notMeasured=measured.notMeasured.filter(k=>k!=="audio_causality");
    const report={...measured,runId:row.id,binding:plan.binding,sourceDigest:plan.sourceDigest,
      planSha256:digest(plan),observedAt:verified.manifest.observedAt,browser:verified.manifest.browser,
      evidenceSha256:verified.evidenceSha256,receiptSha256:verified.receiptSha256,
      frameHashes:verified.frameHashes,audio:audio??null,audioHashes:verified.audioHashes??[],
      adjudication:"INDEPENDENT_REVIEW_REQUIRED",
      externalReleaseStatus:"UNVERIFIED"};
    const result=ctx.db.prepare("UPDATE gf_autoqa_runs SET state=?,report=?,receipt=? WHERE id=? AND state='NEEDS_CAPTURE'")
      .run(report.status,canonical(report),canonical(b.receipt),row.id);
    if(result.changes!==1)ctx.fail("AUTOQA_CAPTURE_LOCKED","作业已被同时写入",409);
    return {run:view(rowFor(ctx.db,row.id))};
  }
  ctx.fail("AUTOQA_UNKNOWN_ACTION","未知 QA 工步",404);
}
