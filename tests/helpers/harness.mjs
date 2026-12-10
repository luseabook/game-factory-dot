import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

export const repo = fileURLToPath(new URL('../..', import.meta.url));

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

export async function startFactory({ fixtures = false, database } = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'factory-test-'));
  const port = await freePort();
  let previewPort;
  do { previewPort = await freePort(); } while (previewPort === port);
  const origin = `http://127.0.0.1:${port}`;
  const expectedPreviewOrigin = `http://127.0.0.1:${previewPort}`;
  const child = spawn(process.execPath, ['apps/control-plane/server.mjs'], {
    cwd: repo,
    env: { ...process.env, HOST: '127.0.0.1', PREVIEW_HOST: '127.0.0.1', PORT: String(port), PREVIEW_PORT: String(previewPort), CONTROL_ORIGIN: origin, PREVIEW_ORIGIN: expectedPreviewOrigin, FACTORY_DB: database ?? join(temp, 'factory.sqlite'), FACTORY_TEST_FIXTURES: fixtures ? '1' : '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-5000); });
  const exited = new Promise(resolve => child.once('close', resolve));
  let spawnError;
  child.on('error', error => { spawnError = error; });
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
    await rm(temp, { recursive: true, force: true });
  }
  const raw = (path, init = {}) => fetch(new URL(path, origin), { ...init, signal: init.signal ?? AbortSignal.timeout(5000) });
  async function get(path) {
    const res = await raw(path);
    return { status: res.status, json: await res.json() };
  }
  async function post(path, payload, { key = randomUUID(), requestOrigin = origin, ...options } = {}) {
    const res = await raw(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key, ...(requestOrigin ? { Origin: requestOrigin } : {}) }, body: JSON.stringify(payload), ...options });
    return { status: res.status, json: await res.json() };
  }
  try {
    for (let attempt = 0; attempt < 90; attempt++) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('server exited before readiness');
      try {
        const res = await raw('/api/state', { signal: AbortSignal.timeout(400) });
        if (res.ok) return { origin, expectedPreviewOrigin, raw, get, post, stop };
      } catch { /* process is starting */ }
      await delay(50);
    }
    throw new Error('server did not become ready');
  } catch (error) {
    await stop();
    throw new Error(`${error.message}\n${output}`, { cause: error });
  }
}
