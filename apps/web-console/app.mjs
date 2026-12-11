import { makeApi, draftFromText, safePlayUrl } from './client.mjs';

const $ = id => document.getElementById(id);
const api = makeApi();
const ui = {
  state: null, draft: [], draftLabel: '', loading: false, busy: false, active: null,
  confirmation: null, playLinks: new Map(), notice: null, previewOrigin: null
};
const labels = {
  GRAYBOX_SELECTED: ['已锁定候选', 'good'], BUILD_READY: ['已构建，待采证', 'warn'],
  GRAYBOX_FAILED: ['灰盒未过', 'danger'], RETRY_INFRA: ['采证失败，待重试', 'warn'],
  READY_FOR_PLAYTEST: ['待试玩裁决', 'warn'], APPROVED_PROTOTYPE: ['同意继续原型', 'good'],
  REWORK_REQUESTED: ['要求返工', 'warn'], REJECTED: ['已淘汰', 'danger']
};
const events = {
  BATCH_SUBMITTED: '批次已提交', BATCH_SCREENED: '批次筛选完成', BATCH_NO_WINNER: '本批没有胜者', CANDIDATE_SELECTED: '候选已锁定',
  CANDIDATE_LOCKED: '候选已锁定', GRAYBOX_SELECTED: '候选已锁定', BUILD_REGISTERED: '构建已登记', BUILD_CREATED: '构建已登记', BUILD_READY: '构建就绪',
  GRAYBOX_PASS: '灰盒对照通过', GRAYBOX_FAIL: '灰盒对照未通过', GRAYBOX_RETRY_INFRA: '环境故障，待重试',
  PROBE_RECORDED: '采证记录已保存', PROBE_COMPLETED: '采证完成', READY_FOR_PLAYTEST: '已进入试玩',
  PLAY_SESSION_CREATED: '已创建试玩会话', PLAY_EVENT_VERIFIED: '试玩记录已核验',
  PLAY_ACCESS_GRANTED: '试玩权限已授予', PLAY_TRACE_VERIFIED: '试玩记录已核验',
  HUMAN_DECISION: '人工裁决已登记', DECISION_RECORDED: '人工裁决已登记', RETRY_INFRA: '采证需重试'
};
const decisions = { CONTINUE: '继续原型', REWORK: '要求返工', REJECT: '淘汰项目' };
const reasons = {
  IP_BLOCKED: '知识产权未通过', IP_PENDING: '待知识产权复核', NAME_BLOCKED: '名称未通过', NAME_PENDING: '待名称复核',
  TEMPLATE_BLOCKED: '机制缺少差异', TEMPLATE_PENDING: '待机制复核', TOTAL_BELOW_MINIMUM: '总分未达 85',
  MICRO_BELOW_MINIMUM: '微操未达 16'
};
const eventFacts={batchId:'批次',candidateId:'候选',selectedId:'锁定候选',buildSha256:'构建 SHA-256',rulesetId:'规则版本',
  evidenceId:'证据编号',decision:'裁决',reason:'依据',scenario:'情境',action:'操作',won:'通过',kind:'制品类型',scope:'范围',status:'状态'};
