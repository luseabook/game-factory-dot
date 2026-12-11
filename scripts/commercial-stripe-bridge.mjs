import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {configuredStripe,frozenStripeInstruction,installStripeBindings} from '../apps/commercial-server/stripe.mjs';

const [action,id]=process.argv.slice(2);
if(!['dispatch','reconcile'].includes(action)||!id||process.env.FACTORY_STRIPE_BRIDGE_ENABLED!=='operator-reviewed')
  throw Error('Payment bridge is disabled unless independently configured and activated by an operator.');
const config=JSON.parse(readFileSync(process.env.FACTORY_COMMERCIAL_AUTHORITY,'utf8'));
const db=new DatabaseSync(process.env.FACTORY_COMMERCIAL_DB);
db.exec('PRAGMA busy_timeout=4000;');installStripeBindings(db);
try{
  const stripe=configuredStripe(config,{transport:({url,...options})=>{
    const target=new URL(url);
    if(target.origin!=='https://api.stripe.com'||!target.pathname.startsWith('/v1/'))throw Error('Provider route not allowed');
    return fetch(target,{...options,redirect:'error',signal:AbortSignal.timeout(12000)});
  }});
  if(!stripe)throw Error('Stripe configuration unavailable');
  if(stripe.mode!=='TEST')throw Error('Stripe market bridge is test-only; card settlement does not prove custody.');
  const x=frozenStripeInstruction(db,config,id,stripe.providerId);
  if(!x)throw Error('No supported, verified instruction');
  const i=x.expected;
  if(action==='reconcile'){
    if(!i.providerObjectId)throw Error('No verified object binding');
    const receipt=await stripe.retrieve({providerObjectId:i.providerObjectId,expected:i});
    // Reconciliation reports state; only signed webhook endpoint updates the market ledger.
    console.log(JSON.stringify({id,providerObjectId:i.providerObjectId,result:receipt.result}));
  }else{
    if(!['PENDING','UNKNOWN'].includes(x.state))throw Error('Instruction is already terminal');
    if(i.providerObjectId){console.log(JSON.stringify({id,providerObjectId:i.providerObjectId,result:'ALREADY_DISPATCHED_RECONCILE'}));}
    else {
      // Persist the intent to dispatch before external effects. A crash/timeout is ambiguous:
      // reconcile via the institution before changing this record; do not blindly resend.
      const attempt=db.prepare('INSERT OR IGNORE INTO stripe_dispatch_attempts VALUES(?,?,?)').run(id,stripe.mode,Date.now());
      if(attempt.changes!==1)throw Error('Prior dispatch outcome uncertain; reconcile with institution without resending');
      const out=await ({COLLECT:stripe.paymentIntent,REFUND:stripe.refund,SELLER:stripe.transfer})[i.kind](i);
      db.prepare('INSERT OR IGNORE INTO stripe_bindings VALUES(?,?,?,?)').run(id,out.providerObjectId,out.mode,Date.now());
      const repeated=db.prepare('SELECT provider_object FROM stripe_bindings WHERE instruction=?').get(id);
      if(repeated?.provider_object!==out.providerObjectId)throw Error('External object binding conflict; reconcile manually');
      console.log(JSON.stringify({id,providerObjectId:out.providerObjectId,result:'PENDING'}));
    }
  }
} finally {db.close();}
