import * as engine from '../blueprint-engine/index.mjs';
import {cloneBinding,digest,int,isId,same} from './plan.mjs';

export const CAMPAIGN_SCOPE='CHROMIUM_SYNTHETIC_CAMPAIGN';
export const CAMPAIGN_PLAN_FORMAT='factory-chromium-campaign-plan-v1';
export const CAMPAIGN_POLICY='VISIBLE_SKILL_V1';
export const FIRST_REWARD_LIMIT_MS=10_000;
export const CAMPAIGN_IDLE_MS=350;
export const CAMPAIGN_ADVANTAGE=1.6;

// This protocol is fixed before the browser starts. No seed override, post-test
// selection, level substitution, retry after an in-game loss, or threshold knob.
export function makeCampaignPlan({binding,campaign,runId,createdAt}) {
  const scoped=cloneBinding(binding), model=engine.validateCampaign(campaign);
  if(!isId(runId)||!int(createdAt,0,Number.MAX_SAFE_INTEGER)||model.levels.length<3||model.levels.length>6)
    throw new TypeError('Campaign plan requires 3–6 authored levels and valid capture coordinates');
  const levels=model.levels.map(({id,blueprint})=>({id,seed:blueprint.seed,blueprintSha256:digest(blueprint)}));
  if(new Set(levels.map(l=>l.id)).size!==levels.length||
    new Set(model.levels.map(({blueprint})=>digest({family:blueprint.family,seed:blueprint.seed,rules:blueprint.rules}))).size!==levels.length)
    throw new TypeError('Campaign levels must be mechanically distinct');
  return {format:CAMPAIGN_PLAN_FORMAT,scope:CAMPAIGN_SCOPE,policy:CAMPAIGN_POLICY,
    runId,createdAt,binding:scoped,sourceDigest:digest(model),campaign:model,levels,
    adMode:'none',viewport:{width:390,height:844},firstRewardLimitMs:FIRST_REWARD_LIMIT_MS,
    idleWindowMs:CAMPAIGN_IDLE_MS,skillRatioMinimum:CAMPAIGN_ADVANTAGE,audioLocation:'CAMPAIGN_LAUNCH_LEVEL',
    growthPolicy:model.levels[0].blueprint.family==='route-choice'?'PERSISTENCE_AND_MATCHED_SHIELD':'PERSISTENCE_ONLY'};
}

export function validateCampaignPlan(input){
  const checked=makeCampaignPlan({binding:input?.binding,campaign:input?.campaign,runId:input?.runId,createdAt:input?.createdAt});
  if(!same(checked,input))throw new TypeError('Invalid campaign plan or threshold drift');
  return checked;
}

export function campaignManifestMatches(plan,manifest){
  return !!(manifest?.campaign&&manifest.campaign.schemaVersion===1&&manifest.campaign.sha256===plan.sourceDigest&&
    manifest.campaign.adMode===plan.adMode&&manifest.buildSha256===plan.binding.buildSha256&&
    manifest.rulesetId===plan.binding.rulesetId&&
    same(manifest.campaign.levels,plan.levels.map(({id,blueprintSha256})=>({id,blueprintSha256}))));
}

export const campaignAudioPlan=plan=>({blueprint:plan.campaign.levels[0].blueprint,seeds:[plan.levels[0].seed],viewport:plan.viewport});
