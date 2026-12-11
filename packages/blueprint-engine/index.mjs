import {
  createHash, createPrivateKey, createPublicKey, sign, verify,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BLUEPRINT_RULESET_ID, BlueprintError, families, validateBlueprint } from './rules.mjs';
export { BLUEPRINT_RULESET_ID, BlueprintError, blueprintActions, blueprintExamples, families, legalBlueprintActions, simulateBlueprint, validateBlueprint }
  from './rules.mjs';
import { CAMPAIGN_LEVEL_IDS, CAMPAIGN_SCHEMA_VERSION, validateCampaign } from './campaign.mjs';
export {campaignExample, campaignLegalActions, createCampaignState, parseCampaignSave, simulateCampaign, stepCampaign, validateCampaign} from './campaign.mjs';
export {deriveBlueprintProbe} from './proof.mjs';
export {blueprintCueForOutcome,blueprintCueTones} from './sound.mjs';

export const ARTIFACT_FORMAT_VERSION='blueprint-build-v1';
const MIME=Object.freeze({'game.js':'text/javascript','index.html':'text/html','style.css':'text/css'});
const PATHS=Object.freeze(Object.keys(MIME).sort());
const HEX=/^[0-9a-f]{64}$/;
let sourceCache;
const hash=value=>createHash('sha256').update(value).digest('hex');
const isHex=value=>typeof value==='string'&&HEX.test(value);

function canonicalJson(value) {
  if (value===null || typeof value==='boolean'||typeof value==='string'||typeof value==='number'&&Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '['+value.map(canonicalJson).join(',')+']';
  if (typeof value==='object' && [Object.prototype,null].includes(Object.getPrototypeOf(value))) {
    return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalJson(value[key])).join(',')+'}';
  }
  throw new BlueprintError('INVALID_ARTIFACT','Only plain JSON can be signed.');
}

function loadTrustedSources() {
  if (sourceCache) return sourceCache;
  const open=name=>readFileSync(new URL(name,import.meta.url),'utf8');
  const core=open('./rules.mjs').replace(/^export (class|const|function) /gm,'$1 ');
  const sound=open('./sound.mjs').replace(/^export function /gm,'function ');
  const campaign=open('./campaign.mjs').replace(/^import \{[^\n]+\} from '.\/rules\.mjs';\n/,'').replace(/^export (const|function) /gm,'$1 ');
  const player=open('./player.js');
  if (/^\s*(?:import|export)\s/m.test(core+'\n'+sound+'\n'+campaign+'\n'+player)) {
    throw new BlueprintError('ARTIFACT_COMPILER_ERROR','Expected bundled, dependency-free runtime.');
  }
  sourceCache={core,sound,campaign,player,html:open('./index.html'),css:open('./style.css')};
  return sourceCache;
}

function privateKey(key) {
  try {
    const result=key?.type==='private'?key:createPrivateKey(key);
    if (result.asymmetricKeyType==='ed25519') return result;
  } catch { /* No default key; builds without an approved signer must fail. */ }
  throw new BlueprintError('BLUEPRINT_SIGNER_REQUIRED','An Ed25519 private signing key is required.');
}
const keyId=key=>hash(key.export({type:'spki',format:'der'}));

function fileManifest(files) {
  if (!files || typeof files!=='object'||Object.keys(files).sort().join(',')!==PATHS.join(',')) {
    throw new BlueprintError('INVALID_ARTIFACT','Unexpected artifact paths.');
  }
  return PATHS.map(path=>{
    const bytes=files[path];
    if (!(bytes instanceof Uint8Array) || bytes.byteLength===0 || bytes.byteLength>512*1024) {
      throw new BlueprintError('INVALID_ARTIFACT','Expected bounded artifact file bytes.');
    }
    return {path,mediaType:MIME[path],bytes:bytes.byteLength,sha256:hash(bytes)};
  });
}

/**
 * Build only checked-in runtime + validated inert parameters. No evaluation,
 * execution, filesystem lookup or import based on any field supplied by the provider.
 */
export function compileBlueprint(raw,{signingKey}={}) {
  return compilePlayable(validateBlueprint(raw),null,signingKey);
}

/** One immutable, dependency-free H5 entry. Ads and outside data are never bundled. */
export function compileCampaign(raw,{signingKey}={}) {
  const campaign=validateCampaign(raw);
  return compilePlayable(campaign.levels[0].blueprint,campaign,signingKey);
}

