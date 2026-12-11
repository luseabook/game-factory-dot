import {createHash} from "node:crypto";

export const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const isId = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value);
export const isText = (value, max = 1000) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
export const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const numeric = (v, min, max) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const avg = arr => arr.reduce((a,b) => a + b, 0) / arr.length;

export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (isObject(value)) return "{" + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ":" + canonical(value[key])
  ).join(",") + "}";
  const typed = JSON.stringify(value);
  if (typed === undefined) throw new TypeError("Value is not JSON");
  return typed;
}

export const digest = value => createHash("sha256").update(canonical(value)).digest("hex");

function ensure(ok, fail, message) {
  if (!ok) fail("PRODUCTION_INVALID_EVIDENCE", message, 422);
}
function reference(value, fail, label) {
  ensure(isText(value, 500), fail, label + "需要可核对的证据引用");
}
function hash(value, fail, label) {
  ensure(isHash(value), fail, label + "需要小写 SHA-256");
}

function pathResult(input, options, fail) {
  ensure(isObject(input) && options.includes(input.choice) &&
    integer(input.progress, -1000000, 1000000), fail, "动作结果需要选项及固定量尺的整数净进展");
  hash(input.evidenceSha256, fail, "动作结果");
  return {choice: input.choice, progress: input.progress, evidenceSha256: input.evidenceSha256};
}

export function readGraybox(proof, fail) {
  ensure(isObject(proof), fail, "缺少灰盒证据");
  hash(proof.artifactSha256, fail, "灰盒构建");
  reference(proof.reference, fail, "灰盒记录");
  const options = proof.options;
  ensure(Array.isArray(options) && options.length === 2 && options.every(isId) &&
    options[0] !== options[1], fail, "需要两个不同的可执行选择");
  ensure(Array.isArray(proof.scenarios) && proof.scenarios.length >= 2 &&
    proof.scenarios.length <= 8, fail, "需要 2–8 种受控局势");
  const ids = new Set(), inits = new Set(), expected = new Set();
  const scenarios = proof.scenarios.map(row => {
    ensure(isObject(row) && isId(row.id) && !ids.has(row.id) &&
      integer(row.seed, 0, 4294967295) && options.includes(row.expected), fail, "灰盒局势、种子或预期选择不合法");
    hash(row.initialSha256, fail, "局势初态");
    hash(row.controlsSha256, fail, "局势等量输入与可见信息");
    ensure(!inits.has(row.initialSha256), fail, "不能把同一初态当两种局势");
    ids.add(row.id);
    inits.add(row.initialSha256);
    expected.add(row.expected);
    ensure(Array.isArray(row.fixed) && row.fixed.length === 2, fail, "局势缺两种固定策略");
    const fixed = row.fixed.map(result => pathResult(result, options, fail));
    ensure(fixed[0].choice !== fixed[1].choice, fail, "固定策略必须分别执行两个选择");
    const adaptive = pathResult(row.adaptive, options, fail);
    ensure(new Set([fixed[0].evidenceSha256, fixed[1].evidenceSha256, adaptive.evidenceSha256]).size === 3,
      fail, "固定和情境策略需要三份独立输入证据");
    const best = fixed.find(result => result.choice === row.expected);
    const other = fixed.find(result => result.choice !== row.expected);
    const pass = best.progress > other.progress && adaptive.choice === row.expected &&
      adaptive.progress === best.progress;
    return {
      id: row.id, seed: row.seed, initialSha256: row.initialSha256,
      controlsSha256: row.controlsSha256, expected: row.expected,
      fixed, adaptive, pass, delta: best.progress - other.progress,
    };
  });
  ensure(expected.size === 2, fail, "预登记局势必须各奖励不同选择");
  return {
    kind: "REVIEWER_ATTESTED",
    artifactSha256: proof.artifactSha256, reference: proof.reference.trim(),
    options: [...options], scenarios, pass: scenarios.every(row => row.pass),
  };
}

