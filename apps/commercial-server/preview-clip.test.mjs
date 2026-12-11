import assert from 'node:assert/strict';
import test from 'node:test';
import {generateKeyPairSync,sign} from 'node:crypto';
import {canonical} from '../../packages/commercial-isolation/index.mjs';
import {hash} from '../../packages/commercial-platform/index.mjs';
import {verifyPreviewClipBundle} from './preview-clip.mjs';

test('public highlight importer only opens signed bytes for the same pool, license, listing, version and artifact',()=>{
  const {publicKey:pub,privateKey}=generateKeyPairSync('ed25519');
  const pool={id:'keeper',attestationSha256:'a'.repeat(64),pub,validUntil:100000};
  const scope={listingId:'approved',artifactSha256:'b'.repeat(64),buildSha256:'c'.repeat(64),versionId:'v19',ownerEpoch:2,licenseSha256:'d'.repeat(64)};
  const now=5000;
  const frames=Array.from({length:48},(_,i)=>Buffer.from('unrendered-test-packet:'+i));
  const manifest={...scope,format:'gf-buyer-public-clip-v1',poolId:pool.id,attestationSha256:pool.attestationSha256,validUntil:now+10000,
    durationMs:12000,width:854,height:480,frames:frames.map(hash)};
  const signature=sign(null,Buffer.from('game-factory-public-clip-v1\n'+canonical(manifest)),privateKey).toString('base64url');
  const fixture={manifest,signature,frames:frames.map(x=>x.toString('base64'))};
  const result=verifyPreviewClipBundle(fixture,{pool,scope,now});
  // This layer validates attribution and bytes; the APNG layer still requires valid PNG.
  assert.equal(result.frames.length,48);assert.deepEqual(result.frames[17].bytes,frames[17]);
  assert.equal(verifyPreviewClipBundle(fixture,{pool,now,scope:{...scope,ownerEpoch:3}}),null);
  assert.equal(verifyPreviewClipBundle(fixture,{pool,now,scope:{...scope,licenseSha256:'e'.repeat(64)}}),null);
  assert.equal(verifyPreviewClipBundle(fixture,{pool,scope,now:manifest.validUntil}),null);
  assert.equal(verifyPreviewClipBundle({...fixture,signature:'a'.repeat(86)},{pool,scope,now}),null);
  assert.equal(verifyPreviewClipBundle({...fixture,frames:[fixture.frames[1],...fixture.frames.slice(1)]},{pool,scope,now}),null);
});
