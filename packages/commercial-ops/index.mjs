import {approvedPool} from '../commercial-isolation/index.mjs';

const operationalRoles=new Set(['owner','operator','auditor']);
const institutionRoles=new Set(['operator','auditor']);
const kinds=['H5_BUILD','CHROMIUM_CAPTURE','BUYER_PREVIEW'];
const safe=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(x);
const time=x=>Number.isSafeInteger(x)&&x>=0?x:null;
const bounded=x=>Number.isSafeInteger(x)&&x>=0?x:null;
const mode=x=>['STAGING','PRODUCTION','TEST','LIVE'].includes(x)?x:null;
const scopeMode=x=>['STAGING','PRODUCTION'].includes(x);
const json=(alias)=>`CASE WHEN json_valid(${alias}.body) THEN ${alias}.body ELSE '{}' END`;
const endpointAction='ops.summary';

export function install(db){
  // This projection owns only indexes. Every record comes from its original ledger.
  db.exec(`
    CREATE INDEX IF NOT EXISTS ops_iso_jobs_tenant_recent ON iso_jobs(tenant,event_time DESC,id);
    CREATE INDEX IF NOT EXISTS ops_iso_jobs_tenant_state_lease ON iso_jobs(tenant,state,lease_until);
    CREATE INDEX IF NOT EXISTS ops_iso_jobs_tenant_pool_lease ON iso_jobs(tenant,pool,state,lease_until);
    CREATE INDEX IF NOT EXISTS ops_iso_events_tenant_event_job ON iso_events(tenant,event,job,at DESC);
    CREATE INDEX IF NOT EXISTS ops_runner_jobs_tenant_state_recent ON commercial_runner_jobs(tenant_id,state,updated_at DESC,job_id);
    CREATE INDEX IF NOT EXISTS ops_preview_sessions_tenant_state_recent ON buyer_preview_sessions(tenant_id,state,created_at DESC,id);
    CREATE INDEX IF NOT EXISTS ops_preview_audit_tenant_session ON buyer_preview_audit(tenant_id,session_id,seq DESC);
    CREATE INDEX IF NOT EXISTS ops_gateway_tenant_state_recent ON comm_gateway_jobs(tenant,state,updated_at DESC,id);
    CREATE INDEX IF NOT EXISTS ops_market_orders_seller ON market_orders(seller_id,id);
    CREATE INDEX IF NOT EXISTS ops_market_orders_buyer ON market_orders(buyer_id,id);
    CREATE INDEX IF NOT EXISTS ops_market_receipts_instruction ON market_receipts(instruction_id);
    CREATE INDEX IF NOT EXISTS ops_market_audit_order_type_seq ON market_audit(order_id,type,seq DESC);
  `);
}
const knownJobState=s=>['QUEUED','LEASED','LEASE_EXPIRED','VERIFIED','REJECTED','STALE','INFRA_EXHAUSTED'].includes(s)?s:'UNCLASSIFIED';
const isolationWhere="(j.state IN ('REJECTED','STALE','INFRA_EXHAUSTED') OR (j.state='LEASED' AND j.lease_until<=?))";
const marketState=s=>['PENDING','UNKNOWN','SUCCEEDED','NOT_ACCEPTED'].includes(s)?s:'UNCLASSIFIED';
const marketKind=k=>['COLLECT','SELLER','PLATFORM','WARRANTY_HOLD','WARRANTY_RELEASE','REFUND'].includes(k)?k:'UNCLASSIFIED';
const poolStage=(ctx,p,valid)=>ctx.isolationEnabled!==true?'DISABLED':
  valid.length?'ATTESTED_POLICY':time(p.validUntil)!==null&&p.validUntil<=ctx.now?'ATTESTATION_EXPIRED':'UNVERIFIED_POLICY';

