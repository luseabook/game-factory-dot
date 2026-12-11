// This script is bundled after the pure engine and a validated data record.
const node = id => document.getElementById(id);
const canvas = node('board'), paint=canvas.getContext('2d');
const start=node('start'), controls=node('options'), result=node('result');
let gameBlueprint=launchBlueprint;
const gameActions=blueprintActions[gameBlueprint.family];
const dodge=gameBlueprint.family==='dodge-collect';
const crateGame=gameBlueprint.family==='crate-push';
const memoryGame=gameBlueprint.family==='sequence-memory';
const colors={ink:'#0e1b20',lane:'#264049',route:'#41606b',text:'#a6bdc3',teal:'#a8e7be',hot:'#ffc28f'};
const memoryColors={amber:'#ffd090',jade:'#a8e7be',azure:'#9bd6fd',violet:'#d2b7ee'};
const keyMap=dodge?{ArrowLeft:'left',ArrowDown:'stay',ArrowRight:'right','1':'left','2':'stay','3':'right'}:
  crateGame?{ArrowLeft:'left',ArrowRight:'right',ArrowUp:'up',ArrowDown:'down'}:
  memoryGame?{'1':'amber','2':'jade','3':'azure','4':'violet'}:
  {ArrowLeft:'direct',ArrowRight:'detour','1':'direct','2':'detour'};
const keyGlyph={ArrowLeft:'←',ArrowRight:'→',ArrowUp:'↑',ArrowDown:'↓'};
const feedback={
  collected:'success',delivered:'success','shielded-delivery':'success','crate-docked':'success','memory-round':'success','memory-hit':'success',
  collision:'failure',blocked:'failure','memory-miss':'failure',
  edge:'warning','low-energy':'warning','crate-blocked':'warning',
};
const labels={left:'左移',stay:'保持',right:'右移',up:'上移',down:'下移',direct:'直达 · 2',detour:'绕行 · 4',
  begin:'隐藏后开始复现',amber:'琥珀',jade:'翡翠',azure:'天蓝',violet:'紫罗兰'};
const eventNames={collision:'撞上扰流，损失一格完整度',collected:'已收集一枚光点',edge:'已到边缘',clear:'平稳通过',
  blocked:'直达受阻，货物未送达',delivered:'投递成功', 'low-energy':'电量不足，等待本回合回充',
  'crate-blocked':'移不动，已计入一次行动','crate-walked':'移动成功','crate-pushed':'已推动箱子','crate-docked':'箱子进入仓位',
  'memory-begin':'灯序已隐藏','memory-hit':'顺序正确','memory-miss':'记忆偏差','memory-round':'一组灯序已通过',
  'shielded-delivery':'护罩穿过隔断，投递成功','shielded-collision':'护罩吸收了扰流','shielded-wall':'护罩撤销了无效一推',
  'shielded-recall':'护罩保护了这次误触'};
const parseSeed=value=>typeof value==='string'&&/^\d{1,10}$/.test(value)&&Number(value)<=0xffffffff?Number(value):null;
const bootSeed=new URLSearchParams(location.search).get('seed');
let currentSeed=parseSeed(bootSeed)??gameBlueprint.seed;
let seedOverride=parseSeed(bootSeed);
let state=initial(gameBlueprint,currentSeed), started=false, campaignState=null;
const saveKey=()=>`game-factory-campaign:${campaignDigest}:${seedOverride??'default'}`;
const campaignButtons={advance:node('campaign-next'),replay:node('campaign-replay'),
  'buy-shield':node('campaign-unlock'),'buy-boost':node('campaign-unlock-boost'),
  'use-shield':node('campaign-use-shield'),'use-boost':node('campaign-use-boost')};
const boostName=dodge?'修复包':crateGame?'悔步器':memoryGame?'提示灯':'蓄能器';
const shieldEffect=dodge?'吸收一次扰流撞击':crateGame?'撤销一次无效推箱行动':memoryGame?'保护一次错误回忆':'让一次被隔断的直达成功';
const boostEffect=dodge?'立刻修复一格完整度':crateGame?'撤回上一次有效移动的位置，不返还行动数':
  memoryGame?'提示下一个颜色':'立即回充最多 4 格电量';
