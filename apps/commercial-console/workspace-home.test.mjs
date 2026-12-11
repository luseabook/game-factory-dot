import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceHomeModel} from './workspace-home.mjs';

const identity=(role,userId='alice')=>({tenantId:'studio-a',userId,role});
const row=(id,state,updatedAt='2026-12-11T00:00:00.000Z',more={})=>(
  {id,state,title:'项目 '+id,tenantId:'studio-a',coderId:'bob',updatedAt,...more});

test('homepage separates this tenant’s work, blocked records, and unrelated projects',()=>{
  const rows=[
    row('recent-approved','APPROVED_LISTING','2026-12-11T00:06:00.000Z'),
    row('rework','REWORK_REQUIRED','2026-12-11T00:04:00.000Z'),
    row('draft-blocked','GRAYBOX_REJECTED','2026-12-11T00:03:00.000Z'),
    row('playtest','WAITING_PLAYTEST','2026-12-11T00:02:00.000Z'),
    row('check','NEEDS_ATTENTION','2026-12-11T00:01:00.000Z'),
    row('private-other','WAITING_PLAYTEST','2026-12-11T00:05:00.000Z',{tenantId:'studio-b'}),
    row('playtest','APPROVED_SELF'),row('<img>','WAITING_PLAYTEST'),null,
  ];
  const result=workspaceHomeModel({projects:rows},identity('owner'));
  assert.deepEqual(result.projects.map(p=>p.id),['recent-approved','rework','draft-blocked','playtest','check']);
  assert.deepEqual(result.work.map(x=>x.project.id),['check','playtest','rework']);
  assert.deepEqual(result.blocked.map(x=>x.project.id),['rework','draft-blocked','check']);
  assert.ok(result.work.every(x=>x.label&&x.detail));
});

test('homepage work suggestions respect reviewer independence, worker assignment and buyer scope',()=>{
  const projects=[
    row('self-quality','QUALITY_PENDING',undefined,{coderId:'alice'}),
    row('review','QUALITY_PENDING'),
    row('ledger','LEDGER_PENDING'),
    row('our-build','BUILD_PENDING',undefined,{coderId:'alice'}),
    row('other-build','BUILD_PENDING'),
  ];
  const work=role=>workspaceHomeModel({projects},identity(role)).work.map(x=>x.project.id);
  assert.deepEqual(work('reviewer'),['review','ledger']);
  assert.deepEqual(work('worker'),['our-build']);
  assert.deepEqual(work('operator'),['our-build','other-build']);
  assert.deepEqual(workspaceHomeModel({projects},identity('buyer')),{projects:[],work:[],blocked:[]});
  assert.deepEqual(workspaceHomeModel({projects},identity('provider')),{projects:[],work:[],blocked:[]});
});

test('homepage distinguishes a confirmed empty list from an unconfirmed payload',()=>{
  assert.equal(workspaceHomeModel({projects:null},identity('owner')),null);
  assert.equal(workspaceHomeModel({batches:[]},identity('owner')),null);
  assert.deepEqual(workspaceHomeModel({projects:[]},identity('owner')),{projects:[],work:[],blocked:[]});
});
