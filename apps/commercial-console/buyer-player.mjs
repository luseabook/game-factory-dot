import {makeKey} from './client.mjs';
import {verifyPngFrame} from './stream-player.mjs';
const labels={DIRECT:'直行',DETOUR:'绕行',BANK:'借墙',LEFT:'左',RIGHT:'右',UP:'上',DOWN:'下',STAY:'保持',
  BEGIN:'开始回忆',AMBER:'琥珀',JADE:'翡翠',AZURE:'天蓝',VIOLET:'紫色',RESET:'重来'};
const names={QUEUED:'等待隔离节点',PAUSED:'暂停',DRAINING:'等待隔离节点清理证明',READY:'等待输入',
  WAITING_FRAME:'等待下一帧',PLAYING:'可以操作',ANIMATING:'正在执行动作',RESULT:'已结算本局',RUNNING:'连接中',COMPLETED:'净试玩时间到',CANCELLED:'已结束',FAILED:'试玩失败',EXPIRED:'试玩到期',REVOKED:'访问已撤销'};
const ended=new Set(['COMPLETED','CANCELLED','FAILED','EXPIRED','REVOKED']);
export function createBuyerPlayer({api,els,getToken,onUnauthorized=()=>{}}){
  let active=null;
  function stopTimer(s){if(s){clearTimeout(s.timer);s.timer=null;}}
  function resetFrame(){
    els.image.hidden=true;els.image.removeAttribute('src');els.empty.hidden=false;
    els.controls.replaceChildren();
  }
  function say(s,text){
    if(active!==s)return;
    if(els.state.textContent!==text)els.state.textContent=text;
    const clock='剩余净时间 '+(s.session.netRemainingMs/1000).toFixed(1)+' 秒 · '+(s.session.quota==='REFUNDED'?'额度已退回':s.session.quota==='USED'?'额度已使用':'额度暂预留');
    if(els.clock.textContent!==clock)els.clock.textContent=clock;
    els.pause.disabled=s.paused||!['READY','ANIMATING','RESULT','RUNNING','WAITING_FRAME','PLAYING'].includes(s.session.phase);
    els.resume.disabled=s.working||!['QUEUED','PAUSED'].includes(s.session.phase);
    els.end.disabled=ended.has(s.session.phase)||s.closing;
  }
  function bind(s,out){
    const n=out?.session,old=s.session;
    if(!n||n.id!==old.id||n.listingId!==old.listingId||!Object.hasOwn(names,n.phase)||
       !Number.isSafeInteger(n.latestInputSeq)||n.latestInputSeq<old.latestInputSeq||
       !Number.isInteger(n.netRemainingMs)||n.netRemainingMs<0||n.netRemainingMs>45000)return false;
    s.session=n;
    return true;
  }
  function schedule(s,delay=135){
    stopTimer(s);
    if(active===s&&!s.hidden&&!ended.has(s.session.phase)&&(!s.paused||s.session.phase==='DRAINING'||s.awaitingStatus))s.timer=setTimeout(()=>void poll(s),delay);
  }
  async function poll(s){
    if(active!==s||s.working||s.writing||s.hidden)return;
    const phase=s.session.phase;
    if(ended.has(phase))return;
    const read=s.paused||['QUEUED','DRAINING','PAUSED'].includes(phase)?'status':'frame';
    s.working=true;
    try{
      const out=await api.query('buyerpreview.'+read,{sessionId:s.session.id},s.token);
      if(active!==s||s.hidden||!bind(s,out))return;
      s.awaitingStatus=false;
      let src=null;
      if(!s.paused&&(s.session.phase==='READY'||s.session.phase==='ANIMATING'||s.session.phase==='RESULT'||s.session.phase==='RUNNING'||s.session.phase==='PLAYING'||s.session.phase==='WAITING_FRAME'))
        try{src=await verifyPngFrame(out.frame);}catch{}
      if(active!==s)return;
      if(!src||s.paused){s.actions='';resetFrame();}
      else {
        if(els.image.getAttribute('src')!==src)els.image.src=src;
        els.image.hidden=false;els.empty.hidden=true;
        const raw=out.inputActions??s.session.inputActions??(s.session.phase==='READY'?['DIRECT','BANK']:s.session.phase==='RESULT'?['RESET']:[]);
        const allowed=Array.isArray(raw)?[...new Set(raw.filter(k=>Object.hasOwn(labels,k)))].slice(0,9):[];
        const sig=allowed.join(',');
        if(sig!==s.actions){
          s.actions=sig;
          els.controls.replaceChildren(...allowed.map(a=>{
            const button=document.createElement('button');button.type='button';button.className='button';button.textContent=labels[a];
            button.addEventListener('click',()=>{if(!s.paused&&s.actions.split(',').includes(a))void command(s,'input',{seq:s.session.latestInputSeq+1,action:a});});
            return button;
          }));
        }
      }
      say(s,names[s.session.phase]+(src?' · 画面已核验':''));
    }catch(e){if(active===s){s.actions='';resetFrame();say(s,'未收到可核验画面，计时以服务器为准。');}if(e.status===401)onUnauthorized();}
    finally{s.working=false;schedule(s,read==='status'?700:135);}
  }
  async function command(s,action,extra={}){
    if(active!==s||s.writing||s.hidden||s.working&&action!=='pause'&&action!=='close')return;
    s.writing=true;
    stopTimer(s);
    if(action==='pause'||action==='close'){s.paused=true;s.actions='';resetFrame();}
    if(action==='close')s.closing=true;
    if(action==='attach')s.paused=false;
    try{
      const out=await api.query('buyerpreview.'+action,{sessionId:s.session.id,...extra},s.token,makeKey());
      if(active===s&&!s.hidden&&bind(s,out))say(s,names[s.session.phase]);
    }catch(e){if(active===s)say(s,'操作未确认，界面以服务端状态为准。');if(e.status===401)onUnauthorized();}
    finally{s.writing=false;if(action==='close')s.closing=false;if(s.paused)s.awaitingStatus=true;schedule(s);}
  }
  els.resume.addEventListener('click',()=>{if(active)void command(active,'attach');});
  els.pause.addEventListener('click',()=>{if(active)void command(active,'pause');});
  els.end.addEventListener('click',()=>{if(active)void command(active,'close');});
  return {
    open(out){
      const session=out?.session,token=getToken();
      if(!session?.id||!token||!Object.hasOwn(names,session.phase)||!Number.isInteger(session.netRemainingMs))return false;
      stopTimer(active);resetFrame();els.root.hidden=false;
      const s={session,token,paused:false,actions:'',closing:false,working:false,hidden:false,writing:false,awaitingStatus:false,timer:null};active=s;
      say(s,names[session.phase]);
      if(session.phase==='QUEUED')void command(s,'attach');else schedule(s);
      return true;
    },
    show(){
      if(!active||active.token!==getToken())return;
      active.hidden=false;active.awaitingStatus=true;
      els.root.hidden=false;say(active,names[active.session.phase]);schedule(active,0);
    },
    hide({end=false}={}){
      const s=active;els.root.hidden=true;if(!s)return;
      stopTimer(s);resetFrame();s.paused=true;s.hidden=true;s.actions='';
      if(end)active=null;
      if(!ended.has(s.session.phase))void api.query(end?'buyerpreview.close':'buyerpreview.pause',{sessionId:s.session.id},s.token,makeKey(),{keepalive:true})
        .then(out=>{if(s===active&&bind(s,out)&&!s.hidden){s.awaitingStatus=true;schedule(s,0);}}).catch(()=>{});
    }
  };
}
