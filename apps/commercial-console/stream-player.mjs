import { digestBytes, keepCommand, makeKey, safeText } from './client.mjs';

const finalPhases=new Set(['CLOSED','EXPIRED','ACCESS_REVOKED']);
const stages={READY:'可操作',ANIMATING:'正在执行动作',RESULT:'已到达结果',CLOSED:'已结束',EXPIRED:'会话已到期',ACCESS_REVOKED:'访问已撤销'};
const LIMIT=512*1024;
const PNG=[137,80,78,71,13,10,26,10];
const now=()=>Date.now();
const timeOf=value=>typeof value==='number'?value:Date.parse(value);
const outText=(result)=>{
  if(typeof result?.won!=='boolean')return '尚无服务端结算。';
  const score=Number.isFinite(result.score)?' · 净进展 '+result.score:'';
  return (result.won?'完成目标':'未达目标')+score;
};
export async function verifyPngFrame(frame){
  if(frame?.mimeType!=='image/png'||frame.encoding!=='base64'||typeof frame.data!=='string'||
     frame.data.length<32||frame.data.length>Math.ceil(LIMIT/3)*4||! /^[A-Za-z0-9+/]+={0,2}$/.test(frame.data)||frame.data.length%4||
     ! /^[a-f0-9]{64}$/.test(frame.sha256??'')) return null;
  let bytes;
  try{bytes=Uint8Array.from(atob(frame.data),c=>c.charCodeAt(0));}catch{return null;}
  if(bytes.length<24||bytes.length>LIMIT||!PNG.every((n,i)=>bytes[i]===n)||
     ![73,72,68,82].every((n,i)=>bytes[12+i]===n))return null;
  const header=new DataView(bytes.buffer);
  if(!Number.isInteger(frame.width)||frame.width<1||frame.width>1280||
     !Number.isInteger(frame.height)||frame.height<1||frame.height>1280||
     frame.width!==header.getUint32(16)||frame.height!==header.getUint32(20)||
     await digestBytes(bytes)!==frame.sha256)return null;
  return 'data:image/png;base64,'+frame.data;
}

