export const GREENLIGHT_RULESET_ID = "greenlight-v0.1-eligibility-first";
export const GREENLIGHT_POLICY = Object.freeze({
  batchSize: 10,
  minimumTotal: 85,
  minimumMicro: 16,
  criterionMaximum: 25,
});

const criteria = ["hook", "micro", "retention", "feasibility"];
const checkKeys = ["ip", "name", "template"];
const checkStates = new Set(["clear", "blocked", "pending"]);
const sourceKinds = new Set(["player_signal", "mechanic_sample", "original_hypothesis"]);
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export class GreenlightInputError extends TypeError {
  constructor(path, detail) {
    super(`${path}: ${detail}`);
    this.name = "GreenlightInputError";
    this.code = "GREENLIGHT_INVALID_BATCH";
    this.path = path;
  }
}

function requireObject(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GreenlightInputError(path, "expected an object");
  }
}

function requireString(value, path, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new GreenlightInputError(path, `expected non-empty text up to ${max} UTF-16 units`);
  }
}

function canonicalText(value) {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ")
    .replace(/\s*([.,!?;:，。！？；：])\s*/gu, "$1")
    .replace(/[.!?。！？]+$/u, "");
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function validateCandidate(candidate, i) {
  const path = `candidates[${i}]`;
  requireObject(candidate, path);
  if (typeof candidate.id !== "string" || !idPattern.test(candidate.id)) {
    throw new GreenlightInputError(`${path}.id`, "expected 1–80 ASCII letters, digits, dots, underscores or hyphens");
  }
  for (const [field, max] of [["title", 80], ["pitch", 600], ["mechanic", 700]]) {
    requireString(candidate[field], `${path}.${field}`, max);
  }

  const source = candidate.source;
  requireObject(source, `${path}.source`);
  if (!sourceKinds.has(source.kind)) {
    throw new GreenlightInputError(`${path}.source.kind`, "expected player_signal, mechanic_sample or original_hypothesis");
  }
  if (!validDate(source.observedAt)) {
    throw new GreenlightInputError(`${path}.source.observedAt`, "expected a real calendar date (YYYY-MM-DD)");
  }
  for (const field of ["reference", "observation", "assumption", "experiment"]) {
    requireString(source[field], `${path}.source.${field}`, 1200);
  }

  requireObject(candidate.checks, `${path}.checks`);
  for (const field of checkKeys) {
    if (!checkStates.has(candidate.checks[field])) {
      throw new GreenlightInputError(`${path}.checks.${field}`, "expected clear, blocked or pending");
    }
  }

  requireObject(candidate.scores, `${path}.scores`);
  for (const field of criteria) {
    const value = candidate.scores[field];
    if (!Number.isInteger(value) || value < 0 || value > GREENLIGHT_POLICY.criterionMaximum) {
      throw new GreenlightInputError(`${path}.scores.${field}`, "expected an integer from 0 to 25");
    }
  }
}

function compareId(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Pure, deterministic batch screening. The caller must persist and lock the
 * first selection; a failed graybox does not call this function to backfill.
 * A "clear" check is a supplied reviewer result, not a legal clearance.
 */
export function screenBatch(candidates) {
  if (!Array.isArray(candidates) || candidates.length !== GREENLIGHT_POLICY.batchSize) {
    throw new GreenlightInputError("candidates", "expected exactly 10 submitted candidates");
  }
  const ids = new Set();
  const fingerprints = new Set();
  const nameCounts = new Map();
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    validateCandidate(candidate, i);
    const {id, title, pitch, mechanic} = candidate;
    if (ids.has(id)) throw new GreenlightInputError(`candidates[${i}].id`, "duplicate stable ID");
    ids.add(id);
    const fingerprint = JSON.stringify([canonicalText(pitch), canonicalText(mechanic)]);
    if (fingerprints.has(fingerprint)) {
      throw new GreenlightInputError(`candidates[${i}].mechanic`, "duplicate normalized proposal");
    }
    fingerprints.add(fingerprint);
    const name = canonicalText(title);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }

  const rows = candidates.map(({id, title, checks, scores}) => {
    const total = criteria.reduce((sum, field) => sum + scores[field], 0);
    const micro = scores.micro;
    const reasonCodes = [];
    for (const field of checkKeys) {
      if (checks[field] !== "clear") reasonCodes.push(`${field.toUpperCase()}_${checks[field].toUpperCase()}`);
    }
    if (nameCounts.get(canonicalText(title)) > 1) reasonCodes.push("NAME_COLLISION_BATCH");
    if (total < GREENLIGHT_POLICY.minimumTotal) reasonCodes.push("TOTAL_BELOW_MINIMUM");
    if (micro < GREENLIGHT_POLICY.minimumMicro) reasonCodes.push("MICRO_BELOW_MINIMUM");
    return {id, eligible: reasonCodes.length === 0, total, micro, reasonCodes, rank: null};
  });
  const ranked = rows.filter(row => row.eligible).sort((a, b) =>
    b.total - a.total || b.micro - a.micro || compareId(a, b));
  ranked.forEach((row, index) => { row.rank = index + 1; });
  const selectedId = ranked[0]?.id ?? null;
  return {
    rulesetId: GREENLIGHT_RULESET_ID,
    status: selectedId ? "SELECTED" : "NO_WINNER",
    selectedId,
    candidates: [...ranked, ...rows.filter(row => !row.eligible).sort(compareId)],
  };
}

export {demoCandidates} from "./sample.mjs";
