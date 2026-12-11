import {isRecord,safeText} from './client.mjs';
import {escape,statusName,scalar} from './presentation.mjs';

const canSee=new Set(['owner','operator','reviewer','worker','auditor']);
const state=z=>typeof z==='string'&&/^[A-Z_]{2,40}$/.test(z)?z:'';
const id=z=>typeof z==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(z);
const e=z=>escape(safeText(typeof z==='string'?z:'',250));
const fmt=z=>typeof z==='number'||typeof z==='string'?scalar('updatedAt',z):'未记录';
const limited=6;
const flow={
  GRAYBOX_PENDING:'等待灰盒复核',LEDGER_PENDING:'等待锁定制作账本',BUILD_PENDING:'等待构建',
  QUALITY_PENDING:'等待终评',WAITING_PLAYTEST:'等待试玩裁决',APPROVED_SELF:'已批准自用',
  APPROVED_LISTING:'已批准申请挂牌',GRAYBOX_REJECTED:'灰盒未通过',KILLED_QUALITY:'质量未通过',
  ARCHIVED_KILLED:'已归档淘汰',REWORK_QUEUED:'已排入返工',REWORK_REQUIRED:'需要返工',NEEDS_ATTENTION:'需要核对',
};
const blocks={
  NEEDS_ATTENTION:'先查看最近的回执与环境记录，确认后再继续。',
  REWORK_REQUIRED:'此版本的终评要求返工，不能以旧分数继续。',
  GRAYBOX_REJECTED:'灰盒未过。先核对策略对照，不进入构建。',
};
const roleNotes={
  owner:'优先查看待试玩裁决和返工项目。',
  operator:'查看待准备的灰盒、构建和返工。',
  reviewer:'核对待灰盒、账本和终评的当前版本；评审权限以服务端为准。',
  worker:'优先查看指派给自己的待构建项目。',
  auditor:'把握项目状态与异常；审计视图不提供制作或批准权限。',
  buyer:'从已开放的商城或买家试玩入口继续。此角色没有制作项目权限。',
  provider:'此身份用于机构回执接入，不能查看制作项目。',
};
const knownCapabilityNames={blueprint:'签名蓝图编译',release:'渠道放行',stream:'私有试玩',buyerPreview:'买家试玩',storefront:'公开买家商城'};
const opsAllowed=new Set(['owner','operator','auditor']);
export const canReadHomeProjects=role=>canSee.has(role);

function next(p,actor){
  const role=actor.role;
  if(p.state==='WAITING_PLAYTEST'&&role==='owner')return {level:1,label:'打开待裁决项目',detail:'核对当前构建、终评和决定依据。'};
  if(p.state==='NEEDS_ATTENTION'&&['owner','operator','auditor'].includes(role))return {level:0,label:'打开异常项目',detail:blocks.NEEDS_ATTENTION};
  if(['REWORK_REQUIRED','REWORK_QUEUED'].includes(p.state)&&['owner','operator'].includes(role))
    return {level:3,label:'打开返工项目',detail:'先核对本版本失败的证据和下一版要求。'};
  if(role==='reviewer'&&p.coderId!==actor.userId){
    if(p.state==='QUALITY_PENDING')return {level:1,label:'打开待终评项目',detail:'核对同一构建的证据。状态不代表已可签发。'};
    if(p.state==='LEDGER_PENDING')return {level:2,label:'打开待锁账本项目',detail:'核对当前版本固定的规则、种子与量尺。'};
    if(p.state==='GRAYBOX_PENDING')return {level:3,label:'打开待灰盒项目',detail:'核对策略对照与实际可用证据。'};
  }
  if(p.state==='BUILD_PENDING'&&(['owner','operator'].includes(role)||role==='worker'&&p.coderId===actor.userId))
    return {level:4,label:'打开待构建项目',detail:'查看当前版本和可信产物绑定。'};
  if(p.state==='GRAYBOX_PENDING'&&role==='operator')return {level:5,label:'打开待灰盒项目',detail:'查看本版制作方案和可用蓝图。'};
  return null;
}

export function workspaceHomeModel(packet,{tenantId,userId,role}={}){
  if(!id(tenantId)||!canReadHomeProjects(role))return {projects:[],work:[],blocked:[]};
  if(!isRecord(packet)||!Array.isArray(packet.projects))return null;
  const seen=new Set(),projects=[];
  for(const p of packet.projects.slice(0,100)){
    if(!isRecord(p)||p.tenantId!==tenantId||!id(p.id)||seen.has(p.id))continue;
    seen.add(p.id);
    const title=safeText(p.title,130).trim()||'未命名项目';
    projects.push({id:p.id,title,state:state(p.state),coderId:id(p.coderId)?p.coderId:null,updatedAt:p.updatedAt});
  }
  const byAge=(a,b)=>{
    const x=Date.parse(a.updatedAt), y=Date.parse(b.updatedAt);
    return Number.isFinite(y)&&Number.isFinite(x)?y-x:0;
  };
  projects.sort(byAge);
  const work=projects.flatMap(project=>{
    const step=next(project,{userId,role});return step?[{project,...step}]:[];
  }).sort((a,b)=>a.level-b.level||byAge(a.project,b.project));
  const blocked=projects.filter(p=>Object.hasOwn(blocks,p.state)).map(project=>({project,detail:blocks[project.state]}));
  return {projects,work,blocked};
}

