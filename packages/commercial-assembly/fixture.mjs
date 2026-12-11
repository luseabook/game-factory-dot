// Self-contained test material only: synthetic PNG pixels, keys and authority.
import {createHash,generateKeyPairSync} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {deflateSync} from 'node:zlib';
import * as engine from '../blueprint-engine/index.mjs';
import * as art from '../commercial-art/index.mjs';
import {pngCRC} from '../commercial-art/png.mjs';
import * as assembly from './index.mjs';
import * as production from '../commercial-production/index.mjs';
import * as autoqa from '../commercial-autoqa/index.mjs';
import { demoCandidates } from '../greenlight/index.mjs';
import {canon,digest} from './compose.mjs';

const who=(role,userId,tenantId='art-studio')=>({role,userId,tenantId});
export const owner=who('owner','review-owner');
export const reviewer=who('reviewer','independent-reviewer');
export const operator=who('operator','art-registering-operator');
export const outsider=who('owner','unrelated-owner','other-studio');
const at=1_700_000_000_000;
const imgHeader=Buffer.from([137,80,78,71,13,10,26,10]);
const tones=[[160,65,145],[208,156,92],[220,64,45],[60,180,200],[102,180,100],[84,75,198]];
function chunk(type,data){
  const len=Buffer.alloc(4),crc=Buffer.alloc(4),any=Buffer.concat([Buffer.from(type),data]);
  len.writeUInt32BE(data.length);crc.writeUInt32BE(pngCRC(any));return Buffer.concat([len,any,crc]);
}
function texture(i){
  const n=24,m=8,ih=Buffer.alloc(13),uncompressed=Buffer.alloc((n*4+1)*m);
  ih.writeUInt32BE(n,0);ih.writeUInt32BE(m,4);ih[8]=8;ih[9]=6;
  for(let y=0;y<m;y++)for(let x=0;x<n;x++){
    const p=(n*4+1)*y+1+4*x, tone=tones[i],shift=(x%6)*3+(y%3)*2;
    uncompressed[p]=tone[0]+shift;uncompressed[p+1]=tone[1]+shift;uncompressed[p+2]=tone[2]+shift;uncompressed[p+3]=255;
  }
  return Buffer.concat([imgHeader,chunk('IHDR',ih),chunk('IDAT',deflateSync(uncompressed)),chunk('IEND',Buffer.alloc(0))]);
}
export function fixture({family='route-choice',assets=['cover','course','hazard','panel','player','target'],realProduction=false,campaign:rawCampaign=null}={}){
  const db=new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');art.install(db);assembly.install(db);
  const blueprintKey=generateKeyPairSync('ed25519'),assemblyKey=generateKeyPairSync('ed25519');
  const campaign=rawCampaign?engine.validateCampaign(rawCampaign):null;
  const blueprint=campaign?.levels[0].blueprint??engine.blueprintExamples[family];
  const base=(campaign?engine.compileCampaign:engine.compileBlueprint)(campaign??blueprint,{signingKey:blueprintKey.privateKey});
  const sourceDigest=base.manifest.campaign?.sha256??base.manifest.blueprintSha256;
  const document=Buffer.from(canon({format:'game-factory-signed-h5-package-v1',manifest:base.manifest,
    signature:base.signature,files:Object.fromEntries(Object.entries(base.files).map(([k,v])=>[k,v.toString('base64')]))}));
  const envelope={base64:document.toString('base64'),sha256:digest(document)};
  let p={id:'production-art-demo',tenantId:operator.tenantId,ownerEpoch:1,versionId:'template-v1',
    rulesetId:base.manifest.rulesetId,buildSha256:base.manifest.buildSha256,qualityStatus:'PASS',qualityTotal:86,qualityId:'review-proof-1',approvalId:'approved-1',
    state:'APPROVED_SELF',decision:'SELF_USE',coderId:'project-coder'};
  function proofFor(p,request={}){
    const record={artifactId:'verified-blueprint',artifactBound:true,state:'SUCCEEDED',kind:'SAFE_BLUEPRINT_COMPILE',projectId:p.id,
      tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,versionId:p.versionId,candidateId:p.candidateId,buildSha256:base.manifest.buildSha256,
      sourceDigest,rulesetId:base.manifest.rulesetId,evidenceSha256:digest('fixture signed compiler'),
      ...(campaign?{campaign:base.manifest.campaign}:{}),
      compilerId:'fixture-compiler',signatureKeyId:base.signature.keyId,completedBy:'project-coder',
      automatedChecks:{schemaValidated:true,artifactSignatureVerified:true,deterministicReplay:true}};
    return Object.entries(request).every(([k,v])=>k==='purpose'||record[k]===v)?record:null;
  }
  const score=()=>({kind:'SCORED',evidenceSha256:digest('fixture human scores'),reference:'fixture:evidence',
    reason:'Synthetic independent reviewer facts for fixture only',
    scores:{depth:24,juice:21,flow:18,visual:23},metrics:{idleWins:0,firstRewardSeconds:2,skillNetProgress:[8,9,8],randomNetProgress:[2,1,2]},
    gates:Object.fromEntries(production.QUALITY_GATES.filter(k=>k!=='platform_compliance').map(k=>[k,{pass:true,evidenceSha256:digest(k)}]))});
  const testSeeds=[271828,271829,271830];
  const campaignQa=p=>({runId:'campaign-fixture-'+p.versionId,status:'PASS_FOR_REVIEW',scope:'CHROMIUM_SYNTHETIC_CAMPAIGN',
    adjudication:'INDEPENDENT_REVIEW_REQUIRED',sourceDigest,evidenceSha256:digest('synthetic campaign evidence '+p.versionId),
    receiptSha256:digest('synthetic campaign receipt '+p.versionId),failureCodes:[],
    audio:{status:'PASS',scope:'RENDERED_DIGITAL_LOOPBACK_ONLY',location:'CAMPAIGN_LAUNCH_LEVEL',levelId:campaign?.levels[0].id},
    audioHashes:['reference','reward','nonreward','idle','muted'].map(id=>({path:'audio-'+id+'.s16le',sha256:digest(id),bytes:64000})),
    binding:{tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,artifactId:p.artifactId,
      rulesetId:p.rulesetId,buildSha256:p.buildSha256},
    metrics:{idleWins:0,firstRewardMs:[300,400,450],skillNetProgress:[8,8,8],randomNetProgress:[1,2,1]},
    levelEvidenceSha256:campaign?.levels.map(({id})=>digest('synthetic level fixture '+p.versionId+id))});
  if(realProduction){
    production.install(db);autoqa.install(db);
    const prod=(action,fields,who)=>{
      const x=production.handle({db,actor:who,now:at,
        fail:(code,msg,status)=>{throw Object.assign(Error(msg),{code,status});},
        resolveBlueprintArtifact:request=>proofFor(p,request),
        resolveCampaignReport:id=>campaign&&campaignQa(p).runId===id?campaignQa(p):null},action,
        {...(action==='production.intake'?{}:{projectId:p.id,versionId:p.versionId,revision:p.revision}),...fields});
      p=x.project;
      return x;
    };
    prod('production.intake',{batchId:'production-art-fixture',coderId:'project-coder',candidates:demoCandidates()},owner);
    prod('production.register_blueprint',{artifactId:'verified-blueprint'},operator);
    const ref=x=>digest('fixture '+x);
    const scenarios=['direct','detour'].map((expected,i)=>({id:'scene-'+(i+1),seed:testSeeds[i],
      initialSha256:ref('initial'+i),controlsSha256:ref('controls'+i),expected,
      fixed:['direct','detour'].map(choice=>({choice,progress:choice===expected?4:1,evidenceSha256:ref('fixed'+i+choice)})),
      adaptive:{choice:expected,progress:4,evidenceSha256:ref('adaptive'+i)}}));
    prod('production.graybox',{proof:{artifactSha256:base.manifest.buildSha256,reference:'fixture:graybox',options:['direct','detour'],scenarios}},reviewer);
    prod('production.lock_ledger',{ledger:{rulesetId:base.manifest.rulesetId,sourceDigest,
      qualityScope:'INTERNAL_H5',mode:'ORIGINAL',objective:'Deliver parcels',unit:'cargo',coreLoop:'select route',
      reference:'fixture:ledger',artifactSha256:ref('ledger'),seeds:testSeeds.map((seed,i)=>({seed,scenario:i===0?'scene-1':'scene-2',initialSha256:ref('seed'+i)}))}},reviewer);
    prod('production.register_build',{artifactId:'verified-blueprint'},operator);
    prod('production.quality',{buildSha256:p.buildSha256,rulesetId:p.rulesetId,assessment:score(),
      ...(campaign?{campaignRunId:campaignQa(p).runId}:{})},who('reviewer','initial-qa-reviewer'));
    prod('production.decide',{buildSha256:p.buildSha256,qualityId:p.qualityId,rulesetId:p.rulesetId,decision:'SELF_USE',subjectId:'fixture-studio',reason:'Fixture baseline approval only'},owner);
  }
  const query={projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256};
  const rules=new Map(),inputs=[];
  const adapter={
    now:at,resolveProject:id=>realProduction?production.lookupProject(db,id):id===p.id?p:null,blueprintVerificationKey:blueprintKey.publicKey,
    assemblySigningKey:assemblyKey.privateKey,assemblyVerificationKey:assemblyKey.publicKey,
    resolveAssemblyBlueprint:x=>{
      const active=adapter.resolveProject(x.projectId);
      return x.artifactId==='verified-blueprint'&&x.versionId===active?.versionId&&x.buildSha256===active?.buildSha256?envelope:null;
    },
    resolveAssemblyBlueprintSource:x=>{
      const active=adapter.resolveProject(x.projectId),artifact=active?proofFor(active,x):null;
      return artifact?{artifact,blueprint,...(campaign?{campaign}:{})}:null;
    },
    resolveAutoQaReport:id=>autoqa.lookupReport(db,id),
    verifyArtRights:x=>rules.get(x.rightsRef)??null,
  };
  const ctx=(actor=owner)=>({db,actor,fail:(code,message,status)=>{throw Object.assign(new Error(message),{code,status});},...adapter});
  function invoke(pkg,actor,name,extra={}){
    db.exec('BEGIN IMMEDIATE');
    try{
      const context=ctx(actor);
      context.pinAssemblyPromotion=reference=>assembly.pinAssemblyPromotion(context,reference);
      context.resolveCampaignSource=bind=>assembly.resolvePromotedAssembly(context,bind);
      context.resolveAutoQaInput=bind=>{
        const pinned=assembly.resolvePromotedAssembly(context,bind),ledger=production.lookupAutoQaLedger(db,bind.projectId);
        return pinned&&ledger?{blueprint:pinned.blueprint,sourceDigest:pinned.sourceDigest,seeds:ledger.seeds}:null;
      };
      const result=pkg.handle(context,name,{...query,...extra});db.exec('COMMIT');return result;
    }
    catch(err){db.exec('ROLLBACK');throw err;}
  }
  const placements=[];
  let anchorId=null;
  for(const [index,slot] of assets.entries()){
    const png=texture(index),purpose=slot==='cover'?'ART_ANCHOR':'ART_VARIANT';
    const input={filename:'art-'+slot+'.png',sha256:createHash('sha256').update(png).digest('hex'),purpose,
      rightsRef:'rights-'+slot,anchorId:slot==='cover'?null:anchorId};
    rules.set(input.rightsRef,{...query,...input,tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,qualityId:p.qualityId,
      approvalId:p.approvalId,rulesetId:p.rulesetId,verified:true,commercialUse:true,distribution:true,
      derivatives:true,licenseId:'license-'+slot,issuerId:'licensed-evidence-authority',holderId:'licensed-creator',evidenceSha256:'f'.repeat(64),
      validUntil:at+24*3600*1000,requiresAttribution:true,attribution:slot==='cover'?'合成样例 <safe>':slot+' fixture'});
    const created=invoke(art,operator,'art.register',{...input,base64:png.toString('base64')}).asset;
    const half=invoke(art,reviewer,'art.review',{assetId:created.id,revision:1,decision:'APPROVE',reason:'测试夹具，非真实授权'}).asset;
    invoke(art,owner,'art.review',{assetId:created.id,revision:half.revision,decision:'APPROVE',reason:'测试夹具，无商用声明'});
    if(slot==='cover')anchorId=created.id;
    placements.push({slot,assetId:created.id,...(slot==='panel'?{nineSlice:{top:2,right:3,bottom:2,left:3}}:{})});
    inputs.push({...input,png});
  }
  const artResult=invoke(art,owner,'art.manifest',{assetIds:placements.map(x=>x.assetId)}).manifest;
  const build={blueprintArtifactId:'verified-blueprint',artManifestSha256:artResult.manifestSha256,placements};
  const run=(actor,action,extra={})=>invoke(assembly,actor,'assembly.'+action,extra);
  return {db,base,envelope,p,ctx,query,artResult,build,run,inputs,rules,adapter,score,testSeeds,campaign,campaignQa,
    production:(actor,action,extra)=>invoke(production,actor,'production.'+action,extra),
    autoQa:(actor,action,extra)=>invoke(autoqa,actor,'autoqa.'+action,extra)};
}
