import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const deliveryKinds = Object.freeze(['FULL_PROJECT', 'PLAYABLE_PACKAGE', 'SOURCE_EXCERPT']);
export const materialTypes = Object.freeze(['SOURCE_EXCERPT', 'PLAY_SCREENSHOTS', 'USER_MANUAL', 'SOFTWARE_INFO', 'ASSET_LICENSES', 'PRIVACY_NOTICE', 'USER_TERMS']);
export const actions = Object.freeze(['delivery.register', 'delivery.grant', 'delivery.ticket', 'delivery.redeem', 'delivery.revoke', 'delivery.list', 'materials.register', 'materials.prepare', 'materials.list']);
export const sensitiveResponses = Object.freeze(['delivery.ticket', 'delivery.redeem']);
const MAX_BYTES = 2 * 1024 * 1024;
const TICKET_MS = 5 * 60_000;
const MAX_GRANT_MS = 24 * 60 * 60_000;
const defaultGrantMs = 60 * 60_000;
const purposes = {
  FULL_PROJECT: new Set(['OWNER_EXPORT', 'AUTHORIZED_BUILD', 'AUTHORIZED_HANDOFF']),
  PLAYABLE_PACKAGE: new Set(['INTERNAL_REVIEW', 'OWNER_EXPORT', 'AUTHORIZED_HANDOFF']),
  SOURCE_EXCERPT: new Set(['SUBMISSION_PREP', 'INTERNAL_REVIEW']),
};
const materialReadRoles = new Set(['owner','operator','reviewer','auditor']);
const materialWriteRoles = new Set(['owner','operator']);
const allowedState = new Set(['APPROVED_SELF','APPROVED_LISTING','APPROVED_PROTOTYPE','SELF_USE_APPROVED','APPROVED_RUANZHU','RUANZHU_BUILDING','READY_FOR_SUBMIT','APPROVED_RELEASE','COMMERCIAL_APPROVED']);
const hash = value => createHash('sha256').update(value).digest('hex');
const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value);
const filenameOK = value => typeof value === 'string' && /^(?!\.)(?!.*\.\.)[\p{L}\p{N}_. -]{1,160}$/u.test(value);
const sql = (ctx, source) => ctx.db.prepare(source);
const err = (ctx, code, message, status = 409) => ctx.fail(code, message, status);
const actorOK = a => a && id(a.tenantId) && id(a.userId) && typeof a.role === 'string';

