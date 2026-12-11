// Optional, offline Chromium proof of the real promoted package (synthetic assets only).
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture,operator,owner} from './fixture.mjs';
import {getPromotedAssemblyPackage} from './index.mjs';
import {captureRun} from '../commercial-autoqa/browser.mjs';

const f=fixture({realProduction:true});
try{
  const built=f.run(operator,'build',f.build).assembly;
  const {project:p}=f.production(owner,'promote_assembly',{revision:f.p.revision,
    assemblyId:built.id,buildSha256:built.buildSha256,changeNote:'Fixture signed art promotion'});
  const binding={projectId:p.id,versionId:p.versionId,rulesetId:p.rulesetId,buildSha256:p.buildSha256,artifactId:p.artifactId};
  const worker={...owner,role:'worker',userId:'separate-capture-worker'};
  const {run}=f.autoQa(owner,'create',{...binding,audioRequired:true});
  const packed=getPromotedAssemblyPackage(f.ctx(worker),binding);
  const artifact=JSON.parse(Buffer.from(packed.base64,'base64'));
  const capture=generateKeyPairSync('ed25519');
  f.adapter.autoQaVerificationKey=capture.publicKey;
  const receipt=await captureRun({plan:run.plan,artifact,artifactVerificationKey:f.adapter.assemblyVerificationKey,
    captureSigningKey:capture.privateKey,now:()=>f.adapter.now+100,
    onDiagnostic:event=>console.error('Optional capture diagnostic',event)});
  const {run:submitted}=f.autoQa(worker,'submit',{...binding,runId:run.id,receipt});
  const report=submitted.report;
  assert.equal(report.binding.versionId,p.versionId);
  assert.equal(report.binding.buildSha256,built.buildSha256);
  assert.equal(report.browser?.engine,'Chromium',`expected executed browser, got ${JSON.stringify(report.failureCodes)}`);
  assert.equal(report.frameHashes.length,run.plan.cases.length*2);
  assert.equal(report.audio?.scope,'RENDERED_DIGITAL_LOOPBACK_ONLY');
  assert.equal(report.audioHashes.length,5);
  assert.ok(['PASS_FOR_REVIEW','REWORK_RECOMMENDED'].includes(report.status));
  const screenshots=process.env.FACTORY_SCREENSHOTS;
  if(screenshots){
    await mkdir(screenshots,{recursive:true});
    const entry=report.frameHashes.find(x=>x.path.endsWith('-end.png'));
    if(entry){const frame=receipt.files[entry.path];assert.ok(frame);
      await writeFile(join(screenshots,'promoted-h5-capture.png'),Buffer.from(frame,'base64'));}
  }
  console.log(JSON.stringify({status:report.status,scope:report.scope,audioStatus:report.audio.status,
    browser:report.browser.version,buildSha256:p.buildSha256,evidenceSha256:report.evidenceSha256,
    screenshots:report.frameHashes.length,pcmClips:report.audioHashes.length,failureCodes:report.failureCodes}));
}finally{f.db.close();}
