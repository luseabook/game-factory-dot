import {createHash,createPrivateKey,createPublicKey,sign,verify} from 'node:crypto';
import {verifyArtifact} from '../blueprint-engine/index.mjs';
import {inspectPng} from '../commercial-art/png.mjs';
import {zipFiles} from './zip.mjs';

export const FORMAT='game-factory-art-assembly-v1';
export const ZIP_NAME='game-factory-art-h5.zip';
export const slots=Object.freeze(['cover','course','hazard','panel','player','target']);
const baseNames=['game.js','index.html','style.css'];
const domain=Buffer.from('game-factory-art-assembly-sign-v1\0');
const media=/^media\/[a-f0-9]{64}\.png$/u;
const keyPattern=/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/u;

export const digest=x=>createHash('sha256').update(x).digest('hex');
export const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
export const key=x=>typeof x==='string'&&keyPattern.test(x);
export const canon=x=>JSON.stringify(canonical(x));
function canonical(x){
  if(x===null||typeof x==='boolean'||typeof x==='string'||typeof x==='number'&&Number.isFinite(x))return x;
  if(Array.isArray(x))return x.map(canonical);
  if(x&&[Object.prototype,null].includes(Object.getPrototypeOf(x)))return Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])]));
  throw Error('ASSEMBLY_INVALID_JSON');
}
/** Signed campaign metadata is copied, never re-sourced from the client. */
export function checkedCampaign(campaign){
  if(!campaign||Object.keys(campaign).sort().join(',')!=='adMode,levels,schemaVersion,sha256'||
      campaign.schemaVersion!==1||campaign.adMode!=='none'||!hex(campaign.sha256)||
      !Array.isArray(campaign.levels)||campaign.levels.length<3||campaign.levels.length>6||
      new Set(campaign.levels.map(v=>v?.id)).size!==campaign.levels.length||
      campaign.levels.some(v=>!v||Object.keys(v).sort().join(',')!=='blueprintSha256,id'||!key(v.id)||!hex(v.blueprintSha256)))
    throw err('ASSEMBLY_BLUEPRINT_UNVERIFIED');
  return campaign;
}
const err=(code)=>Object.assign(Error(code),{code});
const nonNumber=x=>!Number.isSafeInteger(x)||x<1;
const encodeHtml=x=>String(x).replace(/[&<>"']/gu,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const binary=(x,max)=>{
  if(typeof x!=='string'||x.length<4||x.length>4*Math.ceil(max/3)||x.length%4!==0||!/^[a-zA-Z0-9+/]+={0,2}$/u.test(x))throw err('ASSEMBLY_INVALID_BYTES');
  const b=Buffer.from(x,'base64');
  if(b.length>max||b.toString('base64')!==x)throw err('ASSEMBLY_INVALID_BYTES');
  return b;
};

export function unwrapBlueprint(envelope,verificationKey,expectedBuild){
  try{
    const raw=binary(envelope?.base64,2*1024*1024);
    if(!hex(envelope?.sha256)||digest(raw)!==envelope.sha256)throw Error();
    const value=JSON.parse(raw);
    if(value.format!=='game-factory-signed-h5-package-v1'||value.manifest?.buildSha256!==expectedBuild||
       !value.files||Object.keys(value.files).sort().join(',')!==baseNames.join(','))throw Error();
    const files=Object.fromEntries(baseNames.map(n=>[n,binary(value.files[n],512*1024)]));
    const bundle={manifest:value.manifest,signature:value.signature,files};
    if(!verifyArtifact(bundle,{verificationKey}))throw Error();
    if(value.manifest.campaign!==undefined)checkedCampaign(value.manifest.campaign);
    return {...bundle,envelopeSha256:envelope.sha256};
  }catch{throw err('ASSEMBLY_BLUEPRINT_UNVERIFIED');}
}

function slicesFor(slot,recipe,image){
  if(slot!=='panel'){
    if(recipe.nineSlice!==undefined)throw err('ASSEMBLY_UNEXPECTED_SLICE');
    return null;
  }
  const q=recipe.nineSlice;
  if(!q||Object.keys(q).sort().join(',')!=='bottom,left,right,top'||!image.item.rights.derivatives)throw err('ASSEMBLY_SLICE_RIGHTS_REQUIRED');
  const {top,right,bottom,left}=q;
  if([top,right,bottom,left].some(nonNumber)||left+right>=image.item.width||top+bottom>=image.item.height)throw err('ASSEMBLY_SLICE_OUT_OF_BOUNDS');
  const width=image.item.width-left-right,height=image.item.height-top-bottom;
  const xs=[0,left,left+width],ys=[0,top,top+height],w=[left,width,right],h=[top,height,bottom];
  const regions=[];
  for(let row=0;row<3;row++)for(let col=0;col<3;col++)regions.push({row,col,x:xs[col],y:ys[row],width:w[col],height:h[row]});
  return {insets:{top,right,bottom,left},regions};
}

export function planArt(licensed,recipe){
  if(!licensed?.manifest||!hex(licensed.manifest.manifestSha256)||!Array.isArray(licensed.items))throw err('ASSEMBLY_ART_UNVERIFIED');
  if(!Array.isArray(recipe)||recipe.length<1||recipe.length>slots.length||licensed.items.length!==recipe.length)throw err('ASSEMBLY_ART_COVERAGE');
  const byId=new Map(licensed.items.map(x=>[x.item?.assetId,x]));
  const placed=new Set(),picked=new Set(),digests=new Set(),out=[];
  if(byId.size!==recipe.length||recipe.some(r=>!r||!byId.has(r.assetId))||new Set(recipe.map(r=>r.assetId)).size!==recipe.length||
      new Set(recipe.map(r=>r.slot)).size!==recipe.length)throw err('ASSEMBLY_ART_COVERAGE');
  for(const r of recipe){
    if(!r||!slots.includes(r.slot)||!key(r.assetId)||placed.has(r.slot)||picked.has(r.assetId)||
      Object.keys(r).some(k=>!['slot','assetId','nineSlice'].includes(k)))throw err('ASSEMBLY_ART_COVERAGE');
    const image=byId.get(r.assetId);
    if(!image||!['ART_ANCHOR','ART_VARIANT'].includes(image.item.purpose)||!Buffer.isBuffer(image.bytes)||
      image.item.rights?.commerce!==true||image.item.rights?.distribution!==true||!key(image.item.rights?.licenseId)||
      typeof image.item.rights?.requiresAttribution!=='boolean'||
      image.item.rights.requiresAttribution&&!(typeof image.item.rights.attribution==='string'&&image.item.rights.attribution.trim())||
      image.item.sha256!==digest(image.bytes)||digests.has(image.item.sha256))throw err('ASSEMBLY_ART_UNVERIFIED');
    let png;try{png=inspectPng(image.bytes);}catch{throw err('ASSEMBLY_ART_UNVERIFIED');}
    if(png.width!==image.item.width||png.height!==image.item.height||png.byteLength!==image.item.byteLength)throw err('ASSEMBLY_ART_UNVERIFIED');
    if((r.slot==='cover')!==(image.item.purpose==='ART_ANCHOR'))throw err('ASSEMBLY_OWNED_ANCHOR_REQUIRED');
    const sliced=slicesFor(r.slot,r,image);
    placed.add(r.slot);picked.add(r.assetId);digests.add(image.item.sha256);
    const path='media/'+image.item.sha256+'.png';
    out.push({slot:r.slot,assetId:r.assetId,image,path,sliced});
  }
  if(!placed.has('cover'))throw err('ASSEMBLY_OWNED_ANCHOR_REQUIRED');
  const anchor=out.find(x=>x.slot==='cover').assetId;
  if(out.some(x=>x.slot!=='cover'&&x.image.item.anchorId!==anchor))throw err('ASSEMBLY_OWNED_ANCHOR_REQUIRED');
  return out.sort((a,b)=>a.slot<b.slot?-1:1);
}
function exactly(source,needle,next){
  const pos=source.indexOf(needle);
  if(pos<0||source.indexOf(needle,pos+needle.length)!==-1)throw err('ASSEMBLY_RUNTIME_TEMPLATE_CHANGED');
  return source.slice(0,pos)+next+source.slice(pos+needle.length);
}

function installVisibleArt(base,placements){
  const hero=placements.find(v=>v.slot==='cover');
  const names=Object.fromEntries(placements.filter(v=>!['cover','panel'].includes(v.slot)).map(v=>[v.slot,'./'+v.path]));
  const panel=placements.find(v=>v.slot==='panel');
  const courseMayStretch=placements.find(v=>v.slot==='course')?.image.item.rights.derivatives===true;
  const licenseRows=placements.map(v=>({slot:v.slot,path:v.path,licenseId:v.image.item.rights.licenseId,
    attribution:v.image.item.rights.attribution??null}));
  const credits=licenseRows.filter(v=>v.attribution).map(v=>'<li>'+encodeHtml(v.attribution)+'</li>').join('');
  let html=base.files['index.html'].toString('utf8');
  html=exactly(html,'<link rel="stylesheet" href="./style.css">','<link rel="stylesheet" href="./style.css">\n  <link rel="stylesheet" href="./production-art.css">');
  html=exactly(html,'    <section class="machine" aria-label="试玩台">',
    '    <figure class="gf-art-cover"><img src="./'+hero.path+'" alt="" decoding="async" width="'+hero.image.item.width+
      '" height="'+hero.image.item.height+'"></figure>\n    <section class="machine" aria-label="试玩台">');
  if(credits)html=exactly(html,'    <footer>',
    '    <details class="gf-art-credits"><summary>素材许可与署名</summary><ul>'+credits+'</ul></details>\n    <footer>');
  let css=`
.gf-art-cover{margin:14px 0 0;border-radius:12px;border:1px solid var(--line);overflow:hidden;background:var(--surface)}
.gf-art-cover img{display:block;width:100%;height:clamp(96px,26vw,170px);object-fit:${hero.image.item.rights.derivatives?'cover':'contain'};object-position:center}
.gf-art-credits{margin-top:10px;color:var(--muted);font-size:.75rem}
.gf-art-credits ul{margin:5px 0;padding-left:19px}
`;
  if(panel){
    const {top,right,bottom,left}=panel.sliced.insets;
    const display=x=>Math.max(1,Math.min(14,x));
    css+=`.machine{position:relative;isolation:isolate}
.machine::before{content:"";position:absolute;z-index:-1;inset:0;pointer-events:none;opacity:.30;border-style:solid;
border-width:${display(top)}px ${display(right)}px ${display(bottom)}px ${display(left)}px;
border-image-source:url("./${panel.path}");border-image-slice:${top} ${right} ${bottom} ${left} fill;border-image-repeat:stretch}
`;
  }
  let game=base.files['game.js'].toString('utf8');
  const placeMarker="const canvas = node('board'), paint=canvas.getContext('2d');";
  game=exactly(game,placeMarker,placeMarker+'\n'+`
const gfProductionSprites = Object.create(null);
for (const [slot,path] of Object.entries(${canon(names)})) {
  const texture=new Image();
  texture.addEventListener('load',()=>render(),{once:true});
  texture.src=path;
  gfProductionSprites[slot]=texture;
}
function gfProductionDraw(slot,x,y,width,height,opacity=1) {
  const texture=gfProductionSprites[slot];
  if(!texture||!texture.complete||texture.naturalWidth<1||!paint)return false;
  paint.save(); paint.globalAlpha=opacity;
  if(slot==='course'&&${courseMayStretch})paint.drawImage(texture,x,y,width,height);
  else {
    const scale=Math.min(width/texture.naturalWidth,height/texture.naturalHeight);
    const w=texture.naturalWidth*scale,h=texture.naturalHeight*scale;
    paint.drawImage(texture,x+(width-w)/2,y+(height-h)/2,w,h);
  }
  paint.restore();return true;
}`);
  const inject=(needle,fn)=>{game=exactly(game,needle,needle+'\n    '+fn);};
  inject('box(0,0,600,335,colors.ink);',"gfProductionDraw('course',0,0,600,335,.33);");
  inject("circle(danger,104,22,'#623d34',colors.hot);","gfProductionDraw('hazard',danger-15,89,30,30,.8);");
  inject("circle(target,104,17,'#254c43',colors.teal);","gfProductionDraw('target',target-12,92,24,24,.8);");
  inject("circle(x(state.lane),238,22,'#254c43',colors.teal);","gfProductionDraw('player',x(state.lane)-15,223,30,30,.8);");
  inject("box(277,166,46,52,'#654333');","gfProductionDraw('hazard',281,172,38,40,.8);");
  inject("circle(82,192,23,'#254c43',colors.teal);","gfProductionDraw('player',68,178,28,28,.85);");
  inject("circle(518,192,23,'#254c43',colors.teal);","gfProductionDraw('target',504,178,28,28,.85);");
  inject("box(x+1,y+1,size-2,size-2,state.walls.includes(i)?colors.lane:'#152730');",
    "if(state.walls.includes(i))gfProductionDraw('hazard',x+size*.23,y+size*.23,size*.54,size*.54,.45);");
  inject("if(state.goals.includes(i))circle(x+size/2,y+size/2,size*.26,'#142721',colors.teal);",
    "if(state.goals.includes(i))gfProductionDraw('target',x+size*.28,y+size*.28,size*.44,size*.44,.62);");
  inject("if(state.player===i)circle(x+size/2,y+size/2,size*.21,'#9bd6fd',colors.ink);",
    "if(state.player===i)gfProductionDraw('player',x+size*.33,y+size*.33,size*.34,size*.34,.73);");
  inject("circle(x,174,Math.min(30,step*.36),fill,colors.text);",
    "gfProductionDraw(checked?'player':state.outcome==='memory-miss'&&!preview&&i===state.cursor?'hazard':'target',x-9,165,18,18,.55);");
  return {
    'game.js':Buffer.from(game), 'index.html':Buffer.from(html), 'style.css':base.files['style.css'],
    'production-art.css':Buffer.from(css), 'LICENSES.json':Buffer.from(canon({format:'game-factory-attribution-v1',materials:licenseRows})+'\n'),
    ...Object.fromEntries(placements.map(p=>[p.path,p.image.bytes])),
  };
}

const mediaType=name=>name.endsWith('.png')?'image/png':name.endsWith('.js')?'text/javascript':
  name.endsWith('.html')?'text/html':name.endsWith('.css')?'text/css':'application/json';
function fileManifest(files){
  const names=Object.keys(files).sort();
  const core=['LICENSES.json','game.js','index.html','production-art.css','style.css'];
  if(!core.every(x=>names.includes(x))||names.length>core.length+slots.length||names.some(n=>!core.includes(n)&&!media.test(n)))throw err('ASSEMBLY_BAD_PATHS');
  return names.map(path=>{
    const bytes=files[path];
    if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>2*1024*1024)throw err('ASSEMBLY_INVALID_BYTES');
    return {path,mediaType:mediaType(path),bytes:bytes.length,sha256:digest(bytes)};
  });
}
function message(manifest){return Buffer.concat([domain,Buffer.from(canon(manifest))]);}
const keyId=p=>digest(p.export({type:'spki',format:'der'}));
export function signManifest(m,signingKey){
  try{
    const p=signingKey?.type==='private'?signingKey:createPrivateKey(signingKey);
    if(p.asymmetricKeyType!=='ed25519')throw Error();
    const pub=createPublicKey(p);
    return {algorithm:'Ed25519',keyId:keyId(pub),value:sign(null,message(m),p).toString('base64url')};
  }catch{throw err('ASSEMBLY_SIGNING_REQUIRED');}
}
export function verifyAssemblyArtifact({manifest:m,signature:s,files},{verificationKey}={}){
  try{
    if(m?.format!==FORMAT||m.entrypoint!=='index.html'||m.scope!=='INTERNAL_ASSEMBLY_NEEDS_NEW_REVIEW'||
      ![m.buildSha256,m.baseBuildSha256,m.bindingSha256,m.artManifestSha256,m.blueprintEnvelopeSha256].every(hex)||
      s?.algorithm!=='Ed25519'||!hex(s.keyId)||typeof s.value!=='string'||!/^[a-zA-Z0-9_-]{86}$/u.test(s.value))return false;
    const pub=verificationKey?.type==='public'?verificationKey:createPublicKey(verificationKey);
    if(pub.asymmetricKeyType!=='ed25519'||s.keyId!==keyId(pub))return false;
    const fm=fileManifest(files);
    if(canon(fm)!==canon(m.files)||digest(canon(fm))!==m.buildSha256)return false;
    if(!Array.isArray(m.coverage)||!m.coverage.length||new Set(m.coverage.map(v=>v.slot)).size!==m.coverage.length||
      !m.coverage.some(v=>v.slot==='cover')||fm.filter(v=>v.mediaType==='image/png').length!==m.coverage.length||
      new Set(m.coverage.map(v=>v.path)).size!==m.coverage.length)return false;
    if(m.coverage.some(v=>!slots.includes(v.slot)||!media.test(v.path)||
      !fm.some(e=>e.path===v.path&&e.sha256===v.sha256)))return false;
    if(m.campaign!==undefined){
      const ids=checkedCampaign(m.campaign).levels.map(x=>x.id);
      if(!key(m.rulesetId)||m.coverage.some(v=>!Array.isArray(v.appliesToLevelIds)||canon(v.appliesToLevelIds)!==canon(ids)))return false;
    }else if(m.rulesetId!==undefined||m.coverage.some(v=>Object.hasOwn(v,'appliesToLevelIds')))return false;
    const sig=Buffer.from(s.value,'base64url');
    return sig.length===64&&sig.toString('base64url')===s.value&&verify(null,message(m),pub,sig);
  }catch{return false;}
}