function isolationView(ctx,limit){
  const {db,now,actor:{tenantId:t}}=ctx;
  const configuredPools=Array.isArray(ctx.pools)?ctx.pools.filter(x=>safe(x?.id)):[];
  const policyContext={...ctx,pools:configuredPools};
  const knownPoolIds=new Set(),duplicatePoolIds=new Set();
  for(const p of configuredPools){if(knownPoolIds.has(p.id))duplicatePoolIds.add(p.id);else knownPoolIds.add(p.id);}
  const pools=configuredPools.filter(x=>Array.isArray(x.tenants)&&x.tenants.includes(t));
  // The authority is reviewed config, not a node heartbeat. Never infer reachable
  // or online from a pool declaration, a lease, or a previous signed result.
  const scopedPools=[...new Map(pools.map(x=>[x.id,x])).values()].sort((a,b)=>a.id.localeCompare(b.id));
  const acceptedAt=db.prepare(`SELECT MAX(e.at) AS at FROM iso_events e JOIN iso_jobs j ON j.id=e.job AND j.tenant=e.tenant
    WHERE e.tenant=? AND e.event='RECEIPT_VERIFIED' AND j.pool=? AND e.at<=?`);
  const tenantLeases=db.prepare("SELECT count(*) AS n FROM iso_jobs WHERE tenant=? AND pool=? AND state='LEASED' AND lease_until>?");
  const poolRows=scopedPools.slice(0,limit).map(p=>{
    const verifiedKinds=duplicatePoolIds.has(p.id)?[]:kinds.filter(kind=>approvedPool(policyContext,p.id,kind));
    return {poolId:p.id,runtime:['FIRECRACKER','KATA'].includes(p.runtime)?p.runtime:null,policy:poolStage(ctx,p,verifiedKinds),
      validUntil:time(p.validUntil),verifiedKinds,tenantActiveLeases:tenantLeases.get(t,p.id,now).n,
      latestTenantSignedReceiptAt:time(acceptedAt.get(t,p.id,now).at)};
  });
  const counts=db.prepare(`SELECT CASE WHEN state='LEASED' AND lease_until<=? THEN 'LEASE_EXPIRED' ELSE state END AS status,
    count(*) AS count FROM iso_jobs WHERE tenant=? GROUP BY status ORDER BY status`).all(now,t)
    .map(x=>({status:knownJobState(x.status),count:x.count}));
  const jobEvent=db.prepare(`SELECT event,at FROM iso_events WHERE tenant=? AND job=? AND at<=?
    AND event IN ('ENQUEUED','LEASED','LEASE_EXPIRED','OWNER_OR_BUILD_CHANGED','RECEIPT_VERIFIED') ORDER BY at DESC,n DESC LIMIT 1`);
  const jobs=db.prepare(`SELECT id,project,pool,kind,state,attempt,event_time,lease_until
    FROM iso_jobs WHERE tenant=? ORDER BY event_time DESC,id LIMIT ?`).all(t,limit).map(j=>{
    const e=jobEvent.get(t,j.id,now)??{};
    return {id:j.id,projectId:j.project,poolId:j.pool,kind:kinds.includes(j.kind)?j.kind:'UNCLASSIFIED',
      status:knownJobState(j.state==='LEASED'&&j.lease_until<=now?'LEASE_EXPIRED':j.state),attempt:j.attempt,
      at:time(j.event_time),leaseUntil:time(j.lease_until),auditEvent:e.event??null,auditAt:time(e.at)};
  });
  const runnerCounts=db.prepare(`SELECT count(*) AS total,coalesce(sum(enabled),0) AS enabled
    FROM commercial_runner_nodes WHERE tenant_id=?`).get(t);
  const runners=db.prepare(`SELECT runner_id AS id,enabled,registered_at AS registeredAt,
    (SELECT COUNT(*) FROM commercial_runner_jobs j WHERE j.tenant_id=n.tenant_id AND j.runner_id=n.runner_id
    AND j.state='RUNNING' AND j.lease_expires_at>?) AS activeLeases
    FROM commercial_runner_nodes n WHERE n.tenant_id=? ORDER BY registered_at DESC,runner_id LIMIT ?`).all(now,t,limit)
    .map(n=>({id:n.id,status:n.enabled===1?'REGISTERED':'DISABLED',registeredAt:time(n.registeredAt),activeLeases:n.activeLeases}));
  return {configured:ctx.isolationEnabled===true,poolCount:scopedPools.length,pools:poolRows,liveHealthVerified:false,
    jobCount:counts.reduce((n,v)=>n+v.count,0),counts,jobs,runnerCounts:{total:runnerCounts.total,enabled:runnerCounts.enabled},runners};
}