const esc = v => String(v ?? '').replace(/[&<>"']/g, x => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[x]);
const icon = id => `<svg aria-hidden="true"><use href="#i-${id}"/></svg>`;
const short = s => s ? String(s).slice(0, 12) : '未登记';
const list = value => Array.isArray(value) ? value : [];
const findProject = id => list(ui.state?.projects).find(project => project.id === id);
const attrs = (name, value) => `${name}="${esc(value)}"`;
const statusLabel = state => Object.hasOwn(labels,state) ? labels[state] : [state || '未知状态', ''];
const badge = (word,tone='') => `<span class="pill ${tone}">${esc(word)}</span>`;
const empty = message => `<div class="empty">${esc(message)}</div>`;
const time = t => {
  const d = new Date(t);
  return !t || !Number.isFinite(d.getTime()) ? '时间未提供' :
    new Intl.DateTimeFormat('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(d);
};

function notice(message, kind = 'info', destination) {
  const scope=destination??($('confirmation').open?'confirmation':$('drawer').open?'drawer':'global');
  ui.notice=message?{message,kind,scope}:null;
  renderDialogNote();
}
function renderDialogNote() {
  let scope=ui.notice?.scope;
  if(scope==='confirmation'&&!$('confirmation').open)scope='drawer';
  if(scope==='drawer'&&!$('drawer').open)scope='global';
  for(const [id,target] of [['notice','global'],['drawer-message','drawer'],['confirmation-message','confirmation'],['intake-message','intake']]) {
    const elm=$(id); if(!elm) continue;
    const shown=ui.notice&&scope===target;
    elm.hidden=!shown; elm.dataset.kind=ui.notice?.kind||'info'; elm.textContent=shown?ui.notice.message:'';
  }
}
function connection(text, kind) {
  const element = $('connection'); element.textContent = text; element.dataset.kind = kind;
}

function refreshControls() {
  $('refresh').disabled=ui.loading||ui.busy;
  $('demo').disabled=ui.busy||!ui.state;
  $('submit-batch').disabled=ui.busy||!ui.state||ui.draft.length!==10;
  const intakeLocked=ui.busy||api.hasUnfinished('/api/batches');
  $('clear').disabled=intakeLocked||!ui.draft.length;
  $('file').disabled=intakeLocked; $('parse').disabled=intakeLocked; $('demo').disabled ||= intakeLocked;
  $('confirm-decision').disabled=ui.busy; $('cancel-decision').disabled=ui.busy;
}
async function refresh({clear=false} = {}) {
  if (ui.loading) return false;
  ui.loading=true; refreshControls();
  if (!ui.state) connection('正在连接','loading');
  try {
    const [next, health] = await Promise.all([
      api.get('/api/state'),api.get('/api/health').catch(()=>null)
    ]);
    if (!Number.isFinite(next.revision) || !Array.isArray(next.projects) || !Array.isArray(next.batches) || !Array.isArray(next.events)) {
      throw new Error('工作台状态格式不正确。');
    }
    if (typeof health?.previewOrigin === 'string') ui.previewOrigin=health.previewOrigin;
    ui.state=next; connection('已连接','ready');
    if(clear) notice(null);
    render();
    return true;
  } catch (error) {
    connection(ui.state?'离线 · 显示上次状态':'连接失败','error');
    if(!ui.state) {
      $('projects').innerHTML=empty('无法加载项目，点击右上角刷新重试。');
      $('events').innerHTML=empty('活动暂不可用。'); $('stats').innerHTML=''; $('stats').setAttribute('aria-busy','false');
      $('project-count').textContent='未连接';
    }
    if(clear || !ui.notice) notice(error.message || '状态读取失败。','error');
    return false;
  } finally { ui.loading=false; refreshControls(); }
}

function render() {
  if (!ui.state) return;
  const projects=list(ui.state.projects), batches=list(ui.state.batches);
  const due=projects.filter(p=>p.state==='READY_FOR_PLAYTEST').length;
  const metric=(n,title)=>`<div class="metric"><dt>${title}</dt><dd>${n}</dd></div>`;
  $('stats').innerHTML=`<dl>${metric(batches.length,'立项批次')}${metric(projects.length,'锁定项目')}${metric(due,'待试玩裁决')}</dl>`;
  $('stats').setAttribute('aria-busy','false');
  $('project-count').textContent=`${projects.length} 个项目`;
  const leaving=document.activeElement?.closest('[data-project]')?.dataset.project;
  $('projects').innerHTML=projects.length ? `<ul class="overview-list">${projects.map(p=>{
    const [word,tone]=statusLabel(p.state);
    return `<li class="project"><div><h3>${esc(p.title||p.id)}</h3><p>${esc(p.candidateId||p.id)}</p></div>
      <div class="project-status">${badge(word,tone)}</div><span class="project-meta">${p.build?'构建 '+esc(short(p.build.sha256)):'尚未构建'}</span>
      <button ${attrs('data-project',p.id)} type="button" class="button">查看详情${icon('arrow')}</button></li>`;
  }).join('')}</ul>`:empty('还没有项目。先提交一组候选，通过筛选后这里才会出现项目。');
  if(leaving&&!$('drawer').open) restoreProjectFocus(leaving);
  renderBatches(batches);
  renderEvents(list(ui.state.events));
  if(ui.active) renderDrawer(ui.active);
}

function renderBatches(batches) {
  if(!batches.length){$('batches').innerHTML='';return;}
  const open=new Set(Array.from($('batches').querySelectorAll('details[open]'),x=>x.dataset.batch));
  $('batches').innerHTML=`<h3>批次结果</h3>${[...batches].reverse().map((batch,index)=>{
    const result=batch.result||{};
    const base=list(batch.candidates);
    const scored=list(result.candidates);
    const props=(scored.length?scored:base).map(x=>{
      const candidate=base.find(c=>c.id===x.id)||x;
      const decision=x.id===result.selectedId?'锁定灰盒':x.eligible===true?'合格，未锁定':x.eligible===false?'未达资格':'未返回资格';
      const reason=list(x.reasonCodes).map(r=>reasons[r]||r).join('、');
      const source=candidate.source;
      return `<tr><td><strong>${esc(candidate.title||x.id)}</strong>${source? `<details><summary>来源卡</summary><p>${esc(sourceLabel(source.kind))} · ${esc(source.observedAt||'未注明日期')}</p><p>${esc(source.reference)}</p><p>${esc(source.observation)}</p><p>假设：${esc(source.assumption)}</p><p>验证：${esc(source.experiment)}</p></details>`:''}</td>
        <td>${esc(x.total??'—')}</td><td>${esc(x.micro??candidate.scores?.micro??'—')}</td><td>${esc(decision)}${reason? `<small>${esc(reason)}</small>`:''}</td></tr>`;
    });
    const resultBadge=result.selectedId?badge('已锁定一个','good'):result.status==='NO_WINNER'?badge('本批无胜者','warn'):badge('等待结果');
    return `<details ${attrs('data-batch',batch.id)} ${open.has(String(batch.id))||(!open.size&&index===0)?'open':''}><summary>批次 <code>${esc(batch.id)}</code> ${resultBadge}</summary>
      <div class="table-wrap"><table class="scored"><thead><tr><th>候选</th><th>总分</th><th>微操</th><th>结果</th></tr></thead><tbody>${props.join('')}</tbody></table></div></details>`;
  }).join('')}`;
}
function renderEvents(logs) {
  const rows=[...logs].sort((a,b)=>{
    if(Number.isSafeInteger(a.seq)&&Number.isSafeInteger(b.seq))return b.seq-a.seq;
    const delta=Date.parse(b.at)-Date.parse(a.at);
    return Number.isFinite(delta)?delta:0;
  }).slice(0,30);
  $('events').innerHTML=rows.length?`<ol class="timeline">${rows.map(e=>{
    const raw = e.detail;
    const facts=raw&&typeof raw==='object'&&!Array.isArray(raw)?Object.entries(eventFacts).flatMap(([key,label])=>{
      const value=raw[key];
      const display=typeof value==='boolean'?(value?'是':'否'):typeof value==='number'&&Number.isFinite(value)?String(value):
        typeof value==='string'?value.trim().slice(0,500):'';
      return display?[`<div class="detail-row"><dt>${label}</dt><dd>${esc(Object.hasOwn(decisions,display)?decisions[display]:display)}</dd></div>`]:[];
    }):[];
    return `<li><time ${attrs('datetime',e.at||'')}>${esc(time(e.at))}</time><div><strong>${esc(events[e.type]||e.type||'服务端记录')}</strong>
      ${e.projectId?`<p class="event-detail">项目 <code>${esc(e.projectId)}</code></p>`:''}
      ${facts.length?`<details class="event-proof"><summary>查看回执</summary><dl>${facts.join('')}</dl></details>`:''}</div></li>`;
  }).join('')}</ol>`:empty('当前没有活动记录。提交批次后，这里会显示服务端回执。');
}
function sourceLabel(kind) {
  return ({player_signal:'玩家行为',mechanic_sample:'玩法样本',original_hypothesis:'原创假设'})[kind] || kind || '未标注来源';
}
function setDraft(candidates,label) {
  ui.draft=candidates; ui.draftLabel=label;
  $('draft-count').textContent=`${candidates.length} / 10`;
  $('draft').innerHTML=candidates.length?`<p class="hint">${esc(label)}</p><ol>${candidates.map((c,i)=>`<li><span>${String(i+1).padStart(2,'0')}</span><span>${esc(c.title)} · ${esc(sourceLabel(c.source?.kind))}</span></li>`).join('')}</ol>`:'<p class="hint">尚未添加提案。添加 10 项后才能提交。</p>';
  refreshControls();
}

function restoreProjectFocus(id) {
  Array.from(document.querySelectorAll('[data-project]')).find(el=>el.dataset.project===id)?.focus();
}
function openDrawer(id) {
  if(!findProject(id))return;
  ui.active=id; renderDrawer(id);
  if(!$('drawer').open) $('drawer').showModal();
  renderDialogNote();
  $('close-drawer').focus();
}
function renderDrawer(id) {
  const p=findProject(id);
  if(!p){$('drawer-body').innerHTML=empty('这个项目不在当前状态中。请关闭后刷新。');return;}
  const [word,tone]=statusLabel(p.state);
  $('drawer-title').textContent=p.title||id;
  const currentButton=document.activeElement?.closest('[data-project-action]')?.dataset.projectAction;
  const build=p.build;
  const evidence=p.evidence;
  const ready=p.state==='READY_FOR_PLAYTEST';
  const built=Boolean(build);
  const count=Number.isInteger(p.playCount)&&p.playCount>0?p.playCount:0;
  const link=ui.playLinks.get(id);
  const row=(k,v)=>`<div class="detail-row"><dt>${esc(k)}</dt><dd>${v}</dd></div>`;
  const action=(name,word,glyph,type='')=>`<button type="button" class="button ${type}" data-project-action="${name}" ${ui.busy?'disabled':''}>${glyph?icon(glyph):''}${word}</button>`;
  const status=evidence?.status || (evidence?.pass===true?'PASS':evidence?.pass===false?'FAIL':'');
  const canBuild=p.state==='GRAYBOX_SELECTED'&&p.defaultArtifact!==false;
  const canProbe=built&&['BUILD_READY','RETRY_INFRA'].includes(p.state);
  const sameBuild=build&&evidence?.buildSha256===build.sha256&&evidence?.rulesetId===build.rulesetId;
  const evidenceLabel={PASS:['对照通过','good'],FAIL:['对照未通过','danger'],RETRY_INFRA:['环境故障，可重试','warn']}[status]||['尚未采证',''];
  const outcomeRows=Array.isArray(evidence?.outcomes)?evidence.outcomes.flatMap(outcome=>{
    if(!outcome||typeof outcome!=='object')return [];
    const result=outcome.outcome||outcome;
    const tactic=outcome.action==='direct'?'直走':outcome.action==='bank'?'绕行／借势':outcome.action;
    return [`<div><strong>情境 ${esc(outcome.scenario||'—')} · ${esc(tactic||'—')}</strong><small>净进展 ${esc(result.score??'—')} · ${result.won===true?'达成目标':result.won===false?'未达成目标':'未提供结果'}</small></div>`];
  }):[];
  $('drawer-body').innerHTML=`
    <div id="drawer-message" class="notice" role="status" aria-live="polite" hidden></div>
    <section class="detail-card"><div class="row between"><h3>当前检查点</h3>${badge(word,tone)}</div><dl class="details-list">
      ${row('项目',esc(p.id))}${row('候选',esc(p.candidateId||'未注明'))}${row('修订号',esc(p.revision??'—'))}</dl></section>
    <section class="detail-card"><h3>灰盒构建</h3>${built?`<dl class="details-list">${row('SHA-256',`<code>${esc(build.sha256)}</code>`)}${row('规则版本',esc(build.rulesetId||'未注明'))}</dl>`:'<p>还没有构建回执。构建完成后才会登记摘要。</p>'}
      ${canBuild?action('build','生成灰盒构建','plus','primary'):p.state==='GRAYBOX_SELECTED'&&p.defaultArtifact===false?'<p>当前仅能构建已登记的演示灰盒。此候选还未关联可构建的产物。</p>':''}</section>
    <section class="detail-card"><div class="row between"><h3>对照证据</h3>${badge(...evidenceLabel)}</div>
      ${evidence?`<dl class="details-list">${row('证据编号',esc(evidence.id||'—'))}${row('固定种子',esc(evidence.seed??'—'))}${row('对应构建',`<code>${esc(evidence.buildSha256||'未注明')}</code>`)}</dl>
        ${sameBuild ? '<p>摘要与规则版本均对应当前构建。</p>' : '<p>证据未绑定当前构建，不可用于通过裁决。</p>'}
        ${outcomeRows.length?`<div class="scenario-grid">${outcomeRows.join('')}</div>`:''}
        ${evidence.comparisons?`<details><summary>查看原始对照</summary><p><code>${esc(JSON.stringify(evidence.comparisons))}</code></p></details>`:''}
        `:'<p>在两个固定情境中分别回放两种动作，比较实际结果。自动采证不等于真人留存。</p>'}
      ${canProbe?action('probe',p.state==='RETRY_INFRA'?'重试采证':'运行对照采证','flask','primary'):''}</section>
    <section class="detail-card"><h3>试玩与人工裁决</h3><p>当前构建的已核验试玩：<strong>${count}</strong> 次。创建链接不算试玩，完成游戏后返回刷新。</p>
      ${ready?action('play','创建试玩入口','play',link||count?'':'primary'):''}
      ${ready&&link?`<p><a ${attrs('href',link)} class="button ${count?'':'primary'}" target="_blank" rel="noopener noreferrer">打开可玩构建${icon('arrow')}</a></p>`:''}
      ${ready&&!count?'<p>至少需要一条绑定当前构建的试玩记录，才可继续原型。</p>':''}
      ${ready?`<div class="row wrap">${count&&sameBuild&&status==='PASS'?action('continue','继续原型','check','primary'):''}${action('rework','要求返工',null)}${action('reject','淘汰项目',null,'ghost')}</div>`:''}
      ${p.decision?`<dl class="details-list">${row('已提交裁决',esc(decisions[p.decision.decision||p.decision.kind||p.decision.value]||p.decision.decision||p.decision.kind||p.decision.value||'已登记'))}${row('依据',esc(p.decision.reason||'未注明'))}</dl>`:''}
    </section>`;
  renderDialogNote();
  if(currentButton&&$('drawer').open&&!$('confirmation').open) {
    Array.from($('drawer-body').querySelectorAll('[data-project-action]')).find(el=>el.dataset.projectAction===currentButton)?.focus();
  }
}
async function perform(path,payload,done) {
  if(ui.busy)return;
  ui.busy=true; refreshControls();
  if(ui.active) renderDrawer(ui.active);
  const scope=path==='/api/batches'?'intake':undefined;
  notice('正在提交，等待服务端确认。','info',scope);
  try {
    const receipt=await api.write(path,payload);
    const message=done(receipt);
    notice(message,'info',scope);
    const fresh=await refresh();
    if(!fresh)notice(message+' 工作台状态暂未刷新，请稍后重试。','warning',scope);
  } catch(error) {
    notice(error.status===409?'状态冲突：'+error.message+' 已尝试读取最新状态。':error.message||'请求失败。','error',scope);
    if(error.status===409) await refresh();
  } finally {
    ui.busy=false; refreshControls();
    if(ui.active)renderDrawer(ui.active);
  }
}
function applyTheme(theme) {
  const light=theme!=='dark';
  document.documentElement.dataset.theme=light?'light':'dark';
  $('theme').setAttribute('aria-pressed',String(light));
  $('theme').innerHTML=icon(light?'moon':'sun')+`<span>${light?'切到深色':'切到浅色'}</span>`;
}
try { applyTheme(localStorage.getItem('game-factory-theme')); } catch { applyTheme('light'); }
$('theme').addEventListener('click',()=>{
  const next=document.documentElement.dataset.theme==='light'?'dark':'light';
  applyTheme(next); try{ localStorage.setItem('game-factory-theme',next); }catch{}
});
$('refresh').addEventListener('click',()=>refresh({clear:true}));
const compactNav=matchMedia('(max-width: 760px)');
const fitMenu=()=>{ $('workspace-menu').open=!compactNav.matches; };
compactNav.addEventListener('change',fitMenu);fitMenu();
document.querySelectorAll('a.nav-link').forEach(a=>a.addEventListener('click',event=>{
  if(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
  document.querySelectorAll('a.nav-link').forEach(x=>x.removeAttribute('aria-current'));
  a.setAttribute('aria-current','location');
  if(compactNav.matches){
    const heading=$(({ '#pipeline':'page-title', '#intake':'intake-title', '#activity':'activity-title' })[a.getAttribute('href')]);
    if(!heading)return;
    event.preventDefault();
    if(location.hash!==a.hash)history.pushState(null,'',a.hash);
    $('workspace-menu').open=false;
    heading.closest('section')?.scrollIntoView({block:'start'});
    heading.focus({preventScroll:true});
  }
}));
document.querySelector('[data-jump="intake"]').addEventListener('click',()=>{
  $('intake').scrollIntoView({block:'start'}); ($('demo').disabled?$('intake-title'):$('demo')).focus({preventScroll:true});
});
$('demo').addEventListener('click',async()=>{
  if(ui.busy||api.hasUnfinished('/api/batches'))return;
  ui.busy=true; refreshControls(); notice(null);
  try {
    const {candidates}=await api.get('/api/demo-candidates');
    setDraft(draftFromText(JSON.stringify(candidates)), '演示批次，仅用于验证产线。');
  } catch(error) { notice(error.message,'error','intake'); }
  finally { ui.busy=false; refreshControls(); }
});
$('file').addEventListener('change',async event=>{
  if(ui.busy||api.hasUnfinished('/api/batches'))return;
  const file=event.target.files[0]; if(!file)return;
  try {
    if(file.size>512000)throw new Error('提案文件请控制在 512 KB 以内。');
    setDraft(draftFromText(await file.text()), '来自文件：'+file.name); notice(null);
  } catch(error){ notice(error.message,'error','intake'); }
  finally { event.target.value=''; }
});
$('parse').addEventListener('click',()=>{
  if(ui.busy||api.hasUnfinished('/api/batches'))return;
  try {setDraft(draftFromText($('json-input').value),'来自粘贴的提案');notice(null);}
  catch(error){notice(error.message,'error','intake');}
});
$('clear').addEventListener('click',()=>{if(!ui.busy&&!api.hasUnfinished('/api/batches'))setDraft([],'');});
$('submit-batch').addEventListener('click',()=>{
  if(ui.draft.length!==10)return;
  perform('/api/batches',{candidates:ui.draft},receipt=>{
    setDraft([],'');
    const selected=receipt?.result?.selectedId;
    return receipt.projectId&&selected?'批次已提交，仅锁定候选 '+selected+'。':receipt?.result?.status==='NO_WINNER'?'批次已提交，没有候选通过资格线。':'已收到批次回执。';
  });
});
$('projects').addEventListener('click',e=>{
  const trigger=e.target.closest('[data-project]'); if(trigger)openDrawer(trigger.dataset.project);
});
$('close-drawer').addEventListener('click',()=>{if(!ui.busy)$('drawer').close();});
$('drawer').addEventListener('cancel',e=>{if(ui.busy)e.preventDefault();});
$('drawer').addEventListener('close',()=>{
  const id=ui.active; ui.active=null; if(id)restoreProjectFocus(id);
  renderDialogNote();
});
$('drawer-body').addEventListener('click',e=>{
  const b=e.target.closest('[data-project-action]'); if(!b||ui.busy)return;
  const p=findProject(ui.active); if(!p)return;
  const base='/api/projects/'+encodeURIComponent(p.id);
  const action=b.dataset.projectAction;
  if(action==='build'||action==='probe'){
    perform(base+'/'+action,{revision:p.revision},receipt=>{
      if(action==='build')return receipt?.build?.sha256?'构建已登记：'+short(receipt.build.sha256)+'。':'已接受构建请求，请核对最新状态。';
      return receipt?.evidence?.status==='PASS'?'当前构建的对照证据已通过。':receipt?.evidence?.status==='FAIL'?'对照未通过，结果已登记。':receipt?.evidence?.status==='RETRY_INFRA'?'采证遇到环境故障，可重试，不记为质量失败。':'已收到采证回执，请核对结果。';
    });
  }else if(action==='play'){
    perform(base+'/play-session',{revision:p.revision},receipt=>{
      const url=safePlayUrl(receipt.url,ui.previewOrigin,location.origin);
      if(url)ui.playLinks.set(p.id,url);
      return url?'试玩链接已生成；请打开并完成一局。':'收到会话回执，但没有可安全打开的试玩链接。';
    });
  }else if(p.build&&decisions[action.toUpperCase()]){
    const decision=action.toUpperCase();
    ui.confirmation={projectId:p.id, revision:p.revision, buildSha256:p.build.sha256, decision};
    $('confirm-title').textContent=decisions[decision];
    $('confirm-info').textContent=`${p.title} · 构建 ${short(p.build.sha256)}。确认后将把决定登记到该构建。`;
    $('confirmation').showModal(); renderDialogNote(); $('reason').focus();
  }
});
$('cancel-decision').addEventListener('click',()=>{if(!ui.busy)$('confirmation').close();});
$('confirmation').addEventListener('cancel',e=>{if(ui.busy)e.preventDefault();});
$('confirmation').addEventListener('close',()=>{ui.confirmation=null; $('reason').value=''; renderDialogNote();});
$('reason').addEventListener('input',()=>$('reason').setCustomValidity(''));
$('confirm-form').addEventListener('submit',e=>{
  e.preventDefault(); if(!ui.confirmation||ui.busy)return;
  const {projectId,revision,buildSha256,decision}=ui.confirmation;
  const reason=$('reason').value.trim();
  if(!reason){$('reason').setCustomValidity('请填写裁决依据。');$('reason').reportValidity();return;}
  perform('/api/projects/'+encodeURIComponent(projectId)+'/decision',{revision,buildSha256,decision,reason},()=>{
    $('confirmation').close();return '人工裁决已登记到构建 '+short(buildSha256)+'。';
  });
});
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='visible'&&ui.active&&ui.playLinks.has(ui.active)&&!ui.busy)refresh();
});
refresh();
