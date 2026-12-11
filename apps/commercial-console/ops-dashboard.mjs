import {escape} from './presentation.mjs';

const allowedRoles=new Set(['owner','operator','auditor']);
export const canViewOps=role=>allowedRoles.has(role);

const statusLabels=Object.freeze({
  DISABLED:'已停用',ATTESTED_POLICY:'策略声明已验签',ATTESTATION_EXPIRED:'证明已过期',UNVERIFIED_POLICY:'证明不可核验',
  REGISTERED:'已登记',QUEUED:'排队中',LEASED:'有有效租约',LEASE_EXPIRED:'租约已过期',VERIFIED:'节点结果已验签',
  REJECTED:'作业已拒绝',STALE:'归属或构建已变更',INFRA_EXHAUSTED:'基础设施重试已耗尽',INFRA_FAILED:'内部节点失败',
  CLEANUP_UNCONFIRMED:'待确认隔离清理',PREVIEW_FAILED:'试玩失败',POOL_TIME_EXPIRED:'隔离池授权到期',DISPUTED:'有未解决争议',
  DISPATCH_RECORDED:'已记派发，待确认',RECONCILE_REQUIRED:'须核对机构结果',OUTCOME_UNCONFIRMED:'派发结果未确认',
  PENDING_NO_JOURNAL:'无本地派发记录',RECEIPT_ACCEPTED:'成功回执已入账',RECEIPT_NOT_ACCEPTED:'未受理回执已记录',
  ENQUEUED:'已入队',RECEIPT_VERIFIED:'验签回执',OWNER_OR_BUILD_CHANGED:'归属或构建变更',
  PENDING:'本地待处理',UNKNOWN:'机构结果未知',SUCCEEDED:'成功',NOT_ACCEPTED:'未受理'
});
const labels=Object.freeze({
  H5_BUILD:'H5 制包',CHROMIUM_CAPTURE:'Chromium 采证',BUYER_PREVIEW:'买家试玩',ISOLATION:'隔离作业',
  INTERNAL_RUNNER:'内部执行节点',MARKET:'交易订单',
  COLLECT:'收款',SELLER:'卖方结算',PLATFORM:'平台佣金',WARRANTY_HOLD:'保管质保金',
  WARRANTY_RELEASE:'释放质保金',REFUND:'退款',CONCEPT:'概念生成',ART_ANCHOR:'美术锚点',
  ART_VARIANT:'美术变体',PRODUCER_REVIEW:'制作评审',
  INSTITUTION:'机构日志',STRIPE:'Stripe 日志',NONE:'无派发日志',
  STAGING:'演练',PRODUCTION:'正式',TEST:'测试',LIVE:'实盘'
});
const good=new Set(['VERIFIED','RECEIPT_ACCEPTED']);
const warning=new Set(['ATTESTATION_EXPIRED','UNVERIFIED_POLICY','LEASE_EXPIRED','STALE','CLEANUP_UNCONFIRMED','POOL_TIME_EXPIRED',
  'DISPUTED','RECONCILE_REQUIRED','OUTCOME_UNCONFIRMED','UNKNOWN','PENDING_NO_JOURNAL']);
const failed=new Set(['REJECTED','INFRA_EXHAUSTED','INFRA_FAILED','PREVIEW_FAILED','NOT_ACCEPTED','RECEIPT_NOT_ACCEPTED']);
const prop=(map,key,fallback='未识别')=>Object.hasOwn(map,key)?map[key]:fallback;
const label=k=>prop(labels,k);
const badge=s=>`<span class="ops-state" data-tone="${good.has(s)?'good':warning.has(s)?'warning':failed.has(s)?'danger':'neutral'}">${escape(prop(statusLabels,s,'状态未核对'))}</span>`;
const n=v=>Number.isSafeInteger(v)&&v>=0?v.toLocaleString('zh-CN'):'—';
const rowList=v=>Array.isArray(v)?v:[];
const exactRef=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v)?`<code>${escape(v)}</code>`:'—';
const dateFormatter=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const fmtDate=v=>Number.isSafeInteger(v)&&v>=0&&v<=8.64e15?`<time datetime="${new Date(v).toISOString()}">${escape(dateFormatter.format(v))}</time>`:'—';
const cash=(c,v)=>c==='CNY'&&Number.isSafeInteger(v)&&v>=0?
  escape('¥ '+(v/100).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})):'—';
const deal=(name,value)=>`<div><dt>${escape(name)}</dt><dd>${value}</dd></div>`;
const facts=v=>`<dl class="ops-facts">${v.join('')}</dl>`;
const blank=text=>`<p class="ops-empty">${escape(text)}</p>`;
const metric=(name,v,detail)=>`<div class="ops-metric"><dt>${escape(name)}</dt><dd><strong>${n(v)}</strong><small>${escape(detail)}</small></dd></div>`;
const list=(rows,total,render,empty)=>!rows.length?blank(empty):
  `<ul class="ops-list">${rows.map(render).join('')}</ul>${total>rows.length?`<p class="ops-caption">共 ${n(total)} 条，显示最近 ${n(rows.length)} 条。</p>`:''}`;