function readSave() {
  try {return parseCampaignSave(JSON.parse(localStorage.getItem(saveKey())),playedCampaign.levels.length);}
  catch {return null;}
}
function writeSave() {
  try {localStorage.setItem(saveKey(),JSON.stringify(campaignState.save));}
  catch {node('campaign-save-note').textContent='此浏览器无法保存，关页前仍可继续挑战。';}
}
function setCampaignView() {
  const level=playedCampaign.levels[campaignState.index];
  gameBlueprint=level.blueprint;state=campaignState.levelState;currentSeed=state.seed;
  started=campaignState.status!=='ready';document.body.dataset.levelId=level.id;
  showSeed();
}
function resetCampaignView() {
  campaignState=createCampaignState(playedCampaign,seedOverride,readSave());
  setCampaignView();
}
if(playedCampaign)resetCampaignView();
const soundToggle=node('sound-toggle'),soundStatus=node('sound-state');
let soundEnabled=true;
const audio=createBlueprintAudio(gameBlueprint.family,{AudioContextClass:window.AudioContext??window.webkitAudioContext,
  onState:writeSoundStatus});
function writeSoundStatus(next) {
  const statusText={muted:'已静音。仍可通过文字和画面了解结果。',
    unavailable:'此浏览器无法播放音效。',running:'音效已开启。', 'gesture-required':'开始后播放音效，可随时静音。'};
  soundToggle.setAttribute('aria-pressed',String(soundEnabled&&next!=='unavailable'));
  soundToggle.textContent=soundEnabled&&next!=='unavailable'?'音效开启':'音效关闭';
  soundToggle.disabled=next==='unavailable';
  if(soundStatus.dataset.state!==next||soundStatus.textContent!==statusText[next]){
    soundStatus.dataset.state=next;soundStatus.textContent=statusText[next];
  }
}
soundToggle.addEventListener('click',event=>{
  if(!event.isTrusted)return;
  soundEnabled=!soundEnabled;audio.setSound(soundEnabled);
  if(soundEnabled)void audio.applyGesture();
});
document.addEventListener('visibilitychange',()=>{if(document.hidden)audio.quiet();});
writeSoundStatus(audio.state());

function box(x,y,w,h,color) {
  paint.fillStyle=color; paint.fillRect(x,y,w,h);
}
function segment(points,color,width=1,dash=[]) {
  paint.beginPath(); paint.strokeStyle=color; paint.lineWidth=width;
  paint.setLineDash(dash); paint.moveTo(points[0][0],points[0][1]);
  for (const [x,y] of points.slice(1)) paint.lineTo(x,y);
  paint.stroke(); paint.setLineDash([]);
}
function circle(x,y,r,color,stroke=null) {
  paint.fillStyle=color; paint.beginPath(); paint.arc(x,y,r,0,2*Math.PI); paint.fill();
  if (stroke) { paint.strokeStyle=stroke; paint.lineWidth=2; paint.stroke(); }
}
function text(value,x,y,color=colors.text,size=16,align='center') {
  paint.font=`600 ${size}px system-ui, sans-serif`; paint.fillStyle=color; paint.textAlign=align;
  paint.fillText(value,x,y);
}
function ground() {
  box(0,0,600,335,colors.ink);
  for (let x=0;x<600;x+=24) segment([[x,0],[x,335]],'#1b2e35',.55);
  for (let y=0;y<335;y+=24) segment([[0,y],[600,y]],'#1b2e35',.55);
}

function drawDodge() {
  const lanes=gameBlueprint.rules.lanes, width=480/lanes;
  const x=lane=>60+(lane+.5)*width;
  for (let i=0;i<lanes;i++) {
    box(60+i*width+5,42,width-10,237,i===state.lane?'#1d3840':'#182d33');
    segment([[x(i),63],[x(i),268]],colors.lane,1,[3,6]);
    text(String(i+1),x(i),304,colors.text,15);
  }
  if (state.offer) {
    const danger=x(state.offer.hazard), target=x(state.offer.collect);
    circle(danger,104,22,'#623d34',colors.hot);
    segment([[danger-7,97],[danger+7,111]],colors.hot,3);
    segment([[danger+7,97],[danger-7,111]],colors.hot,3);
    circle(target,104,17,'#254c43',colors.teal);
    segment([[target-7,104],[target+7,104]],colors.teal,2);
    segment([[target,97],[target,111]],colors.teal,2);
  }
  circle(x(state.lane),238,22,'#254c43',colors.teal);
  segment([[x(state.lane)-9,240],[x(state.lane),229],[x(state.lane)+9,240]],colors.teal,2);
  text('光点 / 避障',62,27,colors.text,15,'left');
}

