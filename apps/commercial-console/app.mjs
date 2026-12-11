import { createBuyerPlayer } from './buyer-player.mjs';
import { panes, labels, enableFor } from './commands.mjs';
import { CommercialError, makeCommercialApi, decodeForm, keepCommand, canonical, makeKey, isToken, isRecord, safeText, digestBytes } from './client.mjs';
import { escape, extractRecords, summarizeArgument } from './presentation.mjs';
import { createStreamPlayer } from './stream-player.mjs';

const $=id=>document.getElementById(id);
const api=makeCommercialApi();
const STORE='game-factory:commercial-token';
let token='',actor=null,capabilities={},environmentReady=false,paneId='production',commandId='',loadingSeq=0,identitySeq=0;
let requestBusy=false,reviewed=null,commandFormFocus=null,healthResult=null;
const outstanding=new Map();
const reads=new Map();
const feedback=(text='',kind='info',review=false)=>{
  const elm=$(review?'review-feedback':'feedback');
  elm.textContent=text; elm.hidden=!text; elm.dataset.kind=kind;
};
const icon=id=>`<svg aria-hidden="true"><use href="#i-${id}"/></svg>`;
const note=text=>`<div class="empty">${escape(text)}</div>`;
const attrs=(k,v)=>`${k}="${escape(v)}"`;
const roles={owner:'工作区负责人',operator:'制作运营',admin:'管理员',reviewer:'评审',worker:'执行节点',buyer:'买方',provider:'机构回执接入',auditor:'审计'};
const stageLabels={INTERNAL_H5:'内部 H5',INTERNAL:'内部试点',SANDBOX:'演练环境',COMMERCIAL_SANDBOX:'商业演练环境',COMMERCIAL_STAGING:'商业预生产',PILOT:'受控试点',PRODUCTION:'生产环境'};
const streamPlayer=createStreamPlayer({api,getToken:()=>token,onUnauthorized:()=>{cleanup();feedback('私有试玩访问已失效，请重新验证身份。','error');},
  els:{root:$('stream-player'),state:$('stream-state'),image:$('stream-image'),empty:$('stream-empty'),scenario:$('stream-scenario'),build:$('stream-build'),result:$('stream-result'),direct:$('stream-direct'),bank:$('stream-bank'),reset:$('stream-reset'),close:$('stream-close')}});
const buyerPlayer=createBuyerPlayer({api,getToken:()=>token,onUnauthorized:()=>{cleanup();feedback('买家试玩访问已失效。','error');},
  els:Object.fromEntries(['screen','state','image','empty','clock','controls','resume','pause','end'].map(name=>[name==='screen'?'root':name,$('buyer-'+name)]))});
