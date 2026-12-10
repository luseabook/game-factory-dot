import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CommercialError,makeCommercialApi,decodeForm,keepCommand,canonical,digestBytes,encodeBase64,isToken,verifyBlueprint} from './client.mjs';
import {extractRecords,summarizeArgument} from './presentation.mjs';
import {enableFor,panes} from './commands.mjs';
import {verifyPngFrame} from './stream-player.mjs';

const token='A'.repeat(43);
test('commercial API stays on local route and puts session credentials in header only',async()=>{
  const api=makeCommercialApi(async(url,options)=>{
    assert.equal(url,'/commercial/api');
    assert.equal(options.credentials,'omit');
    assert.equal(options.mode,'same-origin');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,'Bearer '+token);
    assert.equal(options.headers['Idempotency-Key'],'fixture-key');
    assert.deepEqual(JSON.parse(options.body),{action:'billing.reserve',body:{amount:7,reference:'fixture'}});
    return Response.json({reservationId:'r',state:'HELD'});
  });
  assert.equal((await api.query('billing.reserve',{reference:'fixture',amount:7},token,'fixture-key')).state,'HELD');
  assert.equal(isToken('not a bearer'),false);
  assert.equal(isToken(token),true);
});
test('remote errors do not surface credentials or service logs',async()=>{
  const api=makeCommercialApi(async()=>Response.json({error:{code:'BAD_INPUT',message:'SECRET='+token,headers:{Authorization:token}}},{status:422}));
  await assert.rejects(()=>api.query('account.me',{},token),error=>{
    return error instanceof CommercialError&&error.status===422&&error.code==='BAD_INPUT'&&!error.message.includes(token)&&!keepCommand(error);
  });
  assert.equal(keepCommand(new CommercialError('not confirmed')),true);
});
test('allowlisted presentation does not traverse raw logs, provider bytes or credentials',()=>{
  const result={jobs:[{jobId:'j1',state:'RUNNING',result:{token,body:'do not display'},lastInfraReason:token}],worker:{token},artifact:{filename:'facts.txt',base64:token,secret:token},audit:[{message:token}],headers:{Authorization:token},credentials:[{id:'vault-1',name:'dev',provider:'sandbox-fixture',secret:token}]};
  const view=JSON.stringify(extractRecords(result));
  assert.doesNotMatch(view,new RegExp(token));
  for(const allowed of ['j1','facts.txt','vault-1','sandbox-fixture'])assert.match(view,new RegExp(allowed));
  assert.equal(summarizeArgument('secret',token),'已隐藏');
  assert.equal(summarizeArgument('credentialId','vault-2'),'vault-2');
});
test('form file intake binds exact bytes and filename digest',async()=>{
  const form={elements:{namedItem:key=>key==='file'?{files:[new File(['abc'],'样例.txt')]}:null}};
  const data=await decodeForm(form,{id:'materials.register',fields:[{key:'file',type:'file',label:'文件'}]});
  assert.deepEqual(data,{filename:'样例.txt',sha256:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',base64:'YWJj'});
  assert.equal(encodeBase64(new Uint8Array([0,255])),'AP8=');
  assert.equal(await digestBytes(new Uint8Array([0])), '6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d');
});
test('authorization gates and review values stay explicit',()=>{
  const credit=panes.billing.commands.find(c=>c.id==='billing.credit');
  assert.equal(enableFor(credit,'owner',{billingCredit:true}),true);
  assert.equal(enableFor(credit,'owner',{billingCredit:false}),false);
  assert.equal(enableFor(credit,'buyer',{billingCredit:true}),false);
  assert.deepEqual(canonical({z:{b:1,a:2},a:3}),{a:3,z:{a:2,b:1}});
});
test('market UI never infers channel acceptance from project move or receipts',()=>{
  const order={id:'o1',state:'MOVED',manifestSha256:'abc',transfer:{at:1},contract:{id:'c',confirmedAt:1},balance:{received:20}};
  const view=extractRecords({order});
  const cells=Object.fromEntries(view[0].cells.map(([label,value,key])=>[key,value]));
  assert.match(cells.ownershipStatus,/已登记/);
  assert.match(cells.contractStatus,/已登记/);
  assert.match(cells.paymentStatus,/有实收记录/);
  assert.match(cells.channelStatus,/未核验/);
});
test('blueprint file is bounded declarative JSON, not arbitrary executable input',async()=>{
  const sample={schemaVersion:1,id:'test-road',title:'路线验证',family:'route-choice',seed:17,rules:{rounds:5,startEnergy:5,maxEnergy:10,target:3,obstacleRate:40}};
  assert.deepEqual(verifyBlueprint(sample),sample);
  assert.throws(()=>verifyBlueprint({...sample,script:'arbitrary program'}),/声明式蓝图/);
  assert.throws(()=>verifyBlueprint({...sample,rules:{...sample.rules,rounds:99999}}),/参数/);
  const info=panes.blueprint.commands.find(x=>x.id==='blueprint.register');
  const file=new File([JSON.stringify(sample)],'blueprint.json');
  const input=(fields)=>({elements:{namedItem:key=>key==='blueprint'?{files:fields.file?[fields.file]:[]}:{value:fields[key]||''}}});
  const base={projectId:'p1',versionId:'v1',revision:'1',file};
  assert.deepEqual((await decodeForm(input(base),info)).blueprint,sample);
  await assert.rejects(()=>decodeForm(input({...base,gatewayJobId:'job-1'}),info),/只选择/);
  await assert.rejects(()=>decodeForm(input({...base,file:new File([' '.repeat(32769)],'large.json')}),info),/32 KiB/);
  await assert.rejects(()=>decodeForm(input({...base,file:new File(['42'],'test.json')}),info),/声明式蓝图/);
});
test('stream paint accepts only bounded PNG bytes with exact digest and dimensions',async()=>{
  const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcZkAAAAASUVORK5CYII=';
  const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
  const frame={mimeType:'image/png',encoding:'base64',data,width:1,height:1,sha256:await digestBytes(bytes)};
  assert.equal(await verifyPngFrame(frame),'data:image/png;base64,'+data);
  assert.equal(await verifyPngFrame({...frame,mimeType:'image/svg+xml'}),null);
  assert.equal(await verifyPngFrame({...frame,width:2}),null);
  assert.equal(await verifyPngFrame({...frame,sha256:'a'.repeat(64)}),null);
});
test('stream reply preserves the authoritative session alongside the outcome',async()=>{
  const packet={session:{id:'session-1',phase:'RESULT'},result:{won:true,score:4}};
  const api=makeCommercialApi(async()=>Response.json(packet));
  assert.deepEqual(await api.query('stream.frame',{sessionId:'session-1'},token),packet);
});
test('art form allows exactly one validated file or a fixed gateway result',async()=>{
  const registration=panes.art.commands.find(x=>x.id==='art.register');
  const base={projectId:'p',versionId:'v',buildSha256:'a'.repeat(64),purpose:'ART_ANCHOR',rightsRef:'proof-1'};
  const input=fields=>({elements:{namedItem:key=>key==='file'?{files:fields.file?[fields.file]:[]}:{value:fields[key]||''}}});
  const gateway={...base,gatewayJobId:'job-1',filename:'asset.png',sha256:'b'.repeat(64)};
  assert.equal((await decodeForm(input(gateway),registration)).gatewayJobId,'job-1');
  const file=new File([Uint8Array.from([137,80,78,71,13,10,26,10,0])],'art.png');
  assert.equal((await decodeForm(input({...base,file}),registration)).filename,'art.png');
  await assert.rejects(()=>decodeForm(input({...base,file,filename:'pretend.png'}),registration),/留空/);
  await assert.rejects(()=>decodeForm(input({...base,file,purpose:'ART_VARIANT'}),registration),/锚点/);
});
