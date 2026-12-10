import { BOARD, DEFAULT_SEED, getLayout, simulate, validateSeed } from './engine.mjs';

const search = new URLSearchParams(location.search);
const buildSha256 = search.get('build') || '';
const session = search.get('session') || '';
const rawSeed = search.get('seed');
let seed = DEFAULT_SEED, invalidSeed = false;
if (rawSeed !== null) {
  try {
    if (!/^\d{1,10}$/.test(rawSeed)) throw new Error('invalid seed');
    seed = validateSeed(Number(rawSeed));
  } catch {
    invalidSeed = true;
  }
}
const tracked = !invalidSeed && rawSeed !== null && /^[a-f0-9]{64}$/.test(buildSha256) && session.length > 0 && session.length <= 1024;

const byId = id => document.getElementById(id);
const canvas = byId('board');
const ctx = canvas.getContext('2d');
const meter = byId('charge');
const start = byId('start');
const routes = byId('routes');
const direct = byId('direct');
const bank = byId('bank');
const retry = byId('retry');
const result = byId('result');
const evidence = byId('evidence');
const aTab = byId('scenario-a');
const bTab = byId('scenario-b');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const briefs = {
  A: '本局供能较短，中央没有隔断。选择路径后发射。',
  B: '本局供能较长，但中央有隔断。选择路径后发射。',
};
const MODE = Object.freeze({ ready: 'ready', pick: 'pick', flying: 'flying', result: 'result' });
let mode = MODE.ready, scenario = search.get('scenario') === 'B' ? 'B' : 'A', layout, playback = 0, activeAttempt = 0;
const wins = new Set();

function setEvidence(state, message) {
  evidence.dataset.state = state;
  evidence.textContent = message;
}

function defaultEvidence() {
  if (tracked) setEvidence('ready', '已绑定构建，完成一次路线后提交证据。');
  else if (buildSha256 || session || invalidSeed) setEvidence('rejected', '试玩参数不完整，本次结果仅在本机显示。');
  else setEvidence('local', '本地试玩 · 不上传证据');
}

function circle(x, y, radius, fill, stroke, width = 1) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.stroke(); }
}

function line(points, color, width = 1, dash = []) {
  ctx.setLineDash(dash);
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.beginPath();
  for (const [index, point] of points.entries()) {
    if (index === 0) ctx.moveTo(point.x, point.y);
    else ctx.lineTo(point.x, point.y);
  }
  ctx.stroke();
  ctx.setLineDash([]);
}

function label(value, x, y, color = '#a0b5b2', align = 'center', size = 8) {
  ctx.fillStyle = color;
  ctx.font = `600 ${size}px system-ui, sans-serif`;
  ctx.textAlign = align;
  ctx.fillText(value, x, y);
}

function draw({ path = [], position = layout.start, outcome = null } = {}) {
  if (!ctx) return;
  const { start: origin, target, wall, railY } = layout;
  ctx.setTransform(canvas.width / BOARD.width, 0, 0, canvas.height / BOARD.height, 0, 0);
  ctx.fillStyle = '#111c1e';
  ctx.fillRect(0, 0, BOARD.width, BOARD.height);
  ctx.strokeStyle = '#263536';
  ctx.lineWidth = 0.35;
  for (let i = 0; i <= BOARD.width; i += 16) line([{x:i,y:0},{x:i,y:BOARD.height}], '#283737', 0.35);
  for (let i = 0; i <= BOARD.height; i += 16) line([{x:0,y:i},{x:BOARD.width,y:i}], '#283737', 0.35);
  line([{x:12, y:railY}, {x:308, y:railY}], '#89c7c3', 2);
  label('反射轨', 307, 16, '#a9cdca', 'right');
  line([origin, target], '#516967', 0.65, [2, 4]);
  // Ring and crosshair are legible without tracking color.
  circle(origin.x, origin.y, 10, '#132523', '#8cc9a1');
  circle(target.x, target.y, 13, '#142622', '#98d5af', 1);
  for (const [dx, dy] of [[0,-1],[0,1],[1,0],[-1,0]]) {
    line([{x:target.x+dx*8,y:target.y+dy*8},{x:target.x+dx*15,y:target.y+dy*15}], '#98d5af', 0.75);
  }
  label('发射点', origin.x, origin.y + 23);
  label('接收站', target.x, target.y + 25);
  if (wall) {
    ctx.fillStyle = '#303836';
    ctx.fillRect(wall.x, wall.y, wall.width, wall.height);
    ctx.strokeStyle = '#d3ad89';
    ctx.lineWidth = 1;
    ctx.strokeRect(wall.x, wall.y, wall.width, wall.height);
    ctx.save();
    ctx.beginPath();
    ctx.rect(wall.x+1,wall.y+1,wall.width-2,wall.height-2);
    ctx.clip();
    for (let i = -wall.height; i < wall.width; i += 6) {
      line([{x:wall.x+i,y:wall.y},{x:wall.x+i+wall.height,y:wall.y+wall.height}], '#757164', 0.55);
    }
    ctx.restore();
    label('隔断', wall.x + wall.width / 2, wall.y+wall.height+12, '#ffcc96');
  }
  if (path.length > 1) line(path, outcome && !outcome.won ? '#ffba8c' : '#a3e6ad', 2.1);
  for (const point of path) {
    if (point.mark === 'bank') circle(point.x, point.y, 4, '#142622', '#a3e6ad', 1.2);
  }
  const color = outcome && !outcome.won ? '#ffcc96' : '#a3e6ad';
  if (mode !== MODE.flying) circle(position.x, position.y, 8, null, color + '59', 1);
  circle(position.x, position.y, BOARD.puckRadius, color, '#e8f7e8', 0.55);
  label('折光制动台', 12, 166, '#9cb3b2', 'left', 7);
}