export function install(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_artifacts (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, tenant_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL CHECK(owner_epoch>0),
      version_id TEXT NOT NULL CHECK(length(version_id)>0), build_sha TEXT NOT NULL CHECK(length(build_sha)=64), kind TEXT NOT NULL CHECK(kind IN ('FULL_PROJECT','PLAYABLE_PACKAGE','SOURCE_EXCERPT','MATERIAL_INPUT')),
      material_type TEXT, filename TEXT NOT NULL, content_sha TEXT NOT NULL CHECK(length(content_sha)=64),
      content BLOB NOT NULL CHECK(length(content)>0), source_sha TEXT, source_lines INTEGER, ranges TEXT,
      registered_by TEXT NOT NULL, created_at INTEGER NOT NULL,
      CHECK((kind='MATERIAL_INPUT')=(material_type IS NOT NULL)),
      CHECK((kind='SOURCE_EXCERPT')=(ranges IS NOT NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS delivery_artifacts_project ON delivery_artifacts(project_id,owner_epoch,build_sha);
    CREATE TRIGGER IF NOT EXISTS delivery_artifacts_immutable_update BEFORE UPDATE ON delivery_artifacts BEGIN SELECT RAISE(ABORT,'immutable delivery artifact'); END;
    CREATE TRIGGER IF NOT EXISTS delivery_artifacts_immutable_delete BEFORE DELETE ON delivery_artifacts BEGIN SELECT RAISE(ABORT,'immutable delivery artifact'); END;
    CREATE TABLE IF NOT EXISTS delivery_grants (
      id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL REFERENCES delivery_artifacts(id), project_id TEXT NOT NULL,
      owner_tenant TEXT NOT NULL, owner_epoch INTEGER NOT NULL CHECK(owner_epoch>0), version_id TEXT NOT NULL CHECK(length(version_id)>0), build_sha TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('FULL_PROJECT','PLAYABLE_PACKAGE','SOURCE_EXCERPT')),
      recipient_tenant TEXT NOT NULL, recipient_user TEXT NOT NULL, purpose TEXT NOT NULL, issuer_user TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK(expires_at>created_at), revoked_at INTEGER, revoke_reason TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS delivery_grants_history ON delivery_grants(project_id,recipient_tenant,recipient_user,kind);
    CREATE TABLE IF NOT EXISTS delivery_tickets (
      grant_id TEXT PRIMARY KEY REFERENCES delivery_grants(id), token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash)=64),
      issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK(expires_at>issued_at), consumed_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS delivery_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, project_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL, version_id TEXT NOT NULL CHECK(length(version_id)>0), build_sha TEXT NOT NULL,
      actor_user TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS delivery_audit_project ON delivery_audit(project_id,seq);
    CREATE TRIGGER IF NOT EXISTS delivery_audit_append_only_update BEFORE UPDATE ON delivery_audit BEGIN SELECT RAISE(ABORT,'append-only delivery audit'); END;
    CREATE TRIGGER IF NOT EXISTS delivery_audit_append_only_delete BEFORE DELETE ON delivery_audit BEGIN SELECT RAISE(ABORT,'append-only delivery audit'); END;
    CREATE TABLE IF NOT EXISTS delivery_materials (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, tenant_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      version_id TEXT NOT NULL CHECK(length(version_id)>0), build_sha TEXT NOT NULL, snapshot_sha TEXT NOT NULL CHECK(length(snapshot_sha)=64),
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, body TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS delivery_materials_immutable_update BEFORE UPDATE ON delivery_materials BEGIN SELECT RAISE(ABORT,'immutable material checklist'); END;
    CREATE TRIGGER IF NOT EXISTS delivery_materials_immutable_delete BEFORE DELETE ON delivery_materials BEGIN SELECT RAISE(ABORT,'immutable material checklist'); END;
  `);
  // Early staging records without authenticated version binding remain inaccessible.
  for (const name of ['delivery_artifacts','delivery_grants','delivery_audit','delivery_materials']) {
    if (!db.prepare(`PRAGMA table_info(${name})`).all().some(r=>r.name==='version_id'))
      db.exec(`ALTER TABLE ${name} ADD COLUMN version_id TEXT NOT NULL DEFAULT ''`);
  }
}

function requireRole(ctx, roles) {
  if (!roles.has(ctx.actor.role)) err(ctx,'FORBIDDEN','Action is not allowed for this role',403);
}
function requireOwner(ctx) { if (ctx.actor.role!=='owner') err(ctx,'FORBIDDEN','Project owner approval is required',403); }
function project(ctx, projectId, owned = true) {
  if (!id(projectId)) err(ctx,'BAD_INPUT','A project ID is required',422);
  if (typeof ctx.resolveProject !== 'function') err(ctx,'PROJECT_AUTHORITY_UNAVAILABLE','Project authority is unavailable',503);
  const p=ctx.resolveProject(projectId);
  if (!p || p.id!==projectId || !id(p.tenantId) || !Number.isSafeInteger(p.ownerEpoch) || p.ownerEpoch<1 || (owned && p.tenantId!==ctx.actor.tenantId)) err(ctx,'NOT_FOUND','Project is not available to this actor',404);
  return p;
}
function boundProject(ctx, body) {
  const p=project(ctx,body.projectId);
  if (!id(p.versionId) || (body.versionId!==undefined && body.versionId!==p.versionId)) err(ctx,'VERSION_MISMATCH','Select the current authenticated project version',409);
  if (!isHash(body.buildSha256) || p.buildSha256!==body.buildSha256) err(ctx,'BUILD_MISMATCH','Select the current immutable build',409);
  if (!(ctx.deliveryApproved ? ctx.deliveryApproved(p) === true : allowedState.has(p.state))) err(ctx,'INVALID_STATE','Current build is not approved for controlled delivery',409);
  return p;
}
function checkScope(ctx,p,stage,kind) {
  // Coordinator/marketplace performs its authoritative freeze check inside the same write transaction.
  ctx.assertDeliveryAllowed?.(p,{stage,kind});
}
function audit(ctx,p,event,detail) {
  const r=sql(ctx,'INSERT INTO delivery_audit(event,project_id,tenant_id,owner_epoch,version_id,build_sha,actor_user,at,detail) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(event,p.id,p.tenantId,p.ownerEpoch,p.versionId,p.buildSha256,ctx.actor.userId,ctx.now,JSON.stringify(detail));
  return Number(r.lastInsertRowid);
}
function decode(ctx,b) {
  if (!isHash(b.sha256) || !filenameOK(b.filename) || typeof b.base64!=='string' || b.base64.length<4 || b.base64.length>4*Math.ceil(MAX_BYTES/3) || !/^[A-Za-z0-9+/]+={0,2}$/u.test(b.base64) || b.base64.length%4!==0) err(ctx,'BAD_INPUT','Provide a safe filename, content SHA-256 and canonical base64 bytes',422);
  const content=Buffer.from(b.base64,'base64');
  if (!content.length || content.length>MAX_BYTES || content.toString('base64')!==b.base64 || hash(content)!==b.sha256) err(ctx,'ARTIFACT_HASH_MISMATCH','Artifact bytes do not match their SHA-256',422);
  return content;
}
function checkedRanges(ctx,b) {
  const n=b.sourceLineCount;
  if (!isHash(b.sourceSnapshotSha256) || !Number.isSafeInteger(n) || n<2 || n>2_000_000 || !Array.isArray(b.sourceRanges) || b.sourceRanges.length<1 || b.sourceRanges.length>64) err(ctx,'BAD_INPUT','A source snapshot and bounded global line ranges are required for an excerpt',422);
  const ranges=b.sourceRanges.map(r=>{
    if (!r || !Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || r.start<1 || r.end>n || r.end<r.start) err(ctx,'BAD_INPUT','Invalid source line range',422);
    return [r.start,r.end];
  }).sort((a,b)=>a[0]-b[0] || a[1]-b[1]);
  if (coverage(ranges)>=n) err(ctx,'FULL_PROJECT_REQUIRED','This excerpt reveals the complete source snapshot',422);
  return ranges;
}
function coverage(ranges) {
  let n=0,end=0;
  for (const [start,stop] of [...ranges].sort((a,b)=>a[0]-b[0] || a[1]-b[1])) {
    if (stop<=end) continue;
    n+=stop-Math.max(start,end+1)+1;
    end=stop;
  }
  return n;
}
const rowMeta = row => ({ id:row.id,projectId:row.project_id,versionId:row.version_id,buildSha256:row.build_sha,kind:row.kind,sha256:row.content_sha,filename:row.filename,bytes:row.length,materialType:row.material_type ?? undefined,sourceSnapshotSha256:row.source_sha ?? undefined,createdAt:row.created_at });
const artifactQuery='SELECT *,length(content) length FROM delivery_artifacts';
const artifact = (ctx,id) => sql(ctx,artifactQuery+' WHERE id=?').get(id);
function assertArtifact(ctx,a,p) {
  if (!a || a.project_id!==p.id || a.tenant_id!==p.tenantId || a.owner_epoch!==p.ownerEpoch || a.version_id!==p.versionId || a.build_sha!==p.buildSha256) err(ctx,'NOT_FOUND','Artifact is not available for the current project version',404);
}
function saveArtifact(ctx,b,materialType) {
  const p=boundProject(ctx,b);
  const kind=materialType?'MATERIAL_INPUT':b.kind;
  if (!materialType && !deliveryKinds.includes(kind)) err(ctx,'BAD_INPUT','Unknown delivery class',422);
  const data=decode(ctx,b);
  const ranges=kind==='SOURCE_EXCERPT'?checkedRanges(ctx,b):null;
  if (kind==='FULL_PROJECT' && !isHash(b.sourceSnapshotSha256)) err(ctx,'BAD_INPUT','Full-project registration requires a source snapshot SHA-256',422);
  const source=kind==='FULL_PROJECT'||kind==='SOURCE_EXCERPT'?b.sourceSnapshotSha256:null;
  if (!materialType) {
    if (typeof ctx.verifyArtifact!=='function') err(ctx,'ARTIFACT_VERIFIER_UNAVAILABLE','Authoritative artifact verification is unavailable',503);
    if (ctx.verifyArtifact({project:p,kind,filename:b.filename,sha256:b.sha256,bytes:data,sourceSnapshotSha256:source,sourceLineCount:ranges?b.sourceLineCount:null,sourceRanges:ranges?.map(([start,end])=>({start,end}))})!==true) err(ctx,'ARTIFACT_NOT_VERIFIED','Payload is not verified against the registered build or source snapshot',422);
  }
  const artifactId=randomUUID();
  sql(ctx,'INSERT INTO delivery_artifacts(id,project_id,tenant_id,owner_epoch,version_id,build_sha,kind,material_type,filename,content_sha,content,source_sha,source_lines,ranges,registered_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(artifactId,p.id,p.tenantId,p.ownerEpoch,p.versionId,p.buildSha256,kind,materialType??null,b.filename,b.sha256,data,source,ranges?b.sourceLineCount:null,ranges?JSON.stringify(ranges):null,ctx.actor.userId,ctx.now);
  audit(ctx,p,materialType?'MATERIAL_INPUT_RETAINED':'DELIVERY_ARTIFACT_REGISTERED',{artifactId,kind,sha256:b.sha256,...(materialType?{materialType}:{})});
  return {artifact:rowMeta(artifact(ctx,artifactId)),...(materialType?{validation:'HASH_AND_VERSION_BOUND_ONLY'}:{})};
}
function grant(ctx,b) {
  requireOwner(ctx);
  const p=boundProject(ctx,b);
  if (!id(b.artifactId) || !id(b.recipientTenantId) || !id(b.recipientUserId)) err(ctx,'BAD_INPUT','A project, artifact and explicit recipient are required',422);
  if (b.recipientTenantId!==p.tenantId) err(ctx,'CROSS_TENANT_DELIVERY_NOT_ENABLED','External grants require a verified ownership and delivery workflow',403);
  if (ctx.verifyRecipient && ctx.verifyRecipient({tenantId:b.recipientTenantId,userId:b.recipientUserId})!==true) err(ctx,'NOT_FOUND','Recipient is not active in the owning tenant',404);
  const a=artifact(ctx,b.artifactId);assertArtifact(ctx,a,p);
  if (!deliveryKinds.includes(a.kind) || !purposes[a.kind]?.has(b.purpose)) err(ctx,'BAD_INPUT','The artifact cannot be granted for this purpose',422);
  checkScope(ctx,p,'grant',a.kind);
  const ttlMs=b.ttlMs??defaultGrantMs;
  if (!Number.isSafeInteger(ttlMs) || ttlMs<1000 || ttlMs>MAX_GRANT_MS) err(ctx,'BAD_INPUT','Grant validity must be between one second and 24 hours',422);
  if (a.kind==='SOURCE_EXCERPT') {
    const history=sql(ctx,'SELECT a.source_lines,a.ranges FROM delivery_grants g JOIN delivery_artifacts a ON a.id=g.artifact_id WHERE g.project_id=? AND g.recipient_tenant=? AND a.source_sha=? AND g.kind=?')
      .all(p.id,b.recipientTenantId,a.source_sha,'SOURCE_EXCERPT');
    const ranges=JSON.parse(a.ranges);
    for (const record of history) {
      if (record.source_lines!==a.source_lines) err(ctx,'SOURCE_SCOPE_UNKNOWN','Historic source coverage is inconsistent; hold delivery');
      ranges.push(...JSON.parse(record.ranges));
    }
    if (coverage(ranges)>=a.source_lines) err(ctx,'FULL_PROJECT_REQUIRED','Combined source excerpts disclose the complete snapshot',422);
  }
  const grantId=randomUUID(), expiresAt=ctx.now+ttlMs;
  const sequence=audit(ctx,p,'DELIVERY_GRANTED',{artifactId:a.id,grantId,kind:a.kind,contentSha256:a.content_sha,recipientTenantId:b.recipientTenantId,recipientUserId:b.recipientUserId,purpose:b.purpose,expiresAt});
  sql(ctx,'INSERT INTO delivery_grants (id,artifact_id,project_id,owner_tenant,owner_epoch,version_id,build_sha,kind,recipient_tenant,recipient_user,purpose,issuer_user,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(grantId,a.id,p.id,p.tenantId,p.ownerEpoch,p.versionId,p.buildSha256,a.kind,b.recipientTenantId,b.recipientUserId,b.purpose,ctx.actor.userId,ctx.now,expiresAt);
  return {grant:{id:grantId,artifactId:a.id,kind:a.kind,versionId:p.versionId,buildSha256:p.buildSha256,recipientTenantId:b.recipientTenantId,recipientUserId:b.recipientUserId,purpose:b.purpose,expiresAt,auditSequence:sequence}};
}
function activeRecipient(ctx,g,expectedTokenStage) {
  const unavailable=()=>err(ctx,'DELIVERY_UNAVAILABLE','Delivery cannot be accessed by this actor or is no longer available',403);
  if (!g || g.recipient_tenant!==ctx.actor.tenantId || g.recipient_user!==ctx.actor.userId || g.revoked_at!==null || g.expires_at<=ctx.now) unavailable();
  if (ctx.verifyRecipient && ctx.verifyRecipient({tenantId:ctx.actor.tenantId,userId:ctx.actor.userId})!==true) unavailable();
  const p=ctx.resolveProject?.(g.project_id);
  if (!p || p.id!==g.project_id || p.tenantId!==g.owner_tenant || p.ownerEpoch!==g.owner_epoch || !id(p.versionId) || p.versionId!==g.version_id || p.buildSha256!==g.build_sha || !(ctx.deliveryApproved ? ctx.deliveryApproved(p)===true : allowedState.has(p.state))) unavailable();
  checkScope(ctx,p,expectedTokenStage,g.kind);
  return p;
}
function ticket(ctx,b) {
  if (!id(b.grantId)) err(ctx,'BAD_INPUT','Grant ID is required',422);
  const g=sql(ctx,'SELECT * FROM delivery_grants WHERE id=?').get(b.grantId);
  const p=activeRecipient(ctx,g,'ticket');
  const old=sql(ctx,'SELECT * FROM delivery_tickets WHERE grant_id=?').get(g.id);
  if (old && old.consumed_at!==null) err(ctx,'DELIVERY_UNAVAILABLE','This grant has already been redeemed',403);
  const token=randomBytes(32).toString('base64url'), expiresAt=Math.min(g.expires_at,ctx.now+TICKET_MS);
  audit(ctx,p,'DELIVERY_TICKET_ISSUED',{grantId:g.id,expiresAt});
  sql(ctx,'INSERT INTO delivery_tickets(grant_id,token_hash,issued_at,expires_at) VALUES(?,?,?,?) ON CONFLICT(grant_id) DO UPDATE SET token_hash=excluded.token_hash,issued_at=excluded.issued_at,expires_at=excluded.expires_at WHERE consumed_at IS NULL')
    .run(g.id,hash(token),ctx.now,expiresAt);
  return {token,expiresAt,grantId:g.id};
}
function redeem(ctx,b) {
  if (typeof b.token!=='string' || !/^[A-Za-z0-9_-]{43}$/u.test(b.token)) err(ctx,'DELIVERY_UNAVAILABLE','Delivery cannot be accessed by this actor or is no longer available',403);
  const t=sql(ctx,'SELECT * FROM delivery_tickets WHERE token_hash=?').get(hash(b.token));
  if (!t || t.consumed_at!==null || t.expires_at<=ctx.now) err(ctx,'DELIVERY_UNAVAILABLE','Delivery cannot be accessed by this actor or is no longer available',403);
  const g=sql(ctx,'SELECT * FROM delivery_grants WHERE id=?').get(t.grant_id);
  const p=activeRecipient(ctx,g,'redeem');
  const a=artifact(ctx,g.artifact_id);assertArtifact(ctx,a,p);
  const payload=Buffer.from(a.content);
  if (a.kind!==g.kind || hash(payload)!==a.content_sha) err(ctx,'ARTIFACT_INTEGRITY_ERROR','Stored payload integrity could not be verified',503);
  const receiptId=randomUUID();
  audit(ctx,p,'DELIVERY_REDEEMED',{receiptId,grantId:g.id,artifactId:a.id,kind:g.kind,contentSha256:a.content_sha});
  if (sql(ctx,'UPDATE delivery_tickets SET consumed_at=? WHERE grant_id=? AND consumed_at IS NULL AND expires_at>?').run(ctx.now,g.id,ctx.now).changes!==1) err(ctx,'DELIVERY_UNAVAILABLE','Delivery cannot be accessed by this actor or is no longer available',403);
  return {receiptId,artifact:{...rowMeta(a),base64:payload.toString('base64')}};
}
function revoke(ctx,b) {
  requireOwner(ctx);
  if (!id(b.grantId) || typeof b.reason!=='string' || !b.reason.trim() || b.reason.length>500) err(ctx,'BAD_INPUT','Grant and revocation reason are required',422);
  const g=sql(ctx,'SELECT * FROM delivery_grants WHERE id=?').get(b.grantId);
  if (!g || g.owner_tenant!==ctx.actor.tenantId) err(ctx,'NOT_FOUND','Grant not available',404);
  const p=project(ctx,g.project_id);
  if (p.ownerEpoch!==g.owner_epoch||!id(g.version_id)) err(ctx,'NOT_FOUND','Grant not available',404);
  if (g.revoked_at!==null) return {grantId:g.id,revokedAt:g.revoked_at};
  audit(ctx,{...p,versionId:g.version_id,buildSha256:g.build_sha},'DELIVERY_REVOKED',{grantId:g.id,artifactId:g.artifact_id,reason:b.reason.trim()});
  sql(ctx,'UPDATE delivery_grants SET revoked_at=?,revoke_reason=? WHERE id=? AND revoked_at IS NULL').run(ctx.now,b.reason.trim(),g.id);
  return {grantId:g.id,revokedAt:ctx.now};
}
function list(ctx,b) {
  const p=project(ctx,b.projectId);
  const exportView=ctx.actor.role==='owner'||ctx.actor.role==='auditor';
  const fields='id,artifact_id AS artifactId,version_id AS versionId,build_sha AS buildSha256,kind,recipient_tenant AS recipientTenantId,recipient_user AS recipientUserId,purpose,expires_at AS expiresAt,revoked_at AS revokedAt';
  const grants=sql(ctx,`SELECT ${fields} FROM delivery_grants WHERE project_id=? AND owner_epoch=? AND version_id=? AND build_sha=? ${exportView?'':'AND recipient_user=? AND recipient_tenant=?'} ORDER BY created_at DESC,id LIMIT 200`)
    .all(p.id,p.ownerEpoch,p.versionId??'- unavailable -',p.buildSha256??'',...(exportView?[]:[ctx.actor.userId,ctx.actor.tenantId]));
  const artifacts=exportView?sql(ctx,'SELECT id,project_id,version_id,build_sha,kind,material_type,filename,content_sha,source_sha,length(content) length,created_at FROM delivery_artifacts WHERE project_id=? AND owner_epoch=? AND version_id=? AND build_sha=? ORDER BY created_at DESC,id LIMIT 200').all(p.id,p.ownerEpoch,p.versionId??'- unavailable -',p.buildSha256??'').map(rowMeta):[];
  return {projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,artifacts,grants};
}

// Historical grants include authorization before download. Revocation/expiry never decreases these totals.
export function deliveryHistory(db,projectId) {
  const counts={FULL_PROJECT:0,PLAYABLE_PACKAGE:0,SOURCE_EXCERPT:0};
  for (const row of db.prepare('SELECT kind, count(*) count FROM delivery_grants WHERE project_id=? GROUP BY kind').all(projectId)) counts[row.kind] = Number(row.count);
  const latest = db.prepare("SELECT coalesce(max(seq),0) sequence FROM delivery_audit WHERE project_id=? AND event='DELIVERY_GRANTED'").get(projectId);
  const sequence=Number(latest.sequence);
  return {counts,sequence,watermark:sequence,fullProjectGrants:counts.FULL_PROJECT};
}

function materialPrepare(ctx,b) {
  requireRole(ctx,materialWriteRoles);
  const p=boundProject(ctx,b);
  if (!Array.isArray(b.inputs) || b.inputs.length>materialTypes.length) err(ctx,'BAD_INPUT','Send a bounded list of material references',422);
  const seen=new Set();const inputs=[];
  for (const it of b.inputs) {
    if (!it||!materialTypes.includes(it.type)||!id(it.artifactId)||seen.has(it.type)) err(ctx,'BAD_INPUT','Each expected material type can have one explicit artifact',422);
    const a=artifact(ctx,it.artifactId);assertArtifact(ctx,a,p);
    if (it.type==='SOURCE_EXCERPT'?a.kind!=='SOURCE_EXCERPT':a.kind!=='MATERIAL_INPUT'||a.material_type!==it.type) err(ctx,'BAD_INPUT','Artifact has a different disclosure scope or material category',422);
    if (hash(Buffer.from(a.content))!==a.content_sha) err(ctx,'ARTIFACT_INTEGRITY_ERROR','Stored material digest could not be verified',503);
    seen.add(it.type);
    inputs.push({type:it.type,artifactId:a.id,filename:a.filename,sha256:a.content_sha,bytes:a.length});
  }
  inputs.sort((a,b)=>materialTypes.indexOf(a.type)-materialTypes.indexOf(b.type));
  const missing=materialTypes.filter(t=>!seen.has(t));
  const body={projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,ownerEpoch:p.ownerEpoch,inputs,missing,
    status:missing.length?'DRAFT_WITH_GAPS':'READY_FOR_HUMAN_REVIEW',submission:'NOT_SUBMITTED',registration:'NOT_VERIFIED',channelAcceptance:'NOT_VERIFIED'};
  const digest=hash(JSON.stringify(body)), materialId=randomUUID();
  sql(ctx,'INSERT INTO delivery_materials(id,project_id,tenant_id,owner_epoch,version_id,build_sha,snapshot_sha,created_by,created_at,body) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(materialId,p.id,p.tenantId,p.ownerEpoch,p.versionId,p.buildSha256,digest,ctx.actor.userId,ctx.now,JSON.stringify(body));
  audit(ctx,p,'MATERIAL_CHECKLIST_RECORDED',{materialId,snapshotSha256:digest,status:body.status,missing});
  return {checklist:{id:materialId,snapshotSha256:digest,...body}};
}

// Mutations run inside the coordinator's synchronous IMMEDIATE transaction. Never
// put ticket or redemption responses into a durable generic idempotency receipt.
export function handle(ctx,action,b) {
  if (!actorOK(ctx.actor) || !Number.isSafeInteger(ctx.now) || ctx.now<0) err(ctx,'FORBIDDEN','Active authenticated tenant actor is required',403);
  if (!b || typeof b!=='object' || Array.isArray(b)) err(ctx,'BAD_INPUT','Expected command object',422);
  switch(action) {
    case 'delivery.register': requireOwner(ctx); return saveArtifact(ctx,b);
    case 'delivery.grant': return grant(ctx,b);
    case 'delivery.ticket': return ticket(ctx,b);
    case 'delivery.redeem': return redeem(ctx,b);
    case 'delivery.revoke': return revoke(ctx,b);
    case 'delivery.list': return list(ctx,b);
    case 'materials.register':
      requireRole(ctx,materialWriteRoles);
      if (!materialTypes.includes(b.type)||b.type==='SOURCE_EXCERPT') err(ctx,'BAD_INPUT','Source extracts use verified delivery registration; other material input type is required',422);
      return saveArtifact(ctx,b,b.type);
    case 'materials.prepare': return materialPrepare(ctx,b);
    case 'materials.list': {
      requireRole(ctx,materialReadRoles);
      const p=project(ctx,b.projectId);
      const rows=sql(ctx,'SELECT id,snapshot_sha,body,created_at FROM delivery_materials WHERE project_id=? AND tenant_id=? AND owner_epoch=? AND version_id=? AND build_sha=? ORDER BY created_at DESC,id LIMIT 50')
        .all(p.id,p.tenantId,p.ownerEpoch,p.versionId??'- unavailable -',p.buildSha256??'');
      return {projectId:p.id,checklists:rows.map(r=>({id:r.id,snapshotSha256:r.snapshot_sha,recordedAt:r.created_at,...JSON.parse(r.body)}))};
    }
    default: err(ctx,'NOT_FOUND','Unknown delivery command',404);
  }
}
