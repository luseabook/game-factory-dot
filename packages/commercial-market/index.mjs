import {createHash, randomUUID} from 'node:crypto';

const SHA=/^[a-f0-9]{64}$/u;
const DEPOSIT='COLLECT';
const kinds=new Set([DEPOSIT,'SELLER','PLATFORM','WARRANTY_HOLD','WARRANTY_RELEASE','REFUND']);
const states=new Set(['SUCCEEDED','NOT_ACCEPTED','UNKNOWN']);
const maximumPrice=1_000_000_000_000;
const int=(n)=>Number.isSafeInteger(n);
const money=(n)=>int(n)&&n>=0&&n<=maximumPrice;
const text=(x,n=160)=>typeof x==='string'&&x.trim().length>0&&x===x.trim()&&x.length<=n;
const digest=(value)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const parse=(row)=>row?JSON.parse(row.body):null;

export function install(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_listings (
      id TEXT PRIMARY KEY, root_id TEXT NOT NULL, seller_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('ACTIVE','LOCKED','SOLD','DELISTED')),
      revision INTEGER NOT NULL, body TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS market_one_live_root
      ON market_listings(root_id) WHERE state IN ('ACTIVE','LOCKED','SOLD');
    CREATE INDEX IF NOT EXISTS market_listing_project_idx ON market_listings(json_extract(body,'$.terms.projectId'));
    CREATE TABLE IF NOT EXISTS market_orders (
      id TEXT PRIMARY KEY, listing_id TEXT NOT NULL UNIQUE REFERENCES market_listings(id),
      seller_id TEXT NOT NULL, buyer_id TEXT NOT NULL CHECK(seller_id<>buyer_id),
      state TEXT NOT NULL CHECK(state IN ('HELD','MOVED','CLOSED_UNSOLD')),
      revision INTEGER NOT NULL, body TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS market_instructions (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES market_orders(id),
      kind TEXT NOT NULL CHECK(kind IN ('COLLECT','SELLER','PLATFORM','WARRANTY_HOLD','WARRANTY_RELEASE','REFUND')),
      state TEXT NOT NULL CHECK(state IN ('PENDING','SUCCEEDED','NOT_ACCEPTED','UNKNOWN')),
      body TEXT NOT NULL, UNIQUE(order_id,kind)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS market_receipts (
      provider_id TEXT NOT NULL, receipt_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      instruction_id TEXT NOT NULL REFERENCES market_instructions(id), body TEXT NOT NULL,
      PRIMARY KEY(provider_id,receipt_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS market_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, listing_id TEXT NOT NULL REFERENCES market_listings(id),
      order_id TEXT REFERENCES market_orders(id), type TEXT NOT NULL, actor_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL, at_ms INTEGER NOT NULL, evidence_ref TEXT, details_json TEXT NOT NULL
    ) STRICT;
  `);
}

// Call from the same write transaction as grants, mutations, or ownership operations.
export function marketLineageLock(db,{rootId=null,projectId=null}={}){
  if(!rootId&&!projectId)return null;
  const listing=parse(db.prepare("SELECT body FROM market_listings WHERE state IN ('ACTIVE','LOCKED') AND (root_id=? OR json_extract(body,'$.terms.projectId')=?) LIMIT 1").get(rootId,projectId));
  return listing?{listingId:listing.id,state:listing.state,sellerTenantId:listing.terms.sellerTenantId}:null;
}

export function assertDeliveryAllowed(db,project,scope){
  const projectId=project?.id??project?.projectId;
  if(!text(projectId)||!['grant','ticket','redeem'].includes(scope?.stage))
    throw Object.assign(new Error('没有明确的交付权限检查范围。'),{code:'MARKET_DELIVERY_SCOPE_REQUIRED',status:403});
  if(marketLineageLock(db,{rootId:project.rootId??project.lineageRoot??null,projectId}))
    throw Object.assign(new Error('挂牌或锁单期间冻结该谱系的交付。'),{code:'MARKET_DELIVERY_FROZEN',status:409});
  return true;
}

function listingTerms(item){
  return {
    rootId:item.rootId, projectId:item.projectId, sellerTenantId:item.sellerTenantId,
    versionId:item.versionId, buildSha256:item.buildSha256, rulesetId:item.rulesetId,
    verdictId:item.verdictId, approvalId:item.approvalId, ownerEpoch:item.ownerEpoch, projectRevision:item.projectRevision,
    score:item.score, currency:item.currency, priceMinor:item.priceMinor,
    commissionMinor:item.commissionMinor, warrantyMinor:item.warrantyMinor, warrantyDays:item.warrantyDays,
    sku:item.sku, scope:item.scope, certificateRef:item.certificateRef??null,
    fullProjectGrants:item.fullProjectGrants, grantSequence:item.grantSequence, codename:item.codename,
  };
}

function validatedListingTerms(v,projectId,buildSha256){
  if(!v||typeof v!=='object'||typeof v.then==='function'||v.projectId!==projectId||v.buildSha256!==buildSha256||
    !['rootId','sellerTenantId','versionId','rulesetId','verdictId','approvalId'].every(key=>text(v[key]))||
    !int(v.ownerEpoch)||v.ownerEpoch<0||!int(v.projectRevision)||v.projectRevision<1||
    v.verdict!=='PASS'||v.approved!==true||v.platformNative!==true||v.rightsVerified!==true||
    v.historyComplete!==true||v.lineageCount!==1||!int(v.fullProjectGrants)||v.fullProjectGrants<0||
    !int(v.grantSequence)||v.grantSequence<v.fullProjectGrants||
    !int(v.score)||v.score<85||v.score>100||!['A','B'].includes(v.sku)||!text(v.scope,600)||
    (v.sku==='B'&&!text(v.certificateRef))||!text(v.codename,60)||v.currency!=='CNY'||
    ![v.priceMinor,v.commissionMinor,v.warrantyMinor].every(money)||v.priceMinor===0||
    v.commissionMinor+v.warrantyMinor>v.priceMinor||
    !int(v.warrantyDays)||v.warrantyDays<0||v.warrantyDays>365||(v.warrantyMinor>0&&v.warrantyDays===0))return null;
  return listingTerms(v);
}

/** Re-open the current evidence before showing a previously authorized public card. */
export function verifyLiveListing({db,market},listing){
  try{
    const terms=listing?.terms;
    if(market?.enabled!==true||typeof market.listingEvidence!=='function'||listing?.state!=='ACTIVE'||
       !terms||!text(terms.projectId)||!text(terms.sellerTenantId)||!text(listing.evidenceRef)||
       typeof terms.buildSha256!=='string'||!SHA.test(terms.buildSha256))return false;
    // This fixed principal is used solely in the read-only evidence resolver, never to take a seller action.
    const verifier={tenantId:terms.sellerTenantId,userId:'storefront-listing-verifier',role:'auditor'};
    const facts=market.listingEvidence({projectId:terms.projectId,buildSha256:terms.buildSha256,evidenceRef:listing.evidenceRef},verifier,db);
    const current=validatedListingTerms(facts,terms.projectId,terms.buildSha256);
    return current!==null&&Object.keys(current).length===Object.keys(terms).length&&digest(current)===digest(listingTerms(terms));
  }catch{return false;}
}

function balanceView(order){
  const {received,escrow,warranty,seller,platform,refunded}=order.balance;
  const total=escrow+warranty+seller+platform+refunded;
  return {received,escrow,warranty,seller,platform,refunded,total};
}

/** Dispatch only within the control plane's existing transaction and idempotency boundary. */
export function handle(ctx,action,body={}){
  const {db,actor,now,fail,market}=ctx;
  const stop=(code,message,status=409)=>fail(code,message,status);
  if(!market?.enabled)stop('MARKET_DISABLED','商城未获独立放行。',403);
  if(!actor||!text(actor.userId)||!text(actor.tenantId)||!text(actor.role))stop('FORBIDDEN','需要经过鉴权的身份。',403);
  if(!body||typeof body!=='object'||Array.isArray(body))stop('BAD_INPUT','请求必须是 JSON 对象。',422);
  if(!int(now)||now<0)stop('MARKET_CLOCK_UNAVAILABLE','权威时钟不可用。',503);
  const prep=(s)=>db.prepare(s);
  const getListing=(id)=>{
    if(!text(id))stop('BAD_INPUT','缺少挂牌编号。',422);
    const x=parse(prep('SELECT body FROM market_listings WHERE id=?').get(id));
    if(!x)stop('NOT_FOUND','未找到挂牌。',404);return x;
  };
  const getOrder=(id)=>{
    if(!text(id))stop('BAD_INPUT','缺少订单编号。',422);
    const x=parse(prep('SELECT body FROM market_orders WHERE id=?').get(id));
    if(!x)stop('NOT_FOUND','未找到订单。',404);return x;
  };
  const checkRev=(v)=>{
    if(!int(body.revision)||v.revision!==body.revision)stop('STALE_REVISION','请读取当前状态后重新提交。');
  };
  const participant=(order)=>actor.tenantId===order.buyerTenantId||actor.tenantId===order.sellerTenantId;
  const isAdmin=(record)=>['auditor','operator'].includes(actor.role)&&
    typeof market.canAudit==='function'&&market.canAudit(actor,record,db)===true;
  const party=(order)=>{
    if(actor.tenantId===order.buyerTenantId&&['buyer','owner'].includes(actor.role))return 'buyer';
    if(actor.tenantId===order.sellerTenantId&&actor.role==='owner')return 'seller';
    stop('FORBIDDEN','只能由本订单获授权的一方操作。',403);
  };
  const audit=(type,listingId,orderId=null,ref=null,details={})=>prep(
    'INSERT INTO market_audit(listing_id,order_id,type,actor_id,tenant_id,at_ms,evidence_ref,details_json) VALUES(?,?,?,?,?,?,?,?)'
  ).run(listingId,orderId,type,actor.userId,actor.tenantId,now,ref,JSON.stringify(details));
  const setListing=(listing,changes)=>{
    const next={...listing,...changes,revision:listing.revision+1};
    if(prep('UPDATE market_listings SET state=?,revision=?,body=? WHERE id=? AND revision=?')
      .run(next.state,next.revision,JSON.stringify(next),next.id,listing.revision).changes!==1)stop('STALE_REVISION','挂牌已发生变化。');
    return next;
  };
  const setOrder=(order,changes)=>{
    const next={...order,...changes,revision:order.revision+1};
    const b=balanceView(next);
    if([b.received,b.escrow,b.warranty,b.seller,b.platform,b.refunded].some(n=>!money(n))||b.received!==b.total)
      stop('MARKET_ACCOUNTING_MISMATCH','款项镜像不守恒，不能推进。');
    if(prep('UPDATE market_orders SET state=?,revision=?,body=? WHERE id=? AND revision=?')
      .run(next.state,next.revision,JSON.stringify(next),next.id,order.revision).changes!==1)stop('STALE_REVISION','订单已发生变化。');
    return next;
  };
  const lookupEvidence=(type,input,...args)=>{
    if(typeof market[type]!=='function')stop('MARKET_EVIDENCE_REQUIRED','缺少已授权的核验来源。',403);
    const v=market[type](input,...args,actor,db);
    if(!v||typeof v!=='object'||typeof v.then==='function')stop('MARKET_EVIDENCE_REQUIRED','没有对应的权威证据。',403);
    return v;
  };
  const eligibility=(projectId,buildSha256,ref)=>{
    if(!text(projectId)||typeof buildSha256!=='string'||!SHA.test(buildSha256)||!text(ref))stop('BAD_INPUT','需要项目、构建摘要与已批准的证据编号。',422);
    const v=lookupEvidence('listingEvidence',{projectId,buildSha256,evidenceRef:ref});
    const terms=validatedListingTerms(v,projectId,buildSha256);
    if(!terms)stop('LISTING_INELIGIBLE','同一版本的裁决、权属、授权历史或条款未达到挂牌要求。');
    return terms;
  };
  const ensureFrozen=(listing)=>{
    const nowTerms=eligibility(listing.terms.projectId,listing.terms.buildSha256,listing.evidenceRef);
    if(digest(nowTerms)!==digest(listing.terms))stop('LISTING_EVIDENCE_CHANGED','挂牌绑定的资料已变化，需要重新核验。');
  };
  const publicListing=(x)=>({
    id:x.id,revision:x.revision,codename:x.terms.codename,sku:x.terms.sku,
    currency:x.terms.currency,priceMinor:x.terms.priceMinor,state:x.state,
    disclosure:x.terms.fullProjectGrants>0?'存在过完整工程授权':'授权历史等锁单时核验',
  });
  const ensureLive=(order)=>{
    if(order.state==='CLOSED_UNSOLD')stop('INVALID_STATE','订单已关闭。');
  };
  const pending=(orderId)=>prep("SELECT count(*) AS n FROM market_instructions WHERE order_id=? AND state IN ('PENDING','UNKNOWN')").get(orderId).n>0;
  const existing=(id,kind)=>parse(prep('SELECT body FROM market_instructions WHERE order_id=? AND kind=?').get(id,kind));
  const ready=(order)=>order.balance.received===order.manifest.terms.priceMinor&&order.balance.refunded===0;
  const checkProvider=()=>{
    if(!text(market.providerId)||typeof market.verifyReceipt!=='function')
      stop('PAYMENT_UNAVAILABLE','还没有获准的签约机构与回执核验。',403);
  };

  switch(action){
    case 'market.list':
      return {listings:prep("SELECT body FROM market_listings WHERE state='ACTIVE' ORDER BY rowid DESC LIMIT 150").all().map(row=>publicListing(parse(row)))};
    case 'market.status': {
      if(body.orderId){
        const order=getOrder(body.orderId);
        if(!participant(order)&&!isAdmin(order))stop('NOT_FOUND','未找到订单。',404);
        const instructions=prep('SELECT body FROM market_instructions WHERE order_id=? ORDER BY rowid').all(order.id).map(parse);
        const history=prep('SELECT seq,type,at_ms AS at,evidence_ref AS evidenceRef,details_json AS details FROM market_audit WHERE order_id=? ORDER BY seq').all(order.id)
          .map(row=>({...row,details:JSON.parse(row.details)}));
        return {order,instructions,history};
      }
      const listing=getListing(body.listingId);
      if(actor.tenantId!==listing.terms.sellerTenantId&&!isAdmin(listing)){
        if(listing.state!=='ACTIVE')stop('NOT_FOUND','未找到挂牌。',404);
        return {listing:publicListing(listing)};
      }
      return {listing};
    }
    case 'market.publish': {
      if(actor.role!=='owner')stop('FORBIDDEN','需要卖方负责人的授权。',403);
      checkProvider();
      const terms=eligibility(body.projectId,body.buildSha256,body.evidenceRef);
      if(terms.sellerTenantId!==actor.tenantId)stop('FORBIDDEN','该项目不属于当前卖方。',403);
      if(prep("SELECT id FROM market_listings WHERE root_id=? AND state IN ('ACTIVE','LOCKED','SOLD')").get(terms.rootId))
        stop('LINEAGE_ALREADY_LISTED','同谱系已有有效挂牌或已成交。');
      const listing={id:randomUUID(),state:'ACTIVE',revision:1,terms,evidenceRef:body.evidenceRef,createdAt:now,orderId:null};
      prep('INSERT INTO market_listings(id,root_id,seller_id,state,revision,body) VALUES(?,?,?,?,?,?)')
        .run(listing.id,terms.rootId,terms.sellerTenantId,listing.state,listing.revision,JSON.stringify(listing));
      audit('LISTING_PUBLISHED',listing.id,null,body.evidenceRef,{buildSha256:terms.buildSha256});
      return {listing};
    }
    case 'market.delist': {
      const listing=getListing(body.listingId);checkRev(listing);
      if(actor.role!=='owner'||listing.terms.sellerTenantId!==actor.tenantId)stop('FORBIDDEN','只允许当前卖方撤牌。',403);
      if(listing.state!=='ACTIVE'||listing.orderId)stop('INVALID_STATE','挂牌已有订单或不可撤牌。');
      const next=setListing(listing,{state:'DELISTED'});
      audit('LISTING_DELISTED',listing.id);return {listing:next};
    }
    case 'market.lock': {
      const listing=getListing(body.listingId);checkRev(listing);
      if(!['buyer','owner'].includes(actor.role)||actor.tenantId===listing.terms.sellerTenantId)stop('FORBIDDEN','买卖双方必须是不同主体。',403);
      if(listing.state!=='ACTIVE'||listing.orderId)stop('INVALID_STATE','该挂牌不是可锁定状态。');
      checkProvider();
      if(typeof market.moveProject!=='function')stop('TRANSFER_UNAVAILABLE','没有同事务的项目换主能力。',403);
      ensureFrozen(listing);
      if(!text(body.evidenceRef))stop('BAD_INPUT','需要买方资格证据。',422);
      const access=lookupEvidence('buyerEvidence',{listingId:listing.id,evidenceRef:body.evidenceRef},listing);
      if(access.approved!==true||access.listingId!==listing.id||access.buyerTenantId!==actor.tenantId||access.buildSha256!==listing.terms.buildSha256||
          (listing.terms.fullProjectGrants>0&&access.acceptsPriorFullProjectGrant!==true))
        stop('BUYER_INELIGIBLE','买方资格、版本或授权历史披露未获确认。');
      const manifest={
        listingId:listing.id, buyerTenantId:actor.tenantId,sellerTenantId:listing.terms.sellerTenantId,
        terms:listing.terms,listingEvidenceRef:listing.evidenceRef,buyerEvidenceRef:body.evidenceRef,lockedAt:now,
      };
      const order={
        id:randomUUID(),listingId:listing.id,sellerTenantId:manifest.sellerTenantId,buyerTenantId:manifest.buyerTenantId,
        state:'HELD',revision:1,manifest,manifestSha256:digest(manifest),balance:{received:0,escrow:0,warranty:0,seller:0,platform:0,refunded:0},
        contract:null,transfer:null,confirmations:{buyer:null,seller:null},cancellation:null,dispute:null,
      };
      prep('INSERT INTO market_orders(id,listing_id,seller_id,buyer_id,state,revision,body) VALUES(?,?,?,?,?,?,?)')
        .run(order.id,order.listingId,order.sellerTenantId,order.buyerTenantId,order.state,order.revision,JSON.stringify(order));
      const next=setListing(listing,{state:'LOCKED',orderId:order.id});
      audit('ORDER_LOCKED',listing.id,order.id,body.evidenceRef,{manifestSha256:order.manifestSha256});
      return {listing:publicListing(next),order};
    }
    case 'market.contract': {
      const order=getOrder(body.orderId);party(order);checkRev(order);ensureLive(order);
      if(order.state!=='HELD'||order.contract||order.cancellation||order.dispute)stop('INVALID_STATE','现在不能确认合同。');
      if(!text(body.evidenceRef))stop('BAD_INPUT','需要合同依据编号。',422);
      const c=lookupEvidence('contractEvidence',{orderId:order.id,evidenceRef:body.evidenceRef},order);
      if(c.effective!==true||c.permitsTransfer!==true||c.orderId!==order.id||c.manifestSha256!==order.manifestSha256||
        c.buyerTenantId!==order.buyerTenantId||c.sellerTenantId!==order.sellerTenantId||
        c.buildSha256!==order.manifest.terms.buildSha256||!text(c.contractId))
        stop('CONTRACT_MISMATCH','合同权利没有针对冻结标的和双方主体生效。');
      const next=setOrder(order,{contract:{id:c.contractId,ref:body.evidenceRef,confirmedAt:now}});
      audit('CONTRACT_EFFECTIVE',order.listingId,order.id,body.evidenceRef,{contractId:c.contractId});return {order:next};
    }
    case 'market.confirm': {
      const order=getOrder(body.orderId);const side=party(order);checkRev(order);
      if(order.state!=='HELD'||!order.contract||!ready(order)||order.cancellation||order.dispute)
        stop('INVALID_STATE','需要合同、已核收款且无争议或取消。');
      if(order.confirmations[side])return {order};
      const next=setOrder(order,{confirmations:{...order.confirmations,[side]:{userId:actor.userId,at:now}}});
      audit('TRANSFER_CONFIRMED',order.listingId,order.id,null,{side});return {order:next};
    }
    case 'market.transfer': {
      const order=getOrder(body.orderId);const side=party(order);checkRev(order);
      if(side!=='seller'||order.state!=='HELD'||!order.contract||!ready(order)||order.cancellation||order.dispute||
          !order.confirmations.buyer||!order.confirmations.seller)
        stop('TRANSFER_NOT_APPROVED','换主必须由卖方提交并取得双方确认、有效合同和已核收款。');
      const listing=getListing(order.listingId);
      if(listing.state!=='LOCKED'||listing.orderId!==order.id||
         typeof market.moveProject!=='function')stop('TRANSFER_UNAVAILABLE','没有同事务的项目换主能力。',403);
      ensureFrozen(listing);
      if(market.moveProject(order,actor,db)!==true)stop('TRANSFER_UNAVAILABLE','权威项目换主没有成功。',403);
      const next=setOrder(order,{state:'MOVED',transfer:{at:now}});
      setListing(listing,{state:'SOLD'});
      audit('PROJECT_MOVED',order.listingId,order.id,null,{manifestSha256:order.manifestSha256});return {order:next};
    }
    case 'market.cancel': {
      const order=getOrder(body.orderId);party(order);checkRev(order);
      if(order.state!=='HELD'||order.cancellation||order.dispute)stop('INVALID_STATE','当前订单不接受取消。');
      if(!text(body.evidenceRef))stop('BAD_INPUT','需要取消及退款资格证据。',422);
      const permit=lookupEvidence('cancellationEvidence',{orderId:order.id,evidenceRef:body.evidenceRef},order);
      if(permit.approved!==true||permit.orderId!==order.id||permit.manifestSha256!==order.manifestSha256||permit.permitsRefund!==true)
        stop('CANCELLATION_NOT_APPROVED','订单取消或退款资格未获核准。');
      const next=setOrder(order,{cancellation:{ref:body.evidenceRef,at:now}});
      audit('CANCEL_APPROVED',order.listingId,order.id,body.evidenceRef);return {order:next};
    }
    case 'market.dispute': {
      const order=getOrder(body.orderId);party(order);checkRev(order);ensureLive(order);
      if(order.dispute)stop('INVALID_STATE','争议已登记。');
      if(!text(body.reason,1200))stop('BAD_INPUT','需要争议理由。',422);
      const next=setOrder(order,{dispute:{reason:body.reason,at:now}});
      audit('DISPUTE_OPENED',order.listingId,order.id);return {order:next};
    }
    case 'market.resolveDispute': {
      const order=getOrder(body.orderId);
      if(!isAdmin(order))stop('FORBIDDEN','只有获授权的复核角色可解除争议。',403);
      checkRev(order);ensureLive(order);
      if(!order.dispute)stop('INVALID_STATE','没有待解除的争议。');
      if(!text(body.evidenceRef))stop('BAD_INPUT','需要争议解冻依据。',422);
      const permit=lookupEvidence('disputeEvidence',{orderId:order.id,evidenceRef:body.evidenceRef},order);
      if(permit.approved!==true||permit.orderId!==order.id||permit.manifestSha256!==order.manifestSha256||permit.disputeAt!==order.dispute.at)
        stop('MARKET_EVIDENCE_REQUIRED','没有匹配本次争议的解冻依据。',403);
      const next=setOrder(order,{dispute:null});audit('DISPUTE_RESOLVED',order.listingId,order.id,body.evidenceRef);return {order:next};
    }
    case 'market.payment': {
      const order=getOrder(body.orderId);const side=party(order);checkRev(order);ensureLive(order);
      const {kind}=body;
      if(!kinds.has(kind))stop('BAD_INPUT','未知的对账指令类型。',422);
      if(order.dispute)stop('MARKET_IN_DISPUTE','争议期间不创建新的资金指令。');
      checkProvider();
      const already=existing(order.id,kind);
      if(already)return {instruction:already,order};
      const terms=order.manifest.terms,b=order.balance;
      let amount=0;
      if(kind===DEPOSIT&&side==='buyer'&&order.state==='HELD'&&!order.cancellation&&!b.received)
        amount=terms.priceMinor;
      if(kind==='REFUND'&&order.state==='HELD'&&order.cancellation&&ready(order)&&!pending(order.id))
        amount=b.escrow;
      if(side==='seller'&&order.state==='MOVED'&&ready(order)){
        if(kind==='SELLER')amount=terms.priceMinor-terms.commissionMinor-terms.warrantyMinor;
        if(kind==='PLATFORM')amount=terms.commissionMinor;
        if(kind==='WARRANTY_HOLD')amount=terms.warrantyMinor;
        if(kind==='WARRANTY_RELEASE'&&order.warrantyReleaseAt&&now>=order.warrantyReleaseAt)amount=b.warranty;
      }
      if(!money(amount)||amount<=0)stop('INVALID_PAYMENT_STATE','冻结条款或已核实资金不允许创建该指令。');
      const instruction={id:randomUUID(),orderId:order.id,kind,amountMinor:amount,currency:terms.currency,providerId:market.providerId,state:'PENDING',createdAt:now};
      const next=setOrder(order,{});
      prep('INSERT INTO market_instructions(id,order_id,kind,state,body) VALUES(?,?,?,?,?)')
        .run(instruction.id,order.id,kind,instruction.state,JSON.stringify(instruction));
      audit('PAYMENT_INTENT_RECORDED',order.listingId,order.id,null,{instructionId:instruction.id,providerId:instruction.providerId,kind,amountMinor:amount});
      return {instruction,order:next};
    }
    case 'market.receipt': {
      if(actor.role!=='provider')stop('FORBIDDEN','只有获授权的机构回执主体可提交。',403);
      const source=lookupEvidence('verifyReceipt',body);
      const {providerId,receiptId,instructionId,orderId,kind,result,amountMinor,currency}=source;
      if(!text(market.providerId)||providerId!==market.providerId||
        ![receiptId,instructionId,orderId].every(i=>text(i))||!kinds.has(kind)||!states.has(result)||!money(amountMinor)||currency!=='CNY')
        stop('PAYMENT_RECEIPT_INVALID','机构回执关键字段无效。',422);
      const payload={providerId,receiptId,instructionId,orderId,kind,result,amountMinor,currency};
      const signedHash=digest(payload);
      const replay=prep('SELECT fingerprint,body FROM market_receipts WHERE provider_id=? AND receipt_id=?').get(providerId,receiptId);
      if(replay){
        if(replay.fingerprint!==signedHash)stop('PAYMENT_RECEIPT_CONFLICT','回执编号已用于不同内容。');
        return {receipt:parse(replay),replayed:true};
      }
      const instruction=parse(prep('SELECT body FROM market_instructions WHERE id=?').get(instructionId));
      if(!instruction||instruction.orderId!==orderId||instruction.kind!==kind||instruction.amountMinor!==amountMinor||
        instruction.providerId!==providerId||instruction.currency!==currency)
        stop('PAYMENT_RECEIPT_MISMATCH','回执没有绑定原始冻结指令。');
      const order=getOrder(orderId);ensureLive(order);
      if(['SUCCEEDED','NOT_ACCEPTED'].includes(instruction.state)){
        if(instruction.state!==result)stop('PAYMENT_RECEIPT_CONFLICT','机构提交了冲突的终态，需人工对账。');
      }else{
        const b={...order.balance};
        const changes={balance:b};
        if(result==='SUCCEEDED'){
          if(kind===DEPOSIT){b.received+=amountMinor;b.escrow+=amountMinor;}
          if(kind==='SELLER'){b.escrow-=amountMinor;b.seller+=amountMinor;}
          if(kind==='PLATFORM'){b.escrow-=amountMinor;b.platform+=amountMinor;}
          if(kind==='WARRANTY_HOLD'){
            b.escrow-=amountMinor;b.warranty+=amountMinor;
            changes.warrantyReleaseAt=now+order.manifest.terms.warrantyDays*86_400_000;
          }
          if(kind==='WARRANTY_RELEASE'){b.warranty-=amountMinor;b.seller+=amountMinor;}
          if(kind==='REFUND'){b.escrow-=amountMinor;b.refunded+=amountMinor;}
        }
        setOrder(order,changes);
        const next={...instruction,state:result};
        prep('UPDATE market_instructions SET state=?,body=? WHERE id=?').run(result,JSON.stringify(next),instructionId);
      }
      prep('INSERT INTO market_receipts(provider_id,receipt_id,fingerprint,instruction_id,body) VALUES(?,?,?,?,?)')
        .run(providerId,receiptId,signedHash,instructionId,JSON.stringify(payload));
      audit('PAYMENT_RECEIPT_RECORDED',order.listingId,order.id,receiptId,{kind,result,instructionId,amountMinor});
      return {receipt:payload};
    }
    case 'market.close': {
      const order=getOrder(body.orderId);party(order);checkRev(order);
      if(order.state!=='HELD'||!order.cancellation||order.dispute||pending(order.id)||order.balance.received!==order.balance.refunded||
        [order.balance.escrow,order.balance.warranty,order.balance.seller,order.balance.platform].some(n=>n!==0))
        stop('ORDER_STILL_OPEN','未知指令、争议或未退实收保留原锁，不能重挂。');
      const listing=getListing(order.listingId);
      if(listing.state!=='LOCKED'||listing.orderId!==order.id)stop('INVALID_STATE','订单与挂牌锁不一致。');
      const next=setOrder(order,{state:'CLOSED_UNSOLD'});
      const closed=setListing(listing,{state:'DELISTED'});
      audit('ORDER_CLOSED_UNSOLD',listing.id,order.id);return {order:next,listing:publicListing(closed)};
    }
    default:
      stop('NOT_FOUND','未知商城动作。',404);
  }
}