export function compose(base,licensed,recipe,bindingSha256){
  if(!hex(bindingSha256)||!hex(base?.manifest?.buildSha256)||!hex(base?.envelopeSha256))throw err('ASSEMBLY_BLUEPRINT_UNVERIFIED');
  const selected=planArt(licensed,recipe);
  const files=installVisibleArt(base,selected);
  const fm=fileManifest(files);
  const campaign=base.manifest.campaign===undefined?null:checkedCampaign(base.manifest.campaign);
  const manifest={
    format:FORMAT,entrypoint:'index.html',scope:'INTERNAL_ASSEMBLY_NEEDS_NEW_REVIEW',bindingSha256,
    baseBuildSha256:base.manifest.buildSha256,blueprintEnvelopeSha256:base.envelopeSha256,
    artManifestSha256:licensed.manifest.manifestSha256,buildSha256:digest(canon(fm)),files:fm,
    coverage:selected.map(q=>({
      slot:q.slot,path:q.path,sha256:q.image.item.sha256,width:q.image.item.width,height:q.image.item.height,
      licenseId:q.image.item.rights.licenseId,nineSlice:q.sliced,
      ...(campaign?{appliesToLevelIds:campaign.levels.map(({id})=>id)}:{}),
    })),
    ...(campaign?{campaign,rulesetId:base.manifest.rulesetId}:{}),
  };
  return {manifest,files};
}
export function packageZip({manifest,signature,files}){
  return zipFiles({...files,'assembly.manifest.json':Buffer.from(canon(manifest)+'\n'),
    'assembly.signature.json':Buffer.from(canon(signature)+'\n')});
}