export function createWorkspaceHome({root,api,getSession,capabilities,goPane,openProject,openIntake,onUnauthorized}){
  let epoch=0,active=false,state='loading',model=null,session=null,error='',clickable=new Set(),returnFromRetry=false;
  const same=s=>{
    const now=getSession();return active&&s.identity===now?.identity&&s.token===now?.token&&s.actor.tenantId===now?.actor.tenantId;
  };
  const heading=(attr,title)=>`<h2 id="${attr}"${attr==='home-title'?' tabindex="-1"':''}>${title}</h2>`;
  const blank=txt=>`<p class="home-note">${e(txt)}</p>`;
  const action=(pane,label)=>`<button type="button" class="button ghost" data-home-pane="${pane}">${label}</button>`;
  function projectButton(project,label,{primary=false}={}){
    clickable.add(project.id);
    return `<button type="button" class="button${primary?' primary':''}" data-home-project="${e(project.id)}" aria-label="${e(label+'：'+project.title)}">${label}</button>`;
  }
  const stateLabel=p=>flow[p.state]??(statusName(p.state)!==p.state?statusName(p.state):'状态待核对');
  function projectRow(p,detail,label,options={}){
    return `<li><div><strong>${e(p.title)}</strong><p class="home-meta">${e(stateLabel(p))}</p>${
      detail?`<p class="home-note">${e(detail)}</p>`:''}</div>${label?projectButton(p,label,options):''}</li>`;
  }
  function accessNotes(role,cap){
    let keys=[];
    if(['owner','operator'].includes(role))keys=['blueprint','release'];
    else if(role==='reviewer')keys=['stream','release'];
    else if(role==='buyer')keys=['storefront','buyerPreview'];
    if(!keys.length)return '';
    return `<dl class="home-access">${keys.map(k=>`<div><dt>${knownCapabilityNames[k]}</dt><dd${
      cap[k]===true?'':` data-blocked="${cap[k]===false?'yes':'unknown'}"`}>${cap[k]===true?'已配置':cap[k]===false?'未开放':'状态未确认'}</dd></div>`).join('')}</dl>`;
  }
  function render(){
    if(!active||!session)return;
    const {actor}=session,cap=capabilities()??{};
    root.dataset.homeState=state;
    root.setAttribute('aria-busy',String(state==='loading'));
    const focused=root.contains(document.activeElement)?document.activeElement:null;
    const old=focused?.dataset?.homeProject??null,oldRetry=focused?.hasAttribute('data-home-retry');
    clickable=new Set();
    const work=model?.work??[],blocked=model?.blocked??[],projects=model?.projects??[];
    const busy=state==='loading',permitted=canReadHomeProjects(actor.role),hasData=!!model;
    const workSlice=work.slice(0,limited),blockSlice=blocked.slice(0,limited);
    const occupied=new Set(workSlice.map(row=>row.project.id));
    const blockedRows=blockSlice.map(({project,detail})=>{
      const inWork=occupied.has(project.id);occupied.add(project.id);
      return projectRow(project,detail,inWork?null:'打开阻塞项目');
    });
    const recent=projects.filter(p=>!occupied.has(p.id)).slice(0,limited);
    const shortcuts=[];
    if(opsAllowed.has(actor.role))shortcuts.push(action('ops','查看运营记录'));
    if(actor.role==='buyer'&&cap.storefront===true)shortcuts.push('<a class="button" href="/storefront/">打开买家商城</a>');
    if(actor.role==='buyer'&&cap.buyerPreview===true)shortcuts.push(action('buyer','查看买家试玩'));
    if(actor.role==='provider'&&cap.market===true)shortcuts.push(action('market','查看交易记录'));
    root.innerHTML=`<div class="home-intro"><p class="home-workspace">当前工作区 <strong>${e(actor.tenantId)}</strong></p>
      <p class="home-note">${e(roleNotes[actor.role]??'仅显示当前身份允许读取的工作区记录。')}</p></div>
      ${state==='error'||state==='denied'?`<div class="home-recovery"><p class="home-problem" role="status">${e(error)}</p>${
        state==='error'?'<button type="button" class="button" data-home-retry>重试读取项目</button>':''}</div>`:
        returnFromRetry&&busy?'<div class="home-recovery"><button type="button" class="button" data-home-retry aria-disabled="true" aria-busy="true">正在读取项目</button></div>':''}
      <section class="home-section" data-home-work aria-labelledby="home-title">${heading('home-title','待办与下一步')}
      ${busy&&!hasData?'<div class="home-skeleton" role="status"><p>正在读取本工作区的项目…</p><i aria-hidden="true"></i><i aria-hidden="true"></i></div>':
        permitted&&hasData&&workSlice.length?`<ul class="home-rows">${workSlice.map(({project,detail,label},index)=>projectRow(project,detail,label,{primary:index===0})).join('')}</ul>`:
        permitted&&hasData?blank(projects.length?'目前没有与当前角色匹配的项目步骤。':'当前工作区没有项目。'):
        !permitted?blank('这个身份没有制作待办可显示。'):blank('未取得项目记录，不推断待办为空。')}
      ${permitted&&hasData&&!projects.length&&['owner','operator'].includes(actor.role)&&cap.production===true?
      '<button type="button" class="button primary" data-home-create>填写立项批次</button>':''}
      ${shortcuts.length?`<div class="home-actions">${shortcuts.join('')}</div>`:''}</section>
      <section class="home-section" data-home-projects aria-labelledby="home-projects-title">
      <div class="home-section-heading">${heading('home-projects-title','项目')}${permitted?action('projects','浏览全部项目'):''}</div>
      ${recent.length?`<ul class="home-rows">${recent.map(p=>projectRow(p,p.updatedAt?'更新 '+fmt(p.updatedAt):'','查看项目')).join('')}</ul>`:
      blank(hasData&&projects.length?'最近需要处理的项目已列在待办或阻塞中。':busy?'待读取项目记录。':hasData?'当前工作区没有项目。':permitted?'项目记录不可核对。':'当前角色不读取制作项目。')}
      ${projects.length>recent.length+occupied.size?blank('首页仅列部分记录，在项目流程中查看全部。'):''}</section>
      <section class="home-section" data-home-blocked aria-labelledby="home-blocked-title">
      ${heading('home-blocked-title','阻塞与开放范围')}
      ${blockedRows.length?`<ul class="home-rows">${blockedRows.join('')}</ul>`:
        blank(hasData?'当前项目记录未标记阻塞。':'没有已核对的项目阻塞信息。')}
      ${accessNotes(actor.role,cap)}</section>`;
    if(returnFromRetry&&!busy){root.querySelector(state==='error'?'[data-home-retry]':'#home-title')?.focus({preventScroll:true});returnFromRetry=false;}
    else if(oldRetry)root.querySelector('[data-home-retry]')?.focus({preventScroll:true});
    else if(old)[...root.querySelectorAll('[data-home-project]')].find(el=>el.dataset.homeProject===old)?.focus({preventScroll:true});
  }
  root.addEventListener('click',event=>{
    const btn=event.target.closest?.('button');
    if(!active||!btn||!root.contains(btn)||!same(session))return;
    const pid=btn.dataset.homeProject;
    if(btn.hasAttribute('data-home-retry')&&state==='error'){returnFromRetry=true;void show();}
    else if(pid&&clickable.has(pid))openProject(pid);
    else if(btn.hasAttribute('data-home-create')&&['owner','operator'].includes(session.actor.role)&&
      state==='ready'&&model?.projects.length===0&&capabilities()?.production===true)openIntake();
    else if(['projects','ops','buyer','market'].includes(btn.dataset.homePane))goPane(btn.dataset.homePane);
  });
  async function show(){
    const s=getSession();if(!s)return;
    const serial=++epoch;
    if(session?.identity!==s.identity){model=null;error='';}
    session=s;root.hidden=false;active=true;error='';
    if(!canReadHomeProjects(s.actor.role)){state='ready';model=null;render();return;}
    state='loading';render();
    try{
      const r=await api.query('production.list',{},s.token);
      if(serial!==epoch||!same(s))return;
      const result=workspaceHomeModel(r,s.actor);if(!result)throw Error('Unconfirmed projects');
      model=result;state='ready';
    }catch(err){
      if(serial!==epoch||!same(s))return;
      if(err.status===401){hide();onUnauthorized();return;}
      if(err.status===403){state='denied';model=null;error='当前身份未获准读取项目记录。';}
      else {state='error';error=model?'未能刷新。下方仍是上次读取的记录，可选择「读取最新记录」重试。':
        '项目记录未确认，可选择「读取最新记录」重试。';}
    }
    render();
  }
  function hide(){epoch++;active=false;model=null;session=null;error='';returnFromRetry=false;clickable.clear();root.hidden=true;
    root.replaceChildren();root.removeAttribute('data-home-state');root.removeAttribute('aria-busy');}
  return {show,hide,reset:hide,render};
}