function identity(result){
  const account=result?.actor??result?.account??result?.principal??result?.identity??result?.user??result?.auth??result;
  if(!isRecord(account))return null;
  const role=account.role??result?.role;
  const userId=account.userId??account.user_id??account.id??result?.userId;
  const tenant=account.tenantId??account.tenant_id??account.tenant?.id??account.tenant??result?.tenantId??result?.tenant?.id;
  if(typeof role!=='string'||typeof tenant!=='string'||!tenant||typeof userId!=='string'||!userId)return null;
  return {role:safeText(role,64),tenantId:safeText(tenant,128),userId:safeText(userId,128)};
}
function updateBusy(){
  for(const id of ['logout','login-button','submit-review','cancel-review','close-review','reload-pane','check'])$(id).disabled=requestBusy;
}
function setBusy(value){requestBusy=value;updateBusy();}
async function health(){
  if(requestBusy)return;
  try{
    healthResult=await api.health();
    environmentReady=healthResult?.ok!==false;
    capabilities=isRecord(healthResult?.capabilities)?healthResult.capabilities:{};
    const stage=safeText(healthResult?.stage,60);
    $('stage').textContent=Object.hasOwn(stageLabels,stage)?stageLabels[stage]:stage||'已连接';
    $('stage-detail').textContent='开关状态由服务端确认，能力就绪不代表已正式放行。';
    if(actor)renderGates();
  }catch{
    environmentReady=false; capabilities={}; healthResult=null;
    $('stage').textContent='能力状态未确认';
    $('stage-detail').textContent='无法读取环境开关，暂不开放需要能力授权的写操作。';
    if(actor)renderGates();
  }
  if(actor) {
    const form=$('command-form');
    if(form&&[...form.elements].some(e=>e.value&&(e.tagName==='TEXTAREA'||e.tagName==='INPUT')&&e.type!=='checkbox')) {
      for(const option of $('command-select').options) {
        const command=panes[paneId].commands.find(c=>c.id===option.value);
        option.disabled=!command||!available(command);
      }
      const active=panes[paneId].commands.find(c=>c.id===commandId);
      if(active)$('review-command').disabled=!available(active);
    } else renderCommands();
  }
}
function renderGates(){
  const keys=['tenantAuth','oidc','production','productionContent','blueprint','autoqa','assembly','art','runner','delivery','materials','stream','buyerPreview','release','billing','billingCredit','market','providerReceipts','byok','externalSandbox','liveModel','livePayment','productionDeployment'];
  $('gates').innerHTML=keys.map(key=>{
    const enabled=capabilities[key];
    const [word,tone]=enabled===true?['已配置','good']:enabled===false?['未开放','warning']:['未确认',''];
    return `<div class="gate"><span>${escape(labels[key])}</span><span class="tag ${tone}">${word}</span></div>`;
  }).join('');
}
function applyTheme(mode){
  const light=mode==='light';document.documentElement.dataset.theme=light?'light':'dark';
  $('theme').setAttribute('aria-pressed',String(light));
  $('theme').innerHTML=icon('sun')+`<span>${light?'切到深色':'切到浅色'}</span>`;
}
try{applyTheme(localStorage.getItem('factory-commercial-theme'));}catch{applyTheme('dark');}
$('theme').addEventListener('click',()=>{
  const next=document.documentElement.dataset.theme==='light'?'dark':'light';applyTheme(next);
  try{localStorage.setItem('factory-commercial-theme',next);}catch{}
});
function cleanup(){
  buyerPlayer.hide({end:true});
  void streamPlayer.close({leave:true});
  token='';actor=null;identitySeq++;loadingSeq++;reviewed=null;commandFormFocus=null;
  try{sessionStorage.removeItem(STORE);}catch{}
  outstanding.clear();reads.clear();
  if($('review').open)$('review').close();
  $('token').value='';
  $('login').hidden=false;$('authenticated').hidden=true;$('logout').hidden=true;$('account-tag').hidden=true;
  $('account-summary').textContent='';
  $('account-tag').textContent='';
  $('records').textContent='';$('commands').textContent='';
}
async function connect(value){
  if(requestBusy)return;
  const supplied=value.trim();if(!isToken(supplied)){feedback('令牌格式不正确。','error');return;}
  setBusy(true); feedback('正在验证租户访问权限。');
  try{
    const result=await api.query('account.me',{},supplied);
    const current=identity(result);
    if(!current)throw new CommercialError('未收到可核对的租户身份回执。');
    // Replace the prior session only once the server has validated this credential.
    cleanup();token=supplied;actor=current;identitySeq++;
    try{sessionStorage.setItem(STORE,token);}catch{}
    $('login').hidden=true;$('authenticated').hidden=false;$('logout').hidden=false;$('account-tag').hidden=false;
    $('account-tag').textContent=Object.hasOwn(roles,actor.role)?roles[actor.role]:actor.role;
    $('account-summary').textContent='租户 '+actor.tenantId+' · 用户 '+actor.userId+'。操作以服务端授权为准。';
    feedback();renderGates(); showPane(paneFromHash(),false);
  }catch(err){
    cleanup();feedback(err.message||'暂时无法进入工作区。','error');$('token').focus();
  }finally{setBusy(false);}
}
$('login-form').addEventListener('submit',event=>{event.preventDefault();connect($('token').value);});
$('logout').addEventListener('click',()=>{
  if(requestBusy)return;
  cleanup();feedback('本次浏览器会话已退出。');$('token').focus();
});
function paneFromHash() {
  const item=location.hash.slice(1);
  return Object.hasOwn(panes,item)?item:'production';
}
function showPane(next, focus=true){
  if(!Object.hasOwn(panes,next)||!actor)return;
  if(next!=='buyer')buyerPlayer.hide();else buyerPlayer.show();
  if(next!=='stream'){void streamPlayer.close({leave:true});$('stream-player').hidden=true;}
  paneId=next;commandId='';
  const pane=panes[paneId];
  $('pane-kicker').textContent=pane.kicker;
  $('pane-title').textContent=pane.name;
  $('crumb').textContent=pane.name;
  $('pane-caption').textContent=pane.description;$('pane-notice').textContent=pane.scope;
  for(const a of document.querySelectorAll('[data-pane]')) {
    if(a.dataset.pane===next)a.setAttribute('aria-current','page'); else a.removeAttribute('aria-current');
  }
  renderCommands();
  if(focus)$('pane-title').focus({preventScroll:true});
  refreshPane();
}
function setRecords(id,title,data,mode='default'){
  reads.set(id,{title,data,mode});
  renderRecords();
}
const readNames={'production.list':'租户项目','account.templates':'获准的内置原型','runner.list':'节点与任务','market.list':'挂牌与订单','billing.balance':'余额与预留','billing.ledger':'积分明细'};
function renderRecords(){
  const rows=[...reads.values()];
  $('records').innerHTML=rows.length?rows.map(row=>{
    const records=extractRecords(row.data);
    if(row.mode==='loading')return `<section class="record-card"><h4>${escape(row.title)}</h4>${note('正在读取服务端记录…')}</section>`;
    if(row.mode==='error')return `<section class="record-card"><h4>${escape(row.title)}</h4>${note(row.data)}</section>`;
    return `<section class="record-card"><h4>${escape(row.title)}</h4>${records.length?records.map(({section,cells},i)=>`<div><p class="quiet">${escape(section)}${records.length>1?' '+(i+1):''}</p><dl class="record">${cells.map(([label,value])=>`<div><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`).join('')}</dl></div>`).join(''):note('没有可显示的记录，凭据和原始日志不会出现在这里。')}</section>`;
  }).join(''):note('选择右侧查询操作，按项目或记录 ID 从服务端读取。');
}
async function refreshPane(){
  if(!actor)return;
  const seq=++loadingSeq,id=identitySeq;
  const authentic=token,targets=panes[paneId].reads;
  for (const key of [...reads.keys()]) if(readNames[key])reads.delete(key);
  if(!targets.length){renderRecords();return;}
  for(const key of targets)reads.set(key,{title:readNames[key],mode:'loading'});
  renderRecords();
  await Promise.all(targets.map(async action=>{
    try{
      const result=await api.query(action,{},authentic);
      if(seq===loadingSeq&&id===identitySeq)setRecords(action,readNames[action],result);
    }catch(err){
      if(seq!==loadingSeq||id!==identitySeq)return;
      if(err.status===401){cleanup();feedback(err.message,'error');return;}
      setRecords(action,readNames[action],err.message,'error');
    }
  }));
}
document.querySelectorAll('[data-pane]').forEach(a=>a.addEventListener('click',event=>{
  event.preventDefault();if(requestBusy)return;
  history.replaceState(null,'','#'+a.dataset.pane);
  if(actor){reads.clear();showPane(a.dataset.pane);}
  else $('token').focus({preventScroll:false});
}));
window.addEventListener('hashchange',()=>{if(!requestBusy&&actor){reads.clear();showPane(paneFromHash());}});
$('reload-pane').addEventListener('click',()=>{if(!requestBusy)refreshPane();});
$('check').addEventListener('click',()=>health());

