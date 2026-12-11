import {createHash,createPrivateKey,createPublicKey,sign,verify} from 'node:crypto';

export const KINDS=Object.freeze(['COLLECT','SELLER','PLATFORM','WARRANTY_HOLD','WARRANTY_RELEASE','REFUND']);
const capabilities=Object.freeze({COLLECT:'CUSTODY_COLLECT',SELLER:'SELLER_SETTLEMENT',PLATFORM:'PLATFORM_COMMISSION',
  WARRANTY_HOLD:'SEGREGATED_WARRANTY_HOLD',WARRANTY_RELEASE:'SEGREGATED_WARRANTY_RELEASE',REFUND:'CUSTODY_REFUND'});
const results=new Set(['SUCCEEDED','NOT_ACCEPTED','UNKNOWN']);
const record=(v)=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const key=(v)=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
const sha=(v)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const stamp=(v)=>Number.isSafeInteger(v)&&v>=0;
const nowMs=()=>Date.now();
const amount=(v)=>Number.isSafeInteger(v)&&v>0&&v<=1_000_000_000_000;
const digest=(v)=>createHash('sha256').update(v).digest('hex');
const slots=['instructionId','orderId','manifestSha256','kind','amountMinor','currency','buyerTenantId','sellerTenantId',
  'beneficiaryAccountRef','sourceAccountRef','destinationAccountRef','sourceOperationId','sourceInstitutionRef','notBefore'];
const without=(x,fields)=>record(x)&&Object.keys(x).every(k=>fields.includes(k));
const MAX=64*1024;
const tag='game-factory-institution-settlement-v1';

export class InstitutionError extends Error {
  constructor(code,disposition='NOT_SUBMITTED'){super(code);this.code=code;this.name='InstitutionError';this.disposition=disposition;}
}
const stop=(...x)=>{throw new InstitutionError(...x);};
function ed(v,kind){
  try {
    const k=kind==='public'&&v?.type==='public'?v:kind==='private'&&v?.type==='private'?v:
      kind==='public'?createPublicKey(v):createPrivateKey(v);
    if(k.type!==kind||k.asymmetricKeyType!=='ed25519')throw Error();
    return k;
  }catch{stop('INSTITUTION_TRUST_KEY_REQUIRED');}
}
const pubId=k=>digest((k.type==='public'?k:createPublicKey(k)).export({format:'der',type:'spki'}));
const signedBytes=(purpose,bytes)=>Buffer.concat([Buffer.from(tag+':'+purpose+'\n','utf8'),bytes]);
const toBytes=value=>Buffer.from(JSON.stringify(value),'utf8');
function bytes(v){
  if(!(v instanceof Uint8Array)||!v.byteLength||v.byteLength>MAX)stop('INSTITUTION_BODY_INVALID');
  return Buffer.from(v);
}
const b64=(v,len)=>typeof v==='string'&&new RegExp('^[A-Za-z0-9_-]{'+len+'}$').test(v);
const parse=v=>{try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(v));}catch{stop('INSTITUTION_BODY_INVALID');}};
function matchSignature(purpose,raw,signature,publicKey){
  if(!b64(signature,86))return false;
  const sig=Buffer.from(signature,'base64url');
  return sig.length===64&&sig.toString('base64url')===signature&&verify(null,signedBytes(purpose,raw),publicKey,sig);
}
const originOf=s=>{
  try {const u=new URL(s);return u.protocol==='https:'&&u.origin===s&&!u.username&&!u.password?u.origin:null;}
  catch{return null;}
};
function checkInstruction(i){
  if(!without(i,slots)||!['instructionId','orderId','buyerTenantId','sellerTenantId','beneficiaryAccountRef','sourceAccountRef','destinationAccountRef'].every(k=>key(i[k]))||
     !sha(i.manifestSha256)||!KINDS.includes(i.kind)||i.currency!=='CNY'||!amount(i.amountMinor)||
     i.buyerTenantId===i.sellerTenantId||i.sourceAccountRef===i.destinationAccountRef||
     (i.kind==='COLLECT'?i.sourceOperationId!==null||i.sourceInstitutionRef!==null:
       !sha(i.sourceOperationId)||!key(i.sourceInstitutionRef))||
     (i.kind==='WARRANTY_RELEASE'?!stamp(i.notBefore)||!i.notBefore:i.notBefore!==null))
    stop('INSTITUTION_FROZEN_INSTRUCTION_REQUIRED');
  return Object.freeze(Object.fromEntries(slots.map(k=>[k,i[k]])));
}
function bindingFor(c,i){
  const custody=c.custodyAccountRef,warranty=c.warrantyAccountRef,platform=c.platformAccountRef;
  if([custody,warranty,platform].includes(i.beneficiaryAccountRef))return false;
  switch(i.kind){
    case 'COLLECT':return i.destinationAccountRef===custody&&![warranty,platform].includes(i.sourceAccountRef);
    case 'WARRANTY_HOLD':return i.sourceAccountRef===custody&&i.destinationAccountRef===warranty;
    case 'WARRANTY_RELEASE':return i.sourceAccountRef===warranty&&i.destinationAccountRef===i.beneficiaryAccountRef;
    case 'PLATFORM':return i.sourceAccountRef===custody&&i.destinationAccountRef===platform;
    case 'SELLER':return i.sourceAccountRef===custody&&i.destinationAccountRef===i.beneficiaryAccountRef;
    case 'REFUND':return i.sourceAccountRef===custody&&![warranty,platform].includes(i.destinationAccountRef);
    default:return false;
  }
}
const capabilityFields=['protocol','capabilityId','mode','providerId','merchantId','origin','currency','contractRef',
  'regulatoryApprovalRef','custodyAccountRef','warrantyAccountRef','platformAccountRef','settlementKeySha256',
  'merchantKeySha256','scopes','issuedAt','expiresAt'];