export function readLedger(value, fail) {
  ensure(isObject(value), fail, "缺少制作人账本");
  ensure(isId(value.rulesetId), fail, "rulesetId 不合法");
  const hasCommit = value.sourceCommit !== undefined && value.sourceCommit !== null;
  const hasDigest = value.sourceDigest !== undefined && value.sourceDigest !== null;
  ensure(hasCommit !== hasDigest, fail, "sourceCommit 和 sourceDigest 只能指定一种来源");
  if (hasCommit) {
    ensure(typeof value.sourceCommit === "string" && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(value.sourceCommit),
      fail, "sourceCommit 要求完整 Git 提交摘要");
  } else hash(value.sourceDigest, fail, "蓝图规范");
  const qualityScope = value.qualityScope ?? (hasDigest ? "INTERNAL_H5" : "COMMERCIAL_REVIEW");
  ensure(["INTERNAL_H5","COMMERCIAL_REVIEW"].includes(qualityScope), fail, "未知终评用途");
  hash(value.artifactSha256, fail, "锁定账本");
  for (const key of ["objective", "unit", "coreLoop", "reference"]) {
    ensure(isText(value[key], key === "coreLoop" ? 1500 : 500), fail, `账本需要 ${key}`);
  }
  ensure(value.mode === "ORIGINAL" || value.mode === "RESKIN", fail, "账本需要原创/换皮类别");
  ensure(Array.isArray(value.seeds) && value.seeds.length === 3, fail, "预登记三局种子");
  const used = new Set(), scenes = new Set();
  const seeds = value.seeds.map(row => {
    ensure(isObject(row) && integer(row.seed, 0, 4294967295) && isId(row.scenario) &&
      !used.has(row.seed), fail, "种子必须合法且互异");
    hash(row.initialSha256, fail, "预登记存档");
    used.add(row.seed);
    scenes.add(row.scenario);
    return {seed: row.seed, scenario: row.scenario, initialSha256: row.initialSha256};
  });
  ensure(scenes.size >= 2, fail, "预登记样本至少覆盖两种局势");
  return {
    kind: "REVIEWER_ATTESTED",
    rulesetId: value.rulesetId,
    sourceCommit: hasCommit ? value.sourceCommit : null,
    sourceDigest: hasDigest ? value.sourceDigest : null,
    qualityScope,
    objective: value.objective.trim(),
    unit: value.unit.trim(),
    coreLoop: value.coreLoop.trim(),
    reference: value.reference.trim(),
    artifactSha256: value.artifactSha256,
    mode: value.mode, seeds,
  };
}

export const QUALITY_GATES = Object.freeze([
  "build_stability", "strategy_reversal", "bot_protocol", "third_level_no_ads",
  "first_reward", "feedback", "cross_run_growth", "visual_completeness",
  "licensing", "platform_compliance",
]);
export const SCORE_AXES = Object.freeze({
  depth: Object.freeze([20, 30]), juice: Object.freeze([16, 25]),
  flow: Object.freeze([13, 20]), visual: Object.freeze([17, 25]),
});

export function qualityGatesFor(ledger) {
  const base = ledger.qualityScope === "INTERNAL_H5" ?
    QUALITY_GATES.filter(key => key !== "platform_compliance") : [...QUALITY_GATES];
  return ledger.mode === "RESKIN" ? [...base, "reskin_audit"] : base;
}

