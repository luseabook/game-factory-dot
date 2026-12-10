/** Real Playwright acceptance; no npm packages are required to run the app itself. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { startFactory } from '../tests/helpers/harness.mjs';

const require = createRequire(import.meta.url);
let browser, factory;

function ok(response, expected = 200) {
  assert.equal(response.status, expected, JSON.stringify(response.json));
  return response.json;
}

async function main() {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch (error) { throw new Error('BROWSER_ENVIRONMENT_UNAVAILABLE: install Playwright for this optional browser check.', { cause: error }); }
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.FACTORY_BROWSER_EXECUTABLE ? { executablePath: process.env.FACTORY_BROWSER_EXECUTABLE } : {}),
    });
  } catch (error) {
    throw new Error('BROWSER_ENVIRONMENT_UNAVAILABLE: Playwright could not start Chromium. Use npx playwright install chromium or the approved FACTORY_BROWSER_EXECUTABLE.', { cause: error });
  }

  factory = await startFactory();
  const { candidates } = ok(await factory.get('/api/demo-candidates'));
  const batch = ok(await factory.post('/api/batches', { candidates }), 201);
  const path = `/api/projects/${encodeURIComponent(batch.projectId)}`;
  const currentProject = async () => ok(await factory.get('/api/state')).projects.find(p => p.id === batch.projectId);
  const build = ok(await factory.post(`${path}/build`, { revision: (await currentProject()).revision }));
  const probe = ok(await factory.post(`${path}/probe`, { revision: build.revision }));
  assert.ok(probe.evidence.pass);
  const session = ok(await factory.post(`${path}/play-session`, { revision: probe.revision }));
  const previewUrl = new URL(session.url, factory.origin);
  assert.equal(previewUrl.origin, factory.expectedPreviewOrigin);
  assert.equal(previewUrl.searchParams.get('build'), build.build.sha256);

  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(factory.origin, { waitUntil: 'domcontentloaded' });
  await page.locator('body').waitFor({ state: 'visible', timeout: 5000 });
  const layout = await page.locator('body').evaluate(node => ({ page: node.scrollWidth, viewport: node.ownerDocument.documentElement.clientWidth }));
  assert.ok(layout.page <= layout.viewport + 1, 'console has no horizontal scroll at 390px');

  const screenshotDir = process.env.FACTORY_SCREENSHOTS ? resolve(process.env.FACTORY_SCREENSHOTS) : null;
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    await page.screenshot({ path: resolve(screenshotDir, 'factory-console.png'), fullPage: true });
  }

  await page.goto(previewUrl.href, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('game-start').tap({ timeout: 7000 });
  const acknowledged = page.waitForResponse(res => new URL(res.url()).pathname === '/play/events' && res.request().method() === 'POST', { timeout: 10000 });
  await page.getByTestId('action-direct').tap({ timeout: 5000 });
  const response = await acknowledged;
  assert.ok(response.ok(), `real play trace rejected (${response.status()}): ${await response.text()}`);
  const sent = response.request().postDataJSON();
  assert.equal(sent.buildSha256, build.build.sha256);
  assert.equal(sent.scenario, 'A');
  assert.equal(sent.action, 'direct');
  assert.equal(sent.seed, Number(previewUrl.searchParams.get('seed')));
  await page.locator('[data-testid="game-result"][data-won="true"]').waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('[data-testid="evidence-status"][data-state="accepted"]').waitFor({ state: 'visible', timeout: 5000 });
  assert.deepEqual(errors, [], 'both hosted pages should avoid unhandled runtime errors');
  if (screenshotDir) await page.screenshot({ path: resolve(screenshotDir, 'factory-real-play.png'), fullPage: true });
  const decision = ok(await factory.post(`${path}/decision`, {
    revision: (await currentProject()).revision,
    buildSha256: build.build.sha256,
    decision: 'CONTINUE',
    reason: '真实浏览器完成试玩，证据绑定到经过灰盒验证的同一个构建。',
  }));
  console.log(JSON.stringify({ browser: browser.version(), build: build.build.sha256, decision, outcome: sent.outcome, status: 'BROWSER_E2E_PASSED' }, null, 2));
}

try { await main(); }
catch (error) { console.error(error.message); if (error.cause) console.error(String(error.cause).split('\n')[0]); process.exitCode = 1; }
finally { await browser?.close(); await factory?.stop(); }
