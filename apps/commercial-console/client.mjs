export class CommercialError extends Error {
  constructor(message, {status=0,code='UNAVAILABLE'}={}){super(message);this.name='CommercialError';this.status=status;this.code=code;}
}
const knownCodes={
  UNAUTHORIZED:'令牌无效、已过期或不适用于此工作区。',
  AUTH_REQUIRED:'请使用该租户签发的访问令牌。',
  INVALID_TOKEN:'访问令牌无效。',
  FORBIDDEN:'当前身份不具备此操作的权限。',
  ROLE_FORBIDDEN:'当前身份不具备此操作的权限。',
  MARKET_DISABLED:'这个环境没有开放资产交易。',
  DELIVERY_DISABLED:'这个环境没有开放授权交付。',
  RELEASE_DISABLED:'这个环境没有开放发布审批。',
  STREAM_DISABLED:'这个环境没有开放私有试玩。',
  BLUEPRINT_DISABLED:'这个环境没有配置蓝图编译。',
  NOT_FOUND:'没有找到对应记录，或当前身份无权查看。',
  VALIDATION_ERROR:'输入没有通过服务端校验，请核对必填字段与格式。',
  BAD_INPUT:'输入没有通过服务端校验，请核对必填字段与格式。',
  STALE_REVISION:'修订号已变化，请读取最新记录后再提交。',
  CONFLICT:'当前记录状态不允许这项操作。',
  INVALID_STATE:'当前记录状态不允许这项操作。',
  IDEMPOTENCY_CONFLICT:'同一个请求号不能用于不同的内容。',
  CREDIT_DISABLED:'当前环境没有经过批准的积分入账通道。',
  VAULT_DISABLED:'当前环境未配置加密保险箱。',
  INSUFFICIENT_BALANCE:'积分余额不足。',
  INSUFFICIENT_CREDITS:'积分余额不足。',
  DELIVERY_UNAVAILABLE:'该授权已领取、已失效，或不属于当前身份。'
};
const fallback={
  400:'输入没有通过校验。',
  401:'令牌无效、已过期或不适用于此工作区。',
  403:'此身份或当前环境不允许这项操作。',
  404:'没有找到对应记录，或当前身份无权查看。',
  409:'当前记录已变化或不允许此操作，请读取最新状态。',
  413:'提交材料超过大小限制。',
  422:'输入没有通过服务端校验，请核对字段。',
  429:'请求过于频繁，请稍后用原内容重试。',
};
export function isToken(token){return typeof token==='string'&&(/^[A-Za-z0-9_-]{32,128}$/.test(token)||token.length<=18000&&/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token));}
export function safeText(value, max=500){
  if(typeof value!=='string')return '';
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'').slice(0,max);
}
export const isRecord = value => value!==null && typeof value==='object' && !Array.isArray(value);
export const makeKey = () => globalThis.crypto.randomUUID?.() ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(20)),v=>v.toString(16).padStart(2,'0')).join('');
export function canonical(value){
  if(Array.isArray(value))return value.map(canonical);
  if(isRecord(value))return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));
  return value;
}
function invalidResponse(status,code){
  const allowed=typeof code==='string' && /^[A-Z0-9_]{1,48}$/.test(code) ? code : 'INVALID_RESPONSE';
  return new CommercialError(Object.hasOwn(knownCodes,allowed)?knownCodes[allowed]:fallback[status]||'服务端没有确认成功。请读取记录，核对后再操作。',{status,code:allowed});
}
export function makeCommercialApi(fetcher=(...args)=>fetch(...args)){
  async function exchange(path,opts){
    let response;
    try{
      response=await fetcher(path,{mode:'same-origin',credentials:'omit',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(13000),...opts});
    }catch{
      throw new CommercialError('连接未确认。写操作请保留原内容，用同一个请求重试。');
    }
    let decoded;
    try{decoded=await response.json();}
    catch{throw invalidResponse(response.ok?0:response.status,null);}
    if(!response.ok||decoded?.ok===false||isRecord(decoded?.error)){
      throw invalidResponse(response.ok?422:response.status,decoded?.error?.code??decoded?.code);
    }
    if(!isRecord(decoded))throw invalidResponse(0,null);
    // This service returns unwrapped objects. Fields such as stream.frame's
    // "result" are domain data, not transport envelopes.
    return decoded;
  }
  return {
    health:()=>exchange('/commercial/health',{headers:{Accept:'application/json'}}),
    query(action,body,token,key,{keepalive=false}={}){
      if(!isToken(token))throw new CommercialError('请使用该租户签发的访问令牌。',{status:401,code:'AUTH_REQUIRED'});
      const headers={Accept:'application/json','Content-Type':'application/json',Authorization:'Bearer '+token};
      if(key)headers['Idempotency-Key']=key;
      return exchange('/commercial/api',{method:'POST',headers,body:JSON.stringify({action,body:canonical(body)}),keepalive});
    }
  };
}
export function encodeBase64(bytes) {
  let binary='';
  for(let pos=0;pos<bytes.length;pos+=16384)binary+=String.fromCharCode(...bytes.subarray(pos,pos+16384));
  return btoa(binary);
}
export async function digestBytes(bytes) {
  if(!globalThis.crypto?.subtle)throw new Error('此连接不支持安全摘要计算。');
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
}
export function verifyBlueprint(parsed) {
  const plain=(value,names)=>isRecord(value)&&Object.keys(value).length===names.length&&names.every(key=>Object.hasOwn(value,key));
  const n=(value,lo,hi)=>Number.isInteger(value)&&value>=lo&&value<=hi;
  if(!plain(parsed,['schemaVersion','id','title','family','seed','rules'])||parsed.schemaVersion!==1||
      !/^[a-z][a-z0-9-]{2,39}$/.test(typeof parsed.id==='string'?parsed.id:'')||typeof parsed.title!=='string'||
      !/^[\p{L}\p{N} ·、。-]{1,40}$/u.test(parsed.title)||!parsed.title.trim()||
      !['dodge-collect','route-choice','crate-push','sequence-memory'].includes(parsed.family)||!n(parsed.seed,0,4294967295)) {
    throw new Error('文件不是版本 1 的声明式蓝图。仅允许标识、名称、玩法类型、种子与数值规则。');
  }
  const r=parsed.rules;
  const valid=parsed.family==='dodge-collect'?
    plain(r,['lanes','turns','lives','target'])&&n(r.lanes,3,5)&&n(r.turns,6,20)&&n(r.lives,1,4)&&n(r.target,1,r.turns):
    parsed.family==='route-choice'?plain(r,['rounds','startEnergy','maxEnergy','target','obstacleRate'])&&n(r.rounds,4,12)&&n(r.startEnergy,4,16)&&n(r.maxEnergy,r.startEnergy,24)&&n(r.target,1,r.rounds)&&n(r.obstacleRate,20,80):
    parsed.family==='crate-push'?plain(r,['grid','moveLimit'])&&n(r.moveLimit,6,60)&&Array.isArray(r.grid)&&
      r.grid.length>=5&&r.grid.length<=9&&r.grid.every(row=>typeof row==='string'&&row.length>=5&&row.length<=9&&/^[#.PBG+*]+$/.test(row)):
    plain(r,['rounds','initialLength','maxMistakes','colors'])&&n(r.rounds,3,6)&&n(r.initialLength,2,4)&&n(r.maxMistakes,1,3)&&n(r.colors,3,4);
  if(!valid)throw new Error('蓝图参数超出允许范围，或包含未支持字段。');
  return parsed;
}
export async function decodeForm(form,spec) {
  const values={};
  for(const f of spec.fields){
    const field=form.elements.namedItem(f.key);
    if(!field)throw new Error('缺少字段：'+f.label);
    if(f.type==='checkbox'){values[f.key]=field.checked;continue;}
    if(f.type==='json-file'){
      const file=field.files?.[0];
      if(!file&&f.required===false)continue;
      if(!file||file.size<1||file.size>f.maxBytes||!file.name.toLowerCase().endsWith('.json'))throw new Error('请选择非空的 .json 文件。文件最多 '+Math.floor(f.maxBytes/1024)+' KiB。');
      let decoded;
      try{decoded=JSON.parse(await file.text());}catch{throw new Error('文件无法解析为有效 JSON。');}
      if(f.key!=='blueprint'&&!isRecord(decoded))throw new Error('需要 JSON 对象。');
      values[f.key]=f.key==='blueprint'?verifyBlueprint(decoded):decoded;
      continue;
    }
    if(f.type==='file'){
      const file=field.files?.[0];
      if(!file&&f.required===false)continue;
      if(!file||file.size<1||file.size>2*1024*1024)throw new Error('请选择非空且不超过 2 MiB 的文件。');
      if(!/^[\p{L}\p{N}_. -]{1,160}$/u.test(file.name)||file.name.startsWith('.')||file.name.includes('..'))throw new Error('文件名不符合受控交付格式。');
      const bytes=new Uint8Array(await file.arrayBuffer());
      if(f.kind==='image'){
        const prefix=bytes.subarray(0,12);
        const png=/\.png$/i.test(file.name)&&[137,80,78,71,13,10,26,10].every((v,i)=>prefix[i]===v);
        const jpeg=/\.jpe?g$/i.test(file.name)&&prefix[0]===255&&prefix[1]===216&&prefix[2]===255;
        const webp=/\.webp$/i.test(file.name)&&String.fromCharCode(...prefix.subarray(0,4))==='RIFF'&&String.fromCharCode(...prefix.subarray(8,12))==='WEBP';
        if(!png&&!jpeg&&!webp)throw new Error('只接受文件类型和字节一致的 PNG、JPEG 或 WebP。');
      }
      values.filename=file.name;
      values.sha256=await digestBytes(bytes);
      values.base64=encodeBase64(bytes);
      continue;
    }
    const value=field.value.trim();
    if(!value){if(f.required!==false)throw new Error('请填写'+f.label+'。');continue;}
    if(f.type==='number'){
      const n=Number(value);
      if(!Number.isSafeInteger(n)||n<f.min||n>f.max)throw new Error(f.label+'需要填写允许范围内的整数。');
      values[f.key]=n;
    }else if(f.type==='json'){
      if(value.length>262144)throw new Error(f.label+'超过 256 KB。');
      let decoded;
      try{decoded=JSON.parse(value);}catch{throw new Error(f.label+'不是有效的 JSON。');}
      if(f.as==='array'?!Array.isArray(decoded):!isRecord(decoded))throw new Error(f.label+'的 JSON 类型不正确。');
      values[f.key]=decoded;
    }else{
      if(spec.id==='production.graybox'&&Boolean(values.proof)===Boolean(values.automatedEvidenceId))
    throw new Error('请选择一项：自动灰盒证据，或人工灰盒证据。');
  if(spec.id==='art.register'&&values.base64&&['filename','sha256'].includes(f.key))throw new Error('上传文件时，请将网关文件名和摘要留空。');
      values[f.key]=value;
    }
  }
  if(spec.id==='market.status'&&Boolean(values.listingId)===Boolean(values.orderId))throw new Error('请只填写一个挂牌 ID 或订单 ID。');
  if(spec.id==='blueprint.register'&&([values.blueprint,values.gatewayJobId,values.contentPlanId].filter(Boolean).length!==1||(values.campaign===true?(!values.contentPlanId||Boolean(values.levelId)):Boolean(values.contentPlanId)!==Boolean(values.levelId))))
    throw new Error('请只选择蓝图文件、网关任务或制作方案关卡其中一项。');
  if(spec.id==='production.register_build'&&Boolean(values.artifactId)===Boolean(values.jobId))throw new Error('请只填写一个已核实的执行任务 ID 或产物 ID。');
  if(spec.id==='art.register'){
    if(Boolean(values.base64)===Boolean(values.gatewayJobId))throw new Error('请只选择素材文件或网关任务其中一项。');
    if(values.gatewayJobId&&(!values.filename||!values.sha256))throw new Error('确认网关结果时需要提供确切的文件名和 SHA-256。');
    if(values.purpose==='ART_VARIANT'&&!values.anchorId)throw new Error('登记衍生素材需要填入已获准的锚点 ID。');
  }
  return spec.transform?spec.transform(values):values;
}
export function keepCommand(error) {
  return error.status===0||error.status>=500||[408,425,429].includes(error.status);
}