const item=(title,state,values)=>`<li class="ops-item"><div class="ops-item-title"><strong>${title}</strong>${badge(state)}</div>${facts(values)}</li>`;
const section=(id,title,text,html)=>`<section class="ops-section" data-testid="ops-${id}" aria-labelledby="ops-title-${id}"><h3 id="ops-title-${id}">${escape(title)}</h3><p class="ops-caption">${escape(text)}</p>${html}</section>`;

function render(snapshot){
  const {isolation:i,exceptions:e,reconciliation:r}=snapshot;
  const activePool=rowList(i.pools);
  const exceptions=rowList(e.rows);
  const poolList=list(activePool,i.poolCount,p=>item(exactRef(p.poolId),p.policy,[
    deal('声明运行时',escape(['FIRECRACKER','KATA'].includes(p.runtime)?p.runtime:'—')),
    deal('证明有效期',fmtDate(p.validUntil)), deal('本租户有效租约',n(p.tenantActiveLeases)),
    deal('已授权用途',escape(rowList(p.verifiedKinds).map(label).join('、')||'—')),
    deal('本租户最近验签回执',fmtDate(p.latestTenantSignedReceiptAt))
  ]),i.configured?'当前租户没有配置范围内的专用池。':'专用隔离开关未开启，没有可显示的专用池。');
  const runnerList=list(rowList(i.runners),i.runnerCounts?.total,p=>item(exactRef(p.id),p.status,[
    deal('登记时间',fmtDate(p.registeredAt)),deal('本租户有效租约',n(p.activeLeases))
  ]),'当前租户没有登记的内部节点。');
  const exceptionList=list(exceptions,e.total,p=>item(`${escape(label(p.source))} · ${exactRef(p.id)}`,p.code,[
    deal('关联记录',exactRef(p.relatedId)),deal('最近记录',fmtDate(p.at))
  ]),'当前记录未显示这几类异常；这不是全系统无故障证明。');
  const jobList=list(rowList(i.jobs),i.jobCount,p=>item(`${escape(label(p.kind))} · ${exactRef(p.id)}`,p.status,[
    deal('项目',exactRef(p.projectId)),deal('隔离池',exactRef(p.poolId)),deal('尝试次数',n(p.attempt)),deal('租约到期',fmtDate(p.leaseUntil)),
    deal('最近审计',`${escape(p.auditEvent?prop(statusLabels,p.auditEvent):'无记录')} · ${fmtDate(p.auditAt)}`)
  ]),'当前租户没有隔离作业记录。');
  const paymentRow=p=>item(`${escape(label(p.kind))} · ${exactRef(p.id)}`,p.status,[
    deal('订单',exactRef(p.orderId)),deal('指令金额',cash(p.currency,p.amountMinor)),deal('账簿状态',badge(p.ledgerState)),
    deal('本地派发',`${escape(label(p.journal))}${p.journalMode?' · '+escape(label(p.journalMode)):''} · ${fmtDate(p.localDispatchAt)}`),
    deal('本地建档',fmtDate(p.createdAt)),deal('已入库回执',`${n(p.receiptCount)} 条 · ${fmtDate(p.lastReceiptAt)}`),
    ...(p.signedInstitutionObservation===true?[deal('机构签名观察','已记录')]:[])
  ]);
  const gatewayList=list(rowList(r.gateway),r.gatewayCount,g=>item(`${escape(label(g.purpose))} · ${exactRef(g.id)}`,g.status,[
    deal('最近记录',fmtDate(g.at))
  ]),'本租户没有已派发待确认或需要对账的生成任务。');
  return `<div class="ops-topline"><div><strong>运营记录</strong><p>北京时间 ${fmtDate(snapshot.observedAt)} · ${snapshot.scope==='TENANT_AND_APPROVED_INSTITUTION_ORDERS'?'本租户与已批准的机构订单':'仅本租户'}</p></div>
    <button type="button" class="button" data-ops-refresh>刷新运营记录</button></div>
  <dl class="ops-metrics">${metric('异常记录',e.total,'当前范围内的异常类型')}${metric('待核对付款指令',r.activeCount,'包括未见派发记录的指令')}
    ${metric('待核对生成任务',r.gatewayCount,'积分预留与交易款分开')}${metric('隔离池配置',i.poolCount,'有配置不代表节点在线')}</dl>
  <nav class="ops-jump" aria-label="运营快照分区"><button type="button" class="button ghost" data-ops-jump="exceptions">跳到异常</button><button type="button" class="button ghost" data-ops-jump="market">跳到对账</button><button type="button" class="button ghost" data-ops-jump="pools">跳到隔离节点</button></nav>
  <div class="ops-layout">
    ${section('exceptions','异常记录','未结束的租约、清理、争议及已记录的失败。这里只读，不重试、不自动清理。',exceptionList)}
    ${section('market','交易对账',r.marketEnabled?'只显示本地冻结指令和经验证入库的回执。结果不明时先核对，不重复派发。':'交易路径当前未开放。仅显示已保留的历史指令和回执，不执行交易。',
      `<p class="ops-note">${r.institutionConfigured?'已配置机构回执通道；不是实盘联调或可用性证明。':'未确认存在已配置的机构回执通道。'} 本页不能核实外部银行余额。</p>
       <h4>待确认的付款指令</h4>${list(rowList(r.active),r.activeCount,paymentRow,'没有待确认的付款指令。')}
       <h4>最近终态指令</h4>${list(rowList(r.recentFinal),r.finalCount,paymentRow,'没有终态付款指令或回执。')}`)}
    ${section('gateway','生成任务对账','超时或未知结果不能重发，也不能直接释放积分预留。等待授权人员核实供应商结果。',gatewayList)}
    ${section('pools','专用隔离池','显示配置、签名证明与历史作业。没有在线探测，不报告节点可达或并发余量。',poolList)}
    ${section('runners','内部执行节点','登记仅适用于受信任的内部任务，不是外租户隔离证明。',runnerList)}
    ${section('jobs','最近隔离作业','状态和事件来自当前租约及本租户审计。验签成功只证明当时接收过该作业回执。',jobList)}
  </div>`;
}