const receiptFields=['protocol','mode','providerId','merchantId','capabilityId','receiptId','institutionRef',
  'operationId','instructionSha256','instruction','result','occurredAt','signedAt'];

export function createInstitutionAdapter({enabled=false,mode='STAGING',providerId,merchantId,origin,capabilityEnvelope,
  capabilityPublicKey,settlementPublicKey,merchantPrivateKey=null,transport=null,now=nowMs,
  productionTransportEnabled=false,approveProductionInstruction=null}={}){
  if(enabled!==true||!['STAGING','PRODUCTION'].includes(mode)||!key(providerId)||!key(merchantId)||!originOf(origin)||
     !record(capabilityEnvelope)||!withinCapabilityEnvelope(capabilityEnvelope)||typeof now!=='function')
    stop('INSTITUTION_CONFIGURATION_REQUIRED');
  const capKey=ed(capabilityPublicKey,'public'),setKey=ed(settlementPublicKey,'public');
  const merchant=merchantPrivateKey?ed(merchantPrivateKey,'private'):null;
  if(pubId(capKey)===pubId(setKey)||merchant&&[pubId(capKey),pubId(setKey)].includes(pubId(merchant)))
    stop('INSTITUTION_INDEPENDENT_KEYS_REQUIRED');
  const raw=Buffer.from(capabilityEnvelope.payload,'base64url');
  if(raw.toString('base64url')!==capabilityEnvelope.payload||
     !matchSignature('capability',bytes(raw),capabilityEnvelope.signature,capKey))stop('INSTITUTION_CAPABILITY_INVALID');
  const c=parse(raw);
  if(!without(c,capabilityFields)||c.protocol!==tag||c.mode!==mode||c.providerId!==providerId||c.merchantId!==merchantId||
     c.origin!==origin||c.currency!=='CNY'||!['capabilityId','contractRef','regulatoryApprovalRef','custodyAccountRef',
       'warrantyAccountRef','platformAccountRef'].every(k=>key(c[k]))||
     new Set([c.custodyAccountRef,c.warrantyAccountRef,c.platformAccountRef]).size!==3||
     c.settlementKeySha256!==pubId(setKey)||!sha(c.merchantKeySha256)||
     [pubId(capKey),pubId(setKey)].includes(c.merchantKeySha256)||merchant&&c.merchantKeySha256!==pubId(merchant)||
     !Array.isArray(c.scopes)||!c.scopes.length||c.scopes.length>6||new Set(c.scopes).size!==c.scopes.length||
     c.scopes.some(s=>!Object.values(capabilities).includes(s))||
     !stamp(c.issuedAt)||!stamp(c.expiresAt)||c.expiresAt<=c.issuedAt||c.expiresAt-c.issuedAt>366*86_400_000)
    stop('INSTITUTION_CAPABILITY_INVALID');
  function time(){const at=now();if(!stamp(at))stop('INSTITUTION_CLOCK_INVALID');return at;}
  function active(at=time()){if(at<c.issuedAt||at>=c.expiresAt)stop('INSTITUTION_CAPABILITY_EXPIRED');}
  active();
  function describe(value){
    const i=checkInstruction(value);
    if(!c.scopes.includes(capabilities[i.kind])||!bindingFor(c,i))stop('INSTITUTION_OPERATION_NOT_AUTHORIZED');
    const instructionSha256=digest(toBytes(i));
    const operationId=digest(toBytes([tag,mode,providerId,merchantId,instructionSha256]));
    return {instruction:i,instructionSha256,operationId};
  }
  function verifyReceipt({rawBody,signature,expected,preparedAt=null}={}){
    const at=time();active(at);
    const raw=bytes(rawBody);
    if(!matchSignature('receipt',raw,signature,setKey))stop('INSTITUTION_RECEIPT_SIGNATURE_INVALID');
    const r=parse(raw),v=describe(expected);
    if(!without(r,receiptFields)||r.protocol!==tag||r.mode!==mode||r.providerId!==providerId||r.merchantId!==merchantId||
       r.capabilityId!==c.capabilityId||!key(r.receiptId)||!key(r.institutionRef)||r.operationId!==v.operationId||
       r.instructionSha256!==v.instructionSha256||digest(toBytes(checkInstruction(r.instruction)))!==v.instructionSha256||
       !results.has(r.result)||!stamp(r.occurredAt)||!stamp(r.signedAt)||
       (preparedAt!==null&&!stamp(preparedAt))||r.occurredAt<(preparedAt??c.issuedAt)||r.signedAt<c.issuedAt||r.signedAt<r.occurredAt||
       r.signedAt>=c.expiresAt||Math.abs(at-r.signedAt)>300_000||
       v.instruction.notBefore!==null&&r.occurredAt<v.instruction.notBefore)
      stop('INSTITUTION_RECEIPT_BINDING_MISMATCH');
    return {receipt:{providerId,receiptId:r.receiptId,instructionId:v.instruction.instructionId,
      orderId:v.instruction.orderId,kind:v.instruction.kind,result:r.result,amountMinor:v.instruction.amountMinor,currency:'CNY'},
      operationId:v.operationId,institutionRef:r.institutionRef};
  }
  function assertTransportReady(value,purpose,at=time()){
    active(at);
    if(!['dispatch','reconcile'].includes(purpose))stop('INSTITUTION_OPERATION_NOT_AUTHORIZED');
    if(!merchant||typeof transport!=='function')stop('INSTITUTION_TRANSPORT_NOT_CONFIGURED');
    const v=describe(value);
    if(v.instruction.notBefore!==null&&at<v.instruction.notBefore)stop('INSTITUTION_WARRANTY_NOT_MATURE');
    if(mode==='PRODUCTION'){
      let allow=false;
      try{allow=productionTransportEnabled===true&&approveProductionInstruction?.(Object.freeze({
          ...v.instruction,mode,providerId,merchantId,operationId:v.operationId,instructionSha256:v.instructionSha256,purpose}))===true;}catch{}
      if(!allow)stop('INSTITUTION_PRODUCTION_APPROVAL_REQUIRED');
    }
    return v;
  }
  async function transmit(purpose,value,preparedAt=null){
    const at=time(),v=assertTransportReady(value,purpose,at);
    const raw=toBytes({protocol:tag,purpose,mode,providerId,merchantId,capabilityId:c.capabilityId,
      ...v,signedAt:at});
    const signature=sign(null,signedBytes(purpose,raw),merchant).toString('base64url');
    let response;
    try{response=await transport({url:origin+'/v1/custody/'+purpose,method:'POST',redirect:'error',body:raw,
      headers:{'Content-Type':'application/json','Accept':'application/json','Idempotency-Key':v.operationId,
        'X-Game-Factory-Institution-Signature':signature}});}
    catch{stop('INSTITUTION_OUTCOME_UNKNOWN','RECONCILE');}
    if(!Number.isInteger(response?.status)||response.status<200||response.status>=300)
      stop('INSTITUTION_OUTCOME_UNKNOWN','RECONCILE');
    try{
      // Reconciliation consumes only signed institution state. The caller does
      // not treat an HTTP response or this dispatch response as a market receipt.
      return {...verifyReceipt({rawBody:response.rawBody,signature:response.signature,expected:v.instruction,preparedAt}),
        disposition:'SIGNED_OBSERVATION_ONLY'};
    }catch{stop('INSTITUTION_OUTCOME_UNKNOWN','RECONCILE');}
  }
  return Object.freeze({mode,providerId,merchantId,capabilityId:c.capabilityId,
    accounts:Object.freeze({custody:c.custodyAccountRef,warranty:c.warrantyAccountRef,platform:c.platformAccountRef}),
    supports:kind=>Object.hasOwn(capabilities,kind)&&c.scopes.includes(capabilities[kind]),describe,assertTransportReady,
    dispatch:(instruction,{preparedAt}={})=>transmit('dispatch',instruction,preparedAt),
    reconcile:(instruction,{preparedAt}={})=>transmit('reconcile',instruction,preparedAt),verifyReceipt,
    verifyMarketWebhook:input=>verifyReceipt(input).receipt});
}
function withinCapabilityEnvelope(v){
  return without(v,['payload','signature'])&&typeof v.payload==='string'&&v.payload.length<=MAX&&/^[A-Za-z0-9_-]+$/.test(v.payload);
}
