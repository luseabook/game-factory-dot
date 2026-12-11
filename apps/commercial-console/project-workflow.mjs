import {digestBytes, isRecord, safeText} from './client.mjs';
import {escape, statusName, scalar} from './presentation.mjs';

const id=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(x);
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const rows=(a,n=100)=>Array.isArray(a)?a.filter(isRecord).slice(0,n):[];
const E=x=>escape(safeText(typeof x==='string'?x:String(x??''),400));
const none=(x)=>`<p class="wf-empty">${E(x)}</p>`;
const wait=(x)=>`<div class="wf-loading" role="status"><p class="wf-empty">${E(x)}</p><i aria-hidden="true"></i><i aria-hidden="true"></i><i aria-hidden="true"></i></div>`;
const date=x=>x?scalar('createdAt',x):'未记录';
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const value=x=>typeof x==='number'&&Number.isFinite(x)?String(x):'—';
const scopes={INTERNAL_H5:'内部 H5',COMMERCIAL_REVIEW:'商业评审',DOUYIN:'抖音',MARKETPLACE:'交易市场',EXTERNAL_TENANT:'外租户'};
const releaseKinds={DOUYIN:['ARTWORK_RIGHTS','DEVICE_DOUYIN'],EXTERNAL_TENANT:['ARTWORK_RIGHTS','EXTERNAL_EXECUTION'],MARKETPLACE:['ARTWORK_RIGHTS','PROVIDER_SETTLEMENT']};
const stages=[
  ['立项','锁定候选批次'],['灰盒','验证选择和策略分支'],['账本','固定玩法规则与种子'],
  ['构建','绑定不可变产物'],['终评','核对实包证据'],['裁决','人工试玩与决定'],['后续','交付或独立放行'],
];
const phase={GRAYBOX_PENDING:1,LEDGER_PENDING:2,BUILD_PENDING:3,QUALITY_PENDING:4,WAITING_PLAYTEST:5,
  APPROVED_SELF:6,APPROVED_LISTING:6,GRAYBOX_REJECTED:1,REWORK_REQUIRED:4,REWORK_QUEUED:5,
  KILLED_QUALITY:4,ARCHIVED_KILLED:5,NEEDS_ATTENTION:4};
const finalStates=new Set(['APPROVED_SELF','APPROVED_LISTING']);
const blockedStates=new Set(['GRAYBOX_REJECTED','REWORK_REQUIRED','REWORK_QUEUED','KILLED_QUALITY','ARCHIVED_KILLED','NEEDS_ATTENTION']);
const verifiedStates=new Set(['PASS_FOR_REVIEW','REWORK_RECOMMENDED','RETRY_INFRA']);
const eventNames={
  INTAKE:'锁定立项批次', PROJECT_CREATED:'创建生产版本', BLUEPRINT_ARTIFACT:'绑定蓝图', GRAYBOX:'灰盒验证',
  LEDGER:'锁定制作账本', BUILD:'登记不可变构建', QUALITY:'独立终评', DECISION:'人工裁决',
  REWORK:'开启返工', START_REWORK:'开启返工', ASSEMBLY_PROMOTED:'组装包送入新版本',
};
const gates={
  build_stability:'构建稳定',strategy_reversal:'策略确实分化',bot_protocol:'对照试验规程',third_level_no_ads:'前三关零广告可达',
  first_reward:'首奖时限',feedback:'视听反馈',cross_run_growth:'跨局成长',visual_completeness:'商业视觉',
  licensing:'素材及许可',platform_compliance:'目标渠道合规',reskin_audit:'母包重合筛查',
};
const decisions={SELF_USE:'批准自用',LISTING:'批准申请挂牌',REWORK:'要求返工',KILL:'淘汰'};
const audioNames={reference:'设备参考音',reward:'奖励触发',nonreward:'无奖励对照',idle:'静置对照',muted:'静音对照'};
const receiptScopes={autoqa:'CHROMIUM_SYNTHETIC_PLAY',campaign:'CHROMIUM_SYNTHETIC_CAMPAIGN'};
const MAX_MEDIA=8*1024*1024;
const PNG=/^(?:(?:seed-[1-3]-(?:idle|random|skill)-(?:start|end))|(?:level-[1-6]-(?:idle|random|skill)-(?:start|end))|(?:aged-level-[1-6]-end)|(?:growth-(?:earned|unlocked|reloaded|control|effect|boost))|diagnostic)\.png$/;
const PCM=/^audio-(reference|reward|nonreward|idle|muted)\.s16le$/;
const stable=x=>Array.isArray(x)?'['+x.map(stable).join(',')+']':isRecord(x)?
  '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}':JSON.stringify(x);