function drawRoute() {
  const blocked=state.offer?.blocked;
  const direct=state.action==='direct', detour=state.action==='detour';
  const directActive=state.outcome==='blocked'?colors.hot:colors.teal;
  const neutral=colors.route;
  segment([[82,192],[518,192]],direct?directActive:neutral,direct?5:3,[8,6]);
  segment([[82,192],[212,83],[388,83],[518,192]],detour?colors.teal:neutral,detour?5:3,[8,6]);
  if (blocked) {
    box(277,166,46,52,'#654333');
    segment([[284,175],[315,209]],colors.hot,3); segment([[315,175],[284,209]],colors.hot,3);
    text('隔断',300,245,colors.hot,16);
  }
  circle(82,192,23,'#254c43',colors.teal);
  circle(518,192,23,'#254c43',colors.teal);
  circle(518,192,6,colors.teal);
  text('出发点',82,239,colors.text,16); text('接收站',518,239,colors.text,16);
  text('绕行 4 电量',300,67,colors.text,16); text('直达 2 电量',300,303,colors.text,16);
}

function drawCrates() {
  const size=Math.min(510/state.width,268/state.height),x0=(600-size*state.width)/2,y0=(335-size*state.height)/2;
  for(let i=0;i<state.width*state.height;i++){
    const x=x0+i%state.width*size,y=y0+Math.floor(i/state.width)*size;
    box(x+1,y+1,size-2,size-2,state.walls.includes(i)?colors.lane:'#152730');
    if(state.goals.includes(i))circle(x+size/2,y+size/2,size*.26,'#142721',colors.teal);
    if(state.crates.includes(i)){
      const color=state.goals.includes(i)?colors.teal:colors.hot;
      box(x+size*.19,y+size*.19,size*.62,size*.62,color);
      segment([[x+size*.25,y+size*.25],[x+size*.75,y+size*.75]],colors.ink,2);
      segment([[x+size*.75,y+size*.25],[x+size*.25,y+size*.75]],colors.ink,2);
    }
    if(state.player===i)circle(x+size/2,y+size/2,size*.21,'#9bd6fd',colors.ink);
  }
  text('推箱 · 将所有箱子送入带圆标的仓位',300,22,colors.text,15);
}

function drawMemory() {
  const preview=state.memoryStage==='preview'&&state.offer?.sequence;
  const length=preview?preview.length:state.offer?.length??(gameBlueprint.rules.initialLength+state.round-1);
  const step=Math.min(99,500/length),x0=(600-step*length)/2;
  text(preview?'先记下灯序，再隐藏进行复现':'按记忆的顺序点按',300,68,colors.text,22);
  for(let i=0;i<length;i++){
    const x=x0+(i+.5)*step,checked=!preview&&i<state.cursor;
    const fill=preview?memoryColors[preview[i]]:checked?colors.teal:colors.lane;
    circle(x,174,Math.min(30,step*.36),fill,colors.text);
    text(preview?labels[preview[i]]:checked?'✓':String(i+1),x,237,colors.text,Math.min(18,step*.38));
  }
}

