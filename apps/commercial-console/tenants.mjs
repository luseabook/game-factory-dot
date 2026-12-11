import {makeCommercialApi,makeKey} from './client.mjs';

const managed=/^gft_[a-zA-Z0-9_-]{43}$/u;
const invite=/^gf[ir]_[a-zA-Z0-9_-]{43}$/u;
const roles={operator:'制作运营',reviewer:'评审',worker:'执行节点',buyer:'买方',auditor:'审计',owner:'负责人'};
const eventNames={WORKSPACE_OPENED:'工作室创建',OWNER_ACCESS_RECOVERED:'负责人访问恢复',INVITE_CREATED:'签发邀请',
  INVITE_ACCEPTED:'接受邀请',INVITE_CANCELLED:'撤销邀请',MEMBER_REMOVED:'移除成员',MEMBER_ROLE_UPDATED:'调整角色',
  ACCESS_ROTATION_STARTED:'申请轮换',ACCESS_ROTATION_CONFIRMED:'完成轮换'};
const visibleErrors={
  TENANT_ENROLLMENT_DISABLED:'当前环境没有开放受控注册。',TENANT_INVITE_UNAVAILABLE:'此邀请码不可用，请联系已核验的邀请方。',
  TENANT_INVITE_EXISTS:'该成员已有正在等待接受的邀请。原邀请码不会再次显示。',
  TENANT_MEMBER_EXISTS:'该成员标识已经使用。撤销过的标识不得复用。',TENANT_LAST_OWNER:'必须保留至少一位持有有效凭据的负责人。',
  TENANT_REVISION_CONFLICT:'成员状态已被更新。刷新后确认再操作。',TENANT_ROTATION_PENDING:'上一次轮换尚未完成。未确认前，原凭据保持有效。',
  TENANT_ACCESS_UNAVAILABLE:'访问凭据无效、已过期或未确认。',TENANT_MEMBER_LIMIT:'达到允许的成员或待处理邀请数量。',
};
const errorText=e=>Object.hasOwn(visibleErrors,e?.code)?visibleErrors[e.code]:e?.status===403?'当前身份没有访问这项记录的权限。':'未能确认操作。已填写内容仍在，请先核对记录，再决定是否重试。';

export async function acceptTenantInvite(inviteCode,fetcher=(...args)=>fetch(...args)){
  if(typeof inviteCode!=='string'||!invite.test(inviteCode))throw Object.assign(Error('Bad invite format'),{code:'TENANT_INVITE_UNAVAILABLE'});
  const res=await fetcher('/commercial/enroll',{method:'POST',mode:'same-origin',credentials:'omit',cache:'no-store',redirect:'error',
    signal:AbortSignal.timeout(10000),headers:{Accept:'application/json','Content-Type':'application/json'},body:JSON.stringify({inviteCode})});
  let value;try{value=await res.json();}catch{throw Error('No enrollment receipt');}
  if(!res.ok||value?.error||!managed.test(value?.credential?.token??''))
    throw Object.assign(Error('Enrollment not confirmed'),{code:value?.error?.code});
  return value;
}

function element(doc,name,value,properties={}){
  const node=doc.createElement(name);
  if(value!==null)node.textContent=value;
  for(const [k,v] of Object.entries(properties)){
    if(k.startsWith('aria-'))node.setAttribute(k,v);
    else node[k]=v;
  }
  return node;
}
function field(doc,label,input){const row=element(doc,'label',null);row.append(element(doc,'span',label),input);return row;}
function select(doc,options){
  const input=element(doc,'select',null);
  for(const role of options)input.append(element(doc,'option',roles[role],{value:role}));
  return input;
}
const timeLabel=n=>Number.isSafeInteger(n)&&n>0?new Date(n).toLocaleString('zh-CN'):'';