const digestJSON=x=>digestBytes(new TextEncoder().encode(stable(x)));
const bindings=['projectId','versionId','buildSha256','artifactId','rulesetId','tenantId','ownerEpoch'];
function bad(){return Error('证据文件、版本或摘要不一致，未显示媒体。');}
function canonicalBytes(base64,max,expected){
  if(typeof base64!=='string'||!base64.length||base64.length>4*Math.ceil(max/3)||
     !/^[a-zA-Z0-9+/]+={0,2}$/.test(base64)||base64.length%4!==0)throw bad();
  const decoded=atob(base64);
  if(decoded.length!==expected||btoa(decoded)!==base64)throw bad();
  return Uint8Array.from(decoded,c=>c.charCodeAt(0));
}
function verifyPng(bytes){
  if(bytes.length<45||![137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82].every((v,i)=>bytes[i]===v))throw bad();
  const header=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),w=header.getUint32(16),h=header.getUint32(20);
  if(w<64||h<64||w>1920||h>1920)throw bad();
}
export async function verifyProjectReceipt({packet,run,lane,project,versionId}){
  const receipt=packet?.receipt,m=receipt?.manifest,s=receipt?.signature,report=run?.report,bind=m?.binding;
  if(!isRecord(receipt)||!isRecord(m)||!isRecord(s)||!isRecord(report)||!isRecord(bind)||
    !isRecord(report.binding)||!isRecord(receipt.files)||!Array.isArray(m.files)||m.files.length>45||
    !Object.hasOwn(receiptScopes,lane)||m.scope!==receiptScopes[lane]||m.scope!==report.scope||m.runId!==run.id||report.runId!==run.id||
    report.status!==run.state||!verifiedStates.has(run.state)||!hash(report.evidenceSha256)||!hash(report.receiptSha256)||
    s.algorithm!=='Ed25519'||!hash(s.keyId)||typeof s.value!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(s.value)||
    bind.projectId!==project.id||bind.tenantId!==project.tenantId||bind.ownerEpoch!==project.ownerEpoch||
    bind.versionId!==versionId||run.versionId!==versionId||bind.buildSha256!==run.buildSha256||
    bind.artifactId!==run.artifactId||(run.rulesetId!==undefined&&bind.rulesetId!==run.rulesetId)||
    !isRecord(run.plan?.binding)||!bindings.every(k=>bind[k]===report.binding[k]&&bind[k]===run.plan.binding[k])||!hash(m.planSha256)||
    run.plan.sourceDigest!==report.sourceDigest||(lane==='campaign'&&m.sourceDigest!==run.plan.sourceDigest)||
    (packet.receiptSha256!==undefined&&packet.receiptSha256!==report.receiptSha256)||
    Object.keys(receipt.files).length!==m.files.length)throw bad();
  // Trust for Ed25519 verification is the server's verified-read endpoint. This
  // also independently checks transport bytes against that exact report seal.
  if(await digestJSON(run.plan)!==m.planSha256||await digestJSON(m)!==report.evidenceSha256||await digestJSON({manifest:m,signature:s})!==report.receiptSha256)throw bad();
  const seen=new Set(),files=[];let bytesTotal=0;
  for(const f of m.files){
    const png=typeof f?.path==='string'&&PNG.test(f.path),pcm=typeof f?.path==='string'&&PCM.test(f.path);
    const pngLimit=2*1024*1024,pcmLimit=172000,max=png?pngLimit:pcmLimit;
    if(!isRecord(f)||(!png&&!pcm)||seen.has(f.path)||!Object.hasOwn(receipt.files,f.path)||!hash(f.sha256)||
      !integer(f.bytes)||f.bytes<1||f.bytes>max||(bytesTotal+=f.bytes)>MAX_MEDIA||
      (f.mediaType!==undefined&&f.mediaType!==(png?'image/png':'application/vnd.factory.pcm-s16le')))throw bad();
    seen.add(f.path);const base64=receipt.files[f.path],bytes=canonicalBytes(base64,max,f.bytes);
    if(await digestBytes(bytes)!==f.sha256)throw bad();
    if(png)verifyPng(bytes);
    if(pcm&&(bytes.length<70000||bytes.length%2!==0))throw bad();
    files.push({path:f.path,sha256:f.sha256,kind:png?'image':'audio',...(png?{base64}:{bytes})});
  }
  return files;
}

function pngLabel(path){
  let m=/^(seed|level)-([1-6])-(skill|random|idle)-(start|end)\.png$/.exec(path);
  if(m)return `${m[1]==='seed'?'种子':'关卡'} ${m[2]} · ${({skill:'技巧',random:'随机',idle:'静置'})[m[3]]} · ${m[4]==='start'?'开始':'结算'}`;
  m=/^aged-level-([1-6])-end\.png$/.exec(path);
  if(m)return `成长后第二局 · 第 ${m[1]} 关结算`;
  return {'growth-earned.png':'成长 · 实际获得','growth-unlocked.png':'成长 · 已解锁','growth-reloaded.png':'成长 · 重新进入','growth-control.png':'成长 · 无升级对照','growth-effect.png':'成长 · 保护效果','growth-boost.png':'成长 · 电容增益','diagnostic.png':'诊断 · 运行异常画面'}[path]??'已校验的采集画面';
}
const allowedUser=(role,list)=>list.includes(role);
const manager=['owner','operator','admin','admin_owner'],runnerManagers=[...manager,'worker'],reviewer=['reviewer','admin','admin_owner'];
const preflightStates=['GRAYBOX_PENDING','LEDGER_PENDING','BUILD_PENDING'];
const eligibleForPlay=p=>p?.buildSha256&&['WAITING_PLAYTEST','APPROVED_LISTING','APPROVED_SELF'].includes(p.state)&&
  !p.artifactId&&!p.campaign;
const compact=(obj)=>Object.fromEntries(Object.entries(obj).filter(([,v])=>v!==null&&v!==undefined&&v!==''));

