// This script is bundled after the pure engine and a validated data record.
const node = id => document.getElementById(id);
const canvas = node('board'), paint=canvas.getContext('2d');
const start=node('start'), controls=node('options'), result=node('result');
const gameActions=blueprintActions[gameBlueprint.family];
const dodge=gameBlueprint.family==='dodge-collect';
const colors={ink:'#0e1b20',lane:'#264049',route:'#41606b',text:'#a6bdc3',teal:'#a8e7be',hot:'#ffc28f'};
const labels={left:'左移',stay:'保持',right:'右移',direct:'直达 · 2',detour:'绕行 · 4'};
const eventNames={collision:'撞上扰流，损失一格完整度',collected:'已收集一枚光点',edge:'已到边缘',clear:'平稳通过',
  blocked:'直达受阻，货物未送达',delivered:'投递成功', 'low-energy':'电量不足，等待本回合回充'};
let state=initial(gameBlueprint,gameBlueprint.seed), started=false;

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

function describeOffer() {
  if (!state.offer) return '本局已结束。';
  if (dodge) return `前方：第 ${state.offer.hazard+1} 道有扰流，第 ${state.offer.collect+1} 道有光点。`;
  return state.offer.blocked?'本回合直路有隔断，绕行需要更多电量。':'本回合直路畅通；每轮结束回充 2 电量。';
}
function render() {
  if (paint) { ground(); if (dodge) drawDodge(); else drawRoute(); }
  node('round').textContent=`回合 ${state.turn} / ${state.turnLimit}`;
  node('resources').textContent=dodge?`完整度 ${state.lives} · 光点 ${state.collected}/${state.target}`:
    `电量 ${state.energy} · 投递 ${state.delivered}/${state.target}`;
  const offer=describeOffer();
  node('round-description').textContent=state.outcome?`${eventNames[state.outcome]}。${offer}`:offer;
  canvas.setAttribute('aria-label',offer);
  start.hidden=started&&!state.completed;
  start.textContent=state.completed?'再玩一局':'开始试玩';
  controls.hidden=!started||state.completed;
  result.hidden=!state.completed;
  if (state.completed) {
    result.dataset.won=String(state.won); result.dataset.score=String(state.score);
    result.dataset.turn=String(state.turn);
    node('result-title').textContent=state.won?'任务完成':'任务未达成';
    node('result-score').textContent=`得分 ${state.score} · 本地规则结果`;
  } else {
    delete result.dataset.won; delete result.dataset.score; delete result.dataset.turn;
  }
}
function choose(action) {
  if (!started||state.completed||!gameActions.includes(action)) return;
  state=applyInput(gameBlueprint,state,action); render();
  if (state.completed) start.focus({preventScroll:true});
}
for (const action of gameActions) {
  const button=document.createElement('button');
  button.type='button'; button.textContent=labels[action];button.dataset.testid='action-'+action;
  button.addEventListener('click',()=>choose(action)); controls.append(button);
}
start.addEventListener('click',()=>{
  state=initial(gameBlueprint,gameBlueprint.seed);started=true;render();
  controls.querySelector('button')?.focus({preventScroll:true});
});
document.addEventListener('keydown',e=>{
  if (e.altKey||e.ctrlKey||e.metaKey||e.repeat||!started||state.completed) return;
  const map=dodge?{ArrowLeft:'left',ArrowDown:'stay',ArrowRight:'right','1':'left','2':'stay','3':'right'}:
    {ArrowLeft:'direct',ArrowRight:'detour','1':'direct','2':'detour'};
  if (map[e.key]) {e.preventDefault();choose(map[e.key]);}
});
document.title=gameBlueprint.title+' · Game Factory';
node('game-title').textContent=gameBlueprint.title;
node('family').textContent=dodge?'01 · 移动收集 / DODGE & COLLECT':'02 · 路线权衡 / ROUTE CHOICE';
node('instructions').textContent=dodge?'每回合至多横移一道，躲开扰流，优先收集光点。':'直达省电，绕行避障；在回合结束前完成目标投递。';
node('seed').textContent=String(gameBlueprint.seed);
node('ruleset').textContent=BLUEPRINT_RULESET_ID;
render();
