import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { mockChrome } from './mock-chrome.mjs';
import { createTabStore, tabKey, conversationIdentity } from '../tab-state.js';
import { readBackup, mergeArchives, archiveKey } from '../backup.js';
import { ALL_PROMPTS } from '../prompts-library.js';
import * as templateHelpers from '../template-library.js';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, message) {
  const deadline = Date.now() + 3500;
  while (!condition() && Date.now() < deadline) await sleep(15);
  assert.ok(condition(), message);
}
const prompt = (id, text = id) => ({ id, text, status: 'pending', delay: 30, delayUnit: 'seconds' });
const archive = { tabId: 8, savedAt: '2025-01-02T12:00:00Z', queue: [prompt('saved')], history: [] };

async function mount(view, coverage, setup = () => {}) {
  const env = mockChrome();
  env.session.qprompterTabSession = true;
  setup(env);
  await import('../background.js?fixture=' + crypto.randomUUID());
  const html = await read(view + '.html');
  const url = 'chrome-extension://test/' + view + '.html' + (view === 'sidepanel' ? '?tabId=1' : '');
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const doc = w.document;
  const $ = selector => doc.querySelector(selector);
  const all = selector => [...doc.querySelectorAll(selector)];
  const mark = node => node.id || node.dataset.text;
  for (const control of all('button,input,select,textarea')) coverage.expected.add(mark(control));
  for (const type of ['click', 'input', 'change', 'keydown']) doc.addEventListener(type, event => {
    const control = event.target.closest('button,input,select,textarea');
    if (control) {
      coverage.reached.add(mark(control));
      if (control.dataset.action) coverage.actions.add(control.dataset.action);
    }
  }, true);
  const route = (message, callback) => {
    const listener = chrome.runtime.onMessage.listeners[0];
    listener(structuredClone(message), { url }, result => callback(structuredClone(result)));
  };
  w.chrome = { ...chrome, runtime: { ...chrome.runtime, sendMessage: route, onMessage: env.clients } };
  Object.assign(w, templateHelpers, { createTabStore, conversationIdentity, readBackup, mergeArchives, archiveKey, Blob, TextEncoder });
  const effects = { confirm: true, copied: '', download: null, filename: '', errors: [] };
  w.addEventListener('error', e => effects.errors.push(e.message));
  w.confirm = () => effects.confirm;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async text => { effects.copied = text; } } });
  w.URL.createObjectURL = blob => { effects.download = blob; return 'blob:fixture'; };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () { effects.filename = this.download; };
  // Evaluate the actual module entry selected by the HTML in this isolated DOM.
  const entry = $('script[type="module"]').getAttribute('src');
  let source = await read(entry);
  if (source.includes("import './sidepanel.js'")) source = await read('sidepanel.js');
  const ready = new Promise(resolve => {
    const add = doc.addEventListener.bind(doc);
    doc.addEventListener = (name, callback, ...args) => {
      if (name !== 'DOMContentLoaded') return add(name, callback, ...args);
      const boot = () => Promise.resolve(callback()).then(resolve);
      if (doc.readyState !== 'loading') queueMicrotask(boot);
      else add(name, boot, { once: true });
    };
  });
  w.eval(source.replace(/^import .*;$/gm, ''));
  await ready;
  const click = async selector => {
    const node = typeof selector === 'string' ? $(selector) : selector;
    assert.ok(node && !node.disabled, 'clickable ' + selector);
    node.click();
    await sleep(12);
  };
  const change = async (selector, value, type = 'change') => {
    const node = $(selector);
    assert.ok(node && !node.disabled, 'editable ' + selector);
    node.value = value;
    node.dispatchEvent(new w.Event(type, { bubbles: true }));
    await sleep(12);
  };
  const key = async (selector, key, options = {}) => {
    $(selector).dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
    await sleep(12);
  };
  const file = async (selector, content) => {
    const node = $(selector);
    Object.defineProperty(node, 'files', { configurable: true, value: [{ text: async () => content, size: Buffer.byteLength(content) }] });
    node.dispatchEvent(new w.Event('change', { bubbles: true }));
    await sleep(20);
  };
  const queue = () => env.data[tabKey(1, 'queue')] || [];
  const history = () => env.data[tabKey(1, 'history')] || [];
  return { w, $, all, env, effects, click, change, key, file, queue, history,
    close() { w.dispatchEvent(new w.Event('unload')); w.close(); assert.deepEqual(effects.errors, []); } };
}