export function createProjectWorkflow({root,api,getToken,getActor,getCapabilities=()=>({}),handoff=()=>{},onUnauthorized=()=>{}}){
  if(!root)throw TypeError('Project workflow host element required');
  let active=false,pending=0,reviewTicket=0,selected=null,versionId=null,tab='overview',filter='',list=[],detail=null,
      running=false,projectLoading=false,problem='',aux={},review=null,catalogTicket=0,actionTable=[],audioContext=null,audioSource=null,
      pendingFocus=null;
  const session=()=>getToken();
  const receive=(a,b={})=>api.query(a,b,session());
  const logout=(e)=>{if(e?.status===401){reset();onUnauthorized();return true;}return false;};
  const publish=(name,values)=>{
    const permitted=Object.keys(values).length>0;
    if(!permitted)return;
    handoff(name,compact(values));
  };
  function stopAudio(){
    if(audioSource){const s=audioSource;audioSource=null;try{s.stop();}catch{}}
    if(audioContext){const c=audioContext;audioContext=null;try{void c.close().catch(()=>{});}catch{}}
    const button=root.querySelector('[data-wf-stop]');
    if(button)button.disabled=true;
  }
  function hide(){active=false;++pending;++catalogTicket;++reviewTicket;stopAudio();running=false;projectLoading=false;review=null;root.hidden=true;}
  function reset(){
    hide();selected=null;versionId=null;tab='overview';filter='';list=[];detail=null;problem='';aux={};root.replaceChildren();
  }
  async function show(){
    if(!session())return;
    active=true;root.hidden=false;
    const key=++catalogTicket;running=true;problem='';render();
    try{
      const r=await receive('production.list');
      if(!active||key!==catalogTicket)return;
      list=rows(r.projects).filter(p=>id(p.id)&&p.tenantId===getActor()?.tenantId);
      const next=selected&&list.some(p=>p.id===selected)?selected:null;
      running=false;
      if(next)await open(next,{preserve:true,focus:false});else {selected=null;versionId=null;detail=null;render();}
    }catch(e){
      if(!active||key!==catalogTicket||logout(e))return;
      running=false;problem='暂时无法读取项目。请重试或联系工作区负责人。';list=[];detail=null;render();
    }
  }
  async function open(projectId,{preserve=false,focus=true}={}){
    if(!id(projectId)||!session())return;
    active=true;root.hidden=false;
    const seq=++pending;++reviewTicket;stopAudio();review=null;
    if(!preserve||projectId!==selected){tab='overview';versionId=null;detail=null;}
    selected=projectId;problem='';aux={};projectLoading=true;render();
    try{
      const r=await receive('production.get',{projectId});
      if(!active||seq!==pending)return;
      const p=r.project;
      if(!isRecord(p)||p.id!==projectId||p.tenantId!==getActor()?.tenantId||!id(p.versionId)||!integer(p.revision))
        throw Error('Unbound project');
      detail=r;
      const candidates=rows(r.versions).filter(v=>id(v.id));
      if(versionId!==p.versionId&&!candidates.some(v=>v.id===versionId))versionId=p.versionId;
      projectLoading=false;
      if(focus)pendingFocus='[data-wf-title]';
      render();
      void loadAux(seq);
    }catch(e){
      if(!active||seq!==pending||logout(e))return;
      projectLoading=false;detail=null;problem='无法读取该项目，或当前身份没有访问权限。';render();
    }
  }
  async function loadAux(seq){
    const p=detail?.project;if(!p)return;
    const jobs=[['autoqa','autoqa.list'],['campaign','campaign.list'],['release','release.list'],['repair','repair.list'],
      ['blueprints','blueprint.list'],['plans','content.list']];
    await Promise.all(jobs.map(async ([key,action])=>{
      try{
        const r=await receive(action,{projectId:p.id});
        if(!active||seq!==pending)return;
        aux[key]=r;
      }catch(e){if(!active||seq!==pending||logout(e))return;aux[key]={notAccessible:true};}
    }));
    if(active&&seq===pending)render({keepFocus:true});
  }
  function selectedVersion(){
    const p=detail?.project;
    return versionId===p?.versionId?(detail?.version??null):rows(detail?.versions).find(v=>v.id===versionId)??null;
  }
  function qaRows(){
    const p=detail?.project,v=selectedVersion();
    const build=versionId===p?.versionId?p?.buildSha256:v?.build?.buildSha256;
    if(!hash(build))return [];
    const out=['campaign','autoqa'].flatMap(lane=>rows(aux[lane]?.runs,40)
      .filter(r=>id(r.id)&&r.projectId===p.id&&r.versionId===versionId&&r.buildSha256===build).map(run=>({lane,run})));
    // Read order supplied by each server collection already sorts newest first.
    return out;
  }
  function changeVersion(v){
    const p=detail?.project;
    if(v!==p?.versionId&&!rows(detail?.versions).some(x=>x.id===v&&id(v)))return;
    versionId=v;++reviewTicket;review=null;stopAudio();pendingFocus='[data-wf-version]';render();
  }
  async function inspectRun(lane, runId){
    const candidate=qaRows().find(x=>x.lane===lane&&x.run.id===runId);
    if(!candidate)return;
    const project=detail.project,v=versionId,key=++reviewTicket;
    tab='evidence';stopAudio();
    review={lane,run:candidate.run,files:null,loading:true};
    render();
    try{
      const {run}=await receive(lane+'.get',{projectId:project.id,runId});
      if(!active||key!==reviewTicket)return;
      if(run?.id!==runId||run?.projectId!==project.id||run?.versionId!==v||run?.buildSha256!==candidate.run.buildSha256)
        throw Error('Unbound run');
      review={lane,run,files:null,loading:false};
      pendingFocus='[data-wf-report]';render();
    }catch(e){
      if(!active||key!==reviewTicket||logout(e))return;
      review={lane,run:candidate.run,problem:'无法读取该作业或当前账号没有权限。'};render();
    }
  }
  async function loadMedia(){
    if(!review?.run?.report||review.loadingMedia)return;
    const old=review,key=++reviewTicket,project=detail.project,v=versionId;
    review={...old,files:null,loadingMedia:true,mediaProblem:''};render();
    try{
      const packet=await receive(old.lane+'.evidence',{projectId:project.id,runId:old.run.id});
      if(!active||key!==reviewTicket)return;
      const files=await verifyProjectReceipt({packet,run:old.run,lane:old.lane,project,versionId:v});
      if(!active||key!==reviewTicket)return;
      review={...old,files,loadingMedia:false};
      pendingFocus='[data-wf-media-title]';render();
    }catch(e){
      if(!active||key!==reviewTicket||logout(e))return;
      review={...old,loadingMedia:false,mediaProblem:'无法核对该证据的媒体内容，未展示未经核验的帧或声音。'};render();
    }
  }
  async function play(path){
    const f=review?.files?.find(x=>x.kind==='audio'&&x.path===path),status=root.querySelector('[data-wf-audio-state]');
    if(!f||!status)return;
    stopAudio();const key=reviewTicket;
    try{
      const C=globalThis.AudioContext??globalThis.webkitAudioContext;
      if(typeof C!=='function')throw Error('Audio API disabled');
      const ctx=new C(),buffer=ctx.createBuffer(1,f.bytes.length/2,48000);
      audioContext=ctx;const samples=buffer.getChannelData(0),raw=new DataView(f.bytes.buffer,f.bytes.byteOffset,f.bytes.byteLength);
      for(let i=0;i<samples.length;i++)samples[i]=raw.getInt16(i*2,true)/32768;
      await ctx.resume();if(!active||key!==reviewTicket||audioContext!==ctx)return;
      const s=ctx.createBufferSource();s.buffer=buffer;s.connect(ctx.destination);audioSource=s;
      s.onended=()=>{if(audioSource===s){status.textContent='片段播放结束。静音和待机对照可能无声。';stopAudio();}};
      s.start();root.querySelector('[data-wf-stop]').disabled=false;
      status.textContent='正在播放数字回路片段。声音大小取决于当前设备。';
    }catch{if(active&&key===reviewTicket)status.textContent='浏览器无法播放此片段。采证结论保持不变。';}
  }
  const action=(label,cmd,vals,primary=false)=>{
    actionTable.push([cmd,vals]);
    return `<button class="button${primary?' primary':''}" type="button" data-wf-action="${actionTable.length-1}">${E(label)}</button>`;
  };
  const button=(label,key,attr='')=>`<button type="button" class="button ghost" data-wf-${key}${attr}>${E(label)}</button>`;
  const pill=(txt,tone='')=>`<span class="wf-state"${tone?` data-tone="${tone}"`:''}>${E(txt)}</span>`;
  function steps(p){
    const cursor=Object.hasOwn(phase,p.state)?phase[p.state]:null;
    return `<ol class="wf-steps" aria-label="当前项目进度">${stages.map(([label,desc],i)=>{
      const state=cursor===null?'':cursor===i?(blockedStates.has(p.state)?'blocked':'current'):i<cursor?'done':'future';
      const progress={done:'已完成',current:'当前步骤',blocked:'待复核',future:'未开始'}[state]??'未核对';
      return `<li data-status="${state}"${cursor===i?' aria-current="step"':''}><span class="wf-step-index" aria-hidden="true">${String(i+1).padStart(2,'0')}</span><strong title="${desc}">${label}</strong><span class="wf-step-progress">${progress}</span></li>`;
    }).join('')}</ol>`;
  }
  function latestActions(p,v){
    const role=getActor()?.role,cap=getCapabilities()??{},common={projectId:p.id,versionId:p.versionId,revision:p.revision},
      exact={...common,buildSha256:p.buildSha256,rulesetId:p.rulesetId}, out=[],qa=qaRows();
    if(p.versionId!==versionId)return '<p class="quiet">此处显示历史证据。只有当前版本可以提交新操作。</p>';
    const management=allowedUser(role,manager),judge=allowedUser(role,reviewer),owner=role==='owner';
    if(p.state==='GRAYBOX_PENDING'){
      if(management&&cap.productionContent)out.push(action('锁定制作方案','content.register',common,true));
      if(management&&cap.blueprint)out.push(action('编译蓝图','blueprint.register',common,!out.length));
      if(judge)out.push(action('复核灰盒证据','production.graybox',
        {...common,automatedEvidenceId:v?.blueprint?.automatedEvidenceId},!out.length));
    }
    if(p.state==='LEDGER_PENDING'&&judge)out.push(action('锁定制作账本','production.lock_ledger',common,true));
    if(p.state==='BUILD_PENDING'&&allowedUser(role,runnerManagers))out.push(action('登记当前构建','production.register_build',
      {...common,artifactId:v?.blueprint?.artifactId},true));
    if(p.state==='QUALITY_PENDING'&&p.buildSha256&&p.rulesetId){
      const lane=p.campaign?'campaign':'autoqa',runs=qa.filter(r=>r.lane===lane);
      if(cap.autoqa&&(management||judge)&&p.artifactId&&!runs.length&&aux[lane]&&!aux[lane].notAccessible)
        out.push(action('创建同包采证计划',lane+'.create',{...exact,artifactId:p.artifactId},true));
      if(judge){
        const checked=runs.find(r=>r.run.state==='PASS_FOR_REVIEW'||r.run.state==='REWORK_RECOMMENDED');
        if(checked||!p.artifactId)out.push(action('登记独立终评','production.quality',
          {...exact,...(checked?{[lane==='campaign'?'campaignRunId':'autoQaRunId']:checked.run.id}:{})},!out.length));
      }
    }
    if(p.state==='WAITING_PLAYTEST'){
      if(cap.stream&&eligibleForPlay(p))out.push(action('进入私有试玩','stream.open',exact,true));
      if(owner&&p.qualityId)out.push(action('打开人工裁决','production.decide',{...exact,qualityId:p.qualityId},!out.length));
    }
    if(management&&['REWORK_REQUIRED','REWORK_QUEUED'].includes(p.state))out.push(action('开启返工版本','production.start_rework',common,true));
    if(finalStates.has(p.state)){
      if(cap.release&&management)out.push(action('申请指定范围放行','release.propose',exact,true));
      if(cap.delivery&&owner)out.push(action('管理授权交付','delivery.list',{projectId:p.id},!out.length));
      if(cap.blueprint&&owner&&p.artifactId)out.push(action('登记签名交付包','blueprint.attach_delivery',{projectId:p.id,artifactId:p.artifactId},!out.length));
    }
    return out.length?`<div class="wf-actions">${out.join('')}</div>`:
      '<p class="quiet">没有适合此阶段与身份的直接操作。可以查看历史和已登记的证据。</p>';
  }
  function workRecords(p,v){
    if(p.versionId!==versionId||!preflightStates.includes(p.state)||!allowedUser(getActor()?.role,manager))return '';
    if(p.state!=='GRAYBOX_PENDING')return '';
    const plans=rows(aux.plans?.plans,12).filter(x=>x.versionId===p.versionId&&id(x.id));
    const artifacts=rows(aux.blueprints?.artifacts,12).filter(x=>x.versionId===p.versionId&&id(x.id));
    if(!plans.length&&!artifacts.length)return '';
    const common={projectId:p.id,versionId:p.versionId,revision:p.revision};
    return `<section class="wf-box"><h3>从已登记的记录继续</h3><ul class="wf-rows">${plans.map(x=>{
      const levels=rows(x.levels,6).filter(level=>id(level.levelId));
      return `<li><div><strong>已锁定制作方案 · ${levels.length} 关</strong><small>${E(x.id)}</small></div>${getCapabilities()?.blueprint?
        `<div class="wf-actions">${levels.length>=3?action('编译本方案战役','blueprint.register',{...common,contentPlanId:x.id,campaign:true}):''}${
          !v?.requiresCampaign?levels.map((level,i)=>action('编译第 '+(i+1)+' 关','blueprint.register',{...common,contentPlanId:x.id,levelId:level.levelId})).join(''):''}</div>`:''}</li>`;
    }).join('')}${artifacts.map(x=>`<li><div><strong>${E(x.manifest?.title??'签名蓝图制品')}</strong><small>${E(x.id)}</small></div>${
      getCapabilities()?.blueprint&&!v?.blueprint?action('绑定此蓝图','production.register_blueprint',{...common,artifactId:x.id}):''}</li>`).join('')}</ul></section>`;
  }
  function releasePanel(p){
    const r=rows(aux.release?.releases,25).filter(x=>x.projectId===p.id&&x.versionId===versionId);
    const current=p.versionId===versionId,who=getActor(),role=who?.role,cap=getCapabilities()??{},
      proof=rows(aux.release?.evidence,60).filter(x=>x.projectId===p.id&&x.versionId===versionId&&x.ownerEpoch===p.ownerEpoch&&id(x.id)),
      destinations=[...new Set(proof.filter(x=>x.state==='VERIFIED'&&x.buildSha256===p.buildSha256&&id(x.destination))
        .map(x=>x.destination))].slice(0,10);
    const options=[];
    if(current&&cap.release&&['owner','operator'].includes(role)&&finalStates.has(p.state))for(const destination of destinations){
      for(const [scope,required] of Object.entries(releaseKinds)){
        if(scope==='MARKETPLACE'&&(p.state!=='APPROVED_LISTING'||!(p.qualityTotal>=85)))continue;
        if(r.some(x=>x.scope===scope&&x.destination===destination&&['PENDING','APPROVED'].includes(x.state)))continue;
        const refs=required.map(kind=>proof.find(x=>x.destination===destination&&x.kind===kind&&x.state==='VERIFIED'&&
          x.buildSha256===p.buildSha256&&Number.isFinite(x.validUntil)&&x.validUntil>Date.now()));
        if(refs.every(Boolean)&&new Set(refs.map(e=>e.digest)).size===refs.length)
          options.push(action('用现有证据申请'+scopes[scope]+' · '+destination,'release.propose',{projectId:p.id,
            versionId:p.versionId,buildSha256:p.buildSha256,scope,destination,evidenceIds:refs.map(e=>e.id)}));
      }
    }
    if(!r.length&&!options.length)return '';
    return `<section class="wf-box"><h3>独立放行</h3>${r.length?`<ul class="wf-rows">${r.map(x=>{
      const signatures=rows(x.signatures??x.approvals,3);
      const related=proof.filter(item=>Array.isArray(x.evidenceIds)&&x.evidenceIds.includes(item.id));
      const canApprove=cap.release&&current&&['owner','reviewer'].includes(role)&&x.state==='PENDING'&&
        id(x.id)&&integer(x.revision)&&!signatures.some(s=>s.role===role||s.userId===who.userId)&&x.proposerId!==who.userId&&
        p.coderId!==who.userId&&!related.some(e=>e.issuerId===who.userId||e.recordedBy===who.userId)&&
        (!Array.isArray(x.reasons)||x.reasons.every(reason=>reason==='APPROVALS_PENDING'));
      return `<li><div><strong>${E(scopes[x.scope]??x.scope)}</strong><small>${E(x.destination)} · ${E(statusName(x.state))}</small>${
        Array.isArray(x.reasons)&&x.reasons.length?`<small>${E(x.reasons.filter(v=>typeof v==='string').slice(0,8).join(' · '))}</small>`:''}
        </div>${x.eligible===true?pill('当前有效','good'):pill('未生效','warning')}${canApprove?
        action('查看并提交本人审批','release.approve',{projectId:p.id,releaseId:x.id,revision:x.revision}):''}</li>`;
    }).join('')}</ul>`:''}${options.length?`<div class="wf-actions">${options.join('')}</div>`:''}<p class="quiet">放行仅适用于列出的版本和目的地，不代表渠道受理。</p></section>`;
  }
  function findingsPanel(report){
    const lines=rows(report.findings,20);
    const flags=Array.isArray(report.failureCodes)?report.failureCodes.filter(x=>typeof x==='string').slice(0,20):[];
    if(!lines.length&&!flags.length)return '';
    return `<section class="wf-box"><h3>技术反馈</h3>${lines.length?`<ul class="wf-findings">${lines.map(row=>
      `<li><strong>${E(row.title??row.code??'待核对项')}</strong><p>${E(row.next??row.detail??row.reason??'查看同一构建的采集证据。')}</p></li>`).join('')}</ul>`:''}${
      flags.length?`<p class="quiet">${flags.map(E).join(' · ')}</p>`:''}</section>`;
  }
  function captureReport(){
    if(!review)return '';
    const {lane,run,loading,problem,files,loadingMedia,mediaProblem}=review;
    const report=run?.report;
    const head=`<header class="wf-subhead"><h3 data-wf-report tabindex="-1">${lane==='campaign'?'战役采证报告':'单关采证报告'}</h3>${pill(
      statusName(run.state),run.state==='PASS_FOR_REVIEW'?'good':run.state==='NEEDS_CAPTURE'?'':'warning')}</header>`;
    if(loading||problem||!report)return `<section class="wf-box">${head}${loading?wait('正在读取作业回执…'):problem?
      `<p class="wf-error" role="status">${E(problem)}</p>${button('重试读取','run',`="${E(run.id)}" data-wf-lane="${lane}"`)}`:none('此作业尚未收到已验签的采集回执。')}</section>`;
    const stats=report.metrics??{},audio=report.audio??{},m=stats.growth??{},p=detail.project,current=versionId===p.versionId,role=getActor()?.role,cap=getCapabilities()??{};
    const retry=run.state==='RETRY_INFRA'&&run.attempt<3&&current&&p.state==='QUALITY_PENDING'&&cap.autoqa&&
      (allowedUser(role,manager)||allowedUser(role,reviewer))&&!qaRows().some(x=>x.lane===lane&&x.run.parentRunId===run.id);
    const reviewable=['PASS_FOR_REVIEW','REWORK_RECOMMENDED'].includes(run.state)&&current&&p.state==='QUALITY_PENDING'&&
      allowedUser(role,reviewer)&&lane===(p.campaign?'campaign':'autoqa');
    const repair=run.state==='REWORK_RECOMMENDED'&&lane==='autoqa'&&current&&cap.autoqa&&allowedUser(role,manager)&&
      ['QUALITY_PENDING','REWORK_REQUIRED','REWORK_QUEUED'].includes(p.state);
    const gateActions=[
      retry?action('打开同包重采申请',lane+'.retry',{projectId:p.id,runId:run.id}):'',
      reviewable?action('打开独立终评表单','production.quality',{projectId:p.id,versionId:p.versionId,revision:p.revision,buildSha256:p.buildSha256,
        rulesetId:p.rulesetId,[lane==='campaign'?'campaignRunId':'autoQaRunId']:run.id}):'',
      repair?action('查看自动修复入口','repair.propose',{projectId:p.id,revision:p.revision,runId:run.id}):'',
    ].filter(Boolean);
    const first=Array.isArray(stats.firstRewardMs)?(stats.firstRewardMs.length&&stats.firstRewardMs.every(integer)?Math.max(...stats.firstRewardMs):null):stats.firstRewardMs;
    const metric=(label,val)=>`<div><dt>${label}</dt><dd>${E(val)}</dd></div>`;
    return `<section class="wf-box wf-report">${head}
      <p class="quiet">报告已由服务端按签名与锁定构建核对。它是浏览器技术采证，不代替人工评分、真机听感或发布审批。</p>
      <dl class="wf-metrics">${metric('技巧通关',value(stats.skillWins))}${metric('静置通关',value(stats.idleWins))}
        ${metric('最慢首奖',integer(first)?(first/1000).toFixed(2)+' 秒':'—')}${metric('数字回路声音',audio.status==='NOT_COLLECTED'?'未采集':audio.status?statusName(audio.status):'未采集')}
        ${lane==='campaign'?metric('成长后第二局通关',value(m.secondRun?.verifiedWins)):''}</dl>
      ${gateActions.length?`<div class="wf-actions">${gateActions.join('')}</div>`:''}
      ${findingsPanel(report)}
      <details class="wf-technical"><summary>签名与构建绑定</summary><dl><dt>采证作业</dt><dd>${E(run.id)}</dd><dt>版本</dt><dd>${E(run.versionId)}</dd><dt>包摘要</dt><dd>${E(run.buildSha256)}</dd>
      <dt>报告摘要</dt><dd>${E(report.evidenceSha256)}</dd><dt>签名回执摘要</dt><dd>${E(report.receiptSha256)}</dd></dl></details>
      ${files?renderMedia(files):run.state==='RETRY_INFRA'&&!rows(report.frameHashes).length&&!rows(report.frames).length?
        '<p class="quiet">设施故障回执未形成可展示画面或声音。</p>':
        `<button type="button" class="button" data-wf-fetch-media${loadingMedia?' disabled':''}>${loadingMedia?'正在核对字节…':'核对并显示采集原件'}</button>`}
      ${mediaProblem?`<p class="wf-error" role="status">${E(mediaProblem)}</p>`:''}
    </section>`;
  }
  function renderMedia(files){
    const images=files.filter(x=>x.kind==='image'),sound=files.filter(x=>x.kind==='audio');
    return `<section class="wf-media" aria-label="已校验采集原件"><h3 data-wf-media-title tabindex="-1">已校验采集原件</h3>
      ${!files.length?none('此回执没有录制媒体。'):''}
      ${images.length?`<div class="wf-gallery">${images.map(f=>`<figure><img loading="lazy" decoding="async" alt="${E(pngLabel(f.path))}" src="data:image/png;base64,${f.base64}"><figcaption>${E(pngLabel(f.path))}<small>SHA-256 ${f.sha256.slice(0,12)}…</small></figcaption></figure>`).join('')}</div>`:''}
      ${sound.length?`<div class="wf-sound"><h4>数字回路采集片段</h4><p class="quiet">与同种子、同包的画面相绑定；这不是实体扬声器或真机听感报告。</p><div class="wf-actions">${sound.map(f=>button(audioNames[PCM.exec(f.path)?.[1]]??'试听','audio',`="${E(f.path)}"`)).join('')}
        <button type="button" class="button ghost" data-wf-stop disabled>停止</button></div><p class="quiet" role="status" data-wf-audio-state>选择一个片段试听。静音或待机对照可能无声。</p></div>`:''}</section>`;
  }
  function evidence(p){
    const qa=qaRows();
    return `<section class="wf-box">
      <header class="wf-subhead"><h3>指定版本的采证</h3>${pill((versionId===p.versionId?'当前':'历史')+'版本')}</header>
      ${qa.length?`<ul class="wf-rows">${qa.map(({lane,run})=>`<li><div><strong>${lane==='campaign'?'零广告战役':'单关浏览器采证'}</strong><small>第 ${E(value(run.attempt))} 次 · ${E(run.id)}</small></div>
        ${pill(statusName(run.state),run.state==='PASS_FOR_REVIEW'?'good':'')}
        ${button('查看采证','run',`="${E(run.id)}" data-wf-lane="${lane}" aria-pressed="${review?.run?.id===run.id}"`)}</li>`).join('')}</ul>`:
      none(aux.autoqa?.notAccessible&&aux.campaign?.notAccessible?'当前环境或身份无法读取签名采证。':'这个版本还没有同一构建的采证记录。')}${captureReport()}</section>`;
  }
  function history(p){
    const list=rows(detail.events,35);
    return `<section class="wf-box"><h3>项目历史</h3>${list.length?`<ol class="wf-log">${list.map(x=>
      `<li><div><strong>${E(eventNames[x.type]??x.type??'项目更新')}</strong><small>${E(date(x.at))}</small></div>${pill('修订 '+value(x.revision))}</li>`).join('')}</ol>`:none('没有可见的历史事件。')}${releasePanel(p)}</section>`;
  }
  function qualityView(q){
    if(!q||!isRecord(q.assessment))return '';
    const sc=q.assessment;
    return `<section class="wf-box"><header class="wf-subhead"><h3>独立终评</h3>${pill(statusName(q.verdict??sc.kind))}</header>
      <dl class="wf-metrics">${[['玩法',sc.scores?.depth],['反馈',sc.scores?.juice],['心流',sc.scores?.flow],['视觉',sc.scores?.visual]].map(([k,val])=>`<div><dt>${k}</dt><dd>${E(value(val))}</dd></div>`).join('')}</dl>
      ${typeof sc.reason==='string'?`<p class="quiet">${E(sc.reason)}</p>`:''}
      ${isRecord(sc.gates)?`<ul class="wf-gates">${Object.entries(sc.gates).filter(([key,p])=>Object.hasOwn(gates,key)&&isRecord(p)).map(([key,p])=>
        `<li><span>${gates[key]}</span>${pill(p.pass===true?'过线':p.pass===false?'未过线':'未记录',p.pass===true?'good':'warning')}</li>`).join('')}</ul>`:''}</section>`;
  }
  function grayboxView(v){
    const proof=v?.graybox?.proof??v?.blueprint?.automatedProof;
    if(!isRecord(proof))return '';
    const cases=rows(proof.scenarios,8),reviewed=!!v?.graybox;
    return `<section class="wf-box"><header class="wf-subhead"><div><h3>灰盒对照</h3><p class="quiet">${reviewed?'独立制作评审已登记。':'来自规范编译器的规则对照。等待独立灰盒复核。'}</p></div>${pill(
      proof.pass===true?'策略对照通过':proof.pass===false?'策略对照未过':'未记录结果',proof.pass===true?'good':'warning')}</header>
      ${cases.length?`<ul class="wf-rows">${cases.map(x=>`<li><div><strong>${E(x.id??'局势')}</strong><small>种子 ${E(value(x.seed))} · 预期选择 ${E(x.expected??'—')}</small></div>
      <small>固定：${rows(x.fixed,4).map(c=>E(c.choice)+' '+E(value(c.progress))).join(' · ')||'—'}</small><small>自适应：${E(x.adaptive?.choice??'—')} ${E(value(x.adaptive?.progress))}</small></li>`).join('')}</ul>`:''}</section>`;
  }
  function repairsPanel(p){
    const proposals=rows(aux.repair?.proposals,15).filter(x=>id(x.proposal?.id)&&x.proposal.binding?.projectId===p.id&&x.proposal.binding?.versionId===versionId);
    if(!proposals.length)return '';
    return `<section class="wf-box"><h3>修复候选</h3><ul class="wf-rows">${proposals.map(({proposal:x,lineage})=>`<li><div><strong>${E(x.policyId??'签名技术修复')}</strong><small>${E(x.id)}</small></div>${
      !lineage&&x.status==='READY_FOR_NEW_REVIEW'&&versionId===p.versionId&&getCapabilities()?.autoqa&&allowedUser(getActor()?.role,manager)&&p.state==='REWORK_REQUIRED'?
      action('将该修复送入新版本','repair.apply',{projectId:p.id,versionId,revision:p.revision,proposalId:x.id}):''}</li>`).join('')}</ul>
      <p class="quiet">候选不继承旧裁决，应用后仍需复验。</p></section>`;
  }
  function overview(p,v){
    const current=p.versionId===versionId,build=current?p.buildSha256:v?.build?.buildSha256;
    const q=v?.quality,score=current?p.qualityTotal:q?.assessment?.total,decision=current?p.decision:v?.decision?.decision;
    return `${current?steps(p):''}<div class="wf-split"><section class="wf-box"><header class="wf-subhead">
      <h3>${current?'下一步':'历史版本只读'}</h3></header>
      ${latestActions(p,v)}${current&&p.state==='WAITING_PLAYTEST'&&!eligibleForPlay(p)?
      '<p class="quiet">此构建没有适用的工作台实时试玩后端。只能使用已获准的受控包或现有独立证据，不能拿其他构建代替。</p>':''}</section>
      <section class="wf-box"><h3>版本约束</h3><dl class="wf-metrics">
      <div><dt>构建</dt><dd>${hash(build)?E(build.slice(0,8))+'…'+E(build.slice(-6)):'尚未绑定'}</dd></div>
      <div><dt>终评</dt><dd>${integer(score)?E(score)+'/100':'尚无分数'}</dd></div>
      <div><dt>裁决</dt><dd>${E(decisions[decision]??'尚未裁决')}</dd></div>
      <div><dt>范围</dt><dd>${E(scopes[current?p.qualityScope:v?.ledger?.qualityScope]??'未锁定')}</dd></div></dl>
      ${v?.ledger?`<p class="quiet">${E(v.ledger.objective)}${v.ledger.unit?' · 量尺 '+E(v.ledger.unit):''}</p>`:''}</section></div>
      ${workRecords(p,v)}${grayboxView(v)}${qualityView(q)}${repairsPanel(p)}${releasePanel(p)}
      <details class="wf-technical"><summary>技术标识</summary><dl><dt>项目</dt><dd>${E(p.id)}</dd><dt>版本</dt><dd>${E(versionId)}</dd>
      <dt>构建摘要</dt><dd>${E(build??'—')}</dd><dt>规则</dt><dd>${E(current?p.rulesetId:v?.ledger?.rulesetId??'—')}</dd></dl></details>`;
  }
  const tabs={overview:'生产进度',evidence:'采证与终评',history:'历史和放行'};
  function renderProject(){
    const p=detail?.project;
    if(projectLoading&&!p)return wait('正在读取项目与当前版本…');
    if(!p)return none('从左边选择项目，查看当前阶段、审批和本版本证据。');
    const v=selectedVersion(),versions=rows(detail?.versions).filter(x=>id(x.id)),current=p.versionId===versionId;
    const options=[{id:p.versionId,number:detail?.version?.number},...versions.filter(r=>r.id!==p.versionId).reverse()];
    return `<article class="wf-project"><header class="wf-project-head"><div><p class="wf-scope">${E(scopes[p.qualityScope]??'评审范围未锁定')}</p>
      <h2 data-wf-title tabindex="-1">${E(p.title??'项目')}</h2><p class="wf-title-status">${pill(statusName(p.state),blockedStates.has(p.state)?'warning':finalStates.has(p.state)?'good':'')} <span class="wf-revision">· 当前修订 ${E(value(p.revision))}</span></p></div>
      <div class="wf-select"><label for="wf-version">查看版本</label><select id="wf-version" data-wf-version>${options.map(x=>
      `<option value="${E(x.id)}"${x.id===versionId?' selected':''}>${x.number?'第 '+E(x.number)+' 版':'版本 '+E(x.id.slice(0,8))}${x.id===p.versionId?' · 当前':''}</option>`).join('')}</select></div></header>
      <div class="wf-tabs" role="group" aria-label="项目详情">${Object.entries(tabs).map(([key,label])=>
      `<button type="button" class="button ghost" data-wf-tab="${key}" aria-pressed="${tab===key}">${label}</button>`).join('')}</div>
      ${!current?'<p class="wf-explainer">正在查看历史版本；不会改变当前构建或继承旧裁决。</p>':''}
      ${tab==='evidence'?evidence(p):tab==='history'?history(p):overview(p,v)}${tab==='evidence'?qualityView(v?.quality):''}</article>`;
  }
  function filteredList(){
    const q=filter.toLocaleLowerCase(),matches=list.filter(p=>!q||[p.title,p.id,statusName(p.state)].some(x=>String(x??'').toLocaleLowerCase().includes(q)));
    if(running&&!list.length)return wait('正在读取租户的项目…');
    if(!list.length&&problem)return none('无可显示的项目记录。');
    if(!matches.length)return none(q?'没有匹配的项目。':'此租户尚没有可查看的生产项目。');
    return `<ul class="wf-catalog">${matches.map(p=>`<li><button type="button" class="wf-item" data-wf-project="${E(p.id)}" aria-pressed="${p.id===selected}">
       <strong>${E(p.title??'项目')}</strong><span>${E(statusName(p.state))}</span></button></li>`).join('')}</ul>`;
  }
  function render({keepFocus=false}={}){
    if(!active)return;
    const old=document.activeElement, restore=keepFocus&&root.contains(old)?
      ['data-wf-title','data-wf-report','data-wf-tab','data-wf-project','data-wf-run','data-wf-version','data-wf-filter'].find(a=>old.hasAttribute(a)):null;
    const oldValue=restore?old.getAttribute(restore):null;
    actionTable=[];
    root.innerHTML=`<div class="wf-layout"><aside class="wf-directory" aria-label="租户项目">
      <header class="wf-subhead"><h3>租户项目</h3>
      <button type="button" class="wf-text-button wf-stable-button" data-wf-refresh${running?' disabled':''} aria-busy="${running}">
        <span aria-hidden="${running}">${problem&&!running?'重试读取':'刷新列表'}</span><span aria-hidden="${!running}">正在读取…</span></button></header>
      <label for="wf-filter">筛选项目</label><input id="wf-filter" type="search" placeholder="按名称或阶段搜索" value="${E(filter)}" data-wf-filter maxlength="100" autocomplete="off">
      <div data-wf-catalog>${filteredList()}</div></aside><div class="wf-body" aria-busy="${projectLoading}">${problem?
      `<p class="wf-error" role="status">${E(problem)}</p>`:''}${renderProject()}</div></div>`;
    const win=root.ownerDocument.defaultView;
    function focusHeading(target){
      if(!target)return;
      target.focus({preventScroll:true});
      if(!win?.matchMedia('(max-width: 840px)').matches)return;
      const reveal=()=>{
        // An async refresh may replace this heading. Do not scroll if the
        // reader has moved focus to a filter, action, or dialog in the meantime.
        const current=root.querySelector('[data-wf-title]');
        if(!active||!current||root.ownerDocument.activeElement!==current)return;
        const rect=current.getBoundingClientRect();
        if(rect.top<0||rect.bottom>win.innerHeight)
          win.scrollTo({top:Math.max(0,win.scrollY+rect.top-16),behavior:'instant'});
      };
      reveal();win.requestAnimationFrame(reveal);
    }
    if(pendingFocus){
      const target=root.querySelector(pendingFocus);
      if(pendingFocus==='[data-wf-title]')focusHeading(target);
      else target?.focus({preventScroll:true});
      pendingFocus=null;
    }else if(restore){
      const target=[...root.querySelectorAll('['+restore+']')].find(e=>e.getAttribute(restore)===oldValue);
      if(restore==='data-wf-title')focusHeading(target);else target?.focus({preventScroll:true});
    }
  }
  root.addEventListener('click',event=>{
    if(!active)return;
    const b=event.target.closest('button');
    if(!b||!root.contains(b)||b.disabled)return;
    if(b.hasAttribute('data-wf-refresh'))void show();
    else if(b.hasAttribute('data-wf-project'))void open(b.dataset.wfProject);
    else if(b.hasAttribute('data-wf-tab')&&Object.hasOwn(tabs,b.dataset.wfTab)){
      tab=b.dataset.wfTab;if(tab!=='evidence')stopAudio();pendingFocus='[data-wf-tab="'+tab+'"]';render();
    }else if(b.hasAttribute('data-wf-run'))void inspectRun(b.dataset.wfLane,b.dataset.wfRun);
    else if(b.hasAttribute('data-wf-fetch-media'))void loadMedia();
    else if(b.hasAttribute('data-wf-audio'))void play(b.dataset.wfAudio);
    else if(b.hasAttribute('data-wf-stop')){stopAudio();const s=root.querySelector('[data-wf-audio-state]');if(s)s.textContent='片段已停止。';}
    else if(b.hasAttribute('data-wf-action')){
      const a=actionTable[Number(b.dataset.wfAction)];
      if(a)publish(...a);
    }
  });
  root.addEventListener('input',e=>{
    if(active&&e.target.hasAttribute('data-wf-filter')){filter=e.target.value.slice(0,100);root.querySelector('[data-wf-catalog]').innerHTML=filteredList();}
  });
  root.addEventListener('change',e=>{if(active&&e.target.hasAttribute('data-wf-version'))changeVersion(e.target.value);});
  return Object.freeze({show,hide,reset,open});
}