export function createStreamPlayer({api,els,getToken,onUnauthorized=()=>{}}){
  let active=null;
  function set(el,value){if(el.textContent!==value)el.textContent=value;}
  function clearImage(text){
    els.image.hidden=true;els.image.removeAttribute('src');els.empty.hidden=false;set(els.empty,text);
  }
  function setControls(state){
    const allowed=!!(state?.connected&&!state.inputBusy);
    els.direct.disabled=els.bank.disabled=!allowed||state?.session.phase!=='READY';
    els.reset.disabled=!allowed||state?.session.phase!=='RESULT';
    els.close.disabled=!(state&&state.refreshing!==false);
  }
  function paint(state,text){
    set(els.state,text);
    set(els.scenario,'场景 '+safeText(state.session.scenario,10));
    set(els.build,safeText(state.session.buildSha256,64));
    set(els.result,outText(state.result));
    setControls(state);
  }
  function halt(state,text){
    if(active!==state)return;
    clearTimeout(state.timer);state.timer=null;state.refreshing=false;state.connected=false;
    clearImage('当前没有活动画面。');paint(state,text);
  }
  function next(state,delay=125){
    if(active===state&&state.refreshing!==false)state.timer=setTimeout(()=>poll(state),delay);
  }
  function applySession(state,packet){
    const session=packet?.session;
    if(!session||session.id!==state.session.id||session.buildSha256!==state.session.buildSha256||
       !Object.hasOwn(stages,session.phase)||!Number.isSafeInteger(session.latestInputSeq))return false;
    if(session.latestInputSeq<state.session.latestInputSeq)return false;
    state.session=session;
    if(Object.hasOwn(packet,'result')) state.result=packet.result;
    if(state.pending&&session.latestInputSeq>=state.pending.seq)state.pending=null;
    return true;
  }
  async function poll(state){
    if(active!==state||state.refreshing===false)return;
    try {
      const packet=await api.query('stream.frame',{sessionId:state.session.id},state.token);
      if(active!==state||state.refreshing===false)return;
      if(!applySession(state,packet)){next(state);return;}
      if(finalPhases.has(state.session.phase)){halt(state,stages[state.session.phase]);return;}
      let src;
      try{src=packet?.frame?.sha256===state.shownHash&&!els.image.hidden?els.image.getAttribute('src'):await verifyPngFrame(packet.frame);}catch{}
      if(active!==state||state.refreshing===false)return;
      if(src) {
        if(els.image.getAttribute('src')!==src)els.image.src=src;
        els.image.hidden=false;els.empty.hidden=true;
        state.connected=true;state.shownHash=packet.frame.sha256;
        paint(state,'服务端画面已核验 · '+stages[state.session.phase]);
      }else{
        state.connected=false;clearImage('等待可核验的服务端画面。');paint(state,'未收到可核验画面，暂不可操作。');
      }
      next(state);
    }catch(err){
      if(active!==state||state.refreshing===false)return;
      if(err.status===401){halt(state,'访问令牌已失效。');onUnauthorized();return;}
      state.connected=false;clearImage('画面连接中断。');
      paint(state,'未连接 · 正在重新核对私有会话。');
      const expires=timeOf(state.session.expiresAt);
      if(Number.isFinite(expires)&&now()>=expires)halt(state,'已到显示时限，会话终态未确认。');
      else next(state,500);
    }
  }
  async function close({leave=false,keepalive=false}={}){
    const state=active;
    if(leave){
      els.root.hidden=true;clearImage('当前没有活动画面。');
      for(const element of [els.state,els.scenario,els.build,els.result])set(element,'');
    }
    if(!state)return;
    active=null;
    clearTimeout(state.timer);state.refreshing=false;state.connected=false;
    clearImage('当前没有活动画面。');setControls(null);
    if(!leave)set(els.state,'正在关闭会话，等待服务端回执。');
    if(finalPhases.has(state.session.phase)) {if(!leave&&!active)set(els.state,stages[state.session.phase]);return;}
    try{
      const result=await api.query('stream.close',{sessionId:state.session.id},state.token,state.closeKey,{keepalive});
      if(leave||active)return;
      const phase=result?.session?.phase;
      set(els.state,finalPhases.has(phase)?stages[phase]:'关闭回执未确认，请从界面重新读取。');
    }catch{
      if(!leave&&!active)set(els.state,'关闭回执未确认。画面已停，服务端仍按其会话期限处理。');
    }
  }
  function open(packet){
    const session=packet?.session;
    if(!session||typeof session.id!=='string'||typeof session.buildSha256!=='string'||
       !Object.hasOwn(stages,session.phase)||!Number.isSafeInteger(session.latestInputSeq))return false;
    if(active)void close({leave:true});
    const token=getToken();if(!token)return false;
    active={session,result:packet.result,token,closeKey:makeKey(),connected:false,inputBusy:false,refreshing:true,shownHash:null,pending:null};
    els.root.hidden=false;
    clearImage('等待可核验的服务端画面。');
    paint(active,'会话已登记，等待第一帧。');
    if(finalPhases.has(session.phase))halt(active,stages[session.phase]);else void poll(active);
    return true;
  }
  async function input(action){
    const state=active;
    const wanted=action==='RESET'?'RESULT':'READY';
    if(!state?.connected||state.inputBusy||state.session.phase!==wanted)return;
    if(state.pending&&state.pending.action!==action){
      paint(state,'上个动作尚未确认，请等待状态更新或用原动作重试。');
      return;
    }
    const command=state.pending??{action,seq:state.session.latestInputSeq+1,key:makeKey()};
    state.pending=command;state.inputBusy=true;setControls(state);
    try{
      const packet=await api.query('stream.input',{sessionId:state.session.id,seq:command.seq,action},state.token,command.key);
      if(active!==state||state.refreshing===false)return;
      if(applySession(state,packet))paint(state,'动作回执已核对 · '+stages[state.session.phase]);
      if(finalPhases.has(state.session.phase))halt(state,stages[state.session.phase]);
    }catch(err){
      if(active!==state||state.refreshing===false)return;
      if(err.status===401){halt(state,'访问令牌已失效。');onUnauthorized();return;}
      if(!keepCommand(err))state.pending=null;
      paint(state,err.message);
    }finally{
      state.inputBusy=false;if(active===state)setControls(state);
    }
  }
  els.direct.addEventListener('click',()=>input('DIRECT'));
  els.bank.addEventListener('click',()=>input('BANK'));
  els.reset.addEventListener('click',()=>input('RESET'));
  els.close.addEventListener('click',()=>close());
  return {open,close};
}
