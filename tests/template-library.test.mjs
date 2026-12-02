import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL_PROMPTS } from '../prompts-library.js';
import { templateVariables, fillTemplate, findTemplates, libraryCatalog, readTemplateLibrary, changeTemplateLibrary, mergeTemplateLibraries } from '../template-library.js';
import { mockChrome } from './mock-chrome.mjs';
import { createTabRunner } from '../tab-runner.js';
import { readBackup } from '../backup.js';

const draft = { name: 'Weekly report', category: 'Business & Productivity', description: 'A team progress report.',
  tags: ['team','weekly'], prompt: 'Summarize {notes} for {audience}. Repeat { notes }.' };
const custom = () => changeTemplateLibrary(undefined, { operation:'save', template:draft });

async function router() {
  const env = mockChrome();
  env.session.qprompterTabSession = true;
  await import('../background.js?templates=' + crypto.randomUUID());
  const send = (message, id = 1) => new Promise(resolve => chrome.runtime.onMessage.listeners[0](
    {tabId:id,...message}, {url:'chrome-extension://test/sidepanel.html?tabId='+id}, resolve));
  return { env, send };
}

test('bundled catalog IDs stay stable and variables ignore JSON examples', () => {
  assert.equal(new Set(ALL_PROMPTS.map(item => item.id)).size,ALL_PROMPTS.length);
  assert.equal(ALL_PROMPTS.length,100);
  for (const item of ALL_PROMPTS) assert.ok(item.name && item.description && item.prompt);
  const source = '{topic} { topic } {source_material} {"key":"value"} {audience}';
  assert.deepEqual(templateVariables(source),['topic','source_material','audience']);
  assert.equal(fillTemplate('{topic} and {audience}',new Map([['topic','$& {audience}']])), '$& {audience} and {audience}');
});

test('search ranks titles, accepts prefixes and familiar task terms, and requires every query term', () => {
  const catalog = libraryCatalog(readTemplateLibrary());
  assert.equal(findTemplates(catalog,{query:'blog'})[0].id,'writing-001');
  assert.ok(findTemplates(catalog,{query:'newslet'}).some(item=>item.id==='writing-002'));
  assert.ok(findTemplates(catalog,{query:'cv'}).some(item=>item.id==='career-001'));
  assert.ok(findTemplates(catalog,{query:'reels'}).some(item=>item.id==='writing-009'));
  assert.deepEqual(findTemplates(catalog,{query:'blog impossibleterm'}),[]);
  assert.deepEqual(findTemplates(catalog,{query:'constructor'}),[]);
  assert.ok(findTemplates(catalog,{query:'bug',category:'Coding & Engineering'}).every(item=>item.category==='Coding & Engineering'));
});

test('favorites and personal templates share one catalog without mutating bundled content', () => {
  const library = custom();
  const own = library.customTemplates[0];
  const favorite = changeTemplateLibrary(library,{operation:'favorite', id:own.id,value:true});
  assert.deepEqual(findTemplates(libraryCatalog(favorite),{scope:'favorites'}).map(item=>item.id),[own.id]);
  assert.equal(findTemplates(libraryCatalog(favorite),{scope:'mine'}).length,1);
  assert.equal(findTemplates(libraryCatalog(favorite),{query:'weekly team'})[0].id,own.id);
  const deleted = changeTemplateLibrary(favorite,{operation:'delete',id:own.id,expectedRevision:own.revision});
  assert.deepEqual(deleted,{customTemplates:[],favoriteIds:[]});
  assert.equal(ALL_PROMPTS.length,100);
});

test('stale personal edits and malformed templates leave the stored version intact', () => {
  const library = custom();
  const current = library.customTemplates[0];
  const updated = changeTemplateLibrary(library,{operation:'save',id:current.id,expectedRevision:current.revision,template:{...draft,name:'Updated'}});
  assert.throws(()=>changeTemplateLibrary(updated,{operation:'save',id:current.id,expectedRevision:current.revision,template:draft}),/changed in another view/);
  assert.throws(()=>changeTemplateLibrary(library,{operation:'save',template:{...draft,prompt:' '}}),/name and a prompt/);
  assert.throws(()=>changeTemplateLibrary(library,{operation:'save',id:'writing-001',template:draft}),/changed/);
  assert.equal(library.customTemplates[0].name,'Weekly report');
});

test('template backup restore merges favorites and retains both independently edited versions', () => {
  const library = custom();
  const own = library.customTemplates[0];
  const imported = changeTemplateLibrary(library,{operation:'save',id:own.id,expectedRevision:own.revision,template:{...draft,name:'Alternative'}});
  imported.favoriteIds = [own.id,'writing-001'];
  const merged = mergeTemplateLibraries(library,readBackup({templateLibrary:imported}).templateLibrary);
  assert.equal(merged.customTemplates.length,2);
  const alternative = merged.customTemplates.find(item=>item.name==='Alternative');
  assert.ok(merged.favoriteIds.includes(alternative.id));
  assert.ok(merged.favoriteIds.includes('writing-001'));
  assert.equal(mergeTemplateLibraries(merged,merged).customTemplates.length,2);
  assert.throws(()=>readBackup({templateLibrary:{customTemplates:[{}],favoriteIds:[]}}),/template ID/);
  assert.deepEqual(readBackup({queue:[]}),{queue:[]});
});

test('simultaneous favorite and save commands preserve changes from both owning panels', async () => {
  const {env,send} = await router();
  const results = await Promise.all([
    send({type:'MARKETPLACE_CHANGE',change:{operation:'favorite',id:'writing-001',value:true}},1),
    send({type:'MARKETPLACE_CHANGE',change:{operation:'save',template:draft}},2)
  ]);
  assert.ok(results.every(result=>result.status==='updated'));
  assert.equal(env.data.templateLibrary.customTemplates.length,1);
  assert.deepEqual(env.data.templateLibrary.favoriteIds,['writing-001']);
  const mine = await send({type:'MARKETPLACE_GET',scope:'mine'});
  assert.equal(mine.prompts.length,1);
  assert.deepEqual(mine.prompts[0].variables,['notes','audience']);
  const favorites = await send({type:'MARKETPLACE_SEARCH',scope:'favorites',query:'blog'});
  assert.deepEqual(favorites.prompts.map(item=>item.id),['writing-001']);
  const denied = await send({type:'MARKETPLACE_CHANGE',change:{operation:'save',template:{}}});
  assert.equal(denied.status,'error');
  assert.equal(env.data.templateLibrary.customTemplates.length,1);
});

test('restoring a library backup uses the same durable worker path and preserves an existing template', async () => {
  const env = mockChrome();
  env.data.templateLibrary = custom();
  const runner = createTabRunner(1,{isSupportedTab:()=>true});
  await runner.initialize();
  const id = env.data.templateLibrary.customTemplates[0].id;
  await runner.restoreBackup({templateLibrary:{customTemplates:[],favoriteIds:['writing-001']}});
  assert.equal(env.data.templateLibrary.customTemplates[0].id,id);
  assert.deepEqual(env.data.templateLibrary.favoriteIds,['writing-001']);
});