function describeOffer() {
  if (!state.offer) return '本局已结束。';
  if (dodge) return `前方：第 ${state.offer.hazard+1} 道有扰流，第 ${state.offer.collect+1} 道有光点。`;
  if(crateGame)return '一次推动一个箱子。蓝色圆点是你，带圆标的格子是仓位。';
  if(memoryGame)return state.memoryStage==='preview'
    ? '可记灯序：'+state.offer.sequence.map(code=>labels[code]).join('、')+'。'
    : `灯序已隐藏，目前在复现第 ${state.cursor+1}/${state.offer.length} 个颜色。`
      +(state.offer.hint?'提示：下一格是'+labels[state.offer.hint]+'。':'');
  return state.offer.blocked?'本回合直路有隔断，绕行需要更多电量。':'本回合直路畅通；每轮结束回充 2 电量。';
}
function render() {
  if (paint) { ground(); if (dodge) drawDodge(); else if(crateGame)drawCrates();else if(memoryGame)drawMemory();else drawRoute(); }
  node('round').textContent=memoryGame?`灯序 ${state.round} / ${state.target}`:`${crateGame?'行动':'回合'} ${state.turn} / ${state.turnLimit}`;
  node('resources').textContent=dodge?`完整度 ${state.lives} · 光点 ${state.collected}/${state.target}`:
    crateGame?`入仓 ${state.docked}/${state.target}`:memoryGame?`容错 ${state.mistakesLeft} · 已记 ${state.remembered}`:
      `电量 ${state.energy} · 投递 ${state.delivered}/${state.target}`;
  const offer=describeOffer();
  const description=node('round-description');
  description.dataset.feedback=feedback[state.outcome]??'neutral';
  if(state.outcome&&state.outcome!=='memory-begin'){
    const event=document.createElement('span');
    event.className='turn-feedback';event.textContent=`${eventNames[state.outcome]}。`;
    description.replaceChildren(event,offer);
  } else description.textContent=offer;
  let canvasDescription=offer;
  if(crateGame){
    const pos=i=>`(${i%state.width+1},${Math.floor(i/state.width)+1})`;
    const innerWalls=state.walls.filter(i=>i%state.width!==0&&i%state.width!==state.width-1&&
      Math.floor(i/state.width)>0&&Math.floor(i/state.width)<state.height-1);
    const readout=`${state.width} 列 × ${state.height} 行；玩家 ${pos(state.player)}；箱子 ${state.crates.map(pos).join('、')}；仓位 ${state.goals.map(pos).join('、')}；`
      +(innerWalls.length?'内墙 '+innerWalls.map(pos).join('、'):'无内墙')+'。';
    node('game-readout').textContent=readout;
    canvasDescription=offer+' '+readout;
  }
  canvas.setAttribute('aria-label',canvasDescription);
  start.hidden=playedCampaign?campaignState.status!=='ready':started&&!state.completed;
  start.textContent=playedCampaign?'开始本关':state.completed?'再玩一局':'开始试玩';
  controls.hidden=!started||state.completed;
  const legal=legalBlueprintActions(gameBlueprint,state);
  for(const button of controls.children) button.hidden=!legal.includes(button.dataset.action);
  result.hidden=!state.completed;
  if (state.completed) {
    result.dataset.won=String(state.won); result.dataset.score=String(state.score);
    result.dataset.turn=String(state.turn);
    node('result-title').textContent=state.won?'任务完成':'任务未达成';
    node('result-score').textContent=`本局得分 ${state.score}`;
  } else {
    delete result.dataset.won; delete result.dataset.score; delete result.dataset.turn;
  }
  if(playedCampaign)renderCampaign();
}
function renderCampaign() {
  const progress=campaignState, level=playedCampaign.levels[progress.index], legal=campaignLegalActions(playedCampaign,progress);
  const levelNode=node('campaign-level'),currency=node('campaign-currency'),growth=node('campaign-growth');
  levelNode.dataset.levelId=level.id;levelNode.dataset.number=String(progress.index+1);
  levelNode.textContent=`第 ${progress.run} 轮 · 第 ${progress.index+1}/${playedCampaign.levels.length} 关 · ${level.blueprint.title}`;
  currency.dataset.balance=String(progress.save.balance);currency.textContent=`航币 ${progress.save.balance}`;
  growth.dataset.unlocked=String(progress.save.shield);growth.dataset.shield=progress.shield;
  growth.dataset.boostUnlocked=String(progress.save.boost);growth.dataset.boost=progress.boost;
  const statusLabel={locked:'未装备',ready:'可使用',armed:'已装填',spent:'本关已用'};
  growth.textContent=`护罩：${statusLabel[progress.shield]} · ${boostName}：${statusLabel[progress.boost]}`;
  const saveStatus=node('campaign-save-state');
  saveStatus.textContent=progress.save.attempts===0?'新存档 · 尚未结算':
    `结算 ${progress.save.attempts} 轮 · 完整通关 ${progress.save.clears} 轮`;
  const track=node('campaign-track');
  for(let i=0;i<track.children.length;i++){
    const marker=track.children[i];
    const reached=i===progress.index,passed=i<progress.wins;
    const phase=passed?'won':reached?(progress.status==='failed'?'failed':'current'):'upcoming';
    marker.dataset.state=phase;
    if(reached)marker.setAttribute('aria-current','step');else marker.removeAttribute('aria-current');
    marker.firstChild.textContent=`第 ${i+1} 关 · ${{won:'已过关',failed:'未过关',current:'当前关卡',upcoming:'未开始'}[phase]}`;
  }
  const messages={'buy-shield':'已用 3 枚航币解锁护罩，从下一轮起每关可'+shieldEffect+'。',
    'buy-boost':'已用 3 枚航币解锁'+boostName+'，从下一轮起每关可'+boostEffect+'。',
    'shield-armed':'护罩已装填，可'+shieldEffect+'。','shield-used':'护罩已消耗，本关不能再用。',
    'boost-used':boostName+'已使用，本关不能再用。'};
  node('campaign-event').textContent=messages[progress.bonusEvent]??'';
  const terminal=['complete','failed'].includes(progress.status),summary=node('campaign-summary');
  summary.hidden=!terminal;
  if(terminal){
    for(const [name,value] of Object.entries({status:progress.status,run:progress.run,wins:progress.wins,earned:progress.earned,spent:progress.spent})){
      summary.dataset[name]=String(value);
    }
    node('campaign-summary-title').textContent=progress.status==='complete'?'三段航线已完成':'本轮航线结束';
    if(playedCampaign.levels.length!==3&&progress.status==='complete')node('campaign-summary-title').textContent='所有航线已完成';
    node('campaign-settlement').textContent=`通过 ${progress.wins}/${playedCampaign.levels.length} 关 · 本轮获得 ${progress.earned} 航币 · 已花费 ${progress.spent} 航币。无广告，不花真钱。`;
  } else for(const name of ['status','run','wins','earned','spent'])delete summary.dataset[name];
  node('campaign-tools').hidden=progress.status!=='playing'||!progress.save.shield&&!progress.save.boost;
  for(const [command,button] of Object.entries(campaignButtons)){
    button.hidden=command==='use-boost'?progress.status!=='playing'||progress.boost!=='ready':!legal.includes(command);
    button.disabled=!legal.includes(command);
  }
}
function applyCampaignAction(action,userGesture=false) {
  if(!campaignLegalActions(playedCampaign,campaignState).includes(action))return;
  const old=campaignState,oldLevel=state,focused=document.activeElement;
  campaignState=stepCampaign(playedCampaign,old,action);
  setCampaignView();render();
  if(['complete','failed'].includes(campaignState.status)&&campaignState.save!==old.save)writeSave();
  const nextStatus=campaignState.status;
  if(oldLevel!==state&&old.status==='playing'&&userGesture){
    const cue=blueprintCueForOutcome(oldLevel,state);
    if(cue)void audio.applyGesture(cue);
  } else if(userGesture&&['start','use-shield','use-boost','buy-shield','buy-boost'].includes(action)){
    void audio.applyGesture('interaction');
  }
  if(nextStatus!==old.status){
    const focus=nextStatus==='ready'?start:nextStatus==='playing'?controls.querySelector('button:not([hidden])'):
      nextStatus==='between'?campaignButtons.advance:campaignButtons.replay;
    focus?.focus({preventScroll:true});
  } else if(focused?.hidden){
    const focus=nextStatus==='playing'?controls.querySelector('button:not([hidden])'):
      node('campaign-summary').querySelector('.targets button:not([hidden])')??campaignButtons.replay;
    focus?.focus({preventScroll:true});
  }
}
function choose(action,userGesture=false) {
  if (!started||state.completed||!legalBlueprintActions(gameBlueprint,state).includes(action)) return;
  if(playedCampaign){applyCampaignAction(action,userGesture);return;}
  const previous=state,focused=document.activeElement;
  state=applyInput(gameBlueprint,state,action); render();
  const cue=blueprintCueForOutcome(previous,state);
  if(userGesture&&cue)void audio.applyGesture(cue);
  if (state.completed)start.focus({preventScroll:true});
  else if(focused?.hidden&&controls.contains(focused))controls.querySelector('button:not([hidden])')?.focus({preventScroll:true});
}
for (const action of gameActions) {
  const button=document.createElement('button');
  button.type='button';button.dataset.action=action;button.dataset.testid='action-'+action;
  button.className='action-option';
  const name=document.createElement('span');
  if(memoryColors[action]){
    button.dataset.color=action;name.className='color-label';
    const swatch=document.createElement('span');
    swatch.className='action-color';swatch.setAttribute('aria-hidden','true');
    name.append(swatch);
  }
  const cost={direct:2,detour:4}[action];
  name.append(cost?labels[action].split(' · ')[0]:labels[action]);
  button.append(name);
  const keys=Object.keys(keyMap).filter(key=>keyMap[key]===action);
  if(keys.length||cost){
    const hint=document.createElement('span');
    hint.className='action-key';
    hint.textContent=[cost?cost+' 电量':'',keys.map(key=>keyGlyph[key]??key).join(' / ')].filter(Boolean).join(' · ');
    button.append(hint);
    if(keys.length)button.setAttribute('aria-keyshortcuts',keys.join(' '));
  }
  button.addEventListener('click',event=>choose(action,event.isTrusted)); controls.append(button);
}
function restart(play) {
  state=initial(gameBlueprint,currentSeed);started=play;render();
  (play?controls.querySelector('button:not([hidden])'):start)?.focus({preventScroll:true});
}
for(const [action,button] of Object.entries(campaignButtons))button.addEventListener('click',event=>{
  if(playedCampaign)applyCampaignAction(action,event.isTrusted);
});
start.addEventListener('click',event=>{
  if(playedCampaign){applyCampaignAction('start',event.isTrusted);return;}
  restart(true);
  if(event.isTrusted)void audio.applyGesture('interaction');
});
document.addEventListener('keydown',e=>{
  if (e.altKey||e.ctrlKey||e.metaKey||e.repeat||!started||state.completed) return;
  if(e.target?.closest?.('input, .play-settings, #board-coordinate-detail'))return;
  if(!Object.hasOwn(keyMap,e.key)||!legalBlueprintActions(gameBlueprint,state).includes(keyMap[e.key]))return;
  e.preventDefault();choose(keyMap[e.key],e.isTrusted);
});
document.title=(playedCampaign?.title??gameBlueprint.title)+' · Game Factory';
node('game-title').textContent=playedCampaign?.title??gameBlueprint.title;
if(playedCampaign){
  node('campaign-panel').hidden=false;
  node('campaign-notes').hidden=false;
  node('play-mode').textContent='无广告战役';
  for(const level of playedCampaign.levels){
    const marker=document.createElement('li');
    const label=document.createElement('span');
    label.className='a11y';marker.append(label);
    node('campaign-track').append(marker);
  }
  node('campaign-unlock').textContent='用 3 枚航币解锁护罩';
  node('campaign-unlock').title=shieldEffect;
  node('campaign-unlock-boost').textContent='用 3 枚航币解锁'+boostName;
  node('campaign-unlock-boost').title=boostEffect;
  node('campaign-use-boost').textContent='使用'+boostName;
  node('campaign-use-boost').title=boostEffect;
}
node('family').textContent=dodge?'移动收集':crateGame?'网格推箱':memoryGame?'序列回忆':'路线权衡';
node('keyboard-help').textContent=dodge?'键盘：← 左移，↓ 保持，→ 右移，也可用 1–3。':
  crateGame?'键盘：方向键移动，按 Tab 在控件间切换。':memoryGame?'键盘：隐藏灯序后，用 1–4 选择颜色。':
  '键盘：← 直达，→ 绕行，也可用 1 和 2。';
