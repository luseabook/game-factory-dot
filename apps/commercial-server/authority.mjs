import {createHmac,timingSafeEqual} from 'node:crypto';
import {digestSafe} from '../../packages/commercial-platform/index.mjs';

export const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value==='object' ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])) : value;
export const canon = value=>JSON.stringify(canonical(value));

export function providerVerifier(provider) {
  if(!provider?.id||!digestSafe(provider.secretHex)||typeof provider.tenantId!=='string')return null;
  const key=Buffer.from(provider.secretHex,'hex');
  return (body,actor)=>{
    const {payload,signature}=body;
    if(actor?.role!=='provider'||actor.tenantId!==provider.tenantId||!payload||typeof payload!=='object'||Array.isArray(payload)||payload.providerId!==provider.id||!digestSafe(signature))return null;
    const actual=createHmac('sha256',key).update('game-factory-v1\n').update(canon(payload)).digest();
    return timingSafeEqual(actual,Buffer.from(signature,'hex')) ? structuredClone(payload):null;
  };
}
function record(map,key) { return typeof key==='string'&&map&&Object.hasOwn(map,key)?map[key]:null; }
export function marketContext(config,tools,{externalProvider=false,externalReady=false}={}){
  const legacy=externalProvider?null:providerVerifier(config?.provider);
  const enabled=config?.marketEnabled===true&&(externalProvider?externalReady:!!legacy);
  // Dedicated payment providers may update this ledger only through their
  // authenticated raw callback. A legacy test secret cannot bypass the bridge.
  const v=externalProvider?()=>null:legacy;
  return {
    enabled, providerId:config?.provider?.id,
    listingEvidence(b,actor,db){
      const proof=record(config.listing,b.evidenceRef),p=tools.project(db,b.projectId);
      if(!proof||proof.projectId!==b.projectId||!p||p.tenantId!==proof.sellerTenantId||p.buildSha256!==b.buildSha256||proof.buildSha256!==b.buildSha256||p.qualityStatus!=='PASS'||p.qualityTotal<85||!['LISTING','APPROVE_LISTING'].includes(p.decision?.outcome??p.decision?.decision??p.decision))return null;
      if(typeof tools.releaseCheck!=='function'||tools.releaseCheck(db,p,actor)!==true)return null;
      const history=tools.history(db,p.id);
      if(proof.verdictId!==p.qualityId||proof.ownerEpoch!==p.ownerEpoch||proof.projectRevision!==p.revision||proof.versionId!==p.versionId||!history||proof.grantSequence!==history.sequence||!Number.isSafeInteger(history.counts?.FULL_PROJECT)||proof.fullProjectGrants!==history.counts.FULL_PROJECT)return null;
      if(!p.approvalId||proof.approvalId!==p.approvalId||proof.rulesetId!==p.rulesetId)return null;
      return {...proof,score:p.qualityTotal,fullProjectGrants:history.counts.FULL_PROJECT};
    },
    buyerEvidence(b,list,actor){
      const proof=record(config.buyers,b.evidenceRef);
      return proof?.buyerTenantId===actor.tenantId&&proof.listingId===list.id?structuredClone(proof):null;
    },
    contractEvidence(b,order,actor){
      const proof=record(config.contracts,b.evidenceRef);
      return proof&&proof.orderId===order.id&&[proof.buyerTenantId,proof.sellerTenantId].includes(actor.tenantId)?structuredClone(proof):null;
    },
    cancellationEvidence(b,order,actor){
      const proof=record(config.cancellations,b.evidenceRef);
      return proof&&proof.orderId===order.id&&[order.buyerTenantId,order.sellerTenantId,order.buyer_tenant_id,order.seller_tenant_id].includes(actor.tenantId)?structuredClone(proof):null;
    },
    verifyReceipt:v,
    moveProject(order,actor,db){return tools.transfer(db,order,actor);}
  };
}
