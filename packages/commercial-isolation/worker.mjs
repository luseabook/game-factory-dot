/** Dedicated node bridge. It does not evaluate a tenant payload in the operator or control-plane process. */
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
const safeId=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,96}$/.test(x);
const kinds=new Set(['H5_BUILD','CHROMIUM_CAPTURE','BUYER_PREVIEW']);
function url(value,{control=false}={}){
  const x=new URL(value);
  if(x.username||x.password||x.hash||x.search||
    !(x.protocol==='https:'||(control&&x.protocol==='http:'&&x.hostname==='127.0.0.1')))throw Error('Endpoint must be HTTPS, except local control-plane HTTP');
  return x;
}
async function jsonResponse(response,max=120_000){
  if(!response.ok||!response.headers.get('content-type')?.toLowerCase().startsWith('application/json'))throw Error('Trusted endpoint rejected the request');
  if(!response.body)throw Error('Trusted endpoint returned no body');
  let total=0;const chunks=[];
  for await(const c of response.body){total+=c.byteLength;if(total>max)throw Error('Trusted reply exceeded size boundary');chunks.push(c);}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function runIsolationWorker({controlUrl,executorUrl,identityToken,executorToken,poolId,kind,fetcher=globalThis.fetch,timeoutMs=45_000}){
  if(!safeId(poolId)||!kinds.has(kind)||!identityToken||!executorToken||!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>48_000)throw Error('Missing dedicated worker configuration');
  const control=url(controlUrl,{control:true}),executor=url(executorUrl);
  if(control.origin===executor.origin)throw Error('The executor must not be the control-plane origin');
  const send=(action,body)=>fetcher(new URL('/commercial/api',control),{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{'Content-Type':'application/json',Authorization:'Bearer '+identityToken,'Idempotency-Key':randomUUID()},body:JSON.stringify({action,body})
  }).then(jsonResponse);
  const claim=await send('isolation.claim',{poolId,kind});
  if(!claim.job)return {state:'IDLE'};
  const {job,leaseToken,input}=claim;
  if(!safeId(job.id)||!leaseToken||job.poolId!==poolId||job.kind!==kind||!input)throw Error('Unrecognized job returned; execution not attempted');
  // This posts only the scoped immutable reference. The pool must run the workload inside
  // an attested per-job microVM, destroy it, and sign the receipt. Do not send the pilot bearer token.
  const isolated=await fetcher(executor,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(timeoutMs),headers:{'Content-Type':'application/json',Authorization:'Bearer '+executorToken,'Idempotency-Key':job.id+':'+job.generation},
    body:JSON.stringify({jobId:job.id,generation:job.generation,poolId,kind,inputSha256:job.inputSha256,input})
  }).then(jsonResponse);
  const out=await send('isolation.complete',{jobId:job.id,generation:job.generation,leaseToken,receipt:isolated.receipt,signature:isolated.signature});
  return {state:out.job?.state,jobId:job.id};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    if(process.env.GF_ALLOW_ISOLATED_DISPATCH!=='operator-approved')throw Error('Dedicated isolated dispatch is not enabled');
    const r=await runIsolationWorker({controlUrl:process.env.GF_CONTROL_URL,executorUrl:process.env.GF_ISOLATED_EXECUTOR_URL,
      identityToken:process.env.GF_WORKER_TOKEN,executorToken:process.env.GF_EXECUTOR_TOKEN,poolId:process.env.GF_POOL_ID,kind:process.env.GF_WORK_KIND});
    console.log(JSON.stringify(r));
  }catch(e){console.error('Isolated worker stopped:',e.name);process.exitCode=1;}
}