function institutionScope(ctx){
  const {institutionOps:p,actor,db}=ctx;
  if(!p||p.tenantId!==actor.tenantId||!safe(p.providerId)||!scopeMode(p.mode)||!institutionRoles.has(actor.role)||
    !Array.isArray(p.orderIds)||typeof ctx.authorizeInstitutionOps!=='function')return {orderIds:[],providerId:null,mode:null};
  const selected=[...new Set(p.orderIds.filter(safe))].slice(0,100);
  const order=db.prepare('SELECT id,seller_id,buyer_id FROM market_orders WHERE id=?');
  const orderIds=[];
  for(const id of selected){
    const o=order.get(id);
    if(o&&ctx.authorizeInstitutionOps({actor,orderId:id,sellerTenantId:o.seller_id,buyerTenantId:o.buyer_id})===true)orderIds.push(id);
  }
  return {orderIds,providerId:p.providerId,mode:p.mode};
}

function marketQueries(ctx,approved){
  const {db,actor:{tenantId:t}}=ctx;
  // For a delegated order, restrict each instruction to the approved institution
  // route. A local participant may see its own sanitized order history regardless.
  const params=[t,t,JSON.stringify(approved.orderIds),approved.providerId,approved.mode];
  const prefix=`WITH participants(id) AS (
      SELECT id FROM market_orders WHERE seller_id=? UNION SELECT id FROM market_orders WHERE buyer_id=?
    ), delegated(id) AS (SELECT value FROM json_each(?)),
    permitted(id,institution_only) AS (
      SELECT id,0 FROM participants UNION ALL SELECT d.id,1 FROM delegated d WHERE NOT EXISTS(SELECT 1 FROM participants p WHERE p.id=d.id)
    ), permitted_instructions AS (
      SELECT i.id,i.order_id,i.kind,i.state,i.body,a.prepared_at,a.mode AS institution_mode,
        (CASE WHEN b.instruction_id IS NOT NULL AND b.provider_id=a.provider_id AND b.mode=a.mode THEN 1 ELSE 0 END) AS signed_observation,
        s.created AS stripe_at,s.mode AS stripe_mode
      FROM permitted p JOIN market_instructions i ON i.order_id=p.id
      LEFT JOIN institution_settlement_attempts a ON a.instruction_id=i.id AND a.provider_id=json_extract(${json('i')},'$.providerId')
      LEFT JOIN institution_settlement_observations b ON b.instruction_id=a.instruction_id
      LEFT JOIN stripe_dispatch_attempts s ON s.instruction=i.id
      WHERE p.institution_only=0 OR (json_extract(${json('i')},'$.providerId')=? AND s.instruction IS NULL AND (a.mode IS NULL OR a.mode=?))
    )`;
  return {
    query(tail,...v){return db.prepare(prefix+' '+tail).all(...params,...v);},
    scope:approved.orderIds.length?'TENANT_AND_APPROVED_INSTITUTION_ORDERS':'TENANT',
  };
}
const latestReceiptSql=`(SELECT MAX(a.at_ms) FROM market_audit a WHERE a.order_id=i.order_id AND a.type='PAYMENT_RECEIPT_RECORDED'
  AND json_extract(CASE WHEN json_valid(a.details_json) THEN a.details_json ELSE '{}' END,'$.instructionId')=i.id)`;
