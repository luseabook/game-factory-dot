import http from 'node:http';
import {randomUUID,randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {openStore} from './store.mjs';
import {collectBuild,readBuild,loadBuildModule,isHash,isAsset,sha256} from './builds.mjs';
import {screenBatch,demoCandidates} from '../../packages/greenlight/index.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const controlPort=port(process.env.PORT||4170),previewPort=port(process.env.PREVIEW_PORT||4171);
if(controlPort===previewPort)throw Error('Preview and control must use distinct origins');
const loop='127.0.0.1',origin='http://'+loop+':'+controlPort,preview='http://'+loop+':'+previewPort;
const dbPath=resolve(process.env.FACTORY_DB||resolve(root,'.factory/factory.sqlite'));
const buildRoot=resolve(dirname(dbPath),'artifact-cache');
const {db,s,transaction}=openStore(dbPath);
const TEST=process.env.FACTORY_TEST_FIXTURES==='1';
const json=JSON.stringify, parse=JSON.parse, now=()=>new Date().toISOString();
const namedDemo=()=>demoCandidates().find(c=>c.id==='candidate-b');
const mime={html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',mjs:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',svg:'image/svg+xml'};
const makeError=(code,message,status=409)=>Object.assign(new Error(message),{code,status});
const sameOrigin=(req,url)=>!req.headers.origin||req.headers.origin===url;
const types={CONTINUE:'APPROVED_PROTOTYPE',REWORK:'REWORK_REQUESTED',REJECT:'REJECTED'};
function port(input){const p=Number(input);if(!Number.isInteger(p)||p<1024||p>65535)throw Error('Invalid port');return p;}
function event(type,projectId,detail){s.event.run(json({type,at:now(),...(projectId?{projectId}:{}),detail}));}
function send(res,status,body){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(json(body));
}
function fail(res,e){
  if(!e.status)console.error(e);
  send(res,e.status||500,{error:{code:e.status?e.code:'SERVER_ERROR',message:e.status?e.message:'Unexpected server error'}});
}
async function body(req){
  if(!String(req.headers['content-type']||'').startsWith('application/json'))throw makeError('BAD_INPUT','Expected JSON',422);
  let n=0;const chunks=[];
  for await(const chunk of req){n+=chunk.length;if(n>512*1024)throw makeError('PAYLOAD_TOO_LARGE','Request exceeds 512 KiB',413);chunks.push(chunk);}
  try{const o=parse(Buffer.concat(chunks).toString('utf8'));if(!o||typeof o!=='object'||Array.isArray(o))throw Error();return o;}
  catch{throw makeError('BAD_INPUT','Invalid JSON object',422);}
}
function headers(host){
  return {'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin','Cache-Control':'no-store',
    ...(host==='preview'?{'Permissions-Policy':'camera=(), microphone=(), geolocation=()'}:{})};
}
function asset(res,name,bytes,host,extra={}){
  res.writeHead(200,{...headers(host),'Content-Type':mime[name.split('.').at(-1)]||'application/octet-stream',...extra}); res.end(bytes);
}
function find(id){
  const row=s.get.get(id);if(!row)throw makeError('NOT_FOUND','Project not found',404);return parse(row.body);
}
function playCount(p){return p.build?Number(s.playCount.get(p.id,p.build.sha256).count):0;}
function state(){
  return {revision:Number(s.revision.get().rev),batches:s.runs.all().map(r=>parse(r.body)),
    projects:s.projects.all().map(r=>{const p=parse(r.body);return {...p,playCount:playCount(p)};}),
    events:s.events.all().map(row=>({seq:row.seq,...parse(row.body)})),
    capabilities:{scope:'INTERNAL_H5',commercialArt:false,unity:false,externalTenants:false,marketplace:false}};
}
function mustRevision(p,b){if(!Number.isSafeInteger(b.revision)||p.revision!==b.revision)throw makeError('STALE_REVISION','Refresh the current project revision first');}
function mustState(p,...allowed){if(!allowed.includes(p.state))throw makeError('INVALID_STATE','Action not allowed from '+p.state);}
function advance(p,changes,eventName,detail){
  const next={...p,...changes,revision:p.revision+1};
  if(s.update.run(next.revision,json(next),p.id,p.revision).changes!==1)throw makeError('STALE_REVISION','Project changed');
  event(eventName,p.id,detail);
  return next;
}
const canonical=o=>Array.isArray(o)?o.map(canonical):o&&typeof o==='object'?Object.fromEntries(Object.keys(o).sort().map(k=>[k,canonical(o[k])])):o;
function saveWrite(req,path,b,apply){
  const k=req.headers['idempotency-key'];
  if(typeof k!=='string'||!/^[a-zA-Z0-9._:-]{8,150}$/.test(k))throw makeError('IDEMPOTENCY_REQUIRED','Provide a stable Idempotency-Key',422);
  const fingerprint=sha256(json([path,canonical(b)]));
  function check(){const r=s.receipt.get(k);
    if(r&&r.fingerprint!==fingerprint)throw makeError('IDEMPOTENCY_CONFLICT','This key was used for a different request');
    return r?{status:r.status,body:parse(r.body)}:null;}
  const recorded=check();
  return {recorded,apply:()=>transaction(()=>{const duplicate=check();if(duplicate)return duplicate;const result=apply();s.saveReceipt.run(k,fingerprint,result.status,json(result.body));return result;})};
}
function submit(b){
  let result;
  try{result=screenBatch(b.candidates);}catch(e){throw makeError('BAD_INPUT',e.message,422);}
  const id=randomUUID(),pick=b.candidates.find(c=>c.id===result.selectedId), projectId=pick?randomUUID():null;
  const snapshot={id,createdAt:now(),candidates:b.candidates,result,projectId};
  s.run.run(id,snapshot.createdAt,json(snapshot));
  if(pick){
    const demo=namedDemo();
    const defaultArtifact=!!demo&&['id','title','pitch','mechanic'].every(k=>isDeepStrictEqual(demo[k],pick[k]));
    const p={id:projectId,batchId:id,candidateId:pick.id,title:pick.title,state:'GRAYBOX_SELECTED',revision:1,build:null,evidence:null,decision:null,defaultArtifact};
    s.insert.run(p.id,id,p.revision,json(p));
  }
  event(pick?'CANDIDATE_LOCKED':'BATCH_NO_WINNER',projectId,{batchId:id,selectedId:result.selectedId});
  return {status:201,body:{id,result,projectId}};
}
function build(p) {
  mustState(p,'GRAYBOX_SELECTED');
  if(!p.defaultArtifact)throw makeError('BUILD_CAPABILITY_REQUIRED','This iteration can build only the registered example; other candidates need a registered artifact');
  const {manifest,...artifact}=collectBuild(resolve(root,'packages/graybox'));
  s.saveBuild.run(artifact.sha256,manifest);
  const next=advance(p,{build:{...artifact,builtAt:now()},state:'BUILD_READY'},'BUILD_REGISTERED',{buildSha256:artifact.sha256});
  return {status:200,body:{build:next.build,state:next.state,revision:next.revision}};
}
const sampleSeed=314159;
async function getProbe(p,b){
  const registered=p.build;
  let proof=null,status='RETRY_INFRA',reason=null;
  if(TEST&&b.fixture==='unavailable')reason='TEST_COLLECTOR_UNAVAILABLE';
  else if(TEST&&b.fixture==='quality-failure')status='FAIL';
  else try{
    const files=readBuild(s.getBuild.get(registered.sha256),registered.sha256);
    const mod=await loadBuildModule(files,registered.sha256,'probe.mjs',buildRoot);
    proof=await mod.runProbe(sampleSeed);
    if(typeof proof?.pass!=='boolean'||proof.outcomes?.length!==4)throw Error('Incomplete probe');
    const matrix=new Set(proof.outcomes.map(o=>o.scenario+':'+o.action));
    if(['A:direct','A:bank','B:direct','B:bank'].some(k=>!matrix.has(k)))throw Error('Incomplete trial matrix');
    status=proof.pass?'PASS':'FAIL';
  }catch(e){console.warn('Probe unavailable:',e.message);reason='COLLECTOR_UNAVAILABLE';}
  return {...proof,id:randomUUID(),seed:sampleSeed,buildSha256:registered.sha256,rulesetId:registered.rulesetId,status,pass:status==='PASS',reason,testFixture:TEST&&b.fixture?true:undefined,capturedAt:now()};
}
function storeProbe(p,e){
  const state={PASS:'READY_FOR_PLAYTEST',FAIL:'GRAYBOX_FAILED',RETRY_INFRA:'RETRY_INFRA'}[e.status];
  const next=advance(p,{state,evidence:e},'GRAYBOX_'+e.status,{evidenceId:e.id,buildSha256:e.buildSha256,reason:e.reason});
  return {status:200,body:{evidence:e,state,revision:next.revision}};
}
function createSession(p){
  mustState(p,'READY_FOR_PLAYTEST');
  const token=randomBytes(24).toString('base64url'),seed=p.evidence.seed,sha=p.build.sha256;
  s.session.run(sha256(token),p.id,sha,seed,Date.now()+15*60*1000);
  event('PLAY_ACCESS_GRANTED',p.id,{buildSha256:sha,kind:'PLAYABLE_PACKAGE',scope:'INTERNAL_H5'});
  const url=preview+'/play/assets/'+sha+'/index.html?'+new URLSearchParams({build:sha,session:token,seed:String(seed)});
  return {status:200,body:{url,buildSha256:sha,seed}};
}
function decide(p,b){
  if(!p.build||b.buildSha256!==p.build.sha256)throw makeError('BUILD_MISMATCH','Decision must bind the registered build');
  mustState(p,'READY_FOR_PLAYTEST');
  if(!Object.hasOwn(types,b.decision)||typeof b.reason!=='string'||!b.reason.trim()||b.reason.length>1200)throw makeError('BAD_INPUT','Valid decision and reason required',422);
  if(!p.evidence?.pass||p.evidence.buildSha256!==p.build.sha256)throw makeError('INVALID_STATE','Current build needs a valid independent probe');
  if(b.decision==='CONTINUE'&&playCount(p)===0)throw makeError('NO_PLAY_EVIDENCE','Play a real round on this build before continuing');
  const decision={id:randomUUID(),decision:b.decision,outcome:b.decision,reason:b.reason.trim(),buildSha256:p.build.sha256,rulesetId:p.build.rulesetId,evidenceId:p.evidence.id,at:now()};
  const next=advance(p,{state:types[b.decision],decision},'HUMAN_DECISION',decision);
  return {status:200,body:{state:next.state,revision:next.revision,decision}};
}
const control=http.createServer(async(req,res)=>{
  try{
    if(![loop+':'+controlPort,'localhost:'+controlPort].includes(req.headers.host))throw makeError('FORBIDDEN','Internal local origin only',403);
    const {pathname:path}=new URL(req.url,origin);
    if(req.method==='GET'){
      if(path==='/api/state')return send(res,200,state());
      const evidencePath=/^\/api\/projects\/([0-9a-f-]{36})\/evidence$/.exec(path);
      if(evidencePath){
        const p=find(evidencePath[1]);
        const plays=p.build?s.plays.all(p.id,p.build.sha256).map(r=>({...parse(r.body),recordedAt:r.created_at})):[];
        return send(res,200,{projectId:p.id,revision:p.revision,build:p.build,probe:p.evidence,plays,decision:p.decision});
      }
      if(path==='/api/demo-candidates')return send(res,200,{candidates:demoCandidates()});
      if(path==='/api/health')return send(res,200,{ok:true,scope:'INTERNAL_H5',previewOrigin:preview});
      if(path==='/favicon.ico'){res.writeHead(204);return res.end();}
      const match=/^\/(?:console\/)?([A-Za-z0-9._-]+\.(?:html|m?js|css|svg))$/.exec(path);
      const f=path==='/'?'index.html':match?.[1];
      if(f){try{return asset(res,f,readFileSync(resolve(root,'apps/web-console',f)),'control');}catch(e){if(e.code!=='ENOENT')throw e;}}
    }
    if(req.method==='POST'){
      if(!sameOrigin(req,origin)&&!sameOrigin(req,'http://localhost:'+controlPort))throw makeError('FORBIDDEN','Cross-origin mutation is not available',403);
      if(path==='/api/batches'){const b=await body(req);const result=saveWrite(req,path,b,()=>submit(b)).apply();return send(res,result.status,result.body);}
      const m=/^\/api\/projects\/([0-9a-f-]{36})\/(build|probe|play-session|decision)$/.exec(path);
      if(m){
        const [,id,action]=m,b=await body(req);let proof;
        const op=saveWrite(req,path,b,()=>{
          const p=find(id);mustRevision(p,b);
          if(action==='build')return build(p);
          if(action==='probe'){mustState(p,'BUILD_READY','RETRY_INFRA');return storeProbe(p,proof);}
          if(action==='play-session')return createSession(p);
          return decide(p,b);
        });
        if(op.recorded)return send(res,op.recorded.status,op.recorded.body);
        if(action==='probe'){const p=find(id);mustRevision(p,b);mustState(p,'BUILD_READY','RETRY_INFRA');proof=await getProbe(p,b);}
        const result=op.apply();return send(res,result.status,result.body);
      }
    }
    throw makeError('NOT_FOUND','Route not found',404);
  }catch(e){if(!res.headersSent)fail(res,e);else res.end();}
});
function validSession(token,build) {
  if(typeof token!=='string'||!/^[A-Za-z0-9_-]{32}$/.test(token)||!isHash(build))throw makeError('PLAY_FORBIDDEN','Valid play session required',403);
  const row=s.getSession.get(sha256(token));
  if(!row||row.build_sha!==build||row.expires<=Date.now())throw makeError('PLAY_FORBIDDEN','Play session unavailable or expired',403);
  const p=find(row.project_id);
  if(p.build?.sha256!==build||p.state!=='READY_FOR_PLAYTEST')throw makeError('PLAY_FORBIDDEN','Build no longer open for play',403);
  return row;
}
const trial=http.createServer(async(req,res)=>{
  try{
    if(req.headers.host!==loop+':'+previewPort)throw makeError('FORBIDDEN','Internal preview origin only',403);
    const u=new URL(req.url,preview);
    if(req.method==='POST'&&u.pathname==='/play/events'){
      if(!sameOrigin(req,preview))throw makeError('FORBIDDEN','Cross-origin play submission is not available',403);
      const b=await body(req), sess=validSession(b.session,b.buildSha256);
      if(b.seed!==sess.seed||!['A','B'].includes(b.scenario)||!['direct','bank'].includes(b.action))throw makeError('BAD_INPUT','Unexpected trial inputs',422);
      const files=readBuild(s.getBuild.get(sess.build_sha),sess.build_sha);
      const mod=await loadBuildModule(files,sess.build_sha,'engine.mjs',buildRoot);
      const outcome=mod.simulate({scenario:b.scenario,seed:b.seed,action:b.action});
      if(!isDeepStrictEqual(canonical(b.outcome),canonical(outcome)))throw makeError('BAD_INPUT','Outcome does not match registered build replay',422);
      const ref=sha256(json([sess.token_hash,b.scenario,b.action]));
      const receipt={id:ref,buildSha256:sess.build_sha,scenario:b.scenario,seed:sess.seed,action:b.action,outcome};
      transaction(()=>{
        validSession(b.session,b.buildSha256);
        if(s.play.run(ref,sess.token_hash,sess.project_id,sess.build_sha,json(receipt),now()).changes)
          event('PLAY_TRACE_VERIFIED',sess.project_id,{id:ref,buildSha256:sess.build_sha,scenario:b.scenario,action:b.action,won:outcome.won});
      });
      return send(res,200,{ok:true,status:'VERIFIED',verified:true,receipt});
    }
    const m=/^\/play\/assets\/([a-f0-9]{64})\/([A-Za-z0-9._-]+)$/.exec(u.pathname);
    if(req.method==='GET'&&m&&isAsset(m[2])&&!['probe.mjs'].includes(m[2])){
      const [,sha,name]=m, token=u.searchParams.get('session')||/(?:^|;\s*)gf_play=([A-Za-z0-9_-]{32})(?:;|$)/.exec(req.headers.cookie||'')?.[1];
      validSession(token,sha);
      const files=readBuild(s.getBuild.get(sha),sha);
      if(!Object.hasOwn(files,name))throw makeError('NOT_FOUND','Asset not found',404);
      const cookie=name==='index.html'?{'Set-Cookie':'gf_play='+token+'; Path=/play/assets/'+sha+'/; HttpOnly; SameSite=Strict; Max-Age=900'}:{};
      return asset(res,name,Buffer.from(files[name],'base64'),'preview',cookie);
    }
    throw makeError('NOT_FOUND','Route not found',404);
  }catch(e){if(!res.headersSent)fail(res,e);else res.end();}
});
control.listen(controlPort,loop,()=>console.log('Game Factory console '+origin));
trial.listen(previewPort,loop,()=>console.log('Isolated-origin preview '+preview));
function shutdown(){control.close();trial.close();db.close();}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
