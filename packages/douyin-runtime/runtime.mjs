import { BOARD, DEFAULT_SEED, RULESET_ID, getLayout, simulate, validateSeed } from '../graybox/engine.mjs';

const palette = Object.freeze({
  ink:'#0a1112', ground:'#111c1e', line:'#344a48', paper:'#e6efee', muted:'#a0b5b2',
  good:'#a3e6ad', cyan:'#93d9dc', warn:'#ffcc96',
});
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;
const contains = (r,x,y) => x >= r.x && x < r.x+r.w && y >= r.y && y < r.y+r.h;
const rect = (x,y,w,h) => ({x,y,w,h});
const descriptions = {
  A:'中央畅通 · 电量较短',
  B:'中央有隔断 · 电量较长',
};
const outcomeCopy = { docked:'对接成功', depleted:'电量耗尽', blocked:'撞上隔断' };

function readViewport(platform, canvas) {
  let info = {};
  try { info = platform.getSystemInfoSync() || {}; } catch { /* Do not depend on startup metadata. */ }
  const w = clamp(finite(info.screenWidth,finite(info.windowWidth,finite(canvas.width,375))),160,3000);
  const h = clamp(finite(info.screenHeight,finite(info.windowHeight,finite(canvas.height,667))),220,3000);
  let useSafe = info.safeArea;
  if (!useSafe || ![useSafe.left,useSafe.top,useSafe.right,useSafe.bottom].every(Number.isFinite)
      || useSafe.right-useSafe.left < 145 || useSafe.bottom-useSafe.top < 215) {
    useSafe={left:0,right:w,top:0,bottom:h};
  }
  const safe = {
    left:clamp(useSafe.left,0,w-120), right:clamp(useSafe.right,120,w),
    top:clamp(useSafe.top,0,h-195), bottom:clamp(useSafe.bottom,195,h),
  };
  if (safe.right-safe.left < 120) { safe.left=0; safe.right=w; }
  if (safe.bottom-safe.top < 195) { safe.top=0; safe.bottom=h; }
  return {w,h,safe,dpr:clamp(finite(info.pixelRatio,1),1,3)};
}

function viewportLayout({safe}) {
  const areaW=safe.right-safe.left, areaH=safe.bottom-safe.top;
  const scale=clamp(Math.min(areaW/360,areaH/580),0.32,1.45), u=px => px*scale;
  const width=u(330), x=safe.left+(areaW-width)/2, y=safe.top+Math.max(u(10),(areaH-u(570))/2);
  const board=rect(x,y+u(171),width,u(185.625));
  const gap=u(8), half=(width-gap)/2, a=u(44);
  const tabA=rect(x,y+u(115),half,a), tabB=rect(x+half+gap,y+u(115),half,a);
  const left=rect(x,y+u(427),half,u(49)), right=rect(x+half+gap,y+u(427),half,u(49));
  const wide=rect(x,y+u(427),width,u(49));
  return {x,y,width,scale,u,board,tabA,tabB,left,right,wide};
}

function trackAt(trace, fraction) {
  let total=0;
  const spans=[];
  for (let i=1;i<trace.length;i++) {
    const a=trace[i-1], b=trace[i], d=Math.hypot(b.x-a.x,b.y-a.y);
    spans.push({a,b,d}); total+=d;
  }
  if (fraction >= 1) return {trace, pos:trace[trace.length-1]};
  let left=total*fraction;
  const points=[trace[0]];
  for (const {a,b,d} of spans) {
    if (d === 0 || left >= d) { points.push(b); left-=d; continue; }
    const t=left/d, p={x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t};
    points.push(p); return {trace:points,pos:p};
  }
  return {trace:points,pos:points[points.length-1]};
}