for (const view of ['sidepanel', 'popup']) describe(view + ' product audit', () => {
  const coverage = { expected: new Set(), reached: new Set(), actions: new Set() };
  function check(name, exercise, seed) {
    test(name, async () => {
      const app = await mount(view, coverage, seed);
      try { await exercise(app); } finally { app.close(); }
    });
  }
  check('queue composer, image presets, imports, card actions and clear confirmation', async a => {
    const { $, all, w, click, change, file, key, queue } = a;
    assert.equal($('#btn-start').disabled, true);
    await click('#btn-append-queue');
    assert.match($('#toast-region').textContent, /write a prompt/i);
    let opened = 0;
    $('#inp-file-import').addEventListener('click', () => opened++);
    await click('[data-action="empty-import-txt"]');
    await click('#btn-import-txt');
    await click('.quick-import-bar label[for="inp-file-import"]');
    assert.equal(opened, 3);
    await file('#inp-file-import', '\r\n');
    assert.match($('#toast-region').textContent, /no prompts/i);
    await change('#inp-delay-val', '3');
    await change('#inp-new-prompt', 'Check gap', 'input');
    await click('#btn-append-queue');
    assert.equal(queue().length,0);
    assert.match($('#toast-region').textContent,/at least 30/);
    await change('#inp-delay-unit', 'minutes');
    assert.equal($('#inp-delay-val').min, '1');
    await change('#inp-delay-val', '2');
    await change('#inp-new-prompt', 'Explain `x` in a report.', 'input');
    await click('#btn-append-queue');
    const original = structuredClone(queue()[0]);
    assert.equal(original.delay, 2);
    assert.equal(original.delayUnit, 'minutes');
    await click('#inp-image-mode');
    assert.deepEqual(queue()[0], original);
    await change('#inp-new-prompt', 'A poster reading "write this"', 'input');
    await click('#btn-append-queue');
    assert.match(queue()[1].text, /"write this"/);
    await click('#tab-image');
    assert.deepEqual(queue()[0], original);
    for (const chip of all('#insp-chips button')) {
      await click(chip);
      assert.equal($('#inp-img-text').value, chip.dataset.text);
    }
    await change('#inp-img-text', 'Amber moon', 'input');
    await click('#btn-add-img-queue');
    assert.equal(queue()[2].imageMode, true);
    await file('#inp-file-import', 'Alpha\r\n \nBeta');
    assert.equal(queue().length, 5);
    await click('#tab-image');
    await file('#inp-img-file-import', 'Rain\nSnow');
    assert.ok(queue().slice(-2).every(p => p.imageMode));
    const first = action => '.prompt-item-card:first-child [data-action="' + action + '"]';
    await click(first('edit'));
    await change('[data-edit-area]', ' ', 'input');
    await click(first('save-edit'));
    assert.match($('[data-edit-error]').textContent, /empty/i);
    await change('[data-edit-area]', 'discard this', 'input');
    await key('[data-edit-area]', 'Escape');
    assert.equal(queue()[0].text, original.text);
    await click(first('edit'));
    await click(first('cancel-edit'));
    await click(first('edit'));
    await change('[data-edit-area]', 'Text saved via keyboard', 'input');
    await key('[data-edit-area]', 'Enter', { ctrlKey: true });
    assert.equal(queue()[0].text, 'Text saved via keyboard');
    await click(first('edit'));
    await change('[data-edit-area]', 'Final edit', 'input');
    await click(first('save-edit'));
    await click(first('duplicate'));
    assert.deepEqual(queue().slice(0, 2).map(p => p.text), ['Final edit','Final edit']);
    const copy = queue()[1].id;
    await click(first('move-down'));
    assert.equal(queue()[0].id, copy);
    await click('.prompt-item-card:nth-child(2) [data-action="move-up"]');
    assert.equal(queue()[0].id, original.id);
    let transfer;
    const dataTransfer = { setData: (_, id) => { transfer = id; }, getData: () => transfer };
    for (const [type, i] of [['dragstart',0],['dragover',2],['dragleave',2],['drop',2],['dragend',2]]) {
      const event = new w.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      all('.prompt-item-card')[i].dispatchEvent(event);
      await sleep(10);
    }
    assert.equal(queue()[2].id, original.id);
    await click(first('delete'));
    assert.ok(!queue().some(p => p.id === copy));
    await click('#btn-clear');
    assert.ok(queue().length > 0);
    await click('#btn-clear');
    assert.equal(queue().length, 0);
    assert.equal($('#btn-clear .btn-label').textContent, 'Clear');
  });
  check('every preference, keyboard tab navigation, shared waiter and saved timer', async a => {
    const { $, click, key, change, queue, env } = a;
    await click('#theme-toggle-btn');
    assert.ok(a.w.document.body.classList.contains('theme-light'));
    await key('#tab-queue', 'End');
    assert.equal($('#settings-toggle-btn').getAttribute('aria-selected'), 'true');
    await key('#settings-toggle-btn', 'Home');
    await key('#tab-queue', 'ArrowLeft');
    await key('#settings-toggle-btn', 'ArrowRight');
    assert.equal($('#tab-queue').tabIndex, 0);
    await click('#settings-toggle-btn');
    for (const [id, field] of [['set-wait-response','waitResponse'],['set-background','enableBackgroundMode'],
      ['set-notifications','showNotification'],['set-scroll','autoScroll'],['set-retry','retryFailed'],
      ['set-clear-complete','clearOnComplete'],['set-light-theme','lightTheme']]) {
      const input = $('#' + id);
      if (!input) continue;
      const expected = !input.checked;
      await click(input);
      assert.equal(env.data.settings[field], expected, field);
    }
    await change('#set-default-delay','3');
    assert.equal($('#set-default-delay').value,'30');
    await change('#set-default-delay','62');
    await click('#tab-image');
    await click('#inp-img-waiter');
    assert.equal($('#inp-img-waiter').checked, $('#set-wait-response').checked);
    await click('#tab-queue');
    await click('#inp-use-default-timer');
    assert.equal($('#inp-delay-val').disabled, true);
    await change('#inp-new-prompt', 'Saved gap', 'input');
    await click('#btn-append-queue');
    assert.equal(queue()[0].delay, 62);
    await click('#inp-use-default-timer');
    assert.equal($('#inp-delay-val').disabled, false);
  });
  check('bundled library, search, category, preview, both cancel buttons and literal template values', async a => {
    const { $, all, click, key, change, queue } = a;
    await click('[data-action="empty-browse-templates"]');
    await until(() => all('.prompt-card').length === ALL_PROMPTS.length, 'all bundled templates');
    await click('#tab-queue');
    await click('#tab-library');
    await until(() => all('.prompt-card').length === ALL_PROMPTS.length, 'library navigation button');
    await change('#marketplace-category-filter','Writing & Content');
    assert.ok(all('.prompt-card').length < ALL_PROMPTS.length);
    await change('#inp-search-lib','blog impossibleterm','input');
    await until(() => $('#library-scrollbox').textContent.includes('No matching'), 'unmatched token');
    await change('#inp-search-lib','blog','input');
    await until(() => Boolean($('.prompt-card[data-id="writing-001"]')), 'blog result');
    const card = '.prompt-card[data-id="writing-001"]';
    await key(card + ' .template-open','Enter');
    assert.match($('.preview-prompt-text').textContent, /\{topic\}/);
    await click('[data-action="close-preview"]');
    await click(card);
    for (const selector of ['.placeholder-form-head button', '.placeholder-form-actions [data-action="close-form"]']) {
      await click('[data-action="use-marketplace"]');
      await click(selector);
      assert.equal($('.placeholder-form-panel'),null);
    }
    await click('[data-action="use-marketplace"]');
    for (const field of all('.inp-placeholder')) await change('#' + field.id, '$& for {audience}', 'input');
    await a.w.chrome.storage.local.set({ settings: { ...a.env.data.settings, lightTheme:true } });
    await sleep(180);
    assert.equal($('.inp-placeholder').value,'$& for {audience}');
    await click('.placeholder-form-actions button[type="submit"]');
    assert.ok(queue()[0].text.includes('$& for {audience}'));
    assert.equal($('#tab-queue').getAttribute('aria-selected'),'true');
  });
  check('personal templates, favorites, live customization, copying, edits, deletion and saving a bundled copy', async a => {
    const { $, all, click, change, queue, env, effects } = a;
    await click('#tab-library');
    await click('#library-scope-favorites');
    assert.match($('#library-scrollbox').textContent,/favorites/i);
    await click('#library-scope-mine');
    assert.match($('#library-scrollbox').textContent,/own/i);
    const fillEditor = async () => {
      await change('#template-name','Weekly update','input');
      await change('#template-category','Business & Productivity');
      await change('#template-description','Turn meeting notes into a short update.','input');
      await change('#template-prompt','Summarize {notes} for {audience}. Include { notes }.','input');
      await change('#template-tags','weekly, team','input');
    };
    await click('#btn-new-template');
    await fillEditor();
    effects.confirm = false;
    await click('#btn-cancel-template');
    assert.equal($('#template-editor').hidden,false);
    effects.confirm = true;
    await click('#btn-cancel-template');
    assert.equal($('#template-editor').hidden,true);
    assert.equal(env.data.templateLibrary,undefined);
    await click('#btn-new-template');
    await fillEditor();
    await click('#btn-save-template');
    await until(() => all('.prompt-card').length === 1,'personal template shown');
    const id = env.data.templateLibrary.customTemplates[0].id;
    assert.equal($('#library-scope-mine').getAttribute('aria-pressed'),'true');
    await click('.template-open');
    await click('[data-action="copy-template"]');
    assert.match(effects.copied,/\{notes\}/);
    await click('[data-action="use-marketplace"]');
    await change('#inp-placeholder-0','<script>$& {audience}</script>','input');
    await change('#inp-placeholder-1','our team','input');
    assert.match($('.filled-prompt-text').textContent,/\$& \{audience\}/);
    assert.equal($('.filled-prompt-text script'),null);
    await click('[data-action="copy-customized"]');
    assert.equal(effects.copied,$('.filled-prompt-text').textContent);
    const form = $('.placeholder-form-panel');
    await click('[data-action="favorite-template"]');
    await until(() => $('[data-action="favorite-template"]').getAttribute('aria-pressed') === 'true','favorite saved');
    assert.equal($('.placeholder-form-panel'),form);
    assert.equal($('#inp-placeholder-1').value,'our team');
    await click('.placeholder-form-actions [data-action="close-form"]');
    await click('[data-action="edit-template"]');
    await change('#template-name','Weekly team update','input');
    await click('#btn-save-template');
    assert.equal(env.data.templateLibrary.customTemplates.length,1);
    assert.equal(env.data.templateLibrary.customTemplates[0].id,id);
    await click('#library-scope-all');
    await change('#inp-search-lib','weekly','input');
    await until(() => $('#btn-reset-library').hidden === false,'clear search available');
    await click('#btn-reset-library');
    await until(() => all('.prompt-card').length === ALL_PROMPTS.length + 1,'cleared filters');
    await click('#library-scope-favorites');
    assert.equal(all('.prompt-card').length,1);
    await click('.template-open');
    effects.confirm = false;
    await click('[data-action="delete-template"]');
    assert.equal(env.data.templateLibrary.customTemplates.length,1);
    effects.confirm = true;
    await click('[data-action="delete-template"]');
    assert.equal(env.data.templateLibrary.customTemplates.length,0);
    assert.deepEqual(env.data.templateLibrary.favoriteIds,[]);
    await click('#library-scope-all');
    await click('.prompt-card[data-id="writing-001"] .template-open');
    await click('[data-action="edit-template"]');
    assert.match($('#template-name').value,/copy/);
    await click('#btn-save-template');
    assert.equal(env.data.templateLibrary.customTemplates.length,1);
    assert.equal(queue().length,0);
    await click('#settings-toggle-btn');
    await click('#btn-export-backup');
    const exported = JSON.parse(await effects.download.text());
    assert.equal(exported.templateLibrary.customTemplates[0].id,env.data.templateLibrary.customTemplates[0].id);
    await click('#tab-library');
    await click('.template-open');
    await click('[data-action="edit-template"]');
    await change('#template-prompt','A ready-to-use prompt.','input');
    await click('#btn-save-template');
    await click('.template-open');
    await click('[data-action="use-marketplace"]');
    assert.equal(queue()[0].text,'A ready-to-use prompt.');
    assert.equal($('#tab-queue').getAttribute('aria-selected'),'true');
  });
  check('an editor keeps unsaved work when a save fails or another view updates the same template', async a => {
    const { $, click, change, env, w } = a;
    await click('#tab-library');
    await click('#library-scope-mine');
    await click('.template-open');
    await click('[data-action="edit-template"]');
    await change('#template-name','My unsaved revision','input');
    const original = env.data.templateLibrary.customTemplates[0];
    await new Promise(resolve => w.chrome.runtime.sendMessage({ type:'MARKETPLACE_CHANGE', change:{
      operation:'save', id:original.id, expectedRevision:original.revision, template:{...original,name:'From another view'}
    }},resolve));
    await click('#btn-save-template');
    assert.match($('#template-editor-error').textContent,/changed in another view/);
    assert.equal($('#template-name').value,'My unsaved revision');
    assert.equal(env.data.templateLibrary.customTemplates[0].name,'From another view');
    await click('#btn-cancel-template');
    if (!$('[data-action="edit-template"]')) await click('.template-open');
    await click('[data-action="edit-template"]');
    const write = chrome.storage.local.set;
    chrome.storage.local.set = async values => {
      if ('templateLibrary' in values) throw new Error('Storage is full.');
      return write(values);
    };
    await change('#template-name','Keep this template draft','input');
    await click('#btn-save-template');
    assert.match($('#template-editor-error').textContent,/Storage is full/);
    assert.equal($('#template-name').value,'Keep this template draft');
    assert.equal($('#template-editor').hidden,false);
  }, env => { env.data.templateLibrary = templateHelpers.changeTemplateLibrary(undefined,{
    operation:'save',template:{name:'Original',category:'Writing & Content',prompt:'Write about {topic}.'}
  }); });
  check('start, pause, resume, stop, history search, copy, requeue, delete and purge', async a => {
    const { $, click, change, file, queue, history, env, effects } = a;
    await file('#inp-file-import','First prompt\nSecond prompt');
    await click('#btn-start');
    await until(() => env.submissions.length === 1, 'first dispatch');
    assert.equal(env.submissions[0].tabId, 1);
    assert.equal($('#btn-append-queue').disabled,true);
    await click('#btn-pause');
    assert.equal($('#btn-start').textContent.trim().endsWith('Resume'),true);
    await click('#btn-start');
    assert.equal(env.submissions.length,1);
    const dispatch = env.submissions[0];
    await new Promise(resolve => chrome.runtime.onMessage.listeners[0]({
      type: 'NOTIFY_GENERATION_COMPLETE', promptId: dispatch.promptId, dispatchId: dispatch.dispatchId
    },{tab:{id:1}},resolve));
    await until(() => history().length === 1, 'sent prompt in history');
    await click('#btn-stop');
    assert.equal(queue()[1].status,'pending');
    await click('#tab-history');
    await until(() => Boolean($('.history-card')), 'history view updated');
    await change('#inp-search-history','nonsense','input');
    await until(() => !$('.history-card'),'no matching history');
    await change('#inp-search-history','first','input');
    await until(() => Boolean($('.history-card')),'history search match');
    await click('[data-action="copy-history"]');
    assert.equal(effects.copied,'First prompt');
    await click('[data-action="requeue-history"]');
    assert.equal(queue().at(-1).text,'First prompt');
    await click('#tab-history');
    effects.confirm = false;
    await click('#btn-purge-history');
    assert.equal(history().length,1);
    await click('[data-action="delete-history"]');
    assert.equal(history().length,0);
  });
  check('backup file round-trip, validation, cancelled replacement and saved queue selection', async a => {
    const { $, click, change, file, queue, history, env, effects } = a;
    await click('#settings-toggle-btn');
    await click('#btn-export-backup');
    const backup = JSON.parse(await effects.download.text());
    assert.equal(backup.version,chrome.runtime.getManifest().version);
    assert.ok(effects.filename.endsWith('.json'));
    assert.equal(backup.savedTabQueues[0].queue[0].text, 'saved');
    const valid = { ...backup, queue: [{ ...prompt('old'), status:'running' }], history: [prompt('older')],
      savedTabQueues: [...backup.savedTabQueues, { ...archive, tabId:9, queue:[prompt('imported')] }] };
    for (const value of ['{', '{}', JSON.stringify({queue:[null]})]) {
      await file('#inp-import-backup',value);
      assert.equal(queue().length,0);
      assert.match($('#toast-region').textContent,/failed/i);
    }
    effects.confirm = false;
    await file('#inp-import-backup',JSON.stringify(valid));
    assert.equal(queue().length,0);
    effects.confirm = true;
    await file('#inp-import-backup',JSON.stringify(valid));
    assert.equal(queue()[0].status,'failed');
    assert.equal(history()[0].text,'older');
    assert.equal(env.data.savedTabQueues.length,2);
    await change('#saved-queue-select', archiveKey(archive));
    effects.confirm = false;
    await click('#btn-restore-saved-queue');
    assert.equal(queue()[0].text,'old');
    effects.confirm = true;
    await click('#btn-restore-saved-queue');
    assert.deepEqual(queue().map(p=>p.text),['saved']);
    assert.equal(history().length,0);
    await click('#settings-toggle-btn');
    await change('#saved-queue-select', archiveKey(archive));
    effects.confirm = false;
    await click('#btn-delete-saved-queue');
    assert.equal(env.data.savedTabQueues.length,2);
    effects.confirm = true;
    await click('#btn-delete-saved-queue');
    assert.deepEqual(env.data.savedTabQueues.map(entry => entry.tabId),[9]);
    assert.equal(queue()[0].text,'saved');
  }, env => { env.data.savedTabQueues = [archive]; });
  check('1,000 prompts and 1,000 history records, paging and confirmed history purge', async a => {
    const { $, all, click } = a;
    assert.equal(all('.prompt-item-card').length,50);
    await click('[data-action="more-queue"]');
    assert.equal(all('.prompt-item-card').length,100);
    assert.match($('#queue-header-txt').textContent,/1000/);
    await click('#tab-history');
    assert.equal(all('.history-card').length,50);
    await click('[data-action="more-history"]');
    assert.equal(all('.history-card').length,100);
    await click('#btn-purge-history');
    assert.equal(a.history().length,0);
    assert.equal(a.queue().length,1000);
  }, env => {
    const items = Array.from({length:1000},(_,i)=>prompt('p'+i));
    env.data[tabKey(1,'queue')] = items;
    env.data[tabKey(1,'history')] = items.map(p => ({...p,status:'sent'}));
  });
  check('storage failure preserves the draft and durable queue', async a => {
    const write = chrome.storage.local.set;
    chrome.storage.local.set = async values => {
      if (tabKey(1,'queue') in values) throw new Error('Storage quota reached.');
      return write(values);
    };
    await a.change('#inp-new-prompt','Keep my work','input');
    await a.click('#btn-append-queue');
    assert.equal(a.$('#inp-new-prompt').value,'Keep my work');
    assert.equal(a.queue().length,0);
    assert.equal(a.$('.prompt-item-card'),null);
    assert.match(a.$('#toast-region').textContent,/quota/i);
  });
  test('each static control received an interaction', t => {
    const missed = [...coverage.expected].filter(key => !coverage.reached.has(key));
    assert.deepEqual(missed,[]);
    t.diagnostic(`${coverage.expected.size} static controls exercised on ${view}. Dynamic actions: ${[...coverage.actions].filter(Boolean).sort().join(', ')}`);
  });
});
