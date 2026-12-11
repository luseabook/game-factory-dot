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
  IP_BLOCKED: '知识产权核查未通过', IP_PENDING: '知识产权仍待核查', NAME_BLOCKED: '名称核查未通过', NAME_PENDING: '名称仍待核查',
  NAME_COLLISION_BATCH: '名称与本批另一提案重复', TEMPLATE_BLOCKED: '玩法差异核查未通过', TEMPLATE_PENDING: '玩法差异仍待核查',
  TOTAL_BELOW_MINIMUM: '总分未达 85', MICRO_BELOW_MINIMUM: '微操未达 16'
};
const eventFacts={batchId:'批次',candidateId:'候选',selectedId:'锁定候选',buildSha256:'构建 SHA-256',rulesetId:'规则版本',
  evidenceId:'证据编号',decision:'裁决',reason:'依据',scenario:'情境',action:'操作',won:'通过',kind:'制品类型',scope:'范围',status:'状态'};
const esc = v => String(v ?? '').replace(/[&<>"']/g, x => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[x]);
const icon = id => `<svg aria-hidden="true"><use href="#i-${id}"/></svg>`;
const list = value => Array.isArray(value) ? value : [];
const findProject = id => list(ui.state?.projects).find(project => project.id === id);
const projectTitle = p => p?.title||'未命名项目';
const attrs = (name, value) => `${name}="${esc(value)}"`;
const statusLabel = state => Object.hasOwn(labels,state) ? labels[state] : ['状态未确认', ''];
const badge = (word,tone='') => `<span class="pill ${tone}">${esc(word)}</span>`;
const empty = message => `<div class="empty">${esc(message)}</div>`;
const fact = (key,value) => `<div class="detail-row"><dt>${esc(key)}</dt><dd>${value}</dd></div>`;
const time = t => {
  const d = new Date(t);
  return !t || !Number.isFinite(d.getTime()) ? '时间未提供' :
    new Intl.DateTimeFormat('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(d);
};

function evidenceState(p) {
  const evidence=p.evidence, build=p.build;
  return {status:evidence?.status||(evidence?.pass===true?'PASS':evidence?.pass===false?'FAIL':''),
    sameBuild:!!(build&&evidence?.buildSha256===build.sha256&&evidence?.rulesetId===build.rulesetId),
    count:Number.isInteger(p.playCount)&&p.playCount>0?p.playCount:0};
}
function nextStep(p) {
  switch(p.state){
    case 'GRAYBOX_SELECTED': return p.defaultArtifact===false?
      ['制作负责人','先准备可构建的产物。本工作台只可构建已登记的演示灰盒。']:['制作负责人','生成灰盒构建。'];
    case 'BUILD_READY': return ['采证人员','运行两种操作的对照采证。'];
    case 'RETRY_INFRA': return ['采证人员','检查采证环境，恢复后重试。'];
    case 'GRAYBOX_FAILED': return ['提案负责人','本批已结束，不递补。要再测，另开批次。'];
    case 'READY_FOR_PLAYTEST': {
      const {sameBuild,status,count}=evidenceState(p);
      if(!sameBuild||status!=='PASS')return ['评审人','先核对当前构建与对照凭据，暂不能通过。'];
      return count?['评审人','根据已核验的试玩登记裁决。']:['评审人','打开当前构建，实际完成一局。'];
    }
    case 'APPROVED_PROTOTYPE':return ['制作负责人','继续做原型；此裁决不等于商业放行。'];
    case 'REWORK_REQUESTED':return ['制作负责人','按裁决依据修改提案；需要复测时另开批次。'];
    case 'REJECTED':return ['提案负责人','保留淘汰依据，不再推进本项目。'];
    default:return ['', '刷新后核对项目状态。'];
  }
}
function candidateResult(x,selectedId) {
  if(x.id===selectedId)return ['锁定为灰盒','通过资格线，排名第 1。','good'];
  if(x.eligible===true)return ['达标但未选中',Number.isInteger(x.rank)?`排名第 ${x.rank}，本批只锁定第 1 名。`:'本批只锁定一个候选。',''];
  if(x.eligible===false){
    const labels=list(x.reasonCodes).map(code=>Object.hasOwn(reasons,code)?reasons[code]:'有一项核查未通过，回执未说明原因');
    return ['未过资格线',labels.length?[...new Set(labels)].join('；'):'回执未注明具体原因。','danger'];
  }
  return ['待核对','尚未收到资格结果。','warn'];
}

const tactic = key => key==='direct'?'直走':key==='bank'?'绕行／借势':'预设操作';
function grayboxFailure(p) {
  const evidence=p.evidence;
  const comparisons=list(evidence?.comparisons).filter(x=>x?.pass===false);
  if(!comparisons.length)return '对照未满足通过条件，回执没有注明失败的情境。';
  return comparisons.map(item=>{
    const inScenario=list(evidence.outcomes).filter(o=>o?.scenario===item.scenario);
    const preferred=inScenario.find(o=>o.action===item.expected), other=inScenario.find(o=>o.action!==item.expected);
    const won=o=>o?.outcome?.won??o?.won;
    const cause=won(preferred)===false?`预期的${tactic(item.expected)}未达成目标`:
      won(preferred)===true&&won(other)===true?'两种操作都达成目标，没拉开差别':
      Number.isFinite(item.delta)&&item.delta<=0?'预期操作的净进展未超过另一种操作':'两种操作未拉开预期差别';
    const scene=typeof item.scenario==='string'&&item.scenario.length<=16?item.scenario:'未标注';
    return `情境 ${scene}：${cause}`;
  }).join('；')+'。';
}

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
  $('stats').innerHTML=`<dl>${metric(due,'待试玩裁决')}${metric(projects.length,'锁定项目')}${metric(batches.length,'立项批次')}</dl>`;
  $('stats').setAttribute('aria-busy','false');
  $('project-count').textContent=`${projects.length} 个项目`;
  const leaving=document.activeElement?.closest('[data-project]')?.dataset.project;
  $('projects').innerHTML=projects.length ? `<ul class="overview-list">${projects.map(p=>{
    const [word,tone]=statusLabel(p.state);
    const [role,next]=nextStep(p), title=projectTitle(p);
    return `<li class="project"><div class="project-title"><h3>${esc(title)}</h3>${badge(word,tone)}</div>
      <p class="project-next">${role?`<strong>${esc(role)}</strong> · `:''}${esc(next)}</p>
      <button ${attrs('data-project',p.id)} type="button" class="button" aria-haspopup="dialog" aria-controls="drawer" ${attrs('aria-label','查看 '+title+' 详情')}>查看详情${icon('arrow')}</button></li>`;
  }).join('')}</ul>`:empty('还没有项目。先提交一组候选，通过筛选后这里才会出现项目。');
  if(leaving&&!$('drawer').open) restoreProjectFocus(leaving);
  renderBatches(batches);
  renderEvents(list(ui.state.events));
  if(ui.active) renderDrawer(ui.active);
}

function renderBatches(batches) {
  if(!batches.length){$('batches').innerHTML='';return;}
  const open=new Set(Array.from($('batches').querySelectorAll('details[data-batch][open]'),x=>x.dataset.batch));
  $('batches').innerHTML=`<h3>批次结果</h3>${[...batches].reverse().map((batch,index)=>{
    const result=batch.result||{};
    const base=list(batch.candidates);
    const scored=list(result.candidates);
    const selected=base.find(c=>c.id===result.selectedId);
    const props=(scored.length?scored:base).map(x=>{
      const candidate=base.find(c=>c.id===x.id)||x;
      const [decision,reason,tone]=candidateResult(x,result.selectedId);
      const source=candidate.source;
      const reasonCodes=list(x.reasonCodes).join('、');
      const sourceLines=source?`<p>${esc(sourceLabel(source.kind))} · ${esc(source.observedAt||'未注明日期')}</p><p>${esc(source.reference)}</p><p>${esc(source.observation)}</p><p>假设：${esc(source.assumption)}</p><p>验证：${esc(source.experiment)}</p>`:'';
      const technical=source||x.id||reasonCodes?`<details><summary>${source?'来源与编号':'技术编号'}</summary>${sourceLines}${x.id?`<p>候选编号：<code>${esc(x.id)}</code></p>`:''}${reasonCodes?`<p>原因代码：<code>${esc(reasonCodes)}</code></p>`:''}</details>`:'';
      return `<tr><th scope="row">${esc(candidate.title||'未命名候选')}${technical}</th>
        <td class="screen-outcome">${badge(decision,tone)}<small>${esc(reason)}</small></td>
        <td class="screen-number">${esc(x.total??'—')}</td><td class="screen-number">${esc(x.micro??candidate.scores?.micro??'—')}</td></tr>`;
    });
    const resultBadge=result.selectedId?badge('已锁定'+(selected?.title?'「'+selected.title+'」':'候选'),'good'):result.status==='NO_WINNER'?badge('无人通过资格线','warn'):badge('等待结果');
    return `<details ${attrs('data-batch',batch.id)} ${open.has(String(batch.id))||(!open.size&&index===0)?'open':''}><summary>第 ${batches.length-index} 批 ${resultBadge}</summary>
      <p class="batch-note">${esc(time(batch.createdAt))} · ${result.status==='NO_WINNER'?'本批结束。提案负责人按未通过原因修改后，再提交新一批。':'先判断资格，再按总分和微操排名。'}</p>
      <div class="table-wrap"><table class="scored"><thead><tr><th scope="col">候选</th><th scope="col">结果与原因</th><th class="screen-number" scope="col">总分</th><th class="screen-number" scope="col">微操</th></tr></thead><tbody>${props.join('')}</tbody></table></div>
      <details class="technical"><summary>批次编号与规则</summary><dl>${fact('批次编号',`<code>${esc(batch.id)}</code>`)}${fact('规则版本',`<code>${esc(result.rulesetId||'未注明')}</code>`)}</dl></details></details>`;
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
    const title=findProject(e.projectId)?.title;
    if(e.projectId)facts.unshift(fact('项目编号',`<code>${esc(e.projectId)}</code>`));
    return `<li><time ${attrs('datetime',e.at||'')}>${esc(time(e.at))}</time><div><strong>${esc(events[e.type]||'服务端记录')}</strong>
      ${title?`<p class="event-detail">${esc(title)}</p>`:''}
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
  const opener=Array.from($('projects').querySelectorAll('[data-project]')).find(el=>el.dataset.project===id);
  (opener??$('projects-title')).focus();
}
function openDrawer(id) {
  if(!findProject(id))return;
  ui.active=id; renderDrawer(id);
  if(!$('drawer').open) $('drawer').showModal();
  renderDialogNote();
  $('close-drawer').focus();
}
function finishDrawerClose(id) {
  ui.active=null;
  if(id)restoreProjectFocus(id);
  renderDialogNote();
}
function closeDrawer() {
  const drawer=$('drawer');
  if(!drawer.open||ui.busy)return;
  const id=ui.active;
  // Native close queues the `close` event. A refresh can detach the original
  // opener, so restore focus to its replacement in this same close operation.
  ui.active=null;
  drawer.close();
  finishDrawerClose(id);
}
function drawerAction(name) {
  return Array.from($('drawer-body').querySelectorAll('[data-project-action]')).find(el=>el.dataset.projectAction===name);
}
function finishConfirmationClose(action) {
  ui.confirmation=null;
  $('reason').value=''; $('reason').setCustomValidity('');
  const target=action&&drawerAction(action);
  (target&&!target.disabled?target:$('close-drawer')).focus();
  renderDialogNote();
}
function closeConfirmation({afterCommit=false}={}) {
  if(!$('confirmation').open||ui.busy&&!afterCommit)return;
  const action=ui.confirmation?.decision?.toLowerCase();
  ui.confirmation=null;
  $('confirmation').close();
  finishConfirmationClose(action);
}
function renderDrawer(id) {
  const p=findProject(id);
  if(!p){$('drawer-body').innerHTML=empty('这个项目不在当前状态中。请关闭后刷新。');return;}
  const [word,tone]=statusLabel(p.state);
  const [role,next]=nextStep(p);
  $('drawer-title').textContent=projectTitle(p);
  const currentButton=document.activeElement?.closest('[data-project-action]')?.dataset.projectAction;
  const sameProject=$('drawer').dataset.project===id;
  const openDetails=new Set(sameProject?Array.from($('drawer-body').querySelectorAll('details[data-detail][open]'),el=>el.dataset.detail):[]);
  $('drawer').dataset.project=id;
  const detailAttr=key=>`data-detail="${key}"${openDetails.has(key)?' open':''}`;
  const build=p.build;
  const evidence=p.evidence;
  const ready=p.state==='READY_FOR_PLAYTEST';
  const built=Boolean(build);
  const link=ui.playLinks.get(id);
  const action=(name,word,glyph,type='')=>`<button type="button" class="button ${type}" data-project-action="${name}" ${ui.busy?'disabled':''}>${glyph?icon(glyph):''}${word}</button>`;
  const {status,sameBuild,count}=evidenceState(p);
  const canBuild=p.state==='GRAYBOX_SELECTED'&&p.defaultArtifact!==false;
  const canProbe=built&&['BUILD_READY','RETRY_INFRA'].includes(p.state);
  const evidenceLabel={PASS:['对照通过','good'],FAIL:['对照未通过','danger'],RETRY_INFRA:['环境故障，可重试','warn']}[status]||['尚未采证',''];
  const outcomeRows=Array.isArray(evidence?.outcomes)?evidence.outcomes.flatMap(outcome=>{
    if(!outcome||typeof outcome!=='object')return [];
    const result=outcome.outcome||outcome;
    return [`<div><strong>情境 ${esc(outcome.scenario||'—')} · ${esc(tactic(outcome.action))}</strong><small>净进展 ${esc(result.score??'—')} · ${result.won===true?'达成目标':result.won===false?'未达成目标':'未提供结果'}</small></div>`];
  }):[];
  const failure=status==='FAIL'?grayboxFailure(p):status==='RETRY_INFRA'?'采证未完成，属于环境故障，不计作候选质量失败。':'';
  const rationale=p.decision?.reason;
  $('drawer-body').innerHTML=`
    <div id="drawer-message" class="notice" role="status" aria-live="polite" hidden></div>
    <section class="detail-card checkpoint"><div class="row between"><h3>当前检查点</h3>${badge(word,tone)}</div>
      ${failure?`<p class="checkpoint-why"><strong>${status==='FAIL'?'为什么没通过':'为什么待重试'}</strong>：${esc(failure)}</p>`:''}
      ${rationale?`<p class="checkpoint-why"><strong>裁决依据</strong>：${esc(rationale)}</p>`:''}
      <p class="checkpoint-next"><strong>下一步${role?'（'+esc(role)+'）':''}</strong>：${esc(next)}</p>
      ${canBuild?action('build','生成灰盒构建','plus','primary'):''}
      ${canProbe?action('probe',p.state==='RETRY_INFRA'?'重试采证':'运行对照采证','flask','primary'):''}</section>
    <section class="detail-card"><div class="row between"><h3>对照证据</h3>${badge(...evidenceLabel)}</div>
      ${evidence?`
        ${sameBuild ? '<p>摘要与规则版本均对应当前构建。</p>' : '<p>证据未绑定当前构建，不可用于通过裁决。</p>'}
        ${outcomeRows.length?`<div class="scenario-grid">${outcomeRows.join('')}</div>`:''}
        `:'<p>在两个固定情境中分别回放两种动作，比较实际结果。自动采证不等于真人留存。</p>'}
      </section>
    <section class="detail-card"><h3>试玩与人工裁决</h3><p>当前构建的已核验试玩：<strong>${count}</strong> 次。创建链接不算试玩，完成游戏后返回刷新。</p>
      ${ready?action('play','创建试玩入口','play',link||count?'':'primary'):''}
      ${ready&&link?`<p><a ${attrs('href',link)} class="button ${count?'':'primary'}" target="_blank" rel="noopener noreferrer">打开可玩构建${icon('arrow')}</a></p>`:''}
      ${ready&&!count?'<p>至少需要一条绑定当前构建的试玩记录，才可继续原型。</p>':''}
      ${ready?`<div class="row wrap">${count&&sameBuild&&status==='PASS'?action('continue','继续原型','check','primary'):''}${action('rework','要求返工',null)}${action('reject','淘汰项目',null,'ghost')}</div>`:''}
      ${p.decision?`<p>已提交裁决：${esc(decisions[p.decision.decision||p.decision.kind||p.decision.value]||'已登记')}</p>`:''}
    </section>
    <details class="detail-card technical" ${detailAttr('trace')}><summary>编号、构建与采证详情</summary><dl class="details-list">
      ${fact('项目编号',`<code>${esc(p.id)}</code>`)}${fact('批次编号',`<code>${esc(p.batchId||'未注明')}</code>`)}
      ${fact('候选编号',`<code>${esc(p.candidateId||'未注明')}</code>`)}${fact('修订号',esc(p.revision??'未注明'))}
      ${fact('构建 SHA-256',built?`<code>${esc(build.sha256)}</code>`:'尚未构建')}${built?fact('规则版本',`<code>${esc(build.rulesetId||'未注明')}</code>`):''}
      ${evidence?fact('证据编号',`<code>${esc(evidence.id||'未注明')}</code>`)+fact('固定种子',esc(evidence.seed??'未注明'))+
        fact('证据构建',`<code>${esc(evidence.buildSha256||'未注明')}</code>`)+(evidence.reason?fact('原因代码',`<code>${esc(evidence.reason)}</code>`):''):''}
      </dl>${evidence?.comparisons?`<details ${detailAttr('raw')}><summary>查看原始对照 JSON</summary><pre><code>${esc(JSON.stringify(evidence.comparisons,null,2))}</code></pre></details>`:''}</details>`;
  renderDialogNote();
  if(currentButton&&$('drawer').open&&!$('confirmation').open) {
    drawerAction(currentButton)?.focus();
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
    const selected=receipt?.result?.selectedId;
    const title=ui.draft.find(c=>c.id===selected)?.title;
    setDraft([],'');
    return receipt.projectId&&selected?'批次已提交，已锁定'+(title?'「'+title+'」':'一项候选')+'。':receipt?.result?.status==='NO_WINNER'?'批次已提交，无人通过资格线。请查看原因后修改提案。':'已收到批次回执。';
  });
});
$('projects').addEventListener('click',e=>{
  const trigger=e.target.closest('[data-project]'); if(trigger)openDrawer(trigger.dataset.project);
});
$('close-drawer').addEventListener('click',closeDrawer);
$('drawer').addEventListener('cancel',e=>{e.preventDefault();closeDrawer();});
$('drawer').addEventListener('close',()=>{
  if(!$('drawer').open&&ui.active)finishDrawerClose(ui.active);
});
$('drawer-body').addEventListener('click',e=>{
  const b=e.target.closest('[data-project-action]'); if(!b||ui.busy)return;
  const p=findProject(ui.active); if(!p)return;
  const base='/api/projects/'+encodeURIComponent(p.id);
  const action=b.dataset.projectAction;
  if(action==='build'||action==='probe'){
    perform(base+'/'+action,{revision:p.revision},receipt=>{
      if(action==='build')return receipt?.build?.sha256?'构建已登记。下一步是运行对照采证。':'已接受构建请求，请核对最新状态。';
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
    $('confirm-info').textContent=`确认后，此决定将绑定「${projectTitle(p)}」当前已核验的构建。`;
    $('confirmation-meta').open=false; $('confirmation-digest').textContent=p.build.sha256;
    $('confirmation').showModal(); renderDialogNote(); $('reason').focus();
  }
});
$('cancel-decision').addEventListener('click',()=>closeConfirmation());
$('confirmation').addEventListener('cancel',e=>{e.preventDefault();closeConfirmation();});
$('confirmation').addEventListener('close',()=>{
  if(!$('confirmation').open&&ui.confirmation)finishConfirmationClose(ui.confirmation.decision?.toLowerCase());
});
$('reason').addEventListener('input',()=>$('reason').setCustomValidity(''));
$('confirm-form').addEventListener('submit',e=>{
  e.preventDefault(); if(!ui.confirmation||ui.busy)return;
  const {projectId,revision,buildSha256,decision}=ui.confirmation;
  const reason=$('reason').value.trim();
  if(!reason){$('reason').setCustomValidity('请填写裁决依据。');$('reason').reportValidity();return;}
  perform('/api/projects/'+encodeURIComponent(projectId)+'/decision',{revision,buildSha256,decision,reason},()=>{
    closeConfirmation({afterCommit:true});return '人工裁决已登记。完整构建摘要可在技术详情核对。';
  });
});
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='visible'&&ui.active&&ui.playLinks.has(ui.active)&&!ui.busy)refresh();
});
refresh();