function available(command){
  return Boolean(actor&&enableFor(command,actor.role,capabilities)&&(!command.mutates||environmentReady));
}
function renderCommands(){
  const pane=panes[paneId];
  const all=pane.commands;
  const options=all.map(c=>`<option ${attrs('value',c.id)} ${available(c)?'':'disabled'} ${c.id===commandId?'selected':''}>${escape(c.title)}${available(c)?'':' · 不可用'}</option>`);
  if(!all.length){$('commands').innerHTML=note('这个模块暂无可用动作。');return;}
  $('commands').innerHTML=`<label for="command-select">选择操作</label><select id="command-select"><option value="">请选择</option>${options.join('')}</select><div id="form-box"></div>`;
  $('command-select').addEventListener('change',()=>{commandId=$('command-select').value;renderForm();});
  renderForm();
}
function renderForm(){
  const command=panes[paneId].commands.find(x=>x.id===commandId);
  const box=$('form-box');
  if(!command||!available(command)) {box.innerHTML=note('角色或环境未放行的操作不可提交。');return;}
  function field(f){
    const required=f.required===false?'':'required';
    const label=escape(f.label);
    const common=`id="arg-${escape(f.key)}" name="${escape(f.key)}" ${required}`;
    if(f.type==='checkbox')return `<label><input type="checkbox" id="arg-${escape(f.key)}" name="${escape(f.key)}">${label}</label>`;
    if(f.type==='file')return `<div><label for="arg-${escape(f.key)}">${label}</label><input ${common} type="file" ${f.accept?attrs('accept',f.accept):''}></div>`;
    if(f.type==='json-file')return `<div><label for="arg-${escape(f.key)}">${label}</label><input ${common} type="file" accept=".json,application/json"></div>`;
    if(f.type==='number')return `<div><label for="arg-${escape(f.key)}">${label}</label><input ${common} type="number" inputmode="numeric" min="${f.min}" max="${f.max}" step="1"></div>`;
    if(f.type==='select')return `<div><label for="arg-${escape(f.key)}">${label}</label><select ${common}><option value="">请选择</option>${f.choices.map(([key,title])=>`<option ${attrs('value',key)}>${escape(title)}</option>`).join('')}</select></div>`;
    if(f.type==='json'||f.type==='textarea')return `<div><label for="arg-${escape(f.key)}">${label}</label><textarea ${common} rows="${f.type==='json'?7:4}" spellcheck="false" maxlength="${f.type==='json'?262144:(f.maxlength??1000)}" ${f.sample?attrs('placeholder',JSON.stringify(f.sample,null,2)):''}></textarea>${f.sample?'<p class="hint">占位内容仅说明格式，不是已核实的材料。</p>':''}</div>`;
    return `<div><label for="arg-${escape(f.key)}">${label}</label><input ${common} ${f.pattern?attrs('pattern',f.pattern):''} type="${f.type==='password'?'password':'text'}" maxlength="${f.maxlength??250}" autocomplete="${f.type==='password'?'new-password':'off'}" spellcheck="false"></div>`;
  }
  box.innerHTML=`<form autocomplete="off" id="command-form"><p class="quiet">${escape(command.summary)}</p>${command.fields.map(field).join('')}<button type="submit" class="button primary" id="review-command">${command.mutates?'复核操作':'查询记录'}${icon('arrow')}</button></form>`;
  $('command-form').addEventListener('submit',async event=>{
    event.preventDefault();if(requestBusy||!available(command))return;
    const form=event.currentTarget;
    const trigger=$('review-command');
    trigger.disabled=true;
    try {
      const body=canonical(await decodeForm(form,command));
      if(!form.isConnected||!available(command))return;
      if(command.mutates)await openReview(command,body);
      else readCommand(command,body);
    }catch(err){feedback(err.message,'error');}
    finally{if(trigger.isConnected)trigger.disabled=!available(command);}
  });
}
async function readCommand(command,body){
  setBusy(true); feedback('正在读取记录。');
  const scope=identitySeq;
  try{
    const result=await api.query(command.id,body,token);
    if(scope!==identitySeq)return;
    setRecords('query',command.title+' · 服务端回执',result);
    feedback('查询已返回。');
  }catch(err){
    if(scope!==identitySeq)return;
    if(err.status===401)cleanup();
    feedback(err.message,'error');
  }finally{setBusy(false);}
}
async function openReview(command,body){
  const previous=outstanding.get(command.id);
  const signature=await digestBytes(new TextEncoder().encode(JSON.stringify(body)));
  if(!actor||!available(command)||command.id!==commandId)return;
  if(previous&&previous.signature!==signature) {
    feedback('这类操作还有未确认的请求，须用上次完全相同的字段重试。','warning');
    return;
  }
  reviewed={command,body,signature,key:previous?.key??makeKey()};
  commandFormFocus=document.activeElement;
  $('review-title').textContent='复核：'+command.title;
  $('review-info').textContent=command.summary+' 提交后只显示服务端确认的结果。';
  $('review-summary').innerHTML=command.fields.map(f=>{
    const val=f.type==='file'&&body.filename?body.filename+' · '+body.sha256:Object.hasOwn(body,f.key)?body[f.key]:body.input?.[f.key];
    return val===undefined?'':`<div><dt>${escape(f.label)}</dt><dd>${escape(summarizeArgument(f.key,val))}</dd></div>`;
  }).join('');
  feedback('', 'info', true);
  $('review').showModal();$('cancel-review').focus();
}
function closeReview(){if(!requestBusy)$('review').close();}
$('close-review').addEventListener('click',closeReview);
$('cancel-review').addEventListener('click',closeReview);
$('review').addEventListener('cancel',event=>{if(requestBusy)event.preventDefault();});
$('review').addEventListener('close',()=>{
  reviewed=null;
  const secret=$('command-form')?.querySelector('input[type=password]');
  if(secret)secret.value='';
  const focus=commandFormFocus;commandFormFocus=null;
  if(focus?.isConnected)focus.focus();
});
async function saveVerified(artifact,maxEncoded=3*1024*1024) {
  if(typeof artifact?.base64!=='string'||!artifact.base64||artifact.base64.length>maxEncoded||
    typeof artifact.filename!=='string'||!/^[0-9a-f]{64}$/.test(artifact.sha256))
    throw new CommercialError('回执未附受信任的文件与摘要，未保存。',{status:409});
  const bytes=Uint8Array.from(atob(artifact.base64),c=>c.charCodeAt(0));
  if(await digestBytes(bytes)!==artifact.sha256)throw new CommercialError('文件摘要与授权回执不一致，未保存。',{status:409});
  const url=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'}));
  const link=document.createElement('a');link.href=url;link.download=artifact.filename.replace(/[^\p{L}\p{N}_. -]/gu,'_');document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),15000);
  const {base64,...metadata}=artifact;
  return metadata;
}
async function downloadArtifact(body,key){
  const issued=await api.query('delivery.ticket',{grantId:body.grantId},token,key+':ticket');
  if(typeof issued.token!=='string')throw new CommercialError('未收到可用领取凭据。');
  let result;
  try { result=await api.query('delivery.redeem',{token:issued.token},token,key+':redeem'); }
  catch(err){if(keepCommand(err))throw new CommercialError('领取回执未确认，授权可能已被消耗。请读取授权记录或让授权方核对后再操作。',{status:409,code:'DOWNLOAD_UNKNOWN'});throw err;}
  return {...result,artifact:await saveVerified(result.artifact)};
}
async function downloadAssembly(action,body,key){
  const result=await api.query(action,body,token,key);
  return {...result,package:await saveVerified(result.package,12*1024*1024)};
}

