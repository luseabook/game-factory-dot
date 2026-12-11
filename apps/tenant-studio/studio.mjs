const ID=/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const INVITE=/^(?:gfr|gfi|gfsr)_[a-zA-Z0-9_-]{43}$/;
const TITLE=/^[\p{L}\p{N} ·、。-]{1,40}$/u;
const difficultyLabels={easy:'轻松',normal:'标准',hard:'挑战'};
const themeLabels={light:'日光',dark:'夜色',ocean:'潮汐'};
const roleLabels={owner:'工作室负责人',operator:'制作成员',reviewer:'评审成员',worker:'执行成员',auditor:'审计成员'};
const icons={
  'route-choice':'<path d="M4 30V17l8-8v21m0-13 8-8 12 12M4 30h8m8-21V4m12 17v9m-5-5 5 5 5-5"/><circle cx="4" cy="17" r="1.5"/>',
  'dodge-collect':'<path d="M4 25h32M4 16h32M4 7h32M18 32l2-5 2 5m-2-5v-4"/><circle cx="11" cy="16" r="2"/><circle cx="29" cy="7" r="2"/><path d="m27 25 2-3 2 3Z"/>',
  'sequence-memory':'<rect x="5" y="6" width="12" height="10" rx="2"/><rect x="23" y="6" width="12" height="10" rx="2"/><rect x="5" y="23" width="12" height="10" rx="2"/><rect x="23" y="23" width="12" height="10" rx="2"/><path d="m28 27 2 2 3-4m-23-12h3"/>',
};
const errors={
  STUDIO_DISABLED:'这个环境还没有开放游戏工作室。',
  STUDIO_SESSION_REQUIRED:'会话已结束。请用新的访问邀请进入工作室。',
  STUDIO_ACCESS_REVOKED:'工作室访问已停用。请联系管理员。',
  STUDIO_INVITE_UNAVAILABLE:'这份邀请不可用，可能已使用、过期或不适用于此工作室。请联系邀请方。',
  STUDIO_ROLE_FORBIDDEN:'当前角色没有此操作的权限。',
  STUDIO_FORBIDDEN:'当前角色没有此操作的权限。',
  STUDIO_NOT_FOUND:'没有找到这条工作室记录。',
  STUDIO_DRAFT_NOT_FOUND:'这个游戏不在当前工作室，或记录已不可读。',
  STUDIO_VERSION_CHANGED:'游戏版本已变化。这次操作未确认，请先刷新游戏记录。',
  STUDIO_VERSION_MISMATCH:'游戏版本已变化。这次操作未确认，请先刷新游戏记录。',
  STUDIO_IDEMPOTENCY_CONFLICT:'这次请求和此前的请求不匹配。请读取当前记录后再操作。',
  STUDIO_BAD_INPUT:'填写的内容没有通过检查，请核对输入后再试。',
};
const own=(o,k)=>Object.hasOwn(o,k);
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const string=(x,n=250)=>typeof x==='string'?x.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'').slice(0,n):'';
const id=x=>typeof x==='string'&&ID.test(x);
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const makeKey=()=>globalThis.crypto.randomUUID?.()??Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
const when=x=>{
  if(typeof x!=='string'&&typeof x!=='number')return '';
  const d=new Date(x);return Number.isFinite(d.getTime())?new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium',timeStyle:'short'}).format(d):'';
};
const pausedRequest=e=>!e?.status||e.status>=500||[408,429].includes(e.status);
const tip=(e,otherwise)=>own(errors,e?.code)?errors[e.code]:e?.status===403?'当前身份或环境不允许此操作。':e?.status===404?'没有找到这条工作室记录。':otherwise;

