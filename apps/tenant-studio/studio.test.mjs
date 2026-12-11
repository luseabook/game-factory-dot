import assert from 'node:assert/strict';
import test from 'node:test';
import {createStudioApi,scrubInvite,studioDraft,studioRecommendation,studioTemplates} from './studio.mjs';

const code='gfr_'+'a'.repeat(43);
test('invite fragment is removed with a neutral replacement and never copied into history state',()=>{
  const calls=[];
  const h={replaceState(...args){calls.push(args);}};
  const l={pathname:'/studio/',search:'?unknown=1',hash:'#invite='+code};
  assert.equal(scrubInvite(l,h),code);
  assert.deepEqual(calls,[[null,'','/studio/']]);
  assert.equal(scrubInvite({...l,hash:'#invite='+code+'&x=y'},h),'');
  assert.equal(scrubInvite({...l,hash:'',search:'?invite='+code},h),'');
  assert.ok(calls.every(call=>!JSON.stringify(call).includes(code)));
});

test('Studio auth uses a same-origin no-store JSON exchange and no bearer',async()=>{
  const calls=[];
  const request=createStudioApi(async(path,opts)=>{
    calls.push({path,opts});return new Response(JSON.stringify({actor:{role:'owner'}}),{status:201});
  });
  assert.equal((await request('session',{method:'POST',body:{inviteCode:code}})).actor.role,'owner');
  const [{path,opts}]=calls;
  assert.equal(path,'/studio/api/session');
  assert.equal(opts.credentials,'same-origin');assert.equal(opts.referrerPolicy,'no-referrer');
  assert.equal(opts.cache,'no-store');assert.equal(opts.headers.Authorization,undefined);
  assert.ok(!path.includes(code));
  await assert.rejects(request('https://example.test/steal'),/Unsupported/);
  await assert.rejects(request('drafts/../session'),/Unsupported/);
});

const listing=id=>({id,title:id,defaultTitle:'示例',previewPath:'/studio/api/templates/'+id+'/play'});
test('approved local template matching is optional; unknown or tied requests are not recommendations',()=>{
  const available=studioTemplates([listing('route-choice'),listing('dodge-collect'),listing('sequence-memory')]);
  assert.equal(studioRecommendation('躲避障碍并收集奖励',available),'dodge-collect');
  assert.equal(studioRecommendation('记住颜色的顺序',available),'sequence-memory');
  assert.equal(studioRecommendation('碰到分岔时规划路线',available),'route-choice');
  assert.equal(studioRecommendation('想做开放世界社交模拟',available),null);
  assert.equal(studioRecommendation('要同时躲避和记忆',available),null);
  assert.equal(studioRecommendation('记住颜色',available.slice(0,2)),null);
});

test('use only approved same-origin frame routes and show feedback for one exact version',()=>{
  const frames=studioTemplates([listing('route-choice'),{...listing('dodge-collect'),previewPath:'https://evil.test/x'},listing('custom')]);
  assert.deepEqual(frames.map(v=>v.previewPath),['/studio/api/templates/route-choice/play',null]);
  const good={id:'draft-1',title:'我的游戏',templateId:'route-choice',versionId:'version-2',version:2,playPath:'/studio/api/drafts/draft-1/play',
    feedback:[{id:'note-1',versionId:'version-1',comment:'只属于旧版'},{id:'note-2',versionId:'version-2',draftId:'draft-2',comment:'别的项目'},
      {id:'note-3',versionId:'version-2',draftId:'draft-1',comment:'目前版本',rating:null}]};
  assert.equal(studioDraft(good).playPath,good.playPath);
  assert.deepEqual(studioDraft(good).feedback.map(v=>[v.id,v.rating]),[['note-3',null]]);
  assert.equal(studioDraft({...good,playPath:'//evil.test/iframe'}).playPath,null);
});