export function createOpsDashboard({api,root,getSession,onUnauthorized=()=>{}}){
  let sequence=0,snapshot=null,snapshotScope='';
  const status=(message,kind='info',{retry=false}={})=>{
    root.dataset.state=kind;
    root.innerHTML=`<div class="ops-feedback" data-kind="${kind}" role="status"><p>${escape(message)}</p>${
      kind==='loading'&&!snapshot?'<div class="ops-placeholder" aria-hidden="true"><i></i><i></i><i></i></div>':''}</div>${
      retry&&!snapshot?'<button type="button" class="button" data-ops-refresh>重试读取</button>':''}${snapshot?render(snapshot):''}`;
  };
  root.addEventListener('click',event=>{
    const retry=event.target.closest?.('[data-ops-refresh]');
    if(retry&&root.contains(retry)){if(!root.hasAttribute('aria-busy'))void refresh({focus:true});return;}
    const button=event.target.closest?.('[data-ops-jump]');
    if(!button||!root.contains(button))return;
    const key=button.dataset.opsJump;
    if(!['pools','exceptions','market'].includes(key))return;
    const h=root.querySelector('#ops-title-'+key);
    if(!h)return;
    h.tabIndex=-1; h.focus({preventScroll:true}); h.scrollIntoView({block:'start'});
  });
  async function refresh({focus=false}={}){
    if(root.hidden)return;
    const serial=++sequence, s=getSession();
    const scope=s?[s.tenantId,s.userId,s.role].join('\n'):'';
    if(scope!==snapshotScope||!canViewOps(s?.role)||!s?.token){snapshot=null;snapshotScope=scope;}
    if(!canViewOps(s?.role)||!s?.token){status('当前身份没有工作区运营权限。','denied');return;}
    status(snapshot?'正在读取最新记录。下文仍是此前快照。':'正在读取当前租户的运营记录…','loading');
    root.setAttribute('aria-busy','true');
    try {
      const packet=await api.query('ops.summary',{},s.token);
      const current=getSession();
      if(serial!==sequence||root.hidden||current?.role!==s.role||current?.token!==s.token)return;
      if(packet?.schemaVersion!==1||!packet.isolation||!packet.exceptions||!packet.reconciliation||!Number.isSafeInteger(packet.observedAt))
        throw new Error('Invalid response');
      root.innerHTML=render(packet);
      snapshot=packet;
      root.dataset.state='ready';
    } catch (err){
      const current=getSession();
      if(serial!==sequence||root.hidden||current?.role!==s.role||current?.token!==s.token)return;
      if(err.status===401){hide();onUnauthorized();return;}
      if(err.status===403){snapshot=null;status('服务端没有授予运营记录访问权限。','denied');}
      else status(snapshot?'未能读取新记录。下文仍是此前快照，可以刷新后核对。':'运营记录暂不可核对，请重试读取。','error',{retry:true});
    } finally {
      if(serial===sequence){root.removeAttribute('aria-busy');if(focus)root.querySelector('[data-ops-refresh]')?.focus({preventScroll:true});}
    }
  }
  function hide(){sequence++;snapshot=null;snapshotScope='';root.hidden=true;root.textContent='';delete root.dataset.state;root.removeAttribute('aria-busy');}
  function show(){root.hidden=false;return refresh();}
  return {show,hide,refresh};
}
