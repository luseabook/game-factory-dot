export const visibleLabels={
  id:'记录 ID',projectId:'项目',project_id:'项目',batchId:'批次',versionId:'版本',selectedId:'获选提案',candidateId:'候选',
  title:'名称',name:'名称',state:'状态',stage:'阶段',status:'状态',scope:'范围',revision:'修订',
  buildSha256:'构建摘要',rulesetId:'规则版本',qualityId:'终评',evidenceId:'证据',kind:'类别',materialId:'材料 ID',
  runnerId:'执行节点',jobId:'任务',workerUserId:'工作者',inputSha256:'输入摘要',resultSha256:'结果摘要',epoch:'代次',runnerEpoch:'节点代次',
  attempts:'尝试次数',enabled:'启用',leaseExpiresAt:'租约截止',phase:'阶段',pass:'通过',approvalId:'批准号',issuedAt:'签发时间',expiresAt:'到期时间',
  tenantId:'租户',tenant_id:'租户',ownerTenantId:'权属租户',sellerTenantId:'卖方租户',buyerTenantId:'买方租户',userId:'用户',role:'角色',
  createdAt:'创建时间',at:'记录时间',updatedAt:'更新时间',created_at:'创建时间',added:'登记时间',recordedAt:'记录时间',revokedAt:'撤销时间',
  listingId:'挂牌',orderId:'订单',instructionId:'指令',paymentStatus:'资金状态',paymentKind:'指令类别',contractStatus:'合同状态',
  ownershipStatus:'平台权属',channelStatus:'渠道状态',sellerConfirmed:'卖方确认',buyerConfirmed:'买方确认',
  amount:'积分',amountMinor:'金额（最小货币单位）',priceMinor:'价格（最小货币单位）',currency:'币种',balance:'余额',available:'可用积分',reserved:'预留积分',settled:'已结算',remaining:'剩余',
  held:'已预留积分',spent:'已使用积分',received:'已实收',escrow:'托管',warranty:'质保',seller:'卖方款项',platform:'平台费用',refunded:'已退',
  reservationId:'预留',transactionId:'账目 ID',decision:'裁决',outcome:'结果',result:'结果',type:'类型',
  assetSha256:'资产摘要',materialSha256:'材料摘要',manifestSha256:'清单摘要',sha256:'摘要',count:'数量',
  sourceCommit:'源提交',qualityStatus:'终评状态',qualityTotal:'终评总分',ownerEpoch:'权属代次',coderId:'编码者',
  artifactId:'文件 ID',grantId:'授权 ID',filename:'文件名',bytes:'字节数',materialType:'材料类型',sourceSnapshotSha256:'源码快照摘要',
  snapshotSha256:'清单摘要',recipientTenantId:'接收租户',recipientUserId:'接收账号',purpose:'用途',auditSequence:'授权流水位置',
  submission:'提交状态',registration:'登记状态',channelAcceptance:'渠道受理',reference:'业务依据',provider:'供应商',credentialId:'凭据 ID',removed:'已移除',
  sourceDigest:'输入摘要',blueprintSha256:'蓝图摘要',formatVersion:'编译格式',family:'玩法类型',keyId:'签名键 ID',seed:'种子',
  releaseId:'放行申请 ID',destination:'目的地',eligible:'当前有效',digest:'证据摘要',latestInputSeq:'已确认的动作序号',
  reviewerApprovedAt:'评审批准时间',ownerApprovedAt:'负责人批准时间',
  proposalId:'修复候选 ID',policyId:'修复策略',repairedSourceDigest:'修复源摘要',autoQaRunId:'签名采证作业 ID',
  runId:'采证作业 ID',planId:'方案 ID',assemblyId:'组装 ID',packageSha256:'包摘要',baseBuildSha256:'原构建摘要',releaseReady:'有独立放行',
  assetId:'素材 ID',anchorId:'锚点 ID',mediaType:'文件类型',decisionAt:'复核时间'
};
const wrappers={
  projects:'项目',project:'项目详情',versions:'版本',version:'版本详情',quality:'终评',verdict:'裁决',ledger:'账本',
  runners:'节点',runner:'节点详情',jobs:'任务',job:'任务详情',
  deliveries:'交付授权',delivery:'交付授权',grants:'交付授权',grant:'授权回执',materials:'材料',material:'材料详情',artifacts:'产物元数据',checklist:'材料清单',checklists:'材料清单',inputs:'清单输入',
  listings:'挂牌',listing:'挂牌详情',orders:'订单',order:'订单详情',instruction:'支付指令',instructions:'支付指令',receipt:'回执',
  account:'身份',entries:'账目',reservations:'预留',reservation:'预留详情',build:'构建',decision:'裁决',balance:'账面状态',templates:'已登记原型',credentials:'密钥元数据',terms:'冻结条款',
  release:'放行详情',releases:'放行记录',evidence:'放行或评审证据',artifact:'产物或领取回执',manifest:'清单',session:'私有试玩会话',
  asset:'素材详情',assets:'素材记录',plan:'制作方案',plans:'制作方案',run:'采证作业',runs:'采证作业',report:'采证报告',
  assembly:'签名组装包',assemblies:'签名组装包',package:'下载包',proposal:'修复候选',isolatedJobs:'隔离作业',gatewayJobs:'网关作业'
};
const stateNames={
  QUEUED:'排队中',RUNNING:'运行中',COMPLETE:'已完成',INFRA_FAILED:'执行环境故障',
  GRAYBOX_PENDING:'等待灰盒',LEDGER_PENDING:'等待制作账本',BUILD_PENDING:'等待构建',QUALITY_PENDING:'等待终评',
  WAITING_PLAYTEST:'等待人工裁决',APPROVED_SELF:'批准自用',APPROVED_LISTING:'批准申请挂牌',REWORK_QUEUED:'已排返工',ARCHIVED_KILLED:'已归档淘汰',
  GRAYBOX_REJECTED:'灰盒未过',REWORK_REQUIRED:'待返工',KILLED_QUALITY:'质量未达标',NEEDS_ATTENTION:'需处理',
  PASS_FOR_REVIEW:'技术核验通过 · 等独立评审',REWORK_RECOMMENDED:'技术核验未通过',NEEDS_CAPTURE:'等待实际采集',
  AVAILABLE:'可用',ACTIVE:'活跃',LOCKED:'已锁定',PENDING:'待确认',SETTLED:'已结算',RELEASED:'已释放',CANCELLED:'已取消',CLOSED:'已关闭',
  ALLOWED:'获准',DENIED:'未获准',PASS:'通过',FAIL:'未通过',RETRY_INFRA:'环境故障 · 可重试',
  DRAFT_WITH_GAPS:'草稿 · 材料有缺项',READY_FOR_HUMAN_REVIEW:'待人工复核',NOT_SUBMITTED:'未提交',NOT_VERIFIED:'未核验',
  HELD:'已预留或锁定',MOVED:'平台权属已移动',SOLD:'已成交',DELISTED:'已撤牌',
  APPROVED:'历史已批准',REVOKED:'已撤销',READY:'待动作',ANIMATING:'动作进行中',RESULT:'已结算本局',EXPIRED:'会话已到期',ACCESS_REVOKED:'访问已撤销'
};

