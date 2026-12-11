import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {acceptTenantInvite} from './tenants.mjs';

test('enrollment accepts exact secret in same-origin no-store JSON only, without URL/cookie/bearer propagation',async()=>{
  const inviteCode='gfr_'+randomBytes(32).toString('base64url');
  const token='gft_'+randomBytes(32).toString('base64url');
  const supplied=await acceptTenantInvite(inviteCode,async(path,request)=>{
    assert.equal(path,'/commercial/enroll');assert.equal(request.method,'POST');
    assert.equal(request.mode,'same-origin');assert.equal(request.credentials,'omit');
    assert.equal(request.cache,'no-store');assert.equal(request.redirect,'error');
    assert.equal(new Headers(request.headers).has('Authorization'),false);
    assert.deepEqual(JSON.parse(request.body),{inviteCode});
    return new Response(JSON.stringify({credential:{token}}));
  });
  assert.equal(supplied.credential.token,token);
});

test('malformed invitations and incomplete receipts never look like enrollment success',async()=>{
  let fetched=false;
  await assert.rejects(()=>acceptTenantInvite('wrong-format',()=>{fetched=true;}),{code:'TENANT_INVITE_UNAVAILABLE'});
  assert.equal(fetched,false);
  const inviteCode='gfi_'+randomBytes(32).toString('base64url');
  await assert.rejects(()=>acceptTenantInvite(inviteCode,()=>new Response(JSON.stringify({error:{code:'TENANT_INVITE_UNAVAILABLE'}}),{status:403})),
    {code:'TENANT_INVITE_UNAVAILABLE'});
  await assert.rejects(()=>acceptTenantInvite(inviteCode,()=>new Response(JSON.stringify({credential:{token:'short'}}))),
    /Enrollment not confirmed/);
});
