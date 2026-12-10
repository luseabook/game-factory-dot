import test from 'node:test';
import assert from 'node:assert/strict';
import { BOARD, RULESET_ID, getLayout, simulate, validateSeed } from './engine.mjs';
import { runProbe } from './probe.mjs';

test('straight clear lane reaches docking station and banks run out of charge', () => {
  const direct = simulate({ scenario: 'A', seed: 17, action: 'direct' });
  const bank = simulate({ scenario: 'A', seed: 17, action: 'bank' });
  assert.equal(direct.won, true);
  assert.equal(direct.contacts, 0);
  assert.deepEqual(direct.trace.at(-1), { ...getLayout('A', 17).target, mark: 'docked' });
  assert.equal(bank.won, false);
  assert.equal(bank.reason, 'depleted');
  assert.equal(bank.distance, getLayout('A', 17).charge);
  assert.equal(bank.remaining, 0);
  assert.equal(bank.trace[1].y, BOARD.railY);
});

test('central wall stops a straight route; rail bounce avoids it', () => {
  const direct = simulate({ scenario: 'B', seed: 17, action: 'direct' });
  const bank = simulate({ scenario: 'B', seed: 17, action: 'bank' });
  const layout = getLayout('B', 17);
  assert.equal(direct.won, false);
  assert.equal(direct.reason, 'blocked');
  assert.equal(direct.trace.at(-1).x, layout.wall.x - BOARD.puckRadius);
  assert.equal(bank.won, true);
  assert.equal(bank.contacts, 1);
  assert.deepEqual(bank.trace.at(-1), { ...layout.target, mark: 'docked' });
  assert.ok(bank.remaining > 0);
});

test('same seed and action replay exactly; seed changes board coordinates', () => {
  const attempt = { scenario: 'B', seed: 0xffffffff, action: 'bank' };
  assert.deepEqual(simulate(attempt), simulate(attempt));
  const positions = new Set(Array.from({length: 20}, (_, seed) => getLayout('A', seed).start.y));
  assert.ok(positions.size > 1);
  assert.doesNotThrow(() => JSON.stringify(simulate(attempt)));
});

test('rail preserves incidence angle and movement consumes exactly one charge per unit', () => {
  const seed = 71;
  const { charge } = getLayout('B', seed);
  const { trace, distance, remaining } = simulate({scenario:'B',seed,action:'bank'});
  const [a, b, c] = trace;
  assert.deepEqual(trace.map(point => point.mark), ['launch', 'bank', 'docked']);
  const incoming = (a.y - b.y) / (b.x - a.x);
  const outgoing = (c.y - b.y) / (c.x - b.x);
  assert.ok(Math.abs(incoming - outgoing) < 0.00002);
  assert.ok(Math.abs(distance + remaining - charge) < 0.0011);
});

test('full probe compares both fixed actions on both unchanged initial states', () => {
  for (const seed of [0, 1, 17, 4242, 0xffffffff, ...Array.from({length: 150}, (_, i) => i + 100)]) {
    const probe = runProbe(seed);
    assert.equal(probe.rulesetId, RULESET_ID);
    assert.equal(probe.pass, true);
    assert.equal(probe.outcomes.length, 4);
    assert.deepEqual(probe.comparisons.map(entry => entry.expected), ['direct','bank']);
    for (const { scenario, action, outcome } of probe.outcomes) {
      assert.deepEqual(outcome, simulate({ scenario, action, seed }));
    }
  }
});

test('reject malformed simulation inputs', () => {
  for (const seed of [null, '17', Infinity, -1, 2.1, 0x100000000]) assert.throws(() => validateSeed(seed), RangeError);
  assert.throws(() => getLayout('C', 0), RangeError);
  assert.throws(() => simulate({ scenario: 'A', seed: 0, action: 'skip' }), RangeError);
});
