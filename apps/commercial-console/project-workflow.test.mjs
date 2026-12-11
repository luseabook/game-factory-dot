import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {verifyProjectReceipt} from './project-workflow.mjs';
import {createReceipt} from '../../packages/commercial-autoqa/receipt.mjs';
import {canonical,makePlan} from '../../packages/commercial-autoqa/plan.mjs';
import {sealCampaign} from '../../packages/commercial-autoqa/campaign.mjs';
import {makeCampaignPlan} from '../../packages/commercial-autoqa/campaign.plan.mjs';
import {blueprintExamples,campaignExample} from '../../packages/blueprint-engine/index.mjs';

const hash=input=>createHash('sha256').update(input).digest('hex'),digest=x=>hash(canonical(x));
const signer=generateKeyPairSync('ed25519').privateKey;
const project={id:'ui-fixture',tenantId:'tenant-one',ownerEpoch:1},versionId='version-one';
const bind={projectId:project.id,tenantId:project.tenantId,ownerEpoch:project.ownerEpoch,versionId,
  artifactId:'artifact-one',buildSha256:'c'.repeat(64),rulesetId:'micro-games-rules-v1'};
const createdAt=Date.now()-1;
const blueprint=blueprintExamples['route-choice'];
function crc(x){
  let n=0xffffffff;
  for(const b of x){n^=b;for(let j=0;j<8;j++)n=n&1?(n>>>1)^0xedb88320:n>>>1;}
  return (n^0xffffffff)>>>0;
}
function chunk(name,data){
  const body=Buffer.concat([Buffer.from(name),data]), count=Buffer.alloc(4), check=Buffer.alloc(4);
  count.writeUInt32BE(data.length);check.writeUInt32BE(crc(body));
  return Buffer.concat([count,body,check]);
}
const png=(()=>{
  const header=Buffer.alloc(13);header.writeUInt32BE(80);header.writeUInt32BE(80,4);header[8]=8;header[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),
    chunk('IDAT',deflateSync(Buffer.alloc((80*3+1)*80))),chunk('IEND',Buffer.alloc(0))]);
})();
function build(lane='autoqa'){
  const single=lane==='autoqa',id='qa-capture-ui';
  const plan=single?makePlan({binding:bind,blueprint,seeds:[197,198,199],runId:id,createdAt}):
    makeCampaignPlan({binding:bind,campaign:campaignExample(),runId:id,createdAt});
  const browser={engine:'Chromium',version:'144.0.0.1',viewport:plan.viewport,touch:true,headless:true};
  const file=single?'seed-1-skill-start.png':'diagnostic.png';
  // Sparse synthetic assets validate the display-layer binding only, not capture quality.
  const receipt=single?createReceipt({plan,observedAt:Date.now(),browser,runs:[],frames:{[file]:png},
    audioFiles:{'audio-reward.s16le':Buffer.alloc(95000)},signingKey:signer}):
    sealCampaign({plan,observedAt:Date.now(),browser,files:{[file]:png},signingKey:signer});
  const {manifest,signature}=receipt,state='REWORK_RECOMMENDED';
  const report={runId:id,status:state,scope:manifest.scope,binding:bind,sourceDigest:plan.sourceDigest,
    evidenceSha256:digest(manifest),receiptSha256:digest({manifest,signature})};
  const run={id,projectId:bind.projectId,versionId,artifactId:bind.artifactId,buildSha256:bind.buildSha256,
    rulesetId:bind.rulesetId,state,plan,report};
  return {packet:{receipt,...(single?{receiptSha256:report.receiptSha256}:{})},run,lane,project,versionId,file};
}
test('trusted single-run receipt is bound to current tenant/version/run and checked PNG and signed PCM',async()=>{
  const args=build();
  const files=await verifyProjectReceipt(args);
  assert.equal(files.length,2);
  assert.equal(files.find(x=>x.kind==='image').base64,png.toString('base64'));
  assert.equal(files.find(x=>x.kind==='audio').bytes.length,95000);
});
test('campaign diagnostic PNG is allowed and byte-checked on the same version',async()=>{
  const files=await verifyProjectReceipt(build('campaign'));
  assert.deepEqual(files.map(x=>[x.kind,x.path]),[['image','diagnostic.png']]);
});
test('cross-tenant, wrong version, altered packet and substituted plan all fail closed',async()=>{
  const args=build();
  await assert.rejects(verifyProjectReceipt({...args,project:{...project,tenantId:'other'}}),/未显示媒体/);
  await assert.rejects(verifyProjectReceipt({...args,versionId:'old-version'}),/未显示媒体/);
  const changed=structuredClone(args);changed.packet.receipt.files[args.file]=Buffer.alloc(png.length).toString('base64');
  await assert.rejects(verifyProjectReceipt(changed),/未显示媒体/);
  const plan=structuredClone(args);plan.run.plan.seeds[0]++;
  await assert.rejects(verifyProjectReceipt(plan),/未显示媒体/);
  const digestChanged=structuredClone(args);digestChanged.packet.receipt.manifest.observedAt+=1;
  await assert.rejects(verifyProjectReceipt(digestChanged),/未显示媒体/);
  await assert.rejects(verifyProjectReceipt({...args,lane:'campaign'}),/未显示媒体/);
});