function markReconcile(row){
  if(row.state==='UNKNOWN')return 'RECONCILE_REQUIRED';
  if(row.state!=='PENDING')return row.state==='SUCCEEDED'?'RECEIPT_ACCEPTED':'RECEIPT_NOT_ACCEPTED';
  if(row.prepared_at!==null||row.stripe_at!==null)return 'OUTCOME_UNCONFIRMED';
  return 'PENDING_NO_JOURNAL';
}
function reconciliation(ctx,m,limit){
  const {db,actor:{tenantId:t}}=ctx;
  const gateway=db.prepare(`SELECT id,purpose,state,updated_at AS at FROM comm_gateway_jobs
    WHERE tenant=? AND state IN ('DISPATCHED','RECONCILE') ORDER BY updated_at DESC,id LIMIT ?`).all(t,limit)
    .map(x=>({id:x.id,purpose:['CONCEPT','ART_ANCHOR','ART_VARIANT','PRODUCER_REVIEW'].includes(x.purpose)?x.purpose:'UNCLASSIFIED',
      status:x.state==='RECONCILE'?'RECONCILE_REQUIRED':'DISPATCH_RECORDED',at:time(x.at)}));
  const gatewayCount=db.prepare("SELECT count(*) AS n FROM comm_gateway_jobs WHERE tenant=? AND state IN ('DISPATCHED','RECONCILE')").get(t).n;
  const activeCount=m.query("SELECT count(*) AS n FROM permitted_instructions WHERE state IN ('PENDING','UNKNOWN')")[0].n;
  const marketList=(closed)=>{
    const final=closed?"'SUCCEEDED','NOT_ACCEPTED'":"'PENDING','UNKNOWN'";
    return m.query(`SELECT i.id,i.order_id,i.kind,i.state,i.prepared_at,i.institution_mode,i.signed_observation,i.stripe_at,i.stripe_mode,
      json_extract(${json('i')},'$.amountMinor') AS amount, json_extract(${json('i')},'$.currency') AS currency,
      json_extract(${json('i')},'$.createdAt') AS created_at,
      (SELECT count(*) FROM market_receipts r WHERE r.instruction_id=i.id AND r.provider_id=json_extract(${json('i')},'$.providerId')) AS receipts,
      ${latestReceiptSql} AS last_at
      FROM permitted_instructions i WHERE i.state IN (${final})
      ORDER BY coalesce(last_at,i.prepared_at,i.stripe_at,created_at,0) DESC,i.id LIMIT ?`,limit).map(x=>({
      id:x.id,orderId:x.order_id,kind:marketKind(x.kind),status:markReconcile(x),ledgerState:marketState(x.state),
      amountMinor:x.currency==='CNY'?bounded(x.amount):null,currency:x.currency==='CNY'?'CNY':null,
      localDispatchAt:time(x.prepared_at??x.stripe_at),createdAt:time(x.created_at),lastReceiptAt:time(x.last_at),receiptCount:x.receipts,
      signedInstitutionObservation:x.signed_observation===1,
      journal:x.prepared_at!==null?'INSTITUTION':x.stripe_at!==null?'STRIPE':'NONE',
      journalMode:mode(x.prepared_at!==null?x.institution_mode:x.stripe_mode),
    }));
  };
  const finalCount=m.query("SELECT count(*) AS n FROM permitted_instructions WHERE state IN ('SUCCEEDED','NOT_ACCEPTED')")[0].n;
  return {marketEnabled:ctx.market?.enabled===true,institutionConfigured:scopeMode(ctx.institutionOps?.mode)&&safe(ctx.institutionOps?.providerId),
    gatewayCount,gateway,activeCount,active:marketList(false),finalCount,recentFinal:marketList(true)};
}