function compilePlayable(blueprint,campaign,signingKey) {
  const key=privateKey(signingKey), publicKey=createPublicKey(key);
  const {core,sound,campaign:campaignRuntime,player,html,css}=loadTrustedSources();
  const modelJson=canonicalJson(blueprint);
  const campaignJson=campaign?canonicalJson(campaign):null;
  const campaignIdentity=campaignJson?hash(campaignJson):null;
  const js=`/* Generated blueprint bundle · ${BLUEPRINT_RULESET_ID} */\n(function () {\n'use strict';\n`
    +core+'\n'+sound+'\n'+campaignRuntime+'\nconst launchBlueprint=validateBlueprint('+modelJson+');\n'
    +'const playedCampaign='+ (campaignJson?'validateCampaign('+campaignJson+')':'null') +';\n'
    +'const campaignDigest='+JSON.stringify(campaignIdentity)+';\n'+player+'\n})();\n';
  const files={'index.html':Buffer.from(html),'game.js':Buffer.from(js),'style.css':Buffer.from(css)};
  const manifestFiles=fileManifest(files);
  const manifest={
    formatVersion:ARTIFACT_FORMAT_VERSION,rulesetId:BLUEPRINT_RULESET_ID,
    id:blueprint.id,title:campaign?.title??blueprint.title,family:blueprint.family,seed:blueprint.seed,
    blueprintSha256:hash(modelJson),buildSha256:hash(canonicalJson(manifestFiles)),files:manifestFiles,
    ...(campaign?{campaign:{schemaVersion:CAMPAIGN_SCHEMA_VERSION,sha256:campaignIdentity,adMode:'none',
      levels:campaign.levels.map(level=>({id:level.id,blueprintSha256:hash(canonicalJson(level.blueprint))}))}}:{})
  };
  const signature={algorithm:'Ed25519',keyId:keyId(publicKey),
    value:sign(null,Buffer.from(canonicalJson(manifest)),key).toString('base64url')};
  return {manifest,signature,files};
}

function validCampaignManifest(campaign,launchDigest) {
  return campaign!==null&&typeof campaign==='object'
    &&Object.keys(campaign).sort().join(',')==='adMode,levels,schemaVersion,sha256'
    &&campaign.schemaVersion===CAMPAIGN_SCHEMA_VERSION&&campaign.adMode==='none'&&isHex(campaign.sha256)
    &&Array.isArray(campaign.levels)&&campaign.levels.length>=3&&campaign.levels.length<=6
    &&new Set(campaign.levels.map(level=>level.id)).size===campaign.levels.length
    &&new Set(campaign.levels.map(level=>level.blueprintSha256)).size===campaign.levels.length
    &&campaign.levels.every(level=>level!==null&&typeof level==='object'
       &&Object.keys(level).sort().join(',')==='blueprintSha256,id'&&isHex(level.blueprintSha256)
       &&typeof level.id==='string'&&CAMPAIGN_LEVEL_IDS.test(level.id))
    &&campaign.levels[0].blueprintSha256===launchDigest;
}

/**
 * Verify the exact manifest and file bytes under a caller-pinned public key.
 * A signature attests compiler provenance, not market quality or live play.
 */
export function verifyArtifact(artifact,{verificationKey}={}) {
  try {
    const {manifest,signature,files}=artifact;
    const manifestKeys='blueprintSha256,buildSha256,family,files,formatVersion,id,rulesetId,seed,title';
    const listedKeys=manifest&&Object.keys(manifest).sort().join(',');
    const legacy=listedKeys===manifestKeys;
    const campaign=listedKeys===manifestKeys.replace('buildSha256,','buildSha256,campaign,');
    if ((!legacy&&!campaign)||campaign&&!validCampaignManifest(manifest.campaign,manifest.blueprintSha256)
      || manifest.formatVersion!==ARTIFACT_FORMAT_VERSION||manifest.rulesetId!==BLUEPRINT_RULESET_ID
      || !families.includes(manifest.family)||!isHex(manifest.blueprintSha256)||!isHex(manifest.buildSha256)
      || !signature||signature.algorithm!=='Ed25519'||!isHex(signature.keyId)
      || typeof signature.value!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(signature.value)) return false;
    const pub=verificationKey?.type==='public'?verificationKey:createPublicKey(verificationKey);
    if (pub.asymmetricKeyType!=='ed25519'||keyId(pub)!==signature.keyId) return false;
    const actual=canonicalJson(fileManifest(files));
    if (actual!==canonicalJson(manifest.files)||hash(actual)!==manifest.buildSha256) return false;
    const bytes=Buffer.from(signature.value,'base64url');
    if (bytes.length!==64||bytes.toString('base64url')!==signature.value) return false;
    return verify(null,Buffer.from(canonicalJson(manifest)),pub,bytes);
  } catch { return false; }
}