function setCharge(value) {
  meter.max = layout.charge;
  meter.value = Math.max(0, value);
  const shown = Math.floor(meter.value + 0.001);
  byId('charge-text').textContent = `${shown} / ${layout.charge}`;
}

function setMode(next) {
  mode = next;
  start.hidden = mode !== MODE.ready;
  routes.hidden = mode !== MODE.pick && mode !== MODE.flying;
  direct.disabled = bank.disabled = mode === MODE.flying;
  aTab.disabled = bTab.disabled = mode === MODE.flying;
  result.hidden = mode !== MODE.result;
}

function reset(nextScenario = scenario) {
  cancelAnimationFrame(playback);
  playback = 0;
  activeAttempt++;
  scenario = nextScenario;
  layout = getLayout(scenario, seed);
  aTab.setAttribute('aria-pressed', String(scenario === 'A'));
  bTab.setAttribute('aria-pressed', String(scenario === 'B'));
  byId('map-key').textContent = scenario;
  byId('brief').textContent = briefs[scenario];
  canvas.setAttribute('aria-label', briefs[scenario] + ' 上方为反射轨，左侧为发射点，右侧为接收站。');
  result.dataset.won = '';
  result.dataset.reason = '';
  setCharge(layout.charge);
  setMode(MODE.ready);
  defaultEvidence();
  draw();
}

function begin() {
  if (mode !== MODE.ready) return;
  setMode(MODE.pick);
  byId('brief').textContent = '选直行或借墙。发射后不能变更路径。';
  direct.focus({ preventScroll: true });
}

function interpolateTrace(trace, progress, total) {
  let pending = progress * total;
  const through = [trace[0]];
  let position = trace[0];
  for (let i = 1; i < trace.length; i++) {
    const from = trace[i-1], to = trace[i];
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    if (pending >= length || progress >= 1) {
      through.push(to);
      position = to;
      pending -= length;
      continue;
    }
    const t = length > 0 ? pending / length : 0;
    position = { x: from.x + t * (to.x - from.x), y: from.y + t * (to.y - from.y) };
    through.push(position);
    break;
  }
  return { path: through, position };
}

async function submit(attempt, action, outcome) {
  if (!tracked) return;
  setEvidence('pending', '正在提交本次试玩证据…');
  try {
    const reply = await fetch('/play/events', {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ buildSha256, session, scenario, seed, action, outcome }),
      signal: AbortSignal.timeout(7500),
    });
    if (!reply.ok) throw new Error('evidence rejected');
    const type = reply.headers.get('content-type') || '';
    if (reply.status !== 204) {
      if (!type.includes('application/json')) throw new Error('missing evidence receipt');
      const body = await reply.json();
      if (body?.ok !== true && body?.accepted !== true) throw new Error('missing evidence receipt');
    }
    if (attempt === activeAttempt) setEvidence('accepted', '服务端已接收这次试玩证据。');
  } catch {
    if (attempt === activeAttempt) setEvidence('rejected', '未收到服务端确认。请从工作台重新打开试玩。');
  }
}

function finish(action, outcome) {
  if (outcome.won) wins.add(scenario);
  const titles = { docked: '对接成功', depleted: '电量耗尽', blocked: '撞上隔断' };
  const messages = {
    docked: `得分 ${outcome.score} · 剩余电量 ${Math.floor(outcome.remaining)}`,
    depleted: '航线过长，能量球在抵达之前停下。',
    blocked: '直线路径被挡住。试试用上方反射轨绕开。',
  };
  byId('result-kicker').textContent = `路线结果 · 已通过 ${wins.size} / 2`;
  byId('result-title').textContent = titles[outcome.reason];
  byId('result-detail').textContent = messages[outcome.reason];
  result.dataset.won = String(outcome.won);
  result.dataset.reason = outcome.reason;
  setMode(MODE.result);
  byId('retry').focus({ preventScroll: true });
  setCharge(outcome.remaining);
  submit(activeAttempt, action, outcome);
}

function choose(action) {
  if (mode !== MODE.pick) return;
  const source = simulate({ scenario, seed, action });
  setMode(MODE.flying);
  byId('brief').textContent = action === 'direct' ? '直行中…' : '借墙中…';
  const duration = reduceMotion.matches ? 1 : 430 + 3.2 * source.distance;
  const started = performance.now();
  const paint = now => {
    const progress = Math.min(1, (now - started) / duration);
    const next = interpolateTrace(source.trace, Math.max(0, progress), source.distance);
    setCharge(layout.charge - progress * source.distance);
    draw({ ...next, outcome: progress >= 1 ? source : null });
    if (progress < 1) playback = requestAnimationFrame(paint);
    else { playback = 0; finish(action, source); }
  };
  playback = requestAnimationFrame(paint);
}

start.addEventListener('click', begin);
direct.addEventListener('click', () => choose('direct'));
bank.addEventListener('click', () => choose('bank'));
aTab.addEventListener('click', () => reset('A'));
bTab.addEventListener('click', () => reset('B'));
retry.addEventListener('click', () => { reset(); start.focus({ preventScroll: true }); });
document.addEventListener('keydown', event => {
  if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || mode !== MODE.pick) return;
  if (event.key === '1' || event.key === '2') { event.preventDefault(); choose(event.key === '1' ? 'direct' : 'bank'); }
});
byId('seed-value').textContent = String(seed);
if (tracked) byId('build-tag').textContent = `构建 ${buildSha256.slice(0, 10)}`;
reset();
