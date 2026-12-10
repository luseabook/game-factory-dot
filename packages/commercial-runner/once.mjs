import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digestJson, runTrustedJob } from './index.mjs';

function loopbackEndpoint(port) {
  if (!/^\d{1,5}$/.test(String(port)) || Number(port) < 1 || Number(port) > 65_535) {
    throw new Error('COMMERCIAL_PORT must be a TCP port.');
  }
  return `http://127.0.0.1:${Number(port)}/commercial/api`;
}

/** Make one outbound, loopback-only claim and return an actual trusted probe. */
export async function runOnce({ port, runnerId, token }) {
  const endpoint = loopbackEndpoint(port);
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    throw new Error('Provide the worker credential through COMMERCIAL_WORKER_TOKEN or stdin.');
  }
  if (typeof runnerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(runnerId)) {
    throw new Error('Provide COMMERCIAL_RUNNER_ID.');
  }
  const command = async (action, body, key) => {
    const reply = await fetch(endpoint, {
      method:'POST', redirect:'error',
      headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,'Idempotency-Key':key},
      body:JSON.stringify({action,body}), signal:AbortSignal.timeout(7500),
    });
    const payload = await reply.json();
    if (!reply.ok) throw new Error(`${action} rejected (HTTP ${reply.status}).`);
    return payload;
  };
  const { job } = await command('runner.claim',{runnerId},`runner-claim:${randomUUID()}`);
  if (job === null) return { worked:false };
  if (!job || typeof job !== 'object' || typeof job.jobId !== 'string' || typeof job.lease?.token !== 'string') {
    throw new Error('Claim did not return a valid job.');
  }
  const { lease:{ token:leaseToken, epoch, runnerEpoch }, jobId, inputSha256 } = job;
  const result = runTrustedJob(job);
  const key = `runner-complete:${digestJson({jobId, inputSha256, epoch, runnerEpoch})}`;
  const done = await command('runner.complete',{runnerId,jobId,token:leaseToken,epoch,runnerEpoch,inputSha256,...result},key);
  if (done?.job?.jobId !== jobId || done.job.state !== 'COMPLETE' || done.resultSha256 !== result.resultSha256) {
    throw new Error('Server did not return a matching completion receipt.');
  }
  return { worked:true,jobId,resultSha256:done.resultSha256 };
}

async function stdinToken() {
  if (process.stdin.isTTY) return '';
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
    if (input.length > 256) throw new Error('Worker credential input is too long.');
  }
  return input.trim();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await runOnce({ port:process.env.COMMERCIAL_PORT,runnerId:process.env.COMMERCIAL_RUNNER_ID,
      token:process.env.COMMERCIAL_WORKER_TOKEN || await stdinToken() });
    console.log(JSON.stringify(result));
  } catch(error) {
    console.error(`Runner check failed: ${error.message}`);
    process.exitCode=1;
  }
}