export function scrubInvite(location,history){
  const value=location.hash;
  if(typeof value!=='string'||!value)return '';
  // Do not put the fragment into a new history state, URL, local storage, or referrer.
  history.replaceState(null,'',location.pathname);
  if(!value.startsWith('#invite='))return '';
  return /^#invite=(?:gfr|gfi|gfsr)_[a-zA-Z0-9_-]{43}$/.test(value)?value.slice(8):'';
}
export function createStudioApi(fetcher=(...args)=>fetch(...args)){
  return async (path,{method='GET',body,key}={})=>{
    if(!/^(?:session|templates|drafts(?:\/[a-zA-Z0-9_.:%-]+(?:\/feedback)?)?)$/.test(path))
      throw Error('Unsupported Studio request');
    const headers={Accept:'application/json'};
    if(body!==undefined)headers['Content-Type']='application/json';
    if(key)headers['Idempotency-Key']=key;
    let r;
    try{r=await fetcher('/studio/api/'+path,{method,headers,credentials:'same-origin',mode:'same-origin',cache:'no-store',
      referrerPolicy:'no-referrer',redirect:'error',signal:AbortSignal.timeout(10000),
      ...(body!==undefined?{body:JSON.stringify(body)}:{})});}catch{throw Object.assign(Error('Unconfirmed Studio request'),{status:0});}
    let packet;
    try{packet=await r.json();}catch{throw Object.assign(Error('Missing Studio receipt'),{status:r.ok?0:r.status});}
    if(!r.ok||!object(packet)||object(packet.error))
      throw Object.assign(Error('Studio request not confirmed'),{status:r.ok?0:r.status,code:string(packet?.error?.code,70)});
    return packet;
  };
}
const paths={
  draft:value=>'/studio/api/drafts/'+encodeURIComponent(value)+'/play',
  template:value=>'/studio/api/templates/'+encodeURIComponent(value)+'/play',
};
export function studioTemplates(value){
  if(!Array.isArray(value))return null;
  const found=new Set();
  return value.slice(0,12).flatMap(t=>{
    if(!object(t)||!id(t.id)||!own(icons,t.id)||found.has(t.id)||typeof t.title!=='string'||!t.title.trim())return [];
    found.add(t.id);
    const previewPath=t.previewPath===paths.template(t.id)?t.previewPath:null;
    return [{id:t.id,title:string(t.title,80),description:string(t.description,240),
      defaultTitle:TITLE.test(t.defaultTitle??'')?t.defaultTitle:'',
      defaultDifficulty:own(difficultyLabels,t.defaultDifficulty)?t.defaultDifficulty:'easy',
      defaultTheme:own(themeLabels,t.defaultTheme)?t.defaultTheme:'light',previewPath}];
  });
}
export function studioRecommendation(idea,templates){
  if(typeof idea!=='string'||!Array.isArray(templates))return null;
  const text=idea.slice(0,160).toLowerCase();
  const keys={
    'route-choice':['路线','规划','分岔','绕行','电量','航路','route'],
    'dodge-collect':['躲避','收集','拾取','换道','闪避','接住','dodge'],
    'sequence-memory':['记忆','记住','顺序','复述','颜色','复现','memory'],
  };
  const scored=templates.flatMap(t=>own(keys,t.id)?[{id:t.id,score:keys[t.id].filter(k=>text.includes(k)).length}]:[])
    .sort((a,b)=>b.score-a.score);
  return scored[0]?.score>(scored[1]?.score??0)?scored[0].id:null;
}
export function studioDraft(value){
  if(!object(value)||!id(value.id)||!id(value.versionId)||!Number.isSafeInteger(value.version)||value.version<1||
    !id(value.templateId)||typeof value.title!=='string'||!value.title.trim())return null;
  const feedback=Array.isArray(value.feedback)?value.feedback.slice(0,100).flatMap(entry=>
    id(entry?.id)&&entry.versionId===value.versionId&&(!entry.draftId||entry.draftId===value.id)&&typeof entry.comment==='string'?
    [{id:entry.id,versionId:entry.versionId,rating:entry.rating,comment:string(entry.comment,1000),createdAt:entry.createdAt}]:[]):[];
  return {id:value.id,title:string(value.title,80),templateId:value.templateId,versionId:value.versionId,version:value.version,
    difficulty:own(difficultyLabels,value.difficulty)?value.difficulty:null,theme:own(themeLabels,value.theme)?value.theme:null,
    updatedAt:value.updatedAt,createdAt:value.createdAt,feedback,playPath:value.playPath===paths.draft(value.id)?value.playPath:null};
}
function studioSession(value){
  if(!object(value?.actor)||!object(value?.tenant)||!id(value.actor.tenantId)||!id(value.actor.userId)||
     value.tenant.tenantId!==value.actor.tenantId||!own(roleLabels,value.actor.role)||!when(value.expiresAt))return null;
  return {actor:{tenantId:value.actor.tenantId,userId:value.actor.userId,role:value.actor.role},
    tenant:{name:string(value.tenant.name,100)||value.actor.tenantId},expiresAt:value.expiresAt,
    capabilities:{createDraft:value.capabilities?.createDraft===true,leaveFeedback:value.capabilities?.leaveFeedback===true}};
}
function attempt(previous,body){
  const serialized=JSON.stringify(body);
  return previous?.serialized===serialized?previous:{serialized,key:makeKey()};
}

if(typeof document!=='undefined'&&typeof location!=='undefined')mountStudio(scrubInvite(location,history));

