import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { runProbe } from '../graybox/probe.mjs';
import { validateSeed } from '../graybox/engine.mjs';

export const LEASE_MS = 60_000;
export const MAX_RUNTIME_MS = 180_000;
export const MAX_ATTEMPTS = 3;
export const MAX_RESULT_BYTES = 16 * 1024;
const BLUEPRINT = 'graybox-probe';
const HASH = /^[0-9a-f]{64}$/;
const TOKEN = /^[\w-]{43}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const OPERATOR = new Set(['owner', 'admin', 'operator']);
const WORKER = new Set(['worker', 'runner']);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const hash = value => createHash('sha256').update(value).digest('hex');

function canonicalJson(root, capacity = MAX_RESULT_BYTES) {
  let budget = capacity;
  const append = text => {
    budget -= Buffer.byteLength(text);
    if (budget < 0) throw new RangeError('payload is too large');
    return text;
  };
  function encode(value, depth = 0) {
    if (depth > 16) throw new RangeError('JSON nesting limit');
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return append(JSON.stringify(value));
    if (typeof value === 'number' && Number.isFinite(value)) return append(JSON.stringify(value));
    if (Array.isArray(value)) {
      if (value.length > 4096) throw new RangeError('array length limit');
      let text = append('[');
      for (let i = 0; i < value.length; i++) {
        if (!own(value, i)) throw new TypeError('sparse list');
        if (i) text += append(',');
        text += encode(value[i], depth+1);
      }
      return text + append(']');
    }
    if (typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      let text = append('{');
      const keys = Object.keys(value).sort();
      for (let i = 0; i < keys.length; i++) {
        if (i) text += append(',');
        const key = keys[i], descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !own(descriptor, 'value')) throw new TypeError('JSON accessor');
        text += append(JSON.stringify(key)) + append(':') + encode(descriptor.value, depth+1);
      }
      return text + append('}');
    }
    throw new TypeError('not a JSON value');
  }
  return encode(root);
}

export const digestJson = value => hash(canonicalJson(value));
const compareHash = (a, b) => HASH.test(a) && HASH.test(b)
  && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const operator = ctx => {
  if (!OPERATOR.has(ctx.actor.role)) ctx.fail('RUNNER_ROLE_REQUIRED', 'Runner operator permission is required.', 403);
};
const worker = ctx => {
  if (!WORKER.has(ctx.actor.role)) ctx.fail('RUNNER_ROLE_REQUIRED', 'Runner worker permission is required.', 403);
};
const stringId = value => typeof value === 'string' && ID.test(value);
const safeHash = value => typeof value === 'string' && HASH.test(value);
function requireId(ctx, value, name) {
  if (!stringId(value)) ctx.fail('RUNNER_BAD_INPUT', `${name} is not valid.`, 400);
  return value;
}