function exceptions(ctx,m,limit){
  const {db,now,actor:{tenantId:t}}=ctx;
  const recentIso=db.prepare(`SELECT j.id,j.project AS related,j.event_time AS at,
    CASE WHEN j.state='LEASED' THEN 'LEASE_EXPIRED' ELSE j.state END AS code
    FROM iso_jobs j WHERE j.tenant=? AND ${isolationWhere}
    ORDER BY at DESC,j.id LIMIT ?`).all(t,now,limit);
  const isoTotal=db.prepare(`SELECT count(*) AS n FROM iso_jobs j WHERE j.tenant=? AND ${isolationWhere}`).get(t,now).n;
  const runnerWhere="(state='INFRA_FAILED' OR (state='RUNNING' AND lease_expires_at<=?))";
  const recentRunner=db.prepare(`SELECT job_id AS id,runner_id AS related,updated_at AS at,
    CASE WHEN state='RUNNING' THEN 'LEASE_EXPIRED' ELSE 'INFRA_FAILED' END AS code
    FROM commercial_runner_jobs WHERE tenant_id=? AND ${runnerWhere} ORDER BY at DESC,id LIMIT ?`).all(t,now,limit);
  const runnerTotal=db.prepare(`SELECT count(*) AS n FROM commercial_runner_jobs WHERE tenant_id=? AND ${runnerWhere}`).get(t,now).n;
  const previewWhere="(s.state IN ('DRAINING','FAILED') OR (s.state='RUNNING' AND s.pool_expires_at<=?))";
  const recentPreview=db.prepare(`SELECT s.id,s.listing_id AS related,coalesce(
    (SELECT a.at FROM buyer_preview_audit a WHERE a.tenant_id=s.tenant_id AND a.session_id=s.id
      AND a.event IN ('FAILED','CANCELLED','QUOTA_REFUNDED','POOL_CLEANED','COMPLETED','REVOKED','EXPIRED','PAUSED') ORDER BY a.seq DESC LIMIT 1),s.created_at) AS at,
    CASE WHEN s.state='DRAINING' THEN 'CLEANUP_UNCONFIRMED' WHEN s.state='FAILED' THEN 'PREVIEW_FAILED' ELSE 'POOL_TIME_EXPIRED' END AS code
    FROM buyer_preview_sessions s WHERE s.tenant_id=? AND ${previewWhere} ORDER BY at DESC,id LIMIT ?`).all(t,now,limit);
  const previewTotal=db.prepare(`SELECT count(*) AS n FROM buyer_preview_sessions s WHERE s.tenant_id=? AND ${previewWhere}`).get(t,now).n;
  const disputes=`FROM permitted p JOIN market_orders o ON o.id=p.id
    WHERE json_type(${json('o')},'$.dispute')='object'
      AND (p.institution_only=0 OR EXISTS(SELECT 1 FROM permitted_instructions i WHERE i.order_id=o.id))`;
  const activeDispute=m.query(`SELECT o.id,o.listing_id AS related,'DISPUTED' AS code,json_extract(${json('o')},'$.dispute.at') AS at
    ${disputes} ORDER BY at DESC,o.id LIMIT ?`,limit);
  const disputeTotal=m.query(`SELECT count(*) AS n ${disputes}`)[0].n;
  const output=(source,rows)=>rows.map(x=>({source,id:x.id,relatedId:x.related,code:x.code,at:time(x.at)}));
  const rows=[...output('ISOLATION',recentIso),...output('INTERNAL_RUNNER',recentRunner),...output('BUYER_PREVIEW',recentPreview),...output('MARKET',activeDispute)]
    .sort((a,b)=>(b.at??0)-(a.at??0)||a.source.localeCompare(b.source)||a.id.localeCompare(b.id)).slice(0,limit);
  return {total:isoTotal+runnerTotal+previewTotal+disputeTotal,rows};
}

export function handle(ctx,action,body={}){
  const {actor,now,fail}=ctx;
  if(action!==endpointAction)fail('NOT_FOUND','未知运营查询',404);
  if(!actor||!safe(actor.tenantId)||!safe(actor.userId)||!operationalRoles.has(actor.role))fail('FORBIDDEN','无工作区运营权限',403);
  if(time(now)===null)fail('OPS_CLOCK_UNAVAILABLE','运营快照时间不可验证',503);
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>key!=='limit')||
    (Object.hasOwn(body,'limit')&&(!Number.isInteger(body.limit)||body.limit<10||body.limit>100)))
    fail('BAD_INPUT','只可指定 10 到 100 条记录；不能切换租户或回执范围',422);
  const limit=body.limit??40;
  const market=marketQueries(ctx,institutionScope(ctx));
  return {schemaVersion:1,observedAt:now,scope:market.scope,limit,
    isolation:isolationView(ctx,limit),exceptions:exceptions(ctx,market,limit),reconciliation:reconciliation(ctx,market,limit)};
}
