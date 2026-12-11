import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {captureRun} from '../packages/commercial-autoqa/browser.mjs';

const id=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(x);
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const sha=x=>createHash('sha256').update(x).digest('hex');
async function boundedJSON(response,limit){
  if(!response.ok||!response.headers.get('content-type')?.toLowerCase().startsWith('application/json')||!response.body)
    throw Error('Worker request not confirmed');
  const parts=[];let size=0;
  for await(const part of response.body){size+=part.byteLength;if(size>limit)throw Error('Worker reply exceeded size boundary');parts.push(part);}
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}
export async function workOnce({origin,token,projectId,runId,artifactKey,captureKey,receiptFile,fetcher=fetch,collect,mode='autoqa'}={}){
  if(!['autoqa','campaign'].includes(mode))throw Error('Unsupported capture mode');
  const control=new URL(origin);
  if(control.origin!==origin||control.username||control.password||!(control.protocol==='https:'||
    control.protocol==='http:'&&control.hostname==='127.0.0.1')||!id(projectId)||!id(runId)||
    typeof token!=='string'||!/^[A-Za-z0-9_.-]{32,18000}$/.test(token)||!artifactKey||!captureKey||!receiptFile)
    throw Error('A dedicated worker, its scoped run, and protected receipt storage are required');
  const send=async(action,body)=>{
    const wire=JSON.stringify({action,body});
    if(Buffer.byteLength(wire)>9*1024*1024)throw Error('Worker request exceeded size boundary');
    const response=await fetcher(new URL('/commercial/api',control),{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(18000),
      headers:{'content-type':'application/json',authorization:'Bearer '+token,'idempotency-key':sha(wire)},
      body:wire
    });
    return boundedJSON(response,9*1024*1024);
  };
  let receipt;
  try{
    const raw=readFileSync(receiptFile);
    if(raw.length>8*1024*1024)throw Error('Stored receipt too large');
    receipt=JSON.parse(raw);
  }catch(e){if(e.code!=='ENOENT')throw e;}
  if(!receipt){
    const input=await send(mode+'.worker_input',{projectId,runId});
    const {plan,artifact:packet}=input;
    if(plan?.runId!==runId||plan.binding?.projectId!==projectId||!hex(packet?.sha256)||typeof packet.base64!=='string')
      throw Error('Worker input is not bound to the requested project and run');
    const bytes=Buffer.from(packet.base64,'base64');
    if(sha(bytes)!==packet.sha256)throw Error('Worker package digest mismatch');
    const wire=JSON.parse(bytes.toString('utf8'));
    if(wire.manifest?.buildSha256!==plan.binding.buildSha256)throw Error('Worker package identifies another build');
    const artifact={...wire,files:Object.fromEntries(Object.entries(wire.files).map(([k,v])=>[k,Buffer.from(v,'base64')]))};
    const capture=collect??(mode==='campaign'?(await import('../packages/commercial-autoqa/campaign.mjs')).captureCampaign:captureRun);
    receipt=await capture({plan,artifact,artifactVerificationKey:artifactKey,captureSigningKey:captureKey});
    const content=JSON.stringify(receipt);
    if(Buffer.byteLength(content)>8*1024*1024)throw Error('Worker receipt exceeded size boundary');
    writeFileSync(receiptFile,content,{flag:'wx',mode:0o600});
  }
  if(receipt?.manifest?.runId!==runId||receipt.manifest?.binding?.projectId!==projectId)throw Error('Stored receipt belongs to another job');
  const answer=await send(mode+'.submit',{projectId,runId,receipt});
  if(answer.run?.id!==runId)throw Error('No matching server confirmation');
  return {runId,state:answer.run.state};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    const [projectId,runId]=process.argv.slice(2), env=process.env;
    if(env.FACTORY_ALLOW_AUTOQA_WORKER!=='operator-approved')throw Error('Worker not enabled');
    const result=await workOnce({origin:env.FACTORY_QA_CONTROL_URL,token:env.FACTORY_QA_WORKER_TOKEN,projectId,runId,
      artifactKey:readFileSync(env.FACTORY_QA_ARTIFACT_PUBLIC_KEY_FILE),captureKey:readFileSync(env.FACTORY_QA_CAPTURE_PRIVATE_KEY_FILE),
      receiptFile:env.FACTORY_QA_RECEIPT_FILE,mode:env.FACTORY_QA_MODE??'autoqa'});
    console.log(JSON.stringify(result));
  }catch(e){console.error('AutoQA worker stopped without confirmed completion:',e.name);process.exitCode=1;}
}