/** Installs tenant-scoped state. Request handlers must run in the caller's write transaction. */
export function install(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commercial_runner_nodes(
      tenant_id TEXT NOT NULL, runner_id TEXT NOT NULL, worker_user_id TEXT NOT NULL,
      epoch INTEGER NOT NULL CHECK(epoch > 0), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      registered_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_id,runner_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS commercial_runner_jobs(
      tenant_id TEXT NOT NULL, job_id TEXT NOT NULL, state TEXT NOT NULL
        CHECK(state IN ('QUEUED','RUNNING','COMPLETE','INFRA_FAILED')),
      input_json TEXT NOT NULL, input_sha256 TEXT NOT NULL, queued_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL CHECK(attempts BETWEEN 0 AND 3),
      runner_id TEXT, runner_epoch INTEGER, lease_token_hash TEXT, claimed_at INTEGER, lease_expires_at INTEGER,
      result_json TEXT, result_sha256 TEXT, last_infra_reason TEXT,
      artifact_bound INTEGER NOT NULL DEFAULT 0 CHECK(artifact_bound IN (0,1)),
      PRIMARY KEY (tenant_id,job_id),
      FOREIGN KEY (tenant_id,runner_id) REFERENCES commercial_runner_nodes(tenant_id,runner_id),
      CHECK(
        (state = 'RUNNING' AND runner_id IS NOT NULL AND runner_epoch IS NOT NULL AND lease_token_hash IS NOT NULL
           AND claimed_at IS NOT NULL AND lease_expires_at IS NOT NULL)
        OR
        (state <> 'RUNNING' AND runner_epoch IS NULL AND lease_token_hash IS NULL
           AND claimed_at IS NULL AND lease_expires_at IS NULL)
      ),
      CHECK((state = 'COMPLETE' AND result_json IS NOT NULL AND result_sha256 IS NOT NULL)
         OR (state <> 'COMPLETE' AND result_json IS NULL AND result_sha256 IS NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS commercial_runner_ready_queue
      ON commercial_runner_jobs(tenant_id,state,queued_at,job_id);
    CREATE INDEX IF NOT EXISTS commercial_runner_assigned_jobs
      ON commercial_runner_jobs(tenant_id,runner_id,state);
    CREATE TABLE IF NOT EXISTS commercial_runner_events(
      seq INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL,
      action TEXT NOT NULL, created_at INTEGER NOT NULL, attempt INTEGER NOT NULL, note TEXT,
      FOREIGN KEY (tenant_id,job_id) REFERENCES commercial_runner_jobs(tenant_id,job_id)
    ) STRICT;
  `);
  if (!db.prepare('PRAGMA table_info(commercial_runner_jobs)').all().some(column => column.name === 'artifact_bound')) {
    db.exec('ALTER TABLE commercial_runner_jobs ADD COLUMN artifact_bound INTEGER NOT NULL DEFAULT 0 CHECK(artifact_bound IN (0,1))');
  }
}

function normalizeInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.kind !== BLUEPRINT) {
    throw new TypeError('unapproved job kind');
  }
  const { projectId, versionId, buildSha256, seed } = value;
  if (!stringId(projectId) || !stringId(versionId) || !safeHash(buildSha256)) throw new TypeError('invalid project manifest');
  if (Object.keys(value).sort().join(',') !== 'buildSha256,kind,projectId,seed,versionId') {
    throw new TypeError('unexpected input fields');
  }
  validateSeed(seed);
  return { kind: BLUEPRINT, projectId, versionId, buildSha256, seed };
}

function expectedResult(input) {
  return {
    kind: 'trusted-builtin-probe-v1',
    immutableInput: input,
    evidence: runProbe(input.seed),
  };
}

/** Worker-side harness for the sole built-in. Never evaluates caller code or shell commands. */
export function runTrustedJob({ input: rawInput, inputSha256 }) {
  const input = normalizeInput(rawInput);
  if (!safeHash(inputSha256) || !compareHash(inputSha256, digestJson(input))) throw new Error('input digest mismatch');
  const result = expectedResult(input);
  return { result, resultSha256: digestJson(result) };
}

function event(ctx, job, action, note = null) {
  ctx.db.prepare('INSERT INTO commercial_runner_events(tenant_id,job_id,action,created_at,attempt,note) VALUES(?,?,?,?,?,?)')
    .run(ctx.actor.tenantId, job.job_id, action, ctx.now, job.attempts, note);
}

function listNode(row) {
  return { runnerId: row.runner_id, workerUserId: row.worker_user_id, epoch: row.epoch, enabled: !!row.enabled };
}
function listJob(row, now) {
  return { jobId: row.job_id, state: row.state, attempts: row.attempts, inputSha256: row.input_sha256,
    resultSha256: row.result_sha256, runnerId: row.runner_id, leaseExpiresAt: row.lease_expires_at,
    leaseExpired: row.lease_expires_at !== null && now >= row.lease_expires_at,
    lastInfraReason: row.last_infra_reason, queuedAt: row.queued_at, updatedAt: row.updated_at };
}

function readRunner(ctx, runnerId, requireAssigned = false) {
  requireId(ctx, runnerId, 'runnerId');
  const row = ctx.db.prepare('SELECT * FROM commercial_runner_nodes WHERE tenant_id=? AND runner_id=?')
    .get(ctx.actor.tenantId, runnerId);
  if (!row || (requireAssigned && row.worker_user_id !== ctx.actor.userId)) {
    ctx.fail('RUNNER_NOT_FOUND', 'Runner not found for this actor.', 404);
  }
  if (requireAssigned && !row.enabled) ctx.fail('RUNNER_DISABLED', 'Runner is disabled.', 403);
  return row;
}
function readJob(ctx, jobId) {
  requireId(ctx, jobId, 'jobId');
  const row = ctx.db.prepare('SELECT * FROM commercial_runner_jobs WHERE tenant_id=? AND job_id=?')
    .get(ctx.actor.tenantId, jobId);
  if (!row) ctx.fail('RUNNER_JOB_NOT_FOUND', 'Runner job not found.', 404);
  return row;
}
function stableInput(ctx, row) {
  try {
    const input = normalizeInput(JSON.parse(row.input_json));
    if (compareHash(row.input_sha256, digestJson(input))) return input;
  } catch { /* Invalid persistent input always fails closed. */ }
  ctx.fail('RUNNER_INPUT_INTEGRITY', 'Stored runner input could not be verified.', 500);
}
function verifyKnownInputIfAvailable(ctx, input) {
  // The optional integration hook validates platform ownership and artifact availability.
  if (typeof ctx.verifyRunnerInput !== 'function') return false;
  if (ctx.verifyRunnerInput(input, ctx.actor) !== true) {
    ctx.fail('RUNNER_INPUT_NOT_AUTHORIZED', 'This tenant cannot dispatch the requested build.', 403);
  }
  return true;
}

function register(ctx, body) {
  operator(ctx);
  const runnerId = requireId(ctx, body.runnerId, 'runnerId');
  const workerUserId = requireId(ctx, body.workerUserId, 'workerUserId');
  const changed = ctx.db.prepare('INSERT INTO commercial_runner_nodes VALUES(?,?,?,1,1,?) ON CONFLICT DO NOTHING')
    .run(ctx.actor.tenantId, runnerId, workerUserId, ctx.now);
  if (!changed.changes) ctx.fail('RUNNER_REGISTERED', 'Runner identifier already exists.', 409);
  return { runner: listNode(readRunner(ctx, runnerId)) };
}

function enqueue(ctx, body) {
  operator(ctx);
  const jobId = requireId(ctx, body.jobId, 'jobId');
  if (body.trust !== 'builtin' || body.input?.kind !== BLUEPRINT) {
    ctx.fail('RUNNER_ISOLATION_REQUIRED', 'External work requires a separately verified isolation pool.', 409);
  }
  let input;
  try { input = normalizeInput(body.input); }
  catch { ctx.fail('RUNNER_BAD_INPUT', 'Invalid built-in job manifest.', 400); }
  verifyKnownInputIfAvailable(ctx, input);
  const inputJson = canonicalJson(input);
  const changed = ctx.db.prepare(`INSERT INTO commercial_runner_jobs
    (tenant_id,job_id,state,input_json,input_sha256,queued_at,updated_at,attempts)
    VALUES(?,?,'QUEUED',?,?,?,?,0) ON CONFLICT DO NOTHING`)
    .run(ctx.actor.tenantId, jobId, inputJson, hash(inputJson), ctx.now, ctx.now);
  if (!changed.changes) ctx.fail('RUNNER_JOB_EXISTS', 'This job identifier already exists.', 409);
  const job = readJob(ctx, jobId);
  event(ctx, job, 'ENQUEUED');
  return { job: listJob(job, ctx.now) };
}

function finishInfrastructure(ctx, job, reason, action) {
  const state = job.attempts >= MAX_ATTEMPTS ? 'INFRA_FAILED' : 'QUEUED';
  ctx.db.prepare(`UPDATE commercial_runner_jobs
    SET state=?, updated_at=?, last_infra_reason=?, runner_id=NULL, runner_epoch=NULL,
      lease_token_hash=NULL, claimed_at=NULL, lease_expires_at=NULL
    WHERE tenant_id=? AND job_id=? AND state='RUNNING' AND attempts=?`)
    .run(state, ctx.now, reason, ctx.actor.tenantId, job.job_id, job.attempts);
  event(ctx, job, action, reason);
  return { job: listJob(readJob(ctx, job.job_id), ctx.now) };
}

function sweepExpired(ctx) {
  const expired = ctx.db.prepare(`SELECT * FROM commercial_runner_jobs
    WHERE tenant_id=? AND state='RUNNING' AND lease_expires_at<=? ORDER BY lease_expires_at LIMIT 100`)
    .all(ctx.actor.tenantId, ctx.now);
  for (const job of expired) finishInfrastructure(ctx, job, 'lease_expired', 'EXPIRED');
}

function claim(ctx, body) {
  worker(ctx);
  const node = readRunner(ctx, body.runnerId, true);
  sweepExpired(ctx);
  const active = ctx.db.prepare(`SELECT 1 FROM commercial_runner_jobs
    WHERE tenant_id=? AND runner_id=? AND state='RUNNING' LIMIT 1`).get(ctx.actor.tenantId, node.runner_id);
  if (active) ctx.fail('RUNNER_BUSY', 'Runner already holds a live job.', 409);
  const queued = ctx.db.prepare(`SELECT * FROM commercial_runner_jobs
    WHERE tenant_id=? AND state='QUEUED' AND attempts<? ORDER BY queued_at,job_id LIMIT 1`)
    .get(ctx.actor.tenantId, MAX_ATTEMPTS);
  if (!queued) return { job: null };
  const input = stableInput(ctx, queued);
  verifyKnownInputIfAvailable(ctx, input);
  const token = randomBytes(32).toString('base64url');
  const expiresAt = ctx.now + LEASE_MS;
  const changed = ctx.db.prepare(`UPDATE commercial_runner_jobs
    SET state='RUNNING', attempts=attempts+1, runner_id=?, runner_epoch=?, lease_token_hash=?,
        claimed_at=?, lease_expires_at=?, updated_at=?
    WHERE tenant_id=? AND job_id=? AND state='QUEUED' AND attempts=?`)
    .run(node.runner_id, node.epoch, hash(token), ctx.now, expiresAt, ctx.now,
      ctx.actor.tenantId, queued.job_id, queued.attempts);
  if (!changed.changes) ctx.fail('RUNNER_CLAIM_CONFLICT', 'Job was claimed already.', 409);
  const row = readJob(ctx, queued.job_id);
  event(ctx, row, 'CLAIMED');
  return { job: { jobId: row.job_id, input, inputSha256: row.input_sha256,
    lease: { token, epoch: row.attempts, runnerEpoch: node.epoch, expiresAt } } };
}

function lease(ctx, body) {
  worker(ctx);
  const node = readRunner(ctx, body.runnerId, true);
  const row = readJob(ctx, body.jobId);
  if (!Number.isSafeInteger(body.epoch) || !Number.isSafeInteger(body.runnerEpoch) ||
      typeof body.token !== 'string' || !TOKEN.test(body.token) || !safeHash(body.inputSha256)) {
    ctx.fail('RUNNER_BAD_INPUT', 'Lease proof is malformed.', 400);
  }
  if (row.state !== 'RUNNING' || row.runner_id !== node.runner_id || row.attempts !== body.epoch
      || row.runner_epoch !== body.runnerEpoch || node.epoch !== body.runnerEpoch
      || !compareHash(row.lease_token_hash, hash(body.token))) {
    ctx.fail('RUNNER_STALE_LEASE', 'This lease has been superseded.', 409);
  }
  if (ctx.now >= row.lease_expires_at) ctx.fail('RUNNER_LEASE_EXPIRED', 'Lease has expired.', 409);
  const input = stableInput(ctx, row);
  if (!compareHash(row.input_sha256, body.inputSha256)) ctx.fail('RUNNER_INPUT_MISMATCH', 'Incorrect immutable input digest.', 409);
  const artifactBound = verifyKnownInputIfAvailable(ctx, input);
  return { row, input, artifactBound };
}

function renew(ctx, body) {
  const { row } = lease(ctx, body);
  const expiresAt = Math.min(row.claimed_at + MAX_RUNTIME_MS,
    Math.max(row.lease_expires_at, ctx.now + LEASE_MS));
  ctx.db.prepare('UPDATE commercial_runner_jobs SET lease_expires_at=?,updated_at=? WHERE tenant_id=? AND job_id=?')
    .run(expiresAt, ctx.now, ctx.actor.tenantId, row.job_id);
  event(ctx, row, 'RENEWED');
  return { jobId: row.job_id, expiresAt, epoch: row.attempts, runnerEpoch: row.runner_epoch };
}

function complete(ctx, body) {
  const { row, input, artifactBound } = lease(ctx, body);
  let actual;
  try { actual = canonicalJson(body.result); }
  catch { ctx.fail('RUNNER_BAD_RESULT', 'Return a small JSON result.', 400); }
  const actualSha256 = hash(actual);
  if (!safeHash(body.resultSha256) || !compareHash(actualSha256, body.resultSha256)) {
    ctx.fail('RUNNER_RESULT_DIGEST', 'Returned result does not match its digest.', 409);
  }
  // Reconstruct this one trusted built-in, without eval, imports from a
  // request, shell, or tenant scripts. Digest matching alone is not proof.
  if (!compareHash(actualSha256, digestJson(expectedResult(input)))) {
    ctx.fail('RUNNER_RESULT_NOT_VERIFIED', 'Returned result does not replay under the expected input.', 409);
  }
  ctx.db.prepare(`UPDATE commercial_runner_jobs SET state='COMPLETE',result_json=?,result_sha256=?,updated_at=?,artifact_bound=?,
    runner_epoch=NULL,lease_token_hash=NULL,claimed_at=NULL,lease_expires_at=NULL
    WHERE tenant_id=? AND job_id=?`)
    .run(actual, actualSha256, ctx.now, Number(artifactBound), ctx.actor.tenantId, row.job_id);
  event(ctx, row, 'BUILTIN_RESULT_VERIFIED', actualSha256);
  return { job: listJob(readJob(ctx, row.job_id), ctx.now), resultSha256: actualSha256 };
}

function retry(ctx, body) {
  const { row } = lease(ctx, body);
  const reason = body.reason ?? 'runner_failure';
  if (!['runner_failure','unavailable','timeout','collector_failure'].includes(reason)) {
    ctx.fail('RUNNER_BAD_INPUT', 'Use a recognized infrastructure reason.', 400);
  }
  return finishInfrastructure(ctx, row, reason, 'RETRY_INFRA');
}

function fence(ctx, body) {
  operator(ctx);
  const node = readRunner(ctx, body.runnerId);
  if (body.disable !== undefined && typeof body.disable !== 'boolean') ctx.fail('RUNNER_BAD_INPUT', 'disable must be boolean.', 400);
  ctx.db.prepare('UPDATE commercial_runner_nodes SET epoch=epoch+1,enabled=? WHERE tenant_id=? AND runner_id=?')
    .run(body.disable ? 0 : node.enabled, ctx.actor.tenantId, node.runner_id);
  const jobs = ctx.db.prepare(`SELECT * FROM commercial_runner_jobs
    WHERE tenant_id=? AND runner_id=? AND state='RUNNING'`).all(ctx.actor.tenantId, node.runner_id);
  for (const job of jobs) finishInfrastructure(ctx, job, 'runner_fenced', 'FENCED');
  return { runner: listNode(readRunner(ctx, node.runner_id)), fencedJobs: jobs.length };
}

function list(ctx) {
  operator(ctx);
  const runners = ctx.db.prepare(`SELECT * FROM commercial_runner_nodes
    WHERE tenant_id=? ORDER BY runner_id LIMIT 100`).all(ctx.actor.tenantId).map(listNode);
  const jobs = ctx.db.prepare(`SELECT * FROM commercial_runner_jobs
    WHERE tenant_id=? ORDER BY queued_at DESC,job_id DESC LIMIT 100`).all(ctx.actor.tenantId).map(row => listJob(row,ctx.now));
  return { runners, jobs };
}
function get(ctx, body) {
  operator(ctx);
  const row = readJob(ctx, body.jobId);
  const history = ctx.db.prepare(`SELECT action,created_at,attempt,note FROM commercial_runner_events
    WHERE tenant_id=? AND job_id=? ORDER BY seq LIMIT 100`).all(ctx.actor.tenantId, row.job_id);
  return { job: { ...listJob(row, ctx.now), input: stableInput(ctx,row),
    result: row.result_json === null ? null : JSON.parse(row.result_json) }, history };
}

const commands = new Map(Object.entries({
  'runner.register': register, 'runner.enqueue': enqueue, 'runner.claim': claim, 'runner.renew': renew,
  'runner.complete': complete, 'runner.retry': retry, 'runner.retry-infra': retry, 'runner.fence': fence,
  'runner.list': list, 'runner.get': get,
}));

export function handle(ctx, action, body = {}) {
  const command = commands.get(action);
  if (!command) ctx.fail('RUNNER_ACTION_NOT_FOUND','Unknown runner action.',404);
  if (!body || typeof body !== 'object' || Array.isArray(body)) ctx.fail('RUNNER_BAD_INPUT','Use an object payload.',400);
  if (!stringId(ctx.actor?.tenantId) || !stringId(ctx.actor?.userId)) ctx.fail('RUNNER_AUTH_REQUIRED','Runner identity is required.',401);
  if (!Number.isSafeInteger(ctx.now) || ctx.now < 0 || ctx.now > Number.MAX_SAFE_INTEGER - MAX_RUNTIME_MS) {
    ctx.fail('RUNNER_CLOCK','Runner clock is not valid.',500);
  }
  return command(ctx, body);
}

/**
 * Internal evidence resolver. Provide the tenant to avoid collisions and
 * never use this result as a generic build certificate or a player trace.
 */
export function lookupResult(db, jobId, tenantId) {
  if (!stringId(jobId) || (tenantId !== undefined && !stringId(tenantId))) return null;
  const query = `SELECT j.*, n.worker_user_id FROM commercial_runner_jobs j LEFT JOIN commercial_runner_nodes n
    ON n.tenant_id=j.tenant_id AND n.runner_id=j.runner_id WHERE j.job_id=?`;
  const rows = tenantId === undefined
    ? db.prepare(query + ' LIMIT 2').all(jobId)
    : db.prepare(query + ' AND j.tenant_id=? LIMIT 1').all(jobId, tenantId);
  if (rows.length !== 1 || rows[0].state !== 'COMPLETE' || !rows[0].worker_user_id) return null;
  const row = rows[0];
  try {
    const input = normalizeInput(JSON.parse(row.input_json));
    const result = expectedResult(input);
    if (!compareHash(row.input_sha256, digestJson(input)) ||
        !compareHash(row.result_sha256, hash(row.result_json)) ||
        !compareHash(row.result_sha256, digestJson(result))) return null;
    return {
      tenantId: row.tenant_id, projectId: input.projectId, versionId: input.versionId, jobId,
      state: 'SUCCEEDED', kind: result.kind, artifactBound: !!row.artifact_bound, probePassed: result.evidence.pass,
      buildSha256: input.buildSha256, evidenceSha256: row.result_sha256, rulesetId: result.evidence.rulesetId,
      inputSha256: row.input_sha256, completedBy: row.worker_user_id, runnerId: row.runner_id,
      completedAt: row.updated_at,
    };
  } catch { return null; }
}
