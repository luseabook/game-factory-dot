import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFactory } from './helpers/harness.mjs';

function expectStatus(response, status, code) {
  assert.equal(response.status, status, JSON.stringify(response.json));
  if (code) assert.equal(response.json.code ?? response.json.error?.code ?? response.json.error, code, JSON.stringify(response.json));
  return response.json;
}

const apiProject = id => `/api/projects/${encodeURIComponent(id)}`;
async function project(factory, id) {
  const { projects } = expectStatus(await factory.get('/api/state'), 200);
  const value = projects.find(item => item.id === id);
  assert.ok(value, `Project ${id} should exist`);
  return value;
}

function total(candidate) { return Object.values(candidate.scores).reduce((sum, value) => sum + value, 0); }

async function addBatch(factory) {
  const { candidates } = expectStatus(await factory.get('/api/demo-candidates'), 200);
  return expectStatus(await factory.post('/api/batches', { candidates }), 201);
}

async function buildAndProbe(factory, projectId, fixture) {
  const path = apiProject(projectId);
  const selected = await project(factory, projectId);
  const build = expectStatus(await factory.post(`${path}/build`, { revision: selected.revision }), 200);
  assert.match(build.build.sha256, /^[0-9a-f]{64}$/u);
  assert.ok(build.build.rulesetId);
  const probe = expectStatus(await factory.post(`${path}/probe`, { revision: build.revision, ...(fixture ? { fixture } : {}) }), 200);
  return { selected, build, probe };
}

async function play(f, projectId, current, buildSha256) {
  const { url } = expectStatus(await f.post(`${apiProject(projectId)}/play-session`, { revision: current.revision }), 200);
  const playUrl = new URL(url, f.origin);
  assert.equal(playUrl.origin, f.expectedPreviewOrigin, 'Playable build has its own origin');
  const page = await f.raw(playUrl);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/u);
  const html = await page.text();
  assert.match(html, /data-testid=["']game-start["']/u);
  const { simulate } = await import('../packages/graybox/engine.mjs');
  const seed = Number(playUrl.searchParams.get('seed'));
  const session = playUrl.searchParams.get('session');
  assert.equal(playUrl.searchParams.get('build'), buildSha256);
  assert.ok(session);
  assert.ok(Number.isSafeInteger(seed));
  const input = { scenario: 'A', seed, action: 'direct' };
  const outcome = simulate(input);
  assert.equal(outcome.won, true);
  const res = await f.raw(new URL('/play/events', playUrl), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: playUrl.origin },
    body: JSON.stringify({ session, buildSha256, ...input, outcome }),
  });
  assert.ok(res.ok, `Scripted API evidence not accepted: ${res.status} ${await res.text()}`);
}

test('filters eligibility before ranking, rejects partial batches, and writes a replay only once', { timeout: 15_000 }, async t => {
  const f = await startFactory();
  t.after(f.stop);
  const { candidates } = expectStatus(await f.get('/api/demo-candidates'), 200);
  assert.equal(candidates.length, 10);
  assert.ok(candidates.find(candidate => total(candidate) === 88 && candidate.scores.micro === 15));
  const eligible = candidates.find(candidate => total(candidate) === 87 && candidate.scores.micro === 17);
  assert.ok(eligible);
  expectStatus(await f.post('/api/batches', { candidates: candidates.slice(0, 9) }), 422, 'BAD_INPUT');
  assert.deepEqual(expectStatus(await f.get('/api/state'), 200).batches, []);

  const key = randomUUID();
  const original = expectStatus(await f.post('/api/batches', { candidates }, { key }), 201);
  const replay = expectStatus(await f.post('/api/batches', { candidates }, { key }), 201);
  assert.deepEqual(replay, original);
  assert.equal(original.result.selectedId, eligible.id);
  const changed = structuredClone(candidates);
  changed[0].title += '（另一个请求）';
  expectStatus(await f.post('/api/batches', { candidates: changed }, { key }), 409, 'IDEMPOTENCY_CONFLICT');
  const { batches, projects } = expectStatus(await f.get('/api/state'), 200);
  assert.equal(batches.length, 1);
  assert.equal(projects.length, 1);
  assert.equal(projects[0].candidateId, eligible.id);

  const none = candidates.map(candidate => ({ ...candidate, scores: { ...candidate.scores, micro: 15 } }));
  const noWinner = expectStatus(await f.post('/api/batches', { candidates: none }), 201);
  assert.equal(noWinner.result.selectedId, null);
  assert.equal(noWinner.projectId, null);
  assert.equal(expectStatus(await f.get('/api/state'), 200).projects.length, 1);
});