import { isRecord, safeText } from './client.mjs';
export const escape = value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const atom=value=>typeof value==='string'||typeof value==='boolean'||typeof value==='number';
export function scalar(key,value){
  if (typeof value==='boolean') return value?'是':'否';
  if ((key==='at'||/(?:At|created_at)$/.test(key))&&value){
    const d=new Date(value);
    if(Number.isFinite(d.getTime()))return new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',timeZone:'UTC',timeZoneName:'short'}).format(d);
  }
  if (typeof value==='number') return Number.isFinite(value)?String(value):'未知';
  const text=safeText(value,key==='title'||key==='name'?140:256);
  if(['state','phase','status','qualityStatus','decision','stage','scope','submission','registration','channelAcceptance'].includes(key)&&Object.hasOwn(stateNames,text))return stateNames[text];
  return text;
}
export function extractRecords(value, max=48){
  const found=[];
  function walk(obj,section,depth) {
    if(found.length>=max||depth>3)return;
    if(Array.isArray(obj)){for(const item of obj.slice(0,max))walk(item,section,depth+1);return;}
    if(!isRecord(obj))return;
    const cells=Object.keys(visibleLabels).filter(key=>Object.hasOwn(obj,key)&&atom(obj[key])).map(key=>[visibleLabels[key],scalar(key,obj[key]),key]);
    if(section==='订单详情'&&typeof obj.manifestSha256==='string'){
      const hasTransfer=Boolean(obj.transfer&&obj.transfer.at);
      const hasContract=Boolean(typeof obj.contract?.id==='string'&&obj.contract.confirmedAt);
      const funds=Number.isSafeInteger(obj.balance?.received)&&obj.balance.received>0;
      if(!Object.hasOwn(obj,'ownershipStatus'))cells.push(['平台权属',hasTransfer?'已登记平台换主回执':'未核验平台换主','ownershipStatus']);
      if(!Object.hasOwn(obj,'contractStatus'))cells.push(['合同权利',hasContract?'已登记合同生效依据':'尚无合同生效依据','contractStatus']);
      if(!Object.hasOwn(obj,'paymentStatus'))cells.push(['资金回执',funds?'有实收记录，请另核清分和退款':'尚无已确认实收记录','paymentStatus']);
      if(!Object.hasOwn(obj,'channelStatus'))cells.push(['渠道受理','未核验，不从换主或实收推定','channelStatus']);
    }
    if(section.startsWith('放行')&&Array.isArray(obj.reasons)&&obj.reasons.length){
      const reasons=obj.reasons.filter(x=>typeof x==='string'&&/^[A-Z_0-9]{1,64}$/.test(x)).slice(0,10);
      if(reasons.length)cells.push(['待核条件',reasons.join('、'),'reasons']);
    }
    if(cells.length) found.push({section,cells});
    for(const [key,label] of Object.entries(wrappers)) if(Object.hasOwn(obj,key)&&typeof obj[key]==='object') walk(obj[key],label,depth+1);
  }
  walk(value,'回执',0);
  return found;
}
export function summarizeArgument(key,value){
  if(/token|secret|sig|password|api.?key|base64/i.test(key)) return '已隐藏';
  if(Array.isArray(value))return '已填写 '+value.length+' 条';
  if(isRecord(value)){
    if(key==='blueprint'&&typeof value.title==='string')return safeText(value.title,40)+' · '+safeText(value.family,30)+' · 种子 '+Number(value.seed);
    const items=Object.keys(value);
    return '已填写 '+items.length+' 个字段'+(value.kind?' · '+safeText(value.kind,48):'');
  }
  return scalar(key,value);
}
export function statusName(s){return scalar('state',s);}