function mountStudio(linkInvite){
  const $=value=>document.getElementById(value),api=createStudioApi();
  const nav=$('studio-nav'),workspace=$('studio-workspace'),login=$('studio-login'),initial=$('studio-initial');
  const pages=['create','games','draft','delivery','settings'];
  let session=null,epoch=0,pane='games',game=null,games=null,templates=null,selected=null,playFrame=null,templateFrame=null,previewReturn=null;
  let writing=false,sessionHold=false,gameRead=0,templateRead=0,draftRead=0,sessionRead=0,pendingCreate=null,pendingFeedback=null;
  let sessionAction='check',detailFocus=null,gamesProblem='',templatesProblem='';

  const text=(element,value)=>{element.textContent=value;};
  const show=(element,visible)=>{element.hidden=!visible;};
  const focus=element=>element?.focus({preventScroll:true});
  const announce=(message='',kind='info')=>{
    const p=$('studio-status');text(p,message);p.dataset.kind=kind;show(p,!!message);
  };
  const field=(element,message='')=>{text(element,message);show(element,!!message);};
  const readyForCreate=()=>session?.capabilities.createDraft===true;
  const live=(stamp)=>stamp===epoch&&!!session;
  function busy(control,yes){
    control.setAttribute('aria-busy',String(yes));
    if(yes)control.setAttribute('aria-disabled','true');else control.removeAttribute('aria-disabled');
  }
  function closeFrame(which,{restore=false}={}){
    const draft=which==='draft',f=draft?playFrame:templateFrame;
    if(f)f.remove();
    if(draft){
      playFrame=null;show($('studio-frame-host'),false);show($('studio-stop-play'),false);show($('studio-play'),true);
      text($('studio-player-state'),'');
      if(restore)focus($('studio-play'));
    }else{
      templateFrame=null;show($('studio-template-preview'),false);text($('studio-preview-state'),'');
      if(restore){const el=previewReturn;previewReturn=null;if(el?.isConnected&&el.getClientRects().length)focus(el);else focus($('studio-create-title'));}
    }
  }
  function clearPrivate(){
    epoch++;gameRead++;templateRead++;draftRead++;
    closeFrame('draft');closeFrame('template');nav.hidden=true;workspace.hidden=true;
    $('studio-tenant-name').hidden=true;text($('studio-tenant-name'),'');
    session=null;game=null;games=null;templates=null;selected=null;detailFocus=null;pendingCreate=null;pendingFeedback=null;
    gamesProblem='';templatesProblem='';delete $('studio-reload-draft').dataset.draftRetry;
    for(const name of ['studio-games-list','studio-delivery-list','studio-template-list','studio-feedback-list','studio-session-facts'])
      $(name).replaceChildren();
    text($('studio-draft-title'),'');text($('studio-draft-meta'),'');text($('studio-config-title'),'');text($('studio-config-desc'),'');
    for(const name of ['studio-feedback-version','studio-games-state','studio-delivery-state','studio-draft-state'])text($(name),'');
    show($('studio-config'),false);show($('studio-config-empty'),true);show($('studio-tuning'),false);stage('pick');
    for(const name of ['studio-name','studio-feedback-text','studio-feedback-rating','studio-idea-text'])$(name).value='';
    $('studio-idea').open=false;$('studio-idea-result').replaceChildren();
    for(const name of ['studio-login-error','studio-generate-error','studio-feedback-error'])field($(name));
  }
  function presentGuest({message='',direction='info',move=true}={}){
    clearPrivate();show(initial,false);show(login,true);
    if(linkInvite){$('studio-invite').value=linkInvite;show($('studio-link-invite'),true);}
    announce(message,direction);
    if(move)focus(linkInvite?$('studio-login-submit'):$('studio-invite'));
  }
  function unusableSession(err){
    if(err?.status!==401)return false;
    linkInvite='';$('studio-invite').value='';show($('studio-link-invite'),false);
    presentGuest({message:tip(err,'会话已结束，请用新的访问邀请登录。'),direction:'warning'});
    return true;
  }
  function presentShell(candidate,move=true){
    clearPrivate();session=candidate;sessionAction='check';linkInvite='';$('studio-invite').value='';show($('studio-link-invite'),false);
    show(login,false);show(initial,false);show(nav,true);show(workspace,true);
    show($('studio-tenant-name'),true);text($('studio-tenant-name'),candidate.tenant.name);
    announce();navigate('games',{move});void readTemplates();
  }
  function sessionProblem(message,{mode='check'}={}){
    sessionAction=mode;show(login,false);show(initial,true);show($('studio-session-retry'),true);
    text($('studio-initial-message'),message);
    text($('studio-session-retry'),mode==='signout'?'重试退出':'重新检查会话');
    focus($('studio-session-retry'));
  }
  async function checkSession({move=false}={}){
    const serial=++sessionRead;
    show($('studio-session-retry'),false);text($('studio-initial-message'),'正在确认工作室会话…');
    try{
      const packet=await api('session');if(serial!==sessionRead)return;
      const s=studioSession(packet);if(!s)throw Error('Unknown Studio session');
      presentShell(s,move);
    }catch(e){
      if(serial!==sessionRead)return;
      if(e.status===401){presentGuest({move});return;}
      sessionProblem(tip(e,'暂时无法确认工作室会话。重新检查，不会提交邀请码。'));
    }
  }
  $('studio-invite').addEventListener('input',()=>{
    field($('studio-login-error'));
    if(linkInvite!==$('studio-invite').value){linkInvite='';show($('studio-link-invite'),false);}
  });
  $('studio-login-form').addEventListener('submit',async event=>{
    event.preventDefault();if(writing||sessionHold||session)return;
    const inviteCode=$('studio-invite').value.trim(),button=$('studio-login-submit');
    if(!INVITE.test(inviteCode)){field($('studio-login-error'),'请填写完整的工作室邀请码。');return;}
    const serial=++sessionRead;
    writing=true;busy(button,true);field($('studio-login-error'),'正在核对邀请…');
    try{
      const packet=await api('session',{method:'POST',body:{inviteCode}});
      if(serial!==sessionRead)return;
      const s=studioSession(packet);
      if(!s)throw Object.assign(Error('Unknown Studio session'),{status:0});
      presentShell(s);
    }catch(e){
      if(serial!==sessionRead)return;
      if(pausedRequest(e)){
        // A lost response may have already established an HttpOnly session.
        // A read is sufficient to recover without replaying a one-time code.
        try{
          const packet=await api('session');
          if(serial!==sessionRead)return;
          const s=studioSession(packet);if(s){presentShell(s);return;}
        }catch{}
        if(serial===sessionRead)field($('studio-login-error'),'接受结果未确认。没有找到新的会话；请联系邀请方核对，必要时获取新的邀请码。');
      } else field($('studio-login-error'),tip(e,'未能接受这份邀请，请联系邀请方核对。'));
    }finally{writing=false;busy(button,false);}
  });
  async function signout(){
    if(writing||sessionHold)return;
    sessionHold=true;++sessionRead;clearPrivate();announce();
    show(initial,true);show(login,false);show($('studio-session-retry'),false);text($('studio-initial-message'),'正在退出工作室…');
    try{
      const packet=await api('session',{method:'DELETE'});
      if(packet.signedOut!==true)throw Error('Signout not confirmed');
      presentGuest({message:'已退出工作室。重新进入时，请使用新的访问邀请。'});
    }catch(e){
      if(e.status===401)presentGuest({message:'当前会话已结束。'});
      else sessionProblem('退出结果未确认。工作室数据已从此页面移除，可以再次退出以核对会话。',{mode:'signout'});
    }finally{sessionHold=false;}
  }
  $('studio-session-retry').addEventListener('click',()=>{
    if(writing||sessionHold)return;
    if(sessionAction==='signout')void signout();else void checkSession({move:true});
  });
  $('studio-signout').addEventListener('click',()=>void signout());

  function navigate(next,{move=true,read=true}={}){
    if(!session||!pages.includes(next))return;
    if(next!=='draft'){closeFrame('draft');++draftRead;}
    if(next!=='create')closeFrame('template');
    pane=next;
    for(const page of pages)show($('studio-'+page),page===pane);
    for(const btn of nav.querySelectorAll('[data-studio-pane]')){
      if(btn.dataset.studioPane===(next==='draft'||next==='create'?'games':next))btn.setAttribute('aria-current','page');
      else btn.removeAttribute('aria-current');
    }
    if(move)focus($('studio-'+next+'-title'));
    if((next==='games'||next==='delivery')&&read){renderLists();void readGames();}
    if(next==='settings')renderSettings();
    if(next==='create'){renderTemplates();if(!templates)void readTemplates();}
  }
  nav.addEventListener('click',event=>{
    const b=event.target.closest('button[data-studio-pane]');
    if(!b||!session||writing)return;
    announce();navigate(b.dataset.studioPane);
  });
  workspace.addEventListener('click',event=>{
    const b=event.target.closest('button');
    if(!b||writing||!session)return;
    if(b.dataset.studioGo&&b.getClientRects().length){announce();navigate(b.dataset.studioGo);}
    const draftId=b.dataset.draftId;
    if(id(draftId)&&games?.some(g=>g.id===draftId)){detailFocus=b;void openDraft(draftId);}
  });
  $('studio-back-games').addEventListener('click',()=>{
    if(writing)return;
    const target=detailFocus;detailFocus=null;
    const prior=pane;navigate('games',{move:!target,read:false});renderLists();
    if(prior==='draft'&&target?.isConnected&&target.getClientRects().length){focus(target);return;}
    const candidate=target?.dataset?.draftId;
    const newTarget=candidate?[...$('studio-games-list').querySelectorAll('[data-draft-id]')].find(el=>el.dataset.draftId===candidate):null;
    focus(newTarget??$('studio-games-title'));
  });
  async function readTemplates(){
    if(!session)return;
    const stamp=epoch,n=++templateRead;
    text($('studio-template-state'),templates?'正在确认模板列表…':'正在读取玩法模板…');
    show($('studio-template-retry'),false);
    try{
      const p=await api('templates');if(!live(stamp)||n!==templateRead)return;
      const list=studioTemplates(p.templates);
      if(!list)throw Error('Unknown template list');
      templates=list;templatesProblem='';renderTemplates();renderLists();
    }catch(e){
      if(!live(stamp)||n!==templateRead||unusableSession(e))return;
      templatesProblem=tip(e,templates?'未能刷新模板，下方显示上次读取的列表。':'未能读取玩法模板，请重新读取。');
      renderTemplates();
      show($('studio-template-retry'),e.status!==403&&e.status!==404);
    }
  }
  function renderTemplates(problem=templatesProblem){
    const box=$('studio-template-list'),selectedId=selected?.id;
    const current=document.activeElement,old=box.contains(current)?current.closest('[data-template-id]')?.dataset?.templateId:null;
    const oldAction=current?.hasAttribute('data-template-preview')?'[data-template-preview]':'[data-template-pick]';
    text($('studio-template-state'),problem||(!templates?'正在读取玩法模板…':!templates.length?'当前没有可选模板。':''));
    box.innerHTML=(templates??[]).map(t=>`<li data-template-id="${t.id}"><article class="template-record">
      <span class="template-icon" aria-hidden="true"><svg viewBox="0 0 40 40">${icons[t.id]}</svg></span>
      <div class="template-copy"><h3>${esc(t.title)}</h3><p>${esc(t.description)}</p></div>
      <div class="template-actions">${t.previewPath?`<button type="button" class="secondary" data-template-preview aria-label="${esc('试玩模板：'+t.title)}">试玩模板</button>`:''}
      ${readyForCreate()?`<button type="button" class="secondary" data-template-pick aria-pressed="${t.id===selectedId}" aria-label="${esc('选择玩法：'+t.title)}">选择玩法</button>`:''}</div></article></li>`).join('');
    if(old)box.querySelector('li[data-template-id="'+old+'"]')?.querySelector(oldAction)?.focus({preventScroll:true});
    show($('studio-config-empty'),!selected&&readyForCreate());
  }
  $('studio-template-retry').addEventListener('click',()=>void readTemplates());
  $('studio-idea-form').addEventListener('submit',event=>{
    event.preventDefault();if(!session||writing)return;
    const out=$('studio-idea-result'),match=studioRecommendation($('studio-idea-text').value,templates);
    const t=templates?.find(row=>row.id===match);
    if(!t){text(out,templates?'现有玩法暂无明确匹配。可以直接浏览模板，不会自动生成游戏。':'请先读取玩法模板，再尝试匹配。');return;}
    const hint=document.createElement('p');text(hint,'可以先看「'+t.title+'」。不会替你选择或创建游戏。');
    out.replaceChildren(hint);
    if(!readyForCreate())return;
    const confirm=document.createElement('button');confirm.type='button';confirm.className='secondary';confirm.dataset.studioRecommend=t.id;
    text(confirm,'选择这个模板');confirm.addEventListener('click',()=>{if(!writing&&readyForCreate())selectTemplate(t);});out.append(confirm);
  });
  $('studio-template-list').addEventListener('click',event=>{
    const b=event.target.closest('button');
    const t=templates?.find(x=>x.id===b?.closest('li[data-template-id]')?.dataset.templateId);
    if(!b||!t||writing)return;
    if(b.hasAttribute('data-template-preview')&&t.previewPath)showPreview(t,b);
    else if(b.hasAttribute('data-template-pick')&&readyForCreate())selectTemplate(t);
  });
  function stage(which){
    for(const item of document.querySelectorAll('[data-studio-step]')){
      if(item.dataset.studioStep===which)item.setAttribute('aria-current','step');else item.removeAttribute('aria-current');
    }
  }
  function selectTemplate(t){
    closeFrame('template');
    if(selected?.id!==t.id){
      selected=t;pendingCreate=null;field($('studio-generate-error'));
      $('studio-name').value=t.defaultTitle;
      $('studio-difficulty').value=t.defaultDifficulty;
      $('studio-theme').value=t.defaultTheme;
    }
    text($('studio-config-title'),t.title);text($('studio-config-desc'),'为自己的版本选择名称、难度和主题。');
    show($('studio-config'),true);show($('studio-tuning'),true);show($('studio-config-empty'),false);stage('tune');
    renderTemplates();
    const target=$('studio-config-title');focus(target);
    if(window.matchMedia('(max-width: 680px)').matches)target.scrollIntoView({block:'start',behavior:'instant'});
  }
  function frame(src,title,kind){
    const el=document.createElement('iframe');
    el.id=kind==='draft'?'studio-game-frame':'studio-template-frame';el.title=title;
    el.setAttribute('sandbox','allow-scripts');el.referrerPolicy='no-referrer';el.src=src;
    return el;
  }
  function showPreview(t,source){
    if(!session||!t.previewPath||t.previewPath!==paths.template(t.id))return;
    closeFrame('template');previewReturn=source;show($('studio-template-preview'),true);
    text($('studio-preview-title'),'试玩模板：'+t.title);
    const player=frame(t.previewPath,'模板试玩：'+t.title,'template');templateFrame=player;
    text($('studio-preview-state'),'正在打开试玩窗口…');
    player.addEventListener('load',()=>{if(templateFrame===player)text($('studio-preview-state'),'请在窗口中选择开始。若没有开始按钮，结束试玩后再试。');});
    $('studio-template-frame-host').replaceChildren(player);
    const title=$('studio-preview-title');focus(title);title.scrollIntoView({block:'start',behavior:'instant'});
  }
  $('studio-close-template').addEventListener('click',()=>closeFrame('template',{restore:true}));
  $('studio-example').addEventListener('click',()=>{
    if(writing)return;
    const t=templates?.find(x=>x.id==='route-choice'&&x.previewPath)??templates?.find(x=>x.previewPath);
    if(!t)return;
    navigate('create');showPreview(t,$('studio-template-list').querySelector('[data-template-id="'+t.id+'"] [data-template-preview]'));
  });
  $('studio-generate-form').addEventListener('submit',async event=>{
    event.preventDefault();if(writing||!readyForCreate()||!selected)return;
    const title=$('studio-name').value.trim(),difficulty=$('studio-difficulty').value,theme=$('studio-theme').value;
    if(!TITLE.test(title)||!own(difficultyLabels,difficulty)||!own(themeLabels,theme)){
      field($('studio-generate-error'),'请用 1–40 字填写游戏名，可用文字、数字、空格或「·、。-」。');
      focus($('studio-name'));return;
    }
    const body={templateId:selected.id,title,difficulty,theme},stamp=epoch;
    pendingCreate=attempt(pendingCreate,body);
    writing=true;busy($('studio-generate'),true);field($('studio-generate-error'));announce('正在准备你的试玩版本…');
    try{
      const packet=await api('drafts',{method:'POST',body,key:pendingCreate.key});
      if(!live(stamp))return;
      const draft=studioDraft(packet.draft);
      if(!draft||draft.templateId!==body.templateId||draft.title!==title)throw Error('Unknown draft receipt');
      pendingCreate=null;games=[draft,...(games??[]).filter(x=>x.id!==draft.id)];gamesProblem='';game=draft;detailFocus=null;pendingFeedback=null;
      stage('play');navigate('draft',{move:false,read:false});showDraft();focus($('studio-draft-title'));
      announce('已保存到「我的游戏」。开始试玩，看看实际效果。');
    }catch(e){
      if(!live(stamp)||unusableSession(e))return;
      announce();field($('studio-generate-error'),tip(e,pausedRequest(e)?
        '尚未确认保存。填写的内容还在；可用相同内容重试，也可先到「我的游戏」核对。':'未能生成试玩版本。填写的内容已保留。'));
    }finally{writing=false;busy($('studio-generate'),false);}
  });
  for(const name of ['studio-name','studio-difficulty','studio-theme'])$(name).addEventListener('input',()=>field($('studio-generate-error')));

  async function readGames(){
    if(!session)return;
    const stamp=epoch,n=++gameRead;
    busy($('studio-reload-games'),true);busy($('studio-reload-delivery'),true);
    text($('studio-games-state'),games?'正在刷新游戏记录…':'正在读取工作室的游戏…');
    text($('studio-delivery-state'),'正在读取可试玩的版本…');
    try{
      const packet=await api('drafts');if(!live(stamp)||n!==gameRead)return;
      if(!Array.isArray(packet.drafts))throw Error('Unknown Studio games list');
      const seen=new Set();games=packet.drafts.slice(0,100).flatMap(row=>{
        const draft=studioDraft(row);
        if(!draft||seen.has(draft.id))return [];
        seen.add(draft.id);return [draft];
      });
      gamesProblem='';renderLists();
    }catch(e){
      if(!live(stamp)||n!==gameRead||unusableSession(e))return;
      gamesProblem=tip(e,games?'未能刷新；下方仍是上一次读取的记录。':'没有读到工作室记录。请刷新后重试。');
      renderLists();
    }finally{
      if(live(stamp)&&n===gameRead){busy($('studio-reload-games'),false);busy($('studio-reload-delivery'),false);}
    }
  }
  function renderLists(problem=gamesProblem){
    if(!session)return;
    const rows=games??[],fresh=Array.isArray(games);
    const empty=fresh&&!rows.length&&!problem;
    show($('studio-games-empty'),empty);show($('studio-first-game'),readyForCreate());show($('studio-new-game'),readyForCreate()&&rows.length>0);
    text($('studio-games-empty').querySelector('p'),readyForCreate()?'先选一种玩法，起个名字，就可以和工作室成员一起试玩。':
      '这个工作室还没有制作记录。当前角色可以浏览示例，但不能新建游戏。');
    show($('studio-example'),empty&&!!templates?.some(x=>x.previewPath));
    text($('studio-games-state'),problem||(fresh?empty&&!readyForCreate()?'目前没有游戏；当前角色只能查看。':'':'正在读取工作室的游戏…'));
    text($('studio-delivery-state'),problem||(fresh?
      !rows.length?'还没有可交给工作室成员试玩的游戏。':'以下是当前工作室内的私有版本。':'正在读取可试玩的版本…'));
    const old=document.activeElement?.dataset?.draftId;
    for(const target of ['studio-games-list','studio-delivery-list']){
      const box=$(target),restore=box.contains(document.activeElement)&&id(old);
      box.innerHTML=rows.map(row=>{
        const template=templates?.find(x=>x.id===row.templateId);
        const version='第 '+row.version+' 版';
        const diff=row.difficulty?' · '+difficultyLabels[row.difficulty]:'';
        const themed=row.theme?' · '+themeLabels[row.theme]:'';
        const last=when(row.updatedAt??row.createdAt);
        const play=target==='studio-delivery-list'?'查看可试玩版本':'打开游戏';
        return `<li><div><strong>${esc(row.title)}</strong><p>${esc(template?.title??'游戏模板')} · ${version}${diff}${themed}</p>
          <small>${last?'更新 '+esc(last)+' · ':''}${row.playPath?'私有试玩':'试玩入口未确认'}</small></div>
          <button class="secondary" type="button" data-draft-id="${esc(row.id)}" aria-label="${esc(play+'：'+row.title)}">${play}</button></li>`;
      }).join('');
      if(restore)[...box.querySelectorAll('[data-draft-id]')].find(b=>b.dataset.draftId===old)?.focus({preventScroll:true});
    }
  }
  $('studio-reload-games').addEventListener('click',()=>void readGames());
  $('studio-reload-delivery').addEventListener('click',()=>void readGames());

  async function openDraft(draftId,{reload=false}={}){
    if(!session||!id(draftId)||writing)return;
    const n=++draftRead,stamp=epoch;
    const old=game?.id===draftId?game:null;
    if(!reload){
      game=null;pendingFeedback=null;
      $('studio-feedback-text').value='';$('studio-feedback-rating').value='';field($('studio-feedback-error'));
      closeFrame('draft');
      text($('studio-draft-title'),'游戏草稿');text($('studio-draft-meta'),'');
      show($('studio-draft-content'),false);
    }
    announce();navigate('draft',{move:!reload,read:false});
    busy($('studio-reload-draft'),true);text($('studio-draft-state'),'正在核对这个游戏的当前版本…');
    try{
      const packet=await api('drafts/'+encodeURIComponent(draftId));
      if(!live(stamp)||n!==draftRead||pane!=='draft')return;
      const current=studioDraft(packet.draft);
      if(!current||current.id!==draftId)throw Error('Draft response mismatch');
      if(old&&old.versionId!==current.versionId){
        closeFrame('draft');pendingFeedback=null;$('studio-feedback-text').value='';$('studio-feedback-rating').value='';
        field($('studio-feedback-error'),'已经切换到新版本，旧版未提交的反馈没有移到新版。');
      }
      game=current;games=games?.map(row=>row.id===game.id?game:row)??[game];showDraft();
      if(!reload)focus($('studio-draft-title'));
    }catch(e){
      if(!live(stamp)||n!==draftRead||pane!=='draft'||unusableSession(e))return;
      text($('studio-draft-state'),tip(e,old?'当前版本未能更新。页面仍显示上次核对的版本。':'未能核对这个游戏。请刷新或返回列表。'));
      $('studio-reload-draft').dataset.draftRetry=draftId;
      if(e.status===403||e.status===404){
        game=null;pendingFeedback=null;closeFrame('draft');show($('studio-draft-content'),false);
        text($('studio-draft-title'),'游戏草稿');text($('studio-draft-meta'),'');
      }else if(!old)show($('studio-draft-content'),false);
    }finally{
      if(live(stamp)&&n===draftRead)busy($('studio-reload-draft'),false);
    }
  }
  $('studio-reload-draft').addEventListener('click',()=>{
    if(writing||$('studio-reload-draft').getAttribute('aria-busy')==='true')return;
    const id=game?.id??$('studio-reload-draft').dataset.draftRetry;
    if(id)void openDraft(id,{reload:true});
  });
  function showDraft(){
    if(!game)return;
    $('studio-reload-draft').dataset.draftRetry=game.id;
    text($('studio-draft-title'),game.title);
    text($('studio-draft-meta'),'第 '+game.version+' 版 · 仅工作室内可见'+
      (game.difficulty?' · '+difficultyLabels[game.difficulty]:'')+(game.theme?' · '+themeLabels[game.theme]:''));
    text($('studio-draft-state'),'');
    const allowed=session?.capabilities.leaveFeedback===true;
    text($('studio-feedback-version'),'反馈会保存到第 '+game.version+' 版。'+(!allowed?' 当前角色只能查看反馈。':''));
    show($('studio-feedback'),allowed);
    show($('studio-draft-content'),true);
    if(!game.playPath){
      show($('studio-play'),false);
      text($('studio-player-state'),'这个版本没有返回可确认的试玩入口。');
    }else if(!playFrame){
      show($('studio-play'),true);text($('studio-player-state'),'试玩会在下方打开，不会发布这个版本。');
    }
    renderFeedback();
  }
  $('studio-play').addEventListener('click',()=>{
    if(!session||pane!=='draft'||writing||!game?.playPath||game.playPath!==paths.draft(game.id))return;
    closeFrame('draft');
    const boundId=game.id,boundVersion=game.versionId;
    const player=frame(game.playPath,'试玩：'+game.title+'，第 '+game.version+' 版','draft');playFrame=player;
    show($('studio-frame-host'),true);show($('studio-stop-play'),true);show($('studio-play'),false);
    text($('studio-player-state'),'正在打开当前版本的试玩窗口…');
    player.addEventListener('load',()=>{
      if(playFrame===player&&game?.id===boundId&&game?.versionId===boundVersion)
        text($('studio-player-state'),'请在窗口中选择开始。若没有开始按钮，结束试玩后再试。');
    });
    $('studio-frame-host').replaceChildren(player);focus(player);
  });
  $('studio-stop-play').addEventListener('click',()=>closeFrame('draft',{restore:true}));
  $('studio-feedback').addEventListener('submit',async event=>{
    event.preventDefault();if(writing||!game||pane!=='draft'||session?.capabilities.leaveFeedback!==true)return;
    const comment=$('studio-feedback-text').value.trim(),chosen=$('studio-feedback-rating').value,rating=chosen?Number(chosen):null;
    if(!comment||comment.length>1000||rating!==null&&(!Number.isInteger(rating)||rating<1||rating>5)){
      field($('studio-feedback-error'),'请输入 1 至 1000 字的建议。');focus($('studio-feedback-text'));return;
    }
    const current=game,body={versionId:current.versionId,comment,...(rating!==null?{rating}:{})},stamp=epoch;
    pendingFeedback=attempt(pendingFeedback,body);
    writing=true;busy($('studio-feedback-submit'),true);field($('studio-feedback-error'));announce();
    try{
      const packet=await api('drafts/'+encodeURIComponent(current.id)+'/feedback',{method:'POST',body,key:pendingFeedback.key});
      if(!live(stamp)||game?.id!==current.id||game.versionId!==current.versionId||pane!=='draft')return;
      const f=packet.feedback;
      if(!id(f?.id)||f.draftId!==current.id||f.versionId!==current.versionId||typeof f.comment!=='string')
        throw Error('Feedback response mismatch');
      pendingFeedback=null;
      game.feedback=[{id:f.id,versionId:f.versionId,comment:string(f.comment,1000),rating:f.rating,createdAt:f.createdAt},
        ...game.feedback.filter(note=>note.id!==f.id)];
      $('studio-feedback-text').value='';$('studio-feedback-rating').value='';renderFeedback();
      announce('建议已保存到第 '+game.version+' 版。');
    }catch(e){
      if(!live(stamp)||unusableSession(e))return;
      field($('studio-feedback-error'),tip(e,'没有确认这次保存。建议仍在输入框中，可以用相同内容再试。'));
    }finally{writing=false;busy($('studio-feedback-submit'),false);}
  });
  $('studio-feedback-text').addEventListener('input',()=>field($('studio-feedback-error')));
  function renderFeedback(){
    const items=game?.feedback??[],box=$('studio-feedback-list');
    show($('studio-feedback-none'),items.length===0);
    box.innerHTML=items.map(item=>{
      const logged=when(item.createdAt),grade={1:'很不顺手',2:'有明显问题',3:'基本顺手',4:'玩得顺手',5:'想再玩一次'};
      const mood=own(grade,item.rating)?' · '+grade[item.rating]:'';
      return `<li data-feedback-id="${esc(item.id)}"><p>${esc(item.comment)}</p><small>${'第 '+game.version+' 版'}${mood}${logged?' · '+esc(logged):''}</small></li>`;
    }).join('');
  }

  function renderSettings(){
    const facts=$('studio-session-facts'),f=[
      ['工作室',session.tenant.name],['角色',roleLabels[session.actor.role]],['访问有效期',when(session.expiresAt)]
    ];
    facts.innerHTML=f.map(([name,value])=>`<div><dt>${name}</dt><dd>${esc(value)}</dd></div>`).join('');
  }
  const color=$('studio-color-mode');
  function theme(mode){
    document.documentElement.dataset.theme=mode;
    color.setAttribute('aria-pressed',String(mode==='dark'));
    text(color,mode==='dark'?'切换浅色':'切换深色');
  }
  theme(window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');
  color.addEventListener('click',()=>theme(document.documentElement.dataset.theme==='dark'?'light':'dark'));

  window.addEventListener('pagehide',event=>{
    closeFrame('draft');closeFrame('template');
    if(event.persisted){
      ++sessionRead;clearPrivate();linkInvite='';$('studio-invite').value='';show(login,false);show(initial,true);announce();
      text($('studio-initial-message'),'正在确认工作室会话…');
    }
  });
  window.addEventListener('pageshow',event=>{if(event.persisted)void checkSession();});
  for(const form of document.querySelectorAll('form'))form.addEventListener('keydown',event=>{
    if(event.key==='Enter'&&(event.isComposing||event.keyCode===229))event.preventDefault();
  });
  void checkSession();
}