/** No secrets are persisted, logged, inserted as HTML, or sent in URL/query strings. */
export function mountTenantConsole({root,mode,getToken=()=>'',onCredential=()=>{},enabled=()=>false,fetcher}={}){
  if(!root||!['enrollment','management'].includes(mode))throw new TypeError('Tenant panel requires a valid host');
  const doc=root.ownerDocument, win=doc.defaultView;
  const api=makeCommercialApi(fetcher),canEnroll=mode==='enrollment';
  let generation=0, busy=false, current=null, listed=null, once=null, promptDialog=null;
  const pendingKeys=new Map();
  const heading=element(doc,canEnroll?'h2':'h3',canEnroll?'受控注册与接受邀请':'工作室与成员',{tabIndex:-1});
  const message=element(doc,'p',null,{className:'tenant-feedback',role:'status','aria-live':'polite'});
  const contents=element(doc,'div',null,{className:'tenant-console-content'}),secrets=element(doc,'div',null,{className:'tenant-secret',hidden:true});
  root.classList.add('tenant-console');root.replaceChildren(heading,message,secrets,contents);
  function status(s,kind='info'){message.textContent=s;message.dataset.kind=kind;}
  function clearSecret(){once=null;secrets.hidden=true;delete root.dataset.oneTime;secrets.replaceChildren();}
  function reset(){generation++;busy=false;current=null;listed=null;pendingKeys.clear();promptDialog?.close('cancel');promptDialog?.remove();promptDialog=null;clearSecret();status('');contents.replaceChildren();root.removeAttribute('aria-busy');}
  const permitted=()=>enabled()===true&&(canEnroll||managed.test(getToken()));
  function run(fn){
    return async event=>{
      event?.preventDefault();
      if(!permitted()||busy)return;
      const seq=generation,opener=event?.submitter??event?.currentTarget,local=opener?.closest?.('form')?.querySelector('[data-tenant-form-feedback]');
      if(local)local.textContent='';
      busy=true;root.setAttribute('aria-busy','true');
      const buttons=[...contents.querySelectorAll('button'),...secrets.querySelectorAll('button')].filter(b=>!b.disabled);
      // Prevent repeated activation without making the focused button vanish.
      for(const b of buttons)b.setAttribute('aria-disabled','true');
      try{await fn(()=>generation===seq&&permitted());}
      catch(e){if(generation===seq){if(local?.isConnected){status('');local.textContent=errorText(e);}else status(errorText(e),'error');}}
      finally{if(generation===seq){busy=false;root.removeAttribute('aria-busy');for(const b of buttons)b.removeAttribute('aria-disabled');
        if(opener&&!doc.activeElement?.closest('.tenant-secret')&&(doc.activeElement===doc.body||!root.contains(doc.activeElement)))
          (opener.isConnected?opener:heading).focus({preventScroll:true});}}
    };
  }
  function button(label,fn,variant=''){const b=element(doc,'button',label,{type:'button',className:'button'+(variant?' '+variant:'')});b.addEventListener('click',run(fn));return b;}
  async function write(action,body,token=getToken()){
    const scoped=action+'\n'+JSON.stringify(body),key=pendingKeys.get(scoped)??makeKey();
    pendingKeys.set(scoped,key);
    try{const out=await api.query(action,body,token,key);pendingKeys.delete(scoped);return out;}
    catch(e){if(e?.status>=400&&e.status<500&&![408,429].includes(e.status))pendingKeys.delete(scoped);throw e;}
  }
  function requireSafeReceipt(){
    if(!once)return true;
    status('正在显示仅签发一次的凭据。请先保存并关闭，再发起新操作。','warning');return false;
  }
  function sensitiveReceipt({secret,title:caption,kind,expiresAt}){
    clearSecret();
    once={secret,kind};secrets.hidden=false;root.dataset.oneTime='true';
    const payload=element(doc,'input',null,{type:'password',readOnly:true,value:secret,autocomplete:'off','aria-label':caption});
    const visibility=button('临时显示',()=>{payload.type=payload.type==='password'?'text':'password';visibility.textContent=payload.type==='password'?'临时显示':'遮住';visibility.setAttribute('aria-pressed',String(payload.type==='text'));});
    visibility.setAttribute('aria-pressed','false');
    const copy=button('复制到剪贴板',async live=>{
      if(!once||!win?.navigator?.clipboard?.writeText)return status('剪贴板不可用，请在此处临时显示后安全保存。');
      await win.navigator.clipboard.writeText(once.secret);
      if(live())status('已复制。请仅向已核验的收件人使用安全渠道，或存入你自己的凭据保险箱。');
    });
    const title=element(doc,'h3',caption,{tabIndex:-1}),controls=element(doc,'div',null,{className:'tenant-actions tenant-secret-actions'});
    secrets.append(title,element(doc,'p',`仅此一次。有效期至 ${timeLabel(expiresAt)}。明文不会保存到浏览器。`),payload,controls);
    controls.append(visibility,copy);
    title.focus({preventScroll:true});
    if(kind==='invite'){
      controls.append(button('收好并关闭',()=>{clearSecret();heading.focus({preventScroll:true});},'primary'));return;
    }
    controls.append(button(kind==='rotate'?'确认启用新令牌并登录':'使用这个令牌登录',async live=>{
      const token=once?.secret;if(!token||!managed.test(token))return;
      if(kind==='rotate'){
        try{await write('tenants.confirm_access',{},token);}
        catch(e){
          // If confirmation response was lost, the newly confirmed bearer can
          // read personal metadata. A pending token cannot access this action.
          try{await api.query('tenants.me',{},token);}catch{throw e;}
        }
      }
      if(!live())return;
      const result=await onCredential(token);
      if(live()&&result!==false)clearSecret();
    },'primary'));
  }
  function enrollment(){
    const form=element(doc,'form',null),code=element(doc,'input',null,{type:'password',required:true,minLength:47,maxLength:47,
      autocomplete:'off',spellcheck:false,'aria-label':'一次性邀请码'});
    form.append(field(doc,'一次性邀请码',code),element(doc,'button','接受邀请',{type:'submit',className:'button primary'}),formFeedback());
    form.addEventListener('submit',run(async live=>{
      if(!requireSafeReceipt())return;
      const supplied=code.value.trim();
      const result=await acceptTenantInvite(supplied,fetcher);
      if(!live())return;
      code.value='';
      status('受控邀请已接受。如需以后重新进入，请先安全保存这个访问令牌。');
      sensitiveReceipt({secret:result.credential.token,title:'访问令牌',kind:'enroll',expiresAt:result.credential.expiresAt});
    }));
    contents.replaceChildren(element(doc,'p','只接受运营方核验的开户码或负责人通过安全渠道交给你的加入码。不会自动发送邮件。'),form);
  }
  async function getLists(live){
    const account=await api.query('tenants.me',{},getToken());
    if(!live())return;
    const roster=account.actor?.role==='owner'?await api.query('tenants.list',{},getToken()):null;
    if(live()){current=account;listed=roster;management();}
  }
  function formFeedback(){const area=element(doc,'p',null,{className:'tenant-form-feedback',role:'status'});area.dataset.tenantFormFeedback='';return area;}
  function smartForm(form,label,callback){form.append(element(doc,'button',label,{type:'submit',className:'button primary'}),formFeedback());
    form.addEventListener('submit',run(callback));form.addEventListener('input',()=>{const f=form.querySelector('[data-tenant-form-feedback]');if(f)f.textContent='';});}
  function confirm(label,detail,{destructive=false}={}){
    const opener=doc.activeElement,modal=element(doc,'dialog',null,{className:'tenant-dialog'});
    if(typeof modal.showModal!=='function')return Promise.resolve(false);
    promptDialog=modal;
    const modalId='tenant-confirm-'+mode;
    const title=element(doc,'h3',label,{id:modalId});
    modal.setAttribute('aria-labelledby',modalId);modal.setAttribute('aria-describedby',modalId+'-detail');
    const text=element(doc,'p',detail,{id:modalId+'-detail'});
    const actions=element(doc,'div',null,{className:'tenant-actions tenant-dialog-actions'});
    const cancel=element(doc,'button','取消',{className:'button',type:'button'}),approve=element(doc,'button',label,
      {className:'button primary'+(destructive?' tenant-destructive':''),type:'button'});
    cancel.dataset.tenantCancel='';approve.dataset.tenantConfirm='';
    cancel.addEventListener('click',()=>modal.close('cancel'));approve.addEventListener('click',()=>modal.close('confirm'));
    modal.addEventListener('keydown',event=>{
      if(event.key!=='Tab')return;
      if(event.shiftKey&&doc.activeElement===cancel){event.preventDefault();approve.focus();}
      else if(!event.shiftKey&&doc.activeElement===approve){event.preventDefault();cancel.focus();}
    });
    actions.append(cancel,approve);modal.append(title,text,actions);root.append(modal);
    return new Promise(resolve=>{
      modal.addEventListener('close',()=>{
        if(promptDialog===modal)promptDialog=null;
        const approved=modal.returnValue==='confirm';modal.remove();
        if(opener?.isConnected)opener.focus({preventScroll:true});
        resolve(approved);
      },{once:true});
      modal.showModal();cancel.focus();
    });
  }
  function section(label,desc=null){
    const area=element(doc,'section',null,{className:'tenant-section'});
    area.append(element(doc,'h3',label,{tabIndex:-1}));
    if(desc)area.append(element(doc,'p',desc,{className:'tenant-help'}));
    return area;
  }
  function identityItem(subject,detail){
    const label=element(doc,'div',null,{className:'tenant-record-label'});
    label.append(element(doc,'strong',subject),element(doc,'span',detail));return label;
  }
  function visibleRecord(state,text){
    const entry=element(doc,'span',text,{className:'tenant-record-state'});entry.dataset.state=state;return entry;
  }
  function management(){
    if(!current?.actor)return;
    const {actor,tenant,credentialExpiresAt}=current;
    const overview=element(doc,'section',null,{className:'tenant-identity'});
    const facts=element(doc,'dl',null,{className:'tenant-facts'});
    for(const [label,val] of [['工作室',tenant.name],['账号',actor.userId],['角色',roles[actor.role]??actor.role],['凭据有效期',timeLabel(credentialExpiresAt)||'未确认']]){
      const cell=element(doc,'div',null);cell.append(element(doc,'dt',label),element(doc,'dd',val));facts.append(cell);
    }
    const menu=element(doc,'div',null,{className:'tenant-actions'});
    menu.append(button('刷新成员状态',live=>getLists(live)));
    menu.append(button('轮换自己的访问令牌',async live=>{
      if(!requireSafeReceipt()||!await confirm('申请新令牌','确认启用新令牌之前，原令牌保持有效。请先做好安全保存准备。')||!live())return;
      const out=await write('tenants.rotate_access',{});
      if(!live()||!managed.test(out?.credential?.token??''))return;
      sensitiveReceipt({secret:out.credential.token,title:'待启用的新令牌',kind:'rotate',expiresAt:out.credential.expiresAt});
      status('已签发待启用令牌。确认启用前旧令牌仍有效。','success');
    }));
    overview.append(facts,menu);
    contents.replaceChildren(overview);
    let auditButton,auditSection;
    if(['owner','auditor'].includes(actor.role)){
      auditSection=section('最近安全事件');
      auditSection.hidden=true;
      auditButton=button('查看最近安全事件',async live=>{
        const {events}=await api.query('tenants.audit',{},getToken());
        if(!live())return;
        const list=element(doc,'ul',null,{className:'tenant-records'});
        for(const item of events??[]){
          if(!Object.hasOwn(eventNames,item.kind))continue;
          const row=element(doc,'li',null);row.append(identityItem(eventNames[item.kind],`${item.actor} · ${item.target} · ${timeLabel(item.at)}`));list.append(row);
        }
        auditSection.replaceChildren(element(doc,'h3','最近安全事件',{tabIndex:-1}),list.children.length?list:
          element(doc,'p','暂无安全事件。',{className:'tenant-empty'}));
        auditSection.hidden=false;
        auditButton.setAttribute('aria-expanded','true');
        auditSection.firstElementChild.focus({preventScroll:true});
      });
      auditSection.id='tenant-audit-log';
      auditButton.setAttribute('aria-controls',auditSection.id);auditButton.setAttribute('aria-expanded','false');
      menu.append(auditButton);
    }
    if(actor.role!=='owner'||!listed){
      contents.append(section('成员管理','当前角色只能查看本人访问资料，不能签发邀请或更改成员。'));
      if(auditSection)contents.append(auditSection);
      return;
    }
    const form=element(doc,'form',null,{className:'tenant-form'});
    const who=element(doc,'input',null,{type:'text',required:true,maxLength:100,autocomplete:'off',spellcheck:false});
    const role=select(doc,['operator','reviewer','worker','buyer','auditor',...(current.canDelegateOwner?['owner']:[])]);
    role.setAttribute('aria-label','邀请角色');
    const ttl=element(doc,'input',null,{type:'number',min:'1',max:'168',value:'24',required:true});
    form.append(field(doc,'已核验的成员标识',who),field(doc,'角色',role),field(doc,'邀请码有效小时数',ttl));
    smartForm(form,'生成单次邀请码',async live=>{
      if(!requireSafeReceipt())return;
      const values={userId:who.value.trim(),role:role.value,expiresInHours:Number(ttl.value)};
      if(!await confirm('签发一次性邀请',`仅将邀请码交给已核验成员「${values.userId}」。邀请码只显示一次，此页不会发送邮件。`)||!live())return;
      const out=await write('tenants.invite',values);
      if(!live()||!invite.test(out?.inviteCode??''))return;
      sensitiveReceipt({secret:out.inviteCode,title:'单次邀请码',kind:'invite',expiresAt:out.invitation.expiresAt});
      status('邀请码已签发。请保存并通过安全渠道交给已核验成员。','success');
      await getLists(live);
    });
    const invitationSection=section('邀请成员','仅邀请已核验成员。签发表示邀请码已经产生，不代表对方已取得访问权。');
    invitationSection.append(form);
    const members=element(doc,'ul',null,{className:'tenant-records'}),invitations=element(doc,'ul',null,{className:'tenant-records'});
    for(const m of listed.members??[]){
      const row=element(doc,'li',null),active=m.state==='ACTIVE';
      row.append(identityItem(m.userId,roles[m.role]??m.role),visibleRecord(active?'active':'inactive',active?'访问有效':'访问已撤销'));
      const anotherOwner=(listed.members??[]).some(other=>other.userId!==m.userId&&other.role==='owner'&&other.state==='ACTIVE');
      if(active&&(m.role!=='owner'||anotherOwner)){
        const roleOptions=['operator','reviewer','worker','buyer','auditor'];
        const nextRole=select(doc,roleOptions);nextRole.setAttribute('aria-label',`${m.userId} 的新角色`);
        if(roleOptions.includes(m.role))nextRole.value=m.role;
        const controls=element(doc,'div',null,{className:'tenant-actions tenant-record-actions'});
        controls.append(nextRole,button('改角色',async live=>{
          const next=nextRole.value;
          if(!await confirm('更改成员角色',`将「${m.userId}」的角色从${roles[m.role]??m.role}改为${roles[next]}。现有工作区访问权限将随之变化。`)||!live())return;
          await write('tenants.update_member',{userId:m.userId,revision:m.revision,operation:'SET_ROLE',role:next});
          if(live()){status('成员角色已更新。','success');await getLists(live);}
        }),button('移除',async live=>{
          if(!await confirm('撤销成员访问',`移除「${m.userId}」后将立即撤销此成员的工作区访问。`,{destructive:true})||!live())return;
          await write('tenants.update_member',{userId:m.userId,revision:m.revision,operation:'REMOVE'});
          if(live()){status('成员访问已撤销。','success');await getLists(live);}
        },'tenant-risk'));
        row.append(controls);
      }
      members.append(row);
    }
    const invitationStates={PENDING:'等待接受',ACCEPTED:'已接受',CANCELLED:'已撤销',EXPIRED:'已过期'};
    for(const i of listed.invitations??[]){
      const row=element(doc,'li',null);
      row.append(identityItem(i.userId,`${roles[i.role]??i.role} · 有效期至 ${timeLabel(i.expiresAt)||'未确认'}`),
        visibleRecord(i.state==='PENDING'?'pending':i.state==='ACCEPTED'?'active':'inactive',invitationStates[i.state]??'状态未核对'));
      if(i.state==='PENDING')row.append(button('撤销邀请',async live=>{
        if(!await confirm('撤销邀请',`撤销给「${i.userId}」的邀请码。已发送的原邀请码将不能再使用。`,{destructive:true})||!live())return;
        await write('tenants.cancel_invite',{inviteId:i.id});
        if(live()){status('邀请已撤销。','success');await getLists(live);}
      },'tenant-risk'));
      invitations.append(row);
    }
    const membersSection=section('当前成员'), invitationsSection=section('邀请记录');
    membersSection.append(members.children.length?members:element(doc,'p','没有可显示的成员。',{className:'tenant-empty'}));
    invitationsSection.append(invitations.children.length?invitations:element(doc,'p','没有已签发的邀请。',{className:'tenant-empty'}));
    contents.append(invitationSection,membersSection,invitationsSection);
    if(auditSection)contents.append(auditSection);
  }
  const refresh=run(async live=>{
    if(canEnroll){if(!contents.children.length)enrollment();return;}
    await getLists(live);
  });
  return {refresh(){
    const show=permitted();root.hidden=!show;
    if(!show){reset();return;}
    return refresh();
  },reset};
}