node('instructions').textContent=dodge?'每回合至多横移一道，躲开扰流，优先收集光点。':crateGame?'走到箱子侧边推动它，不可拖拉；移动用尽前让所有箱子入仓。':
  memoryGame?'记住展示的灯序后，按下隐藏并复现，容错用尽则结束。':'直达省电，绕行避障；在回合结束前完成目标投递。';
function showSeed() {node('seed').textContent=String(currentSeed);node('seed-input').value=String(currentSeed);}
node('board-coordinate-detail').hidden=!crateGame;
node('seed-form').addEventListener('submit',event=>{
  event.preventDefault();
  const field=node('seed-input'),status=node('seed-status'),seed=parseSeed(field.value);
  if(seed===null){
    field.setAttribute('aria-invalid','true');
    status.dataset.invalid='true';status.textContent='种子须为 0 至 4294967295 的整数。';
    return;
  }
  field.removeAttribute('aria-invalid');delete status.dataset.invalid;
  if(playedCampaign){
    seedOverride=seed;resetCampaignView();render();status.textContent='已应用种子，载入此种子的独立成长记录。';start.focus({preventScroll:true});
  } else {
    currentSeed=seed;showSeed();status.textContent='已应用种子并重置试玩。';restart(false);
  }
});
if(bootSeed!==null&&parseSeed(bootSeed)===null)node('seed-status').textContent='链接中的种子无效，已用默认种子。';
showSeed();
node('ruleset').textContent=BLUEPRINT_RULESET_ID;
render();
