/** Deterministic 2D movement. No DOM, clock, random globals, or I/O. */
export const scenarios = Object.freeze(['A', 'B']);
export const actions = Object.freeze(['direct', 'bank']);
export const RULESET_ID = 'route-switch-1';
export const DEFAULT_SEED = 4242;
export const BOARD = Object.freeze({ width: 320, height: 180, railY: 24, puckRadius: 4 });

const round = value => Math.round(value * 1000) / 1000;
const p = (x, y) => ({ x: round(x), y: round(y) });
const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const lerp = (a, b, t) => p(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);

export function validateSeed(seed) {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new RangeError('seed must be an unsigned 32-bit integer');
  }
  return seed;
}

export function getLayout(scenario, seed = DEFAULT_SEED) {
  if (!scenarios.includes(scenario)) throw new RangeError('unknown scenario');
  validateSeed(seed);
  const noise = (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) >>> 24) % 11 - 5;
  const start = p(49, 92 + noise);
  const target = p(269, 92 - noise);
  const wall = scenario === 'B' ? { x: 142, y: 63 + Math.floor(noise / 2), width: 34, height: 67 } : null;
  return { scenario, seed, start, target, wall, charge: scenario === 'A' ? 234 : 284, railY: BOARD.railY };
}

function routesFor(layout, action) {
  const { start, target, railY } = layout;
  if (action === 'direct') return [start, target];
  // Unfold the rail reflection to find the single-bounce intersection.
  const mirrorY = 2 * railY - target.y;
  const t = (railY - start.y) / (mirrorY - start.y);
  return [start, p(start.x + t * (target.x - start.x), railY), target];
}

/** Return the segment's first contact with an axis-aligned obstacle. */
function contactFraction(a, b, rect) {
  if (!rect) return null;
  const r = BOARD.puckRadius;
  let low = 0, high = 1;
  for (const [origin, velocity, min, max] of [
    [a.x, b.x - a.x, rect.x - r, rect.x + rect.width + r],
    [a.y, b.y - a.y, rect.y - r, rect.y + rect.height + r],
  ]) {
    if (velocity === 0) {
      if (origin < min || origin > max) return null;
      continue;
    }
    const front = (min - origin) / velocity, back = (max - origin) / velocity;
    low = Math.max(low, Math.min(front, back));
    high = Math.min(high, Math.max(front, back));
    if (low > high) return null;
  }
  return low;
}

export function simulate({ scenario, seed = DEFAULT_SEED, action }) {
  if (!actions.includes(action)) throw new RangeError('unknown action');
  const layout = getLayout(scenario, seed);
  const route = routesFor(layout, action);
  const trace = [{ ...route[0], mark: 'launch' }];
  let traveled = 0, energy = layout.charge, reason = 'docked', contacts = 0;
  for (let k = 1; k < route.length; k++) {
    const from = route[k - 1], to = route[k];
    const segment = distance(from, to);
    const hit = contactFraction(from, to, layout.wall);
    const lengthBeforeHit = hit === null ? segment : segment * hit;
    if (energy < lengthBeforeHit) {
      trace.push({ ...lerp(from, to, energy / segment), mark: 'depleted' });
      traveled += energy;
      energy = 0;
      reason = 'depleted';
      break;
    }
    if (hit !== null) {
      trace.push({ ...lerp(from, to, hit), mark: 'blocked' });
      traveled += lengthBeforeHit;
      energy -= lengthBeforeHit;
      reason = 'blocked';
      break;
    }
    traveled += segment;
    energy -= segment;
    const mark = k === route.length - 1 ? 'docked' : 'bank';
    if (mark === 'bank') contacts++;
    trace.push({ ...to, mark });
  }
  const won = reason === 'docked';
  return {
    score: won ? 100 + Math.floor(energy) : 0,
    won,
    reason,
    distance: round(traveled),
    remaining: round(energy),
    contacts,
    trace,
  };
}
