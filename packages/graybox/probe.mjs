import { actions, scenarios, DEFAULT_SEED, RULESET_ID, simulate, validateSeed } from './engine.mjs';

/** Fixed-action comparison. This is rule evidence, never a player trace. */
export function runProbe(seed = DEFAULT_SEED) {
  validateSeed(seed);
  const preferred = { A: 'direct', B: 'bank' };
  const outcomes = scenarios.flatMap(scenario => actions.map(action => {
    const outcome = simulate({ scenario, seed, action });
    return { scenario, action, won: outcome.won, score: outcome.score, outcome };
  }));
  const comparisons = scenarios.map(scenario => {
    const expected = preferred[scenario];
    const correct = outcomes.find(result => result.scenario === scenario && result.action === expected);
    const wrong = outcomes.find(result => result.scenario === scenario && result.action !== expected);
    const delta = correct.score - wrong.score;
    return { scenario, expected, delta, pass: correct.won && !wrong.won && delta > 0 };
  });
  return {
    kind: 'fixed-strategy-probe',
    rulesetId: RULESET_ID,
    seed,
    pass: comparisons.every(c => c.pass),
    outcomes,
    comparisons,
  };
}
