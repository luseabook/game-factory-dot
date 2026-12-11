import {
  createHash, createPrivateKey, createPublicKey, sign, verify,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BLUEPRINT_RULESET_ID, BlueprintError, families, validateBlueprint } from './rules.mjs';
export { BLUEPRINT_RULESET_ID, BlueprintError, blueprintActions, blueprintExamples, families, legalBlueprintActions, simulateBlueprint, validateBlueprint }
  from './rules.mjs';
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
  const player=open('./player.js');
  if (/^\s*(?:import|export)\s/m.test(core+'\n'+sound+'\n'+player)) {
    throw new BlueprintError('ARTIFACT_COMPILER_ERROR','Expected bundled, dependency-free runtime.');
  }
  sourceCache={core,sound,player,html:open('./index.html'),css:open('./style.css')};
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
  const blueprint=validateBlueprint(raw);
  const key=privateKey(signingKey), publicKey=createPublicKey(key);
  const {core,sound,player,html,css}=loadTrustedSources();
  const modelJson=canonicalJson(blueprint);
  const js=`/* Generated blueprint bundle · ${BLUEPRINT_RULESET_ID} */\n(function () {\n'use strict';\n`
    +core+'\n'+sound+'\nconst gameBlueprint=validateBlueprint('+modelJson+');\n'+player+'\n})();\n';
  const files={'index.html':Buffer.from(html),'game.js':Buffer.from(js),'style.css':Buffer.from(css)};
  const manifestFiles=fileManifest(files);
  const manifest={
    formatVersion:ARTIFACT_FORMAT_VERSION,rulesetId:BLUEPRINT_RULESET_ID,
    id:blueprint.id,title:blueprint.title,family:blueprint.family,seed:blueprint.seed,
    blueprintSha256:hash(modelJson),buildSha256:hash(canonicalJson(manifestFiles)),files:manifestFiles,
  };
  const signature={algorithm:'Ed25519',keyId:keyId(publicKey),
    value:sign(null,Buffer.from(canonicalJson(manifest)),key).toString('base64url')};
  return {manifest,signature,files};
}

/**
 * Verify the exact manifest and file bytes under a caller-pinned public key.
 * A signature attests compiler provenance, not market quality or live play.
 */
export function verifyArtifact(artifact,{verificationKey}={}) {
  try {
    const {manifest,signature,files}=artifact;
    if (!manifest||Object.keys(manifest).sort().join(',')!=='blueprintSha256,buildSha256,family,files,formatVersion,id,rulesetId,seed,title'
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
