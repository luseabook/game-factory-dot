import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {validateBlueprint} from '../blueprint-engine/rules.mjs';

export const STUDIO_DRAFT_FORMAT='studio-local-draft-v1';
export const difficulties=Object.freeze(['easy','normal','hard']);
export const themes=Object.freeze(['light','dark','ocean']);
const assets=Object.freeze({'index.html':'text/html','game.js':'text/javascript','style.css':'text/css'});
const fail=(code,message)=>{throw Object.assign(new Error(message),{code,status:422});};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const sha256Source=source=>"'sha256-"+createHash('sha256').update(source,'utf8').digest('base64')+"'";

const offerings=Object.freeze([
  {id:'route-choice',title:'岔路信使',description:'先观察直路有没有隔断，在省电和绕行之间做选择，把物资送到终点。',seed:271828,
    rules:{
      easy:{rounds:4,startEnergy:8,maxEnergy:10,target:4,obstacleRate:25},
      normal:{rounds:6,startEnergy:8,maxEnergy:10,target:5,obstacleRate:44},
      hard:{rounds:8,startEnergy:12,maxEnergy:14,target:7,obstacleRate:65},
    }},
  {id:'dodge-collect',title:'萤光航道',description:'每回合横移一道，收集光点并避开前方的扰流。',seed:314159,
    rules:{
      easy:{lanes:3,turns:6,lives:4,target:4},
      normal:{lanes:3,turns:8,lives:3,target:5},
      hard:{lanes:4,turns:10,lives:2,target:6},
    }},
  {id:'sequence-memory',title:'回声灯序',description:'观察一组颜色，隐藏灯序后按原来的顺序点亮。',seed:141421,
    rules:{
      easy:{rounds:3,initialLength:2,maxMistakes:3,colors:3},
      normal:{rounds:4,initialLength:3,maxMistakes:2,colors:4},
      hard:{rounds:5,initialLength:4,maxMistakes:1,colors:4},
    }},
]);
const offeringIndex=new Map(offerings.map(template=>[template.id,template]));
const listed=({id,title,description})=>Object.freeze({id,title,name:title,description,defaultTitle:title,
  defaultDifficulty:'easy',defaultTheme:'light'});

export function listTemplates(){return offerings.map(listed);}
export function resolveStudioTemplate(templateId){
  const template=offeringIndex.get(templateId);
  return template?listed(template):null;
}
export function listTemplateOptions(){
  return {
    difficulties:[{id:'easy',name:'轻松'},{id:'normal',name:'标准'},{id:'hard',name:'挑战'}],
    themes:[{id:'light',name:'纸白'},{id:'dark',name:'夜色'},{id:'ocean',name:'海雾'}],
  };
}

function plainRecord(raw,legal){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||![null,Object.prototype].includes(Object.getPrototypeOf(raw)))return false;
  return Reflect.ownKeys(raw).every(key=>{
    const desc=Object.getOwnPropertyDescriptor(raw,key);
    return legal.includes(key)&&desc?.enumerable===true&&Object.hasOwn(desc,'value');
  });
}
const resolve=(id)=>{
  const template=offeringIndex.get(id);
  if(!template)fail('UNKNOWN_STUDIO_TEMPLATE','请选择一个现有的试玩模板。');
  return template;
};

export function createTemplateDraft(templateId,options={}){
  if(!plainRecord(options,['title','difficulty','theme']))fail('INVALID_STUDIO_DRAFT','只能修改标题、难度和主题。');
  const template=resolve(templateId);
  const titleValue=Object.hasOwn(options,'title')?options.title:template.title;
  const difficulty=Object.hasOwn(options,'difficulty')?options.difficulty:'easy';
  const theme=Object.hasOwn(options,'theme')?options.theme:'light';
  if(typeof titleValue!=='string'||titleValue.length>120)fail('INVALID_STUDIO_TITLE','请输入 1–40 个普通文字、数字或简短标点。');
  const title=titleValue.trim().normalize('NFC');
  if(!difficulties.includes(difficulty))fail('INVALID_STUDIO_DIFFICULTY','请选择轻松、标准或挑战难度。');
  if(!themes.includes(theme))fail('INVALID_STUDIO_THEME','请选择纸白、夜色或海雾主题。');
  const configuration=Object.freeze({templateId,title,difficulty,theme});
  try {templateBlueprint(configuration);}
  catch(error){
    if(error.code==='INVALID_BLUEPRINT_TITLE')fail('INVALID_STUDIO_TITLE','请输入 1–40 个普通文字、数字或简短标点。');
    throw error;
  }
  return configuration;
}

export function validateTemplateSelection(selection){
  if(!plainRecord(selection,['templateId','title','difficulty','theme'])||Object.keys(selection).length!==4){
    fail('INVALID_STUDIO_DRAFT','坏的试玩版本记录，请重新选择模板。');
  }
  const {templateId,...options}=selection;
  return createTemplateDraft(templateId,options);
}

function templateBlueprint({templateId,title,difficulty}){
  const source=resolve(templateId);
  return validateBlueprint({schemaVersion:1,id:'studio-'+source.id,title,family:source.id,seed:source.seed,
    rules:source.rules[difficulty]});
}

/** Exact server projection to the already trusted micro-game rules. Not a release or scoring certificate. */
export function resolveDraftBlueprint(selection){return templateBlueprint(validateTemplateSelection(selection));}