export function readQuality(value, ledger, fail, sampleCount=3) {
  ensure(isObject(value) && ["SCORED","DECISIVE_FAILURE","INFRA_FAILURE"].includes(value.kind), fail, "未知终评类型");
  hash(value.evidenceSha256, fail, "同包证据清单");
  reference(value.reference, fail, "终评");
  ensure(isText(value.reason, 1000), fail, "终评需要理由");
  const common = {kind: value.kind, source: "REVIEWER_ATTESTED", evidenceSha256: value.evidenceSha256,
    reference: value.reference.trim(), reason: value.reason.trim(),
    qualityScope: ledger.qualityScope ?? "COMMERCIAL_REVIEW",
    externalReleaseStatus: "UNVERIFIED"};
  const keys = qualityGatesFor(ledger);
  if (value.kind === "DECISIVE_FAILURE") {
    ensure(keys.includes(value.failedGate), fail, "决定性质量失败需指明适用的失败门槛");
    hash(value.failureEvidenceSha256, fail, "已复核质量失败");
    return {...common, failures: [value.failedGate], failureEvidenceSha256: value.failureEvidenceSha256,
      scores: null, total: null, pass: false};
  }
  if (value.kind === "INFRA_FAILURE") {
    ensure(value.failedGate === undefined && value.failureEvidenceSha256 === undefined &&
      value.scores === undefined && value.gates === undefined && value.metrics === undefined,
      fail, "采证故障不能同时携带已测质量失败或分数");
    return {...common, failures: [], scores: null, total: null, pass: false};
  }

  ensure(isObject(value.scores) && isObject(value.gates) && isObject(value.metrics),
    fail, "完整终评需要四项分数、门槛证据与量尺观测");
  ensure(Object.keys(value.gates).every(key=>keys.includes(key)),
    fail, "证据包含不属于本次终评范围的门槛");
  const scores = {}, gates = {}, failures = [];
  for (const [key,[min,max]] of Object.entries(SCORE_AXES)) {
    const score = value.scores[key];
    ensure(integer(score, 0, max), fail, `分项 ${key} 超出范围 0–${max}`);
    scores[key] = score;
    if (score < min) failures.push(`score_${key}`);
  }
  const total = Object.values(scores).reduce((a,b) => a+b, 0);
  if (total < 82) failures.push("score_total");
  for (const key of keys) {
    const g = value.gates[key];
    ensure(isObject(g) && typeof g.pass === "boolean", fail, `缺门槛 ${key}`);
    hash(g.evidenceSha256, fail, `门槛 ${key}`);
    gates[key] = {pass: g.pass, evidenceSha256: g.evidenceSha256};
    if (!g.pass) failures.push(key);
  }
  const m = value.metrics;
  ensure(integer(m.idleWins, 0, sampleCount), fail, `挂机胜场需要来自 ${sampleCount} 局样本`);
  ensure(numeric(m.firstRewardSeconds, 0, 3600), fail, "首奖时间无效");
  const progress = key => {
    const list = m[key];
    ensure(Array.isArray(list) && list.length === sampleCount &&
      list.every(value => integer(value, -1000000, 1000000)), fail, `${key} 需要 ${sampleCount} 局有符号净进展`);
    return [...list];
  };
  const skill = progress("skillNetProgress"), random = progress("randomNetProgress");
  const skillRatio = avg(skill) / Math.max(1, avg(random));
  if (m.idleWins !== 0) failures.push("idle_won");
  if (m.firstRewardSeconds > 10) failures.push("first_reward_slow");
  if (skillRatio < 1.6) failures.push("skill_ratio");
  if (ledger.mode === "RESKIN") {
    ensure(isObject(m.reskin) && numeric(m.reskin.codeJaccard, 0, 1) &&
      numeric(m.reskin.reusedMediaRatio, 0, 1) &&
      integer(m.reskin.parentResidues, 0, 1000000), fail, "换皮需要相似度、素材覆盖率与残留数");
    if (m.reskin.codeJaccard > 0.38 || m.reskin.reusedMediaRatio > 0.10 || m.reskin.parentResidues !== 0) {
      failures.push("reskin_threshold");
    }
  }
  return {...common, scores, total, gates, failures, pass: failures.length === 0,
    metrics: {idleWins: m.idleWins, firstRewardSeconds: m.firstRewardSeconds,
      skillNetProgress: skill, randomNetProgress: random, skillRatio,
      ...(ledger.mode === "RESKIN" ? {reskin: {
        codeJaccard: m.reskin.codeJaccard,
        reusedMediaRatio: m.reskin.reusedMediaRatio,
        parentResidues: m.reskin.parentResidues,
      }} : {}),
    }};
}
