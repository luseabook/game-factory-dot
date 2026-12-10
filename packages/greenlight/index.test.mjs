import assert from "node:assert/strict";
import test from "node:test";
import {demoCandidates, GREENLIGHT_RULESET_ID, GreenlightInputError, screenBatch} from "./index.mjs";

const get = (decision, id) => decision.candidates.find(row => row.id === id);
const invalid = (block, path) =>
  assert.throws(block, err => err instanceof GreenlightInputError &&
    err.code === "GREENLIGHT_INVALID_BATCH" && err.path === path);
const byIndex = (candidates, index, patch) => Object.assign(candidates[index], patch);

test("eligibility first: high-total A does not block B", () => {
  const candidates = demoCandidates();
  const d = screenBatch(candidates);
  assert.equal(d.rulesetId, GREENLIGHT_RULESET_ID);
  assert.equal(d.status, "SELECTED");
  assert.equal(d.selectedId, "candidate-b");
  assert.deepEqual(get(d, "candidate-a"), {
    id: "candidate-a", eligible: false, total: 88, micro: 15,
    reasonCodes: ["MICRO_BELOW_MINIMUM"], rank: null,
  });
  assert.deepEqual(get(d, "candidate-b"), {
    id: "candidate-b", eligible: true, total: 87, micro: 17,
    reasonCodes: [], rank: 1,
  });
  assert.equal(d.candidates.filter(row => row.eligible).length, 1);
});

test("both threshold equality points are inclusive", () => {
  const candidates = demoCandidates();
  byIndex(candidates, 1, {scores: {hook: 23, micro: 16, retention: 23, feasibility: 23}});
  const d = screenBatch(candidates);
  assert.equal(d.selectedId, "candidate-b");
  assert.equal(get(d, "candidate-b").total, 85);
});

test("ties use higher micro score, then ascending stable ID", () => {
  const candidates = demoCandidates();
  byIndex(candidates, 2, {scores: {hook: 23, micro: 19, retention: 22, feasibility: 23}});
  byIndex(candidates, 3, {scores: {hook: 24, micro: 19, retention: 21, feasibility: 23}});
  const d = screenBatch(candidates);
  assert.equal(d.selectedId, "candidate-c");
  assert.deepEqual(d.candidates.slice(0, 3).map(row => [row.id, row.rank]),
    [["candidate-c", 1], ["candidate-d", 2], ["candidate-b", 3]]);
  assert.deepEqual(screenBatch(candidates.toReversed()), d);
});

test("no eligible entries emits no winner with all rejects kept", () => {
  const candidates = demoCandidates();
  candidates[1].checks.name = "pending";
  const d = screenBatch(candidates);
  assert.equal(d.status, "NO_WINNER");
  assert.equal(d.selectedId, null);
  assert.equal(d.candidates.length, 10);
  assert.deepEqual(get(d, "candidate-b").reasonCodes, ["NAME_PENDING"]);
  assert.deepEqual(get(d, "candidate-e").reasonCodes, ["IP_PENDING"]);
});

test("all unresolved or disallowed checks independently block high scores", () => {
  for (const field of ["ip", "name", "template"]) {
    for (const value of ["pending", "blocked"]) {
      const candidates = demoCandidates();
      candidates[1].checks[field] = value;
      const d = screenBatch(candidates);
      assert.equal(d.selectedId, null);
      assert.deepEqual(get(d, "candidate-b").reasonCodes,
        [`${field.toUpperCase()}_${value.toUpperCase()}`]);
    }
  }
});

test("an in-batch naming collision does not look clear", () => {
  const candidates = demoCandidates();
  candidates[2].title = `  ${candidates[1].title}！ `;
  const d = screenBatch(candidates);
  assert.equal(d.selectedId, null);
  assert.ok(get(d, "candidate-b").reasonCodes.includes("NAME_COLLISION_BATCH"));
  assert.ok(get(d, "candidate-c").reasonCodes.includes("NAME_COLLISION_BATCH"));
});

test("reject incomplete, too large, sparse and non-array batches", () => {
  const candidates = demoCandidates();
  invalid(() => screenBatch(candidates.slice(0, 9)), "candidates");
  invalid(() => screenBatch([...candidates, candidates[0]]), "candidates");
  invalid(() => screenBatch({length: 10}), "candidates");
  invalid(() => screenBatch(Array(10)), "candidates[0]");
});

test("reject duplicate identities and trivial normalized pitch/mechanic copies", () => {
  const candidates = demoCandidates();
  byIndex(candidates, 1, {id: candidates[0].id});
  invalid(() => screenBatch(candidates), "candidates[1].id");

  const alternateTitle = demoCandidates();
  byIndex(alternateTitle, 1, {
    pitch: alternateTitle[0].pitch.replace(/。$/, "！"),
    mechanic: `\n${alternateTitle[0].mechanic}\n`,
  });
  invalid(() => screenBatch(alternateTitle), "candidates[1].mechanic");
});

test("source cards and score axes enforce structured evidence", () => {
  const cases = [
    ["source", undefined, "source"],
    ["source.kind", "made_up_kind", "source.kind"],
    ["source.observedAt", "2026-02-30", "source.observedAt"],
    ["source.reference", " \t ", "source.reference"],
    ["source.experiment", "", "source.experiment"],
    ["checks.ip", "unknown", "checks.ip"],
    ["scores.hook", 26, "scores.hook"],
    ["scores.micro", 16.5, "scores.micro"],
    ["scores.retention", "17", "scores.retention"],
    ["scores.feasibility", -1, "scores.feasibility"],
  ];
  for (const [key, value, errorPath] of cases) {
    const candidates = demoCandidates();
    const [field, child] = key.split(".");
    if (child) candidates[0][field][child] = value;
    else candidates[0][field] = value;
    invalid(() => screenBatch(candidates), `candidates[0].${errorPath}`);
  }
});

test("screening does not mutate the submitted batch; demo cases are independent", () => {
  const candidates = demoCandidates();
  for (const candidate of candidates) {
    Object.freeze(candidate.source);
    Object.freeze(candidate.checks);
    Object.freeze(candidate.scores);
    Object.freeze(candidate);
  }
  Object.freeze(candidates);
  const original = structuredClone(candidates);
  screenBatch(candidates);
  assert.deepEqual(candidates, original);
  demoCandidates()[0].scores.hook = 0;
  assert.equal(demoCandidates()[0].scores.hook, 25);
});
