import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {resolveArtFiles} from '../commercial-art/index.mjs';
import {pngCRC} from '../commercial-art/png.mjs';
import {fixture,owner,operator,outsider} from './fixture.mjs';
import {resolveAssembly,verifyAssemblyArtifact} from './index.mjs';
import {compose,digest,packageZip,signManifest,unwrapBlueprint} from './compose.mjs';

const has=code=>e=>e.code===code;
function unzip(zip){
  assert.ok(Buffer.isBuffer(zip));
  const e=zip.length-22;
  assert.equal(zip.readUInt32LE(e),0x06054b50);
  const n=zip.readUInt16LE(e+10),end=zip.readUInt32LE(e+16),files={};
  let p=0;
  while(p<end){
    assert.equal(zip.readUInt32LE(p),0x04034b50);
    assert.equal(zip.readUInt16LE(p+8),0);
    const length=zip.readUInt32LE(p+18),nameLen=zip.readUInt16LE(p+26);
    assert.equal(zip.readUInt16LE(p+28),0);
    const name=zip.toString('ascii',p+30,p+30+nameLen),start=p+30+nameLen;
    const bytes=zip.subarray(start,start+length);
    assert.equal(zip.readUInt32LE(p+14),pngCRC(bytes));
    assert.ok(!Object.hasOwn(files,name));
    files[name]=bytes;p=start+length;
  }
  assert.equal(Object.keys(files).length,n);
  return files;
}
test('assembles exact licensed bytes into a launchable signed H5, with deterministic ZIP and nine bounded slices',t=>{
  const f=fixture();t.after(()=>f.db.close());
  const {assembly:a}=f.run(operator,'build',f.build);
  assert.equal(a.approvalInherited,false);assert.equal(a.releaseReady,false);
  assert.notEqual(a.buildSha256,a.baseBuildSha256);
  assert.equal(a.baseBuildSha256,f.query.buildSha256);
  const artifact=resolveAssembly(f.ctx(),{projectId:f.query.projectId,versionId:f.query.versionId,buildSha256:a.buildSha256});
  assert.ok(artifact);
  const extracted=unzip(artifact.zip);
  assert.equal(digest(artifact.zip),a.packageSha256);
  assert.deepEqual(JSON.parse(extracted['assembly.manifest.json']),a.manifest);
  assert.deepEqual(JSON.parse(extracted['assembly.signature.json']),a.signature);
  assert.equal(Object.keys(extracted).filter(k=>k.endsWith('.png')).length,f.inputs.length);
  for(const rgba of f.inputs)assert.ok(extracted['media/'+rgba.sha256+'.png'].equals(rgba.png));
  assert.match(extracted['index.html'].toString('utf8'),/class="gf-art-cover"/u);
  assert.match(extracted['index.html'].toString('utf8'),/合成样例 &lt;safe&gt;/u);
  assert.match(extracted['game.js'].toString('utf8'),/paint.drawImage\(texture/u);
  assert.match(extracted['production-art.css'].toString('utf8'),/border-image-slice:2 3 2 3 fill/u);
  const panel=a.manifest.coverage.find(x=>x.slot==='panel');
  assert.equal(panel.nineSlice.regions.length,9);
  assert.equal(panel.nineSlice.regions.reduce((n,r)=>n+r.height*r.width,0),panel.width*panel.height);
  assert.equal(verifyAssemblyArtifact({...artifact.assembly,files:artifact.files},{verificationKey:f.adapter.assemblyVerificationKey}),true);
  const released=f.run(owner,'build',{...f.build,placements:[...f.build.placements].reverse()}).assembly;
  assert.equal(released.id,a.id);
  const raw=compose(unwrapBlueprint(f.envelope,f.adapter.blueprintVerificationKey,f.query.buildSha256),
    resolveArtFiles(f.ctx(),f.query),f.build.placements,a.manifest.bindingSha256);
  const reassembled=packageZip({...raw,signature:signManifest(raw.manifest,f.adapter.assemblySigningKey)});
  assert.ok(artifact.zip.equals(reassembled));
});
test('rejects missing/extraneous/duplicate placements, a bad slice, and altered rights or source bytes',t=>{
  const f=fixture();t.after(()=>f.db.close());
  const send=(placement)=>f.run(operator,'build',{...f.build,placements:placement});
  const ps=f.build.placements;
  assert.throws(()=>send(ps.slice(1)),has('ASSEMBLY_ART_COVERAGE'));
  assert.throws(()=>send(ps.map((x,i)=>i===1?{...x,assetId:ps[0].assetId}:x)),has('ASSEMBLY_ART_COVERAGE'));
  assert.throws(()=>send(ps.map(x=>x.slot==='hazard'?{...x,assetId:'synthetic-extra'}:x)),has('ASSEMBLY_ART_COVERAGE'));
  assert.throws(()=>send(ps.map(x=>x.slot==='panel'?{...x,nineSlice:{top:8,right:3,bottom:2,left:3}}:x)),has('ASSEMBLY_SLICE_OUT_OF_BOUNDS'));
  assert.throws(()=>f.run(operator,'build',{...f.build,artManifestSha256:'a'.repeat(64)}),has('ASSEMBLY_ART_UNVERIFIED'));
  const cover=f.rules.get('rights-cover');
  cover.commercialUse=false;assert.throws(()=>send(ps),has('ASSEMBLY_ART_UNVERIFIED'));
  cover.commercialUse=true;
  const resolver=f.adapter.resolveAssemblyBlueprint;
  f.adapter.resolveAssemblyBlueprint=i=>({...resolver(i),sha256:'0'.repeat(64)});
  assert.throws(()=>send(ps),has('ASSEMBLY_BLUEPRINT_UNVERIFIED'));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM gf_art_assemblies').get().n,0);
});
test('existing artifacts are immutable and do not export on expiry, wrong signer, or missing permission',t=>{
  const f=fixture({assets:['cover','player']});t.after(()=>f.db.close());
  const a=f.run(owner,'build',f.build).assembly;
  assert.equal(f.run(owner,'list').assemblies[0].eligible,true);
  assert.throws(()=>f.run(outsider,'get',{assemblyId:a.id}),has('NOT_FOUND'));
  assert.throws(()=>f.run(owner,'get',{assemblyId:a.id,download:true}),has('ASSEMBLY_DOWNLOAD_FORBIDDEN'));
  f.adapter.authorizeAssemblyDownload=(row,actor)=>row.id===a.id&&actor.userId===owner.userId;
  const del=f.run(owner,'get',{assemblyId:a.id,download:true}).package;
  assert.equal(digest(Buffer.from(del.base64,'base64')),a.packageSha256);
  assert.throws(()=>f.db.prepare("UPDATE gf_art_assemblies SET package_sha='tampered'").run(),/immutable/u);
  const key=f.adapter.assemblyVerificationKey;
  f.adapter.assemblyVerificationKey=generateKeyPairSync('ed25519').publicKey;
  assert.equal(resolveAssembly(f.ctx(),{projectId:f.query.projectId,versionId:f.query.versionId}),null);
  f.adapter.assemblyVerificationKey=key;
  f.adapter.now+=25*3600_000;
  assert.equal(f.run(owner,'list').assemblies[0].eligible,false);
  assert.throws(()=>f.run(owner,'get',{assemblyId:a.id}),has('ASSEMBLY_PACKAGE_UNAVAILABLE'));
});
test('each current blueprint family supports the fixed art assembly template',t=>{
  for(const family of ['dodge-collect','route-choice','crate-push','sequence-memory']){
    const f=fixture({family,assets:['cover','player','hazard','target']});t.after(()=>f.db.close());
    const {assembly}=f.run(owner,'build',f.build);
    assert.equal(assembly.manifest.coverage.length,4);
    assert.ok(resolveAssembly(f.ctx(),{projectId:f.query.projectId,versionId:f.query.versionId}));
  }
});