$('review-form').addEventListener('submit',async event=>{
  event.preventDefault();if(requestBusy||!reviewed||!available(reviewed.command))return;
  const {command,body,signature,key}=reviewed;
  outstanding.set(command.id,{signature,key});
  setBusy(true);feedback('正在提交，等待服务端回执。','info',true);
  try {
    const result=command.buyerOpen?await api.query(command.id,{...body,requestId:key},token,key):command.download?await downloadArtifact(body,key):command.packageDownload?await downloadAssembly(command.id,body,key):await api.query(command.id,body,token,key);
    outstanding.delete(command.id);
    $('review').close();
    setRecords('receipt',command.title+' · 服务端回执',result);
    if(command.buyerOpen){
      const open=buyerPlayer.open(result);
      feedback(open?'已收到买家试玩回执。':'没有收到可访问的试玩会话。',open?'info':'warning');
    }else if(command.streamOpen){
      const opened=streamPlayer.open(result);
      feedback(opened?'已收到私有试玩会话回执，等待服务端画面。':'服务端未返回可播放的会话。',opened?'info':'warning');
    }else feedback(command.download||command.packageDownload?'文件摘要已核对，已交给浏览器下载。':'已收到服务端回执，结果见记录区。');
    refreshPane();
  }catch(err){
    if(!keepCommand(err))outstanding.delete(command.id);
    if(err.status===401){cleanup();feedback(err.message,'error');}
    else feedback(err.message,'error',true);
  }finally{setBusy(false);}
});
document.addEventListener('visibilitychange',()=>{if(document.hidden)buyerPlayer.hide();else if(paneId==='buyer')buyerPlayer.show();});
window.addEventListener('pagehide',()=>{buyerPlayer.hide();void streamPlayer.close({leave:true,keepalive:true});});
await health();
try {
  const stored=sessionStorage.getItem(STORE);
  if(stored&&isToken(stored))connect(stored);
}catch{}