test('real build and probe bind to one version, then traced play and a reviewer decision persist', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-retention-'));
  const database = join(dir, 'factory.sqlite');
  const f = await startFactory({ database });
  t.after(async () => { await f.stop(); await rm(dir, { recursive: true, force: true }); });
  const { projectId } = await addBatch(f);
  const path = apiProject(projectId);
  const { selected, build, probe } = await buildAndProbe(f, projectId);
  assert.equal(probe.evidence.pass, true);
  expectStatus(await f.post(`${path}/probe`, { revision: selected.revision }), 409, 'STALE_REVISION');
  const review = { revision: probe.revision, buildSha256: build.build.sha256, decision: 'CONTINUE', reason: '双局势对照通过，完成了一次版本绑定的试玩。' };
  expectStatus(await f.post(`${path}/decision`, { ...review, buildSha256: 'f'.repeat(64) }), 409, 'BUILD_MISMATCH');
  expectStatus(await f.post(`${path}/decision`, review), 409, 'NO_PLAY_EVIDENCE');
  await play(f, projectId, probe, review.buildSha256);
  const ready = await project(f, projectId);
  expectStatus(await f.post(`${path}/decision`, { ...review, revision: ready.revision }), 200);
  const completed = await project(f, projectId);
  assert.equal(completed.build.sha256, build.build.sha256);
  assert.equal(completed.decision.outcome, 'CONTINUE');
  assert.equal(completed.decision.buildSha256, build.build.sha256);
  assert.equal(completed.decision.rulesetId, build.build.rulesetId);
  const journal = expectStatus(await f.get('/api/state'), 200).events;
  assert.ok(journal.some(event => event.type === 'PLAY_TRACE_VERIFIED' && event.projectId === projectId && event.detail?.buildSha256 === build.build.sha256));
  assert.ok(journal.some(event => event.type === 'HUMAN_DECISION' && event.projectId === projectId && event.detail?.evidenceId === completed.decision.evidenceId));

  await f.stop();
  const reopened = await startFactory({ database });
  t.after(reopened.stop);
  const afterRestart = await project(reopened, projectId);
  assert.deepEqual(afterRestart.decision, completed.decision);
  assert.deepEqual(afterRestart.build, completed.build);
});

test('an infrastructure outage retries only collection; quality failure ends this batch with no substitute', { timeout: 20_000 }, async t => {
  const f = await startFactory({ fixtures: true });
  t.after(f.stop);
  const { projectId } = await addBatch(f);
  const path = apiProject(projectId);
  const { build, probe } = await buildAndProbe(f, projectId, 'unavailable');
  assert.equal(probe.state, 'RETRY_INFRA');
  // Probe retry must keep the exact immutable build instead of producing a replacement.
  const retried = expectStatus(await f.post(`${path}/probe`, { revision: probe.revision, fixture: 'quality-failure' }), 200);
  assert.equal(retried.state, 'GRAYBOX_FAILED');
  assert.equal(retried.evidence.pass, false);
  const failed = await project(f, projectId);
  assert.equal(failed.build.sha256, build.build.sha256);
  assert.equal(failed.decision, null);
  expectStatus(await f.post(`${path}/play-session`, { revision: failed.revision }), 409, 'INVALID_STATE');
  expectStatus(await f.post(`${path}/decision`, { revision: failed.revision, buildSha256: failed.build.sha256, decision: 'CONTINUE', reason: '不得放行失败候选' }), 409, 'INVALID_STATE');
  const { projects, batches } = expectStatus(await f.get('/api/state'), 200);
  assert.equal(projects.length, 1, 'No second proposal takes the locked candidate’s place');
  assert.equal(batches.length, 1);
});
