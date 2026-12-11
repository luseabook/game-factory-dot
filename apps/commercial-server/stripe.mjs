import {createStripeAdapter} from '../../packages/payment-provider/index.mjs';
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(x);
const supported=new Set(['COLLECT','REFUND','SELLER']);
export function installStripeBindings(db){
  db.exec(`CREATE TABLE IF NOT EXISTS stripe_bindings(instruction TEXT PRIMARY KEY,provider_object TEXT NOT NULL UNIQUE,mode TEXT NOT NULL,created INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS stripe_dispatch_attempts(instruction TEXT PRIMARY KEY,mode TEXT NOT NULL,created INTEGER NOT NULL) STRICT;`);
}
export function frozenStripeInstruction(db,authority,rawId,providerId){
  if(!id(rawId))return null;
  const row=db.prepare('SELECT body FROM market_instructions WHERE id=?').get(rawId);
  if(!row)return null;
  const i=JSON.parse(row.body);
  if(i.providerId!==providerId||!supported.has(i.kind)||i.currency!=='CNY'||!Number.isSafeInteger(i.amountMinor)||i.amountMinor<1)return null;
  const seed={instructionId:i.id,orderId:i.orderId,kind:i.kind,currency:'cny',amountMinor:i.amountMinor};
  const business=Array.isArray(authority.stripe?.businessBindings)?authority.stripe.businessBindings.find(x=>x.instructionId===i.id&&x.orderId===i.orderId&&x.kind===i.kind&&x.amountMinor===i.amountMinor&&x.currency==='cny'):null;
  if(i.kind==='REFUND'){if(!/^pi_[A-Za-z0-9]+$/.test(business?.paymentIntentId||''))return null;seed.paymentIntentId=business.paymentIntentId;}
  if(i.kind==='SELLER'){
    if(!/^acct_[A-Za-z0-9]+$/.test(business?.destinationAccount||'')||!/^ch_[A-Za-z0-9]+$/.test(business?.sourceChargeId||''))return null;
    seed.destinationAccount=business.destinationAccount;seed.sourceChargeId=business.sourceChargeId;
  }
  const map=db.prepare('SELECT provider_object FROM stripe_bindings WHERE instruction=?').get(i.id);
  if(map)seed.providerObjectId=map.provider_object;
  return {expected:seed,state:i.state};
}
export function configuredStripe(authority,{env=process.env,transport=async()=>{throw Error('Outbound payment transport not enabled here');}}={}){
  const s=authority.stripe;
  if(!s?.enabled||!authority.provider?.id||s.providerId!==authority.provider.id)return null;
  if(authority.institution?.enabled===true&&authority.institution.providerId===s.providerId)return null;
  return createStripeAdapter({enabled:true,mode:s.mode||'TEST',providerId:s.providerId,
    secretKey:env.FACTORY_STRIPE_RESTRICTED_KEY,webhookSecret:env.FACTORY_STRIPE_WEBHOOK_SECRET,
    expectedAccount:s.expectedAccount||null,transport,
    liveTransportEnabled:env.FACTORY_APPROVE_STRIPE_LIVE==='operator-reviewed',liveAuthority:s.liveAuthority,
    authorizeLiveInstruction:i=>Array.isArray(s.liveApprovalProofs)&&s.liveApprovalProofs.some(x=>
      x.approved===true&&x.validUntil>Date.now()&&x.instructionId===i.instructionId&&x.orderId===i.orderId&&
      x.kind===i.kind&&x.amountMinor===i.amountMinor&&x.currency===i.currency&&x.operation===i.operation&&
      (x.paymentIntentId||null)===(i.paymentIntentId||null)&&(x.destinationAccount||null)===(i.destinationAccount||null)&&
      (x.sourceChargeId||null)===(i.sourceChargeId||null))});
}
export function readStripeEvent({db,authority,stripe,body,signature}){
  // Card/Connect settlement is not evidence of legally segregated market custody.
  // The Stripe receipt bridge is a TEST-only accounting fixture; live market
  // balances advance exclusively via a configured institutional custody route.
  if(!stripe||stripe.mode!=='TEST'||authority.institution?.enabled===true&&authority.institution.providerId===stripe.providerId)return null;
  try{
    // Untrusted event content is used only to locate a server-owned instruction.
    const parsed=JSON.parse(body.toString('utf8')),metadata=parsed.data?.object?.metadata;
    const rawId=metadata?.gf_instruction_id??metadata?.instruction_id??metadata?.instructionId;
    const frozen=frozenStripeInstruction(db,authority,rawId,stripe.providerId);
    if(!frozen?.expected?.providerObjectId||db.prepare('SELECT mode FROM stripe_bindings WHERE instruction=?').get(rawId)?.mode!==stripe.mode)return null;
    const receipt=stripe.verifyMarketWebhook({rawBody:body,signature,expected:frozen.expected});
    // A failure signal can require financial reconciliation and doesn't unlock the order here.
    return receipt?.result==='SUCCEEDED'?receipt:null;
  }catch{return null;}
}
