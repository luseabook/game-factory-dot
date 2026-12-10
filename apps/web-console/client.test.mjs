import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApi, draftFromText, safePlayUrl, ApiError } from './client.mjs';

const outcome = (data,status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json' }
});

test('validates candidate IDs and supports array and object input', () => {
  const batch = Array.from({length:10}, (_,i)=>({id:`id-${i}`,title:`提案 ${i}`}));
  assert.deepEqual(draftFromText(JSON.stringify({candidates:batch})),batch);
  assert.deepEqual(draftFromText(JSON.stringify(batch)),batch);
  assert.throws(()=>draftFromText(JSON.stringify([...batch,batch[0]])),/10 个/);
  assert.throws(()=>draftFromText(JSON.stringify([batch[0],batch[0]])),/重复/);
  assert.throws(()=>draftFromText('},'),/解析/);
  assert.throws(()=>draftFromText('{}'),/candidates/);
  assert.throws(()=>draftFromText('[{"id":"x"}]'),/非空/);
});

test('play link addresses only the advertised preview origin and asset route', () => {
  const origin='http://localhost:3000';
  const preview='http://localhost:3001';
  assert.equal(safePlayUrl('/play/assets/index.html?session=one',preview,origin),preview+'/play/assets/index.html?session=one');
  assert.equal(safePlayUrl(preview+'/play/assets/?token=game',preview,origin),preview+'/play/assets/?token=game');
  assert.equal(safePlayUrl('/play/assets/',origin,origin),null);
  assert.equal(safePlayUrl('/play/assets/',preview+'/other',origin),null);
  for(const value of ['javascript:alert(1)','//other.example/play/assets/','/api/state','http://x@localhost:3001/play/assets/','/play/assets/../api/','/play/','']) {
    assert.equal(safePlayUrl(value,preview,origin),null);
  }
});

test('unknown delivery preserves exact request and idempotency key', async () => {
  let keys=0;
  const seen=[];
  const api=makeApi(async(path,options)=>{
    seen.push({path,...options});
    if(seen.length===1)throw new Error('offline');
    if(seen.length===2)return outcome({error:'unknown'},503);
    return outcome({revision:2});
  },()=>`scope-${++keys}`);
  const payload={revision:1,decision:'CONTINUE',reason:'同一构建验证通过'};
  await assert.rejects(()=>api.write('/api/decision',payload),e=>e instanceof ApiError&&e.status===0);
  await assert.rejects(()=>api.write('/api/decision',{...payload,decision:'REJECT'}),/原内容/);
  await assert.rejects(()=>api.write('/api/decision',payload),e=>e.status===503);
  assert.equal(api.hasUnfinished('/api/decision'),true);
  assert.deepEqual(await api.write('/api/decision',payload),{revision:2});
  assert.equal(api.hasUnfinished('/api/decision'),false);
  assert.equal(keys,1);
  assert.equal(seen.length,3);
  for(const call of seen) {
    assert.equal(call.method,'POST');
    assert.equal(call.headers['Idempotency-Key'],'scope-1');
    assert.equal(call.body,JSON.stringify(payload));
    assert.equal(call.credentials,'same-origin');
  }
});

test('definitive 409 allows a fresh revision and request key', async()=>{
  let keys=0;
  const api=makeApi(async()=>keys===1 ? outcome({error:{message:'版本冲突',code:'STALE_REVISION'}},409):outcome({ok:true}),()=>`scope-${++keys}`);
  await assert.rejects(()=>api.write('/api/test',{revision:1}),e=>e.code==='STALE_REVISION'&&e.message==='版本冲突'&&e.status===409);
  assert.equal(api.hasUnfinished('/api/test'),false);
  assert.equal((await api.write('/api/test',{revision:2})).ok,true);
  assert.equal(keys,2);
});