export function createDouyinGame(platform, {
  raf, cancelRaf=()=>{}, now=()=>Date.now(), seed=DEFAULT_SEED, services=null,
} = {}) {
  validateSeed(seed);
  if (!platform || !['createCanvas','onTouchStart','onTouchEnd','onHide','onShow'].every(k=>typeof platform[k]==='function')
      || typeof raf !== 'function') {
    throw new Error('Switchlane needs the native Douyin Canvas, touch, lifecycle, and frame APIs.');
  }
  // The platform displays the first created canvas; this runtime only creates one.
  const canvas=platform.createCanvas();
  let vp, dims, ctx, frame=null, generation=0, disposed=false, visible=true;
  let phase='ready', scenario='A', chosen=null, latest=null, boardLayout=getLayout('A',seed);
  let touch=null, elapsed=0, lastFrame=null;
  const wins=new Set();
  let pendingReward=false,hint='',hintStatus='',sequence=0;
  const safe=fn=>{try{return fn();}catch{return undefined;}};
  const capabilities=()=>safe(()=>services?.capabilities())??{};
  const eventId=()=>['switchlane',Date.now(),Math.random().toString(36).slice(2),++sequence].join('-');
  const saveData=data=>({
    wins:['A','B'].filter(x=>Array.isArray(data?.wins)&&data.wins.includes(x)),
    hintCredits:Number.isSafeInteger(data?.hintCredits)?Math.max(0,Math.min(99,data.hintCredits)):0
  });
  const stored=()=>services.save.read();
  if(capabilities().storage)for(const x of saveData(safe(stored)?.data).wins)wins.add(x);
  function finishNative(){
    if(capabilities().storage)safe(()=>{
      const old=stored(),next=saveData(old.data);
      services.save.write({expectedRevision:old.revision,version:old.version,data:{...next,wins:['A','B'].filter(x=>wins.has(x)||next.wins.includes(x))}});
    });
    if(capabilities().telemetry)safe(()=>{
      services.telemetry.enqueue({name:'game_result',eventId:eventId(),fields:{scenario,won:latest.won,score:latest.score}});
      Promise.resolve(services.telemetry.flush()).catch(()=>{});
    });
  }
  function giveHint(){
    const old=stored(),data=saveData(old.data);
    if(data.hintCredits<1)return false;
    const informative=['direct','bank'].find(action=>simulate({scenario,seed,action}).won);
    if(!informative)return false;
    services.save.write({expectedRevision:old.revision,version:old.version,data:{...data,hintCredits:data.hintCredits-1}});
    hint=informative==='direct'?'提示：这条线可直行':'提示：利用上方反射轨';
    return true;
  }
  async function rewardHint(){
    if(pendingReward||!capabilities().rewardedAds||phase!=='result')return;
    const current=latest;
    if(safe(giveHint)){draw();return;}
    pendingReward=true;hintStatus='等待广告…';draw();
    try{
      const recover=services.ads.inspect().find(r=>r.status==='EARNED'&&r.placement==='hint');
      const receipt=recover??await services.ads.watch({placement:'hint',attemptId:eventId(),userInitiated:true});
      if(receipt.status==='EARNED'&&!disposed){
        const old=stored();
        services.ads.claim({receiptId:receipt.receiptId,expectedRevision:old.revision,apply:(raw)=>{
          const data=saveData(raw);return {...data,hintCredits:Math.min(99,data.hintCredits+1)};
        }});
        if(latest===current&&phase==='result'&&giveHint())hintStatus='';
      }else if(latest===current)hintStatus='未获得提示奖励';
    }catch{if(latest===current)hintStatus='暂不可用';}
    finally{pendingReward=false;draw();}
  }
  const bindings=[];

  function listen(event, callback) {
    const on=platform['on'+event], off=platform['off'+event];
    if (typeof on !== 'function') return;
    on.call(platform,callback);
    if (typeof off === 'function') bindings.push(()=>off.call(platform,callback));
  }
  function resize() {
    vp=readViewport(platform,canvas);
    const width=Math.round(vp.w*vp.dpr), height=Math.round(vp.h*vp.dpr);
    if (canvas.width !== width || canvas.height !== height || !ctx) {
      canvas.width=width; canvas.height=height;
      ctx=canvas.getContext('2d');
      if (!ctx) throw new Error('Could not open onscreen 2D Canvas.');
      if (typeof ctx.setTransform === 'function') ctx.setTransform(vp.dpr,0,0,vp.dpr,0,0);
      else ctx.scale(vp.dpr,vp.dpr);
    }
    dims=viewportLayout(vp);
  }
  const box=(r,fill,frameColor) => {
    ctx.fillStyle=fill; ctx.fillRect(r.x,r.y,r.w,r.h);
    if (frameColor) { ctx.strokeStyle=frameColor; ctx.lineWidth=1; ctx.strokeRect(r.x+.5,r.y+.5,r.w-1,r.h-1); }
  };
  const text=(value,x,y,size,color=palette.paper,align='left') => {
    ctx.fillStyle=color; ctx.textAlign=align; ctx.textBaseline='alphabetic';
    ctx.font=`600 ${Math.max(8,dims.u(size))}px sans-serif`;
    ctx.fillText(value,x,y);
  };
  function poly(points,color,width) {
    if (!points.length) return;
    ctx.beginPath(); ctx.strokeStyle=color; ctx.lineWidth=dims.u(width);
    ctx.moveTo(points[0].x,points[0].y);
    for (let i=1;i<points.length;i++) ctx.lineTo(points[i].x,points[i].y);
    ctx.stroke();
  }
  function dot(p,size,color,stroke) {
    ctx.beginPath(); ctx.arc(p.x,p.y,dims.u(size),0,2*Math.PI);
    ctx.fillStyle=color; ctx.fill();
    if (stroke) { ctx.strokeStyle=stroke; ctx.lineWidth=dims.u(1); ctx.stroke(); }
  }
  function button(r,title,{active=false,primary=false,disabled=false}={}) {
    box(r,primary?palette.good:active?'#203738':palette.ground,active?palette.cyan:palette.line);
    text(title,r.x+r.w/2,r.y+r.h/2+dims.u(5),15,primary?palette.ink:disabled?palette.muted:palette.paper,'center');
  }
  function project(point) {
    const {board}=dims;
    return {x:board.x+point.x/BOARD.width*board.w,y:board.y+point.y/BOARD.height*board.h};
  }
  const motionTime = () => latest ? 450+3.2*latest.distance : 1;
  function drawBoard(progress) {
    const {board,u}=dims, lay=boardLayout;
    box(board,palette.ground,palette.line);
    for (let gx=16;gx<BOARD.width;gx+=16) poly([project({x:gx,y:0}),project({x:gx,y:180})],'#253635',.35);
    for (let gy=16;gy<BOARD.height;gy+=16) poly([project({x:0,y:gy}),project({x:320,y:gy})],'#253635',.35);
    poly([project({x:12,y:lay.railY}),project({x:308,y:lay.railY})],palette.cyan,2);
    text('反射轨',board.x+board.w-u(14),board.y+u(16),8,palette.muted,'right');
    if (lay.wall) {
      const r=lay.wall,p=project(r),q=project({x:r.x+r.width,y:r.y+r.height});
      box(rect(p.x,p.y,q.x-p.x,q.y-p.y),'#4c3d35',palette.warn);
      text('隔断',(p.x+q.x)/2,q.y+u(11),8,palette.warn,'center');
    }
    const start=project(lay.start), goal=project(lay.target);
    dot(start,10,'#172821',palette.good);
    dot(goal,12,'#172821',palette.good);
    dot(goal,3,palette.good);
    text('发射点',start.x,start.y+u(23),9,palette.muted,'center');
    text('接收站',goal.x,goal.y+u(25),9,palette.muted,'center');
    const trail=latest?trackAt(latest.trace,progress):{trace:[lay.start],pos:lay.start};
    const color=phase==='result'&&!latest.won?palette.warn:palette.good;
    if (trail.trace.length>1) poly(trail.trace.map(project),color,2);
    dot(project(trail.pos),BOARD.puckRadius,color,'#e8f7e8');
  }
  function draw() {
    if (!visible || disposed) return;
    const {x,y,width,u}=dims;
    const progress=phase==='result'?1:phase==='travel'?clamp(elapsed/motionTime(),0,1):0;
    box(rect(0,0,vp.w,vp.h),palette.ink);
    text('SWITCHLANE / 线路试验',x,y+u(14),11,palette.cyan);
    text('折光航道',x,y+u(64),40);
    text('把能量球送进接收站',x,y+u(92),14,palette.muted);
    button(dims.tabA,'A  短程供能',{active:scenario==='A',disabled:phase==='travel'});
    button(dims.tabB,'B  隔断航线',{active:scenario==='B',disabled:phase==='travel'});
    drawBoard(progress);
    const charge=Math.max(0,boardLayout.charge-(latest?latest.distance*progress:0));
    text(`电量 ${Math.floor(charge+0.001)} / ${boardLayout.charge}`,x,y+u(379),13,palette.muted);
    box(rect(x,y+u(386),width,u(6)),palette.line);
    box(rect(x,y+u(386),width*charge/boardLayout.charge,u(6)),palette.good);
    text(hint||(phase==='select'?'选择直行，或利用上方反射轨':descriptions[scenario]),x,y+u(414),14);
    if (phase==='select' || phase==='travel') {
      button(dims.left,'直行',{active:phase==='travel'&&chosen==='direct',disabled:phase==='travel'});
      button(dims.right,'借墙',{active:phase==='travel'&&chosen==='bank',disabled:phase==='travel'});
    } else if(phase==='result'&&capabilities().rewardedAds){
      button(dims.left,'再试一条',{primary:true});
      button(dims.right,hintStatus|| (saveData(safe(stored)?.data).hintCredits?'使用提示':'看广告获提示'),{disabled:pendingReward});
    } else button(dims.wide,phase==='result'?'再试一条':'开始试玩',{primary:true});
    if (phase==='result') {
      text(outcomeCopy[latest.reason],x,y+u(504),19,latest.won?palette.good:palette.warn);
      text(`得分 ${latest.score} · 已过 ${wins.size}/2`,x,y+u(526),13,palette.muted);
    } else if (phase==='travel') text('滑行中…',x,y+u(505),13,palette.muted);
    text(`灰盒 · ${RULESET_ID}`,x,y+u(553),10,palette.muted);
    text(`种子 ${seed}`,x+width,y+u(553),10,palette.muted,'right');
  }
  function frameStep(timestamp) {
    frame=null;
    if (disposed || !visible || phase!=='travel') return;
    const time=finite(timestamp,now());
    if (lastFrame!==null) elapsed+=clamp(time-lastFrame,0,80);
    lastFrame=time;
    if (elapsed>=motionTime()) {
      if (latest.won) wins.add(scenario);
      phase='result'; lastFrame=null; finishNative(); draw(); return;
    }
    draw(); scheduleFrame();
  }
  function scheduleFrame() {
    const expected=++generation;
    frame=raf(timestamp=>{ if (generation===expected) frameStep(timestamp); });
  }
  function decide(action) {
    if (phase!=='select') return;
    chosen=action; latest=simulate({scenario,seed,action}); phase='travel';
    elapsed=0; lastFrame=null; draw(); scheduleFrame();
  }
  function begin(which=scenario) {
    hint='';hintStatus='';
    scenario=which; chosen=null; latest=null; elapsed=0; phase='ready';
    boardLayout=getLayout(scenario,seed); draw();
  }
  function hit(x,y) {
    if (phase==='travel') return null;
    if (contains(dims.tabA,x,y)) return 'A';
    if (contains(dims.tabB,x,y)) return 'B';
    if (phase==='select') {
      if (contains(dims.left,x,y)) return 'direct';
      if (contains(dims.right,x,y)) return 'bank';
    } else if(phase==='result'&&capabilities().rewardedAds){
      if(contains(dims.left,x,y))return 'reset';
      if(!pendingReward&&contains(dims.right,x,y))return 'reward';
    } else if (contains(dims.wide,x,y)) return phase==='ready'?'start':'reset';
    return null;
  }
  const readTouch=(entry) => {
    if (!entry || !Number.isFinite(entry.screenX) || !Number.isFinite(entry.screenY)) return null;
    return {id:entry.identifier, x:entry.screenX, y:entry.screenY};
  };
  function stopFrame() {
    generation++;
    if (frame!==null) cancelRaf(frame);
    frame=null; lastFrame=null;
  }
  resize();
  draw();
  listen('TouchStart', event=>{
    if (!visible || disposed) return;
    const changed=event&&event.changedTouches, touches=event&&event.touches;
    if (!changed || changed.length!==1 || (touches&&touches.length || 0)>1 || touch) { touch=null; return; }
    const p=readTouch(changed[0]);
    if (p && Number.isFinite(p.id)) touch={...p,target:hit(p.x,p.y)};
  });
  listen('TouchMove', event=>{
    if (!touch || disposed) return;
    const p=readTouch(Array.from(event&&event.changedTouches || []).find(x=>x.identifier===touch.id));
    if (p && Math.hypot(p.x-touch.x,p.y-touch.y)>12) touch=null;
  });
  listen('TouchEnd', event=>{
    if (!touch || !visible || disposed) return;
    const p=readTouch(Array.from(event&&event.changedTouches || []).find(x=>x.identifier===touch.id));
    if (!p) {
      if (!Array.from(event&&event.touches || []).some(x=>x.identifier===touch.id)) touch=null;
      return;
    }
    const first=touch; touch=null;
    if (Math.hypot(p.x-first.x,p.y-first.y)>12) return;
    const target=hit(p.x,p.y);
    if (!target || target!==first.target) return;
    if (target==='A'||target==='B') begin(target);
    else if (target==='start') { phase='select'; draw(); }
    else if (target==='reset') { const revealed=hint;begin();hint=revealed;phase='select';draw(); }
    else if (target==='reward') { void rewardHint(); }
    else decide(target);
  });
  listen('TouchCancel',()=>{touch=null;});
  listen('Hide',()=>{visible=false;touch=null;stopFrame();});
  listen('Show',()=>{
    if (disposed) return;
    const resume=!visible;
    visible=true; touch=null; resize(); draw();
    if (resume && phase==='travel' && frame===null) scheduleFrame();
  });
  return {
    snapshot:()=>({phase,scenario,seed,action:chosen,outcome:latest,visible}),
    dispose:()=>{disposed=true;touch=null;stopFrame();for (const unbind of bindings) unbind();safe(()=>services?.dispose());},
  };
}
