import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {workOnce} from './commercial-autoqa-once.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
test('trusted worker reports only confirmed job; after response loss it reuses the same receipt and key',async t=>{
  const d=await mkdtemp(join(tmpdir(),'gf-qa-once-'));t.after(()=>rm(d,{force:true,recursive:true}));
  const plan={runId:'run-1',binding:{projectId:'project-1',buildSha256:'a'.repeat(64)}};
  const bytes=Buffer.from(JSON.stringify({manifest:{buildSha256:plan.binding.buildSha256},signature:{fixture:true},files:{'game.js':'e30='}}));
  const transcript=[];
  let attempts=0,collected=0;
  const fetcher=async (url,req)=>{
    assert.equal(url.href,'http://127.0.0.1:4222/commercial/api');
    assert.equal(req.redirect,'error');
    const {action,body}=JSON.parse(req.body);
    transcript.push({action,body,key:req.headers['idempotency-key']});
    if(action==='autoqa.worker_input')return Response.json({plan,artifact:{sha256:hash(bytes),base64:bytes.toString('base64')}});
    if(attempts++===0)throw Error('response lost');
    return Response.json({run:{id:plan.runId,state:'REWORK_RECOMMENDED'}});
  };
  const opts={origin:'http://127.0.0.1:4222',token:'a'.repeat(45),...plan.binding,runId:plan.runId,artifactKey:'public',captureKey:'private',
    receiptFile:join(d,'signed.json'),fetcher,collect:async input=>{
      collected++;assert.equal(input.artifact.files['game.js'].toString(),'{}');
      return {manifest:{runId:plan.runId,binding:plan.binding},signature:{fixture:true}};
    }};
  await assert.rejects(workOnce(opts),/response lost/);
  assert.deepEqual(await workOnce(opts),{runId:'run-1',state:'REWORK_RECOMMENDED'});
  assert.equal(collected,1);
  assert.equal(transcript.length,3);
  assert.deepEqual(transcript[1],transcript[2]);
  await assert.rejects(workOnce({...opts,runId:'another'}),/another job/);
  await assert.rejects(workOnce({...opts,origin:'http://example.invalid'}),/dedicated worker/);
});

test('worker refuses a package before touching capture if the bytes do not match its digest',async t=>{
  const d=await mkdtemp(join(tmpdir(),'gf-qa-invalid-'));t.after(()=>rm(d,{force:true,recursive:true}));
  const result=workOnce({origin:'http://127.0.0.1:4222',token:'a'.repeat(45),projectId:'p',runId:'r',artifactKey:'pub',captureKey:'priv',
    receiptFile:join(d,'signed.json'),collect:()=>assert.fail('No invalid work shall be executed'),
    fetcher:async()=>Response.json({plan:{runId:'r',binding:{projectId:'p'}},artifact:{sha256:'c'.repeat(64),base64:'e30='}})});
  await assert.rejects(result,/digest mismatch/);
});