const themeStyle=`
html[data-studio-draft] .build-note,html[data-studio-draft] .seed-control{display:none}
html[data-studio-draft] .player-shell{width:min(100%, 680px)}
html[data-studio-theme="light"]{
  color-scheme:light;--paper:#f5f3ed;--surface:#fffdf8;--soft:#f0eee7;--ink:#22252a;--muted:#535961;--line:#c7c8c5;
  --edge:#777f87;--button:#245393;--button-over:#1b467f;--button-text:#fff;--focus:#245393;--mark:#274878;
  --success:#225944;--danger:#852f29;--pending:#744a19;--board-edge:#43555c;
}
html[data-studio-theme="dark"]{
  color-scheme:dark;--paper:#141619;--surface:#202328;--soft:#292d33;--ink:#f3f3ef;--muted:#b4bbc3;--line:#434950;
  --edge:#818b97;--button:#adc8f4;--button-over:#c5d9fc;--button-text:#132440;--focus:#aaccff;--mark:#bfd2ef;
  --success:#a7dfc0;--danger:#ffb6ad;--pending:#f2c78e;--board-edge:#657982;
}
html[data-studio-theme="ocean"]{
  color-scheme:light;--paper:#e9f2f0;--surface:#fbfdfb;--soft:#e2ede9;--ink:#183335;--muted:#405d5f;--line:#a8bfbd;
  --edge:#5b7978;--button:#20635d;--button-over:#174d48;--button-text:#fff;--focus:#20635d;--mark:#285e61;
  --success:#225944;--danger:#862e2a;--pending:#774816;--board-edge:#43666a;
}
`;
let fixedSources;
function replaceOnce(source,needle,replacement){
  if(source.indexOf(needle)<0||source.indexOf(needle)!==source.lastIndexOf(needle)){
    throw new Error('Trusted studio player marker changed; draft renderer refused stale runtime.');
  }
  return source.replace(needle,()=>replacement);
}
function sources(){
  if(fixedSources)return fixedSources;
  const open=name=>readFileSync(new URL('../blueprint-engine/'+name,import.meta.url),'utf8');
  const cleanExports=source=>source.replace(/^export (class|const|function) /gm,'$1 ');
  const core=cleanExports(open('rules.mjs')),sound=cleanExports(open('sound.mjs'));
  const campaign=cleanExports(open('campaign.mjs').replace(/^import \{[^\n]+\} from '.\/rules\.mjs';\n/,''));
  // Drafts intentionally ignore seed URL overrides; displayed controls have no diagnostics or custom seed.
  const player=replaceOnce(open('player.js'),"const bootSeed=new URLSearchParams(location.search).get('seed');",'const bootSeed=null;');
  if(/^\s*(import|export)\s/m.test(core+'\n'+sound+'\n'+campaign+'\n'+player))throw new Error('Studio draft runtime must be offline and non-modular.');
  fixedSources={core,sound,campaign,player,html:open('index.html'),style:open('style.css')+themeStyle};
  return fixedSources;
}

function makeDraft(selection){
  const draft=validateTemplateSelection(selection),blueprint=templateBlueprint(draft),fixed=sources();
  const head=replaceOnce(fixed.html,'<html lang="zh-CN">','<html lang="zh-CN" data-studio-draft data-studio-theme="'+draft.theme+'">');
  const html=replaceOnce(head,'id="play-mode">单局试玩<','id="play-mode">私人试玩<');
  const js="/* Game Factory Studio local draft, not a signed release */\n(function () {\n'use strict';\n"
    +fixed.core+'\n'+fixed.sound+'\n'+fixed.campaign+'\n'
    +'const launchBlueprint=validateBlueprint('+JSON.stringify(blueprint)+');\n'
    +'const playedCampaign=null;\nconst campaignDigest=null;\n'+fixed.player+'\n})();\n';
  return {draft,html,js,css:fixed.style};
}

export function buildTemplateDraft(selection){
  const {draft,html,js,css}=makeDraft(selection);
  const files={'index.html':Buffer.from(html),'game.js':Buffer.from(js),'style.css':Buffer.from(css)};
  const listed=Object.keys(assets).sort().map(path=>({path,mediaType:assets[path],bytes:files[path].byteLength,sha256:digest(files[path])}));
  const manifest={format:STUDIO_DRAFT_FORMAT,mode:'local-preview',draft,
    buildSha256:digest(JSON.stringify(listed)),files:listed};
  return {draft,files,manifest};
}
export function getDraftFile(selection,path){
  if(typeof path!=='string'||!Object.hasOwn(assets,path))return null;
  const {files}=buildTemplateDraft(selection);
  return {bytes:files[path],mediaType:assets[path],sha256:digest(files[path])};
}

/**
 * Single authenticated sandbox document. Inlined fixed sources keep the frame
 * opaque: no cookies from inside it, fetched resources, cross-window messages or privileged APIs.
 */
export function renderDraftFrame(selection){
  const {html,js,css}=makeDraft(selection);
  if(/<\/script/i.test(js)||/<\/style/i.test(css))throw new Error('Studio draft source contains an unsafe HTML closing marker.');
  const frameStyles=replaceOnce(html,'<link rel="stylesheet" href="./style.css">','<style>'+css+'</style>');
  // Inline JS uses a hash, not unsafe-inline. Moving it to the end preserves the compiled player's defer behavior.
  const noExternalScript=replaceOnce(frameStyles,'  <script defer src="./game.js"></script>\n','');
  const bytes=Buffer.from(replaceOnce(noExternalScript,'</body>','<script>'+js+'</script>\n</body>'));
  const contentSecurityPolicy=[
    "default-src 'none'","script-src "+sha256Source(js),"style-src "+sha256Source(css),"connect-src 'none'",
    "object-src 'none'","base-uri 'none'","form-action 'none'","frame-ancestors 'self'",
  ].join('; ');
  return {bytes,mediaType:'text/html; charset=utf-8',sha256:digest(bytes),contentSecurityPolicy};
}
