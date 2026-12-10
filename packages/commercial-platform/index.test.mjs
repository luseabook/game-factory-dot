import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHmac} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {actorAuthenticator,hash,install,handle,getProviderSecret} from './index.mjs';
import {providerVerifier,canon} from '../../apps/commercial-server/authority.mjs';
const principal=(tenantId='studio',role='owner')=>({tenantId,userId:role,role});
function runSetup(){
  const db=new DatabaseSync(':memory:');install(db);
  const fail=(code,message,status)=>{throw Object.assign(Error(message),{code,status});};
  const ctx={db,actor:principal(),now:123456,fail,creditEnabled:true,allowedProviders:['studio-gateway'],vaultKey:randomBytes(32)};
  function execute(action,body,overrides={}){
    db.exec('BEGIN IMMEDIATE');
    try{const out=handle({...ctx,...overrides},action,body);db.exec('COMMIT');return out;}
    catch(e){db.exec('ROLLBACK');throw e;}
  }
  return {db,ctx,execute};
}
test('bearer authentication uses trusted actor, does not expose configured digest',()=>{
  const token=randomBytes(32).toString('base64url');
  const who=principal();
  const auth=actorAuthenticator({principals:[{...who,tokenHash:hash(token)}]});
  assert.deepEqual(auth('Bearer '+token),who);
  assert.equal(auth('Bearer '+randomBytes(32).toString('base64url')),undefined);
  assert.equal(auth(''),null);
});
test('credits reserve and settle once, and different tenant cannot consume another hold',()=>{
  const {db,execute}=runSetup();
  try{
    assert.throws(()=>execute('billing.credit',{amount:100,reference:'invoice'},{creditEnabled:false}),{code:'CREDIT_DISABLED'});
    execute('billing.credit',{amount:100,reference:'invoice'});
    assert.throws(()=>execute('billing.credit',{amount:100,reference:'invoice'}),{code:'DUPLICATE_REFERENCE'});
    const held=execute('billing.reserve',{amount:80,reference:'probe'},{actor:principal('studio','operator')});
    assert.equal(held.balance.available,20);assert.equal(held.balance.held,80);
    assert.throws(()=>execute('billing.settle',{reservationId:held.reservationId},{actor:principal('other')}),{code:'NOT_FOUND'});
    assert.equal(execute('billing.settle',{reservationId:held.reservationId}).balance.spent,80);
    assert.throws(()=>execute('billing.release',{reservationId:held.reservationId}),{code:'INVALID_STATE'});
  }finally{db.close();}
});
test('released holds restore availability without increasing spend',()=>{
  const {db,execute}=runSetup();
  try{
    execute('billing.credit',{amount:100,reference:'invoice'});
    const held=execute('billing.reserve',{amount:70,reference:'known-unused'});
    const {balance}=execute('billing.release',{reservationId:held.reservationId});
    assert.deepEqual({...balance},{available:100,held:0,spent:0});
  }finally{db.close();}
});
test('encrypted credential is usable internally only for its provider and organization',()=>{
  const {db,ctx,execute}=runSetup();
  try{
    const secret='test-only-example-secret';
    const row=execute('vault.set',{provider:'studio-gateway',name:'development',secret});
    assert.ok(!JSON.stringify(row).includes(secret));
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM comm_vault').all()).includes(secret));
    assert.equal(getProviderSecret(ctx,{credentialId:row.id,provider:'studio-gateway'}),secret);
    assert.throws(()=>getProviderSecret({...ctx,actor:principal('other')},{credentialId:row.id,provider:'studio-gateway'}),{code:'CREDENTIAL_UNAVAILABLE'});
    const results=execute('vault.list',{});assert.ok(!JSON.stringify(results).includes(secret));
    assert.equal(execute('vault.list',{},{actor:principal('other')}).credentials.length,0);
  }finally{db.close();}
});
test('provider verifies scoped signature over canonical immutable bytes',()=>{
  const secretHex=randomBytes(32).toString('hex');
  const verify=providerVerifier({id:'provider-test',tenantId:'processor',secretHex});
  const payload={providerId:'provider-test',amount:900,reference:'receipt-A'};
  const signature=createHmac('sha256',Buffer.from(secretHex,'hex')).update('game-factory-v1\n').update(canon(payload)).digest('hex');
  assert.deepEqual(verify({payload,signature},principal('processor','provider')),payload);
  assert.equal(verify({payload:{...payload,amount:901},signature},principal('processor','provider')),null);
  assert.equal(verify({payload,signature},principal('other','provider')),null);
  assert.equal(verify({payload,signature},principal('processor','owner')),null);
});
