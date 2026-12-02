import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { probeConversation } from '../page-probe.js';
import { mockChrome } from './mock-chrome.mjs';
import { tabKey, conversationIdentity } from '../tab-state.js';
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const source = await readFile(new URL('../content.js', import.meta.url), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function providerPage(url, editorMarkup = '<textarea id="prompt-textarea"></textarea>') {
  const html = '<main><aside><form><button type="submit">Subscribe</button></form></aside><section id="thread"></section>' +
    '<form id="composer">' + editorMarkup + '<button type="button" aria-hidden="true" aria-label="Send">Hidden</button>' +
    '<button type="button" aria-label="Send message" data-testid="send-button">Send</button></form></main>';
  const dom = new JSDOM(html, { url, runScripts:'outside-only', pretendToBeVisual:true });
  const w = dom.window;
  const $ = selector => w.document.querySelector(selector);
  const listeners = [];
  const messages = [];
  const deliveries = [];
  w.console = { log() {}, warn() {}, error() {} };
  w.scrollTo = () => {};
  // DOM fixtures have no renderer. Give non-hidden elements a measurable box.
  w.HTMLElement.prototype.getClientRects = function () {
    return this.closest('[hidden], [aria-hidden="true"]') ? [] : [{ width:100, height:30 }];
  };
  w.chrome = { runtime: { onMessage: { addListener: fn => listeners.push(fn) },
    sendMessage: (message, callback) => { messages.push(message); callback?.(); } } };
  const editor = $('#composer textarea:not([hidden]), #composer [contenteditable]');
  const button = $('[data-testid="send-button"]');
  let accept = true;
  button.onclick = () => {
    const text = editor.value ?? editor.textContent;
    deliveries.push(text);
    if (!accept) return;
    const user = w.document.createElement('div');
    user.setAttribute('data-message-author-role','user');
    user.textContent = text;
    const answer = w.document.createElement('div');
    answer.setAttribute('data-message-author-role','assistant');
    answer.textContent = 'Answer ' + deliveries.length;
    $('#thread').append(user,answer);
    if ('value' in editor) editor.value = '';
    else editor.textContent = '';
  };
  const payload = (overrides = {}) => ({
    action:'SEND_PROMPT_PAYLOAD', text:'Prompt on ' + new URL(url).hostname, promptId:'p', dispatchId:crypto.randomUUID(),
    expectedConversation:conversationIdentity(url), ...overrides
  });
  const receive = message => new Promise((resolve,reject) => {
    if (!listeners.length) return reject(new Error('No receiving content listener'));
    if (!listeners[0](message,{},resolve)) resolve(undefined);
  });
  return { w, $, editor, button, deliveries, messages, payload, receive,
    install: () => w.eval(source), close: () => w.close(), rejectClick: () => { accept = false; },
    snapshot: (text, id) => w.eval('(' + probeConversation.toString() + ')')(text,id) };
}

for (const [name, url, markup] of [
  ['ChatGPT','https://chatgpt.com/c/fixture','<textarea hidden></textarea><textarea id="prompt-textarea"></textarea>'],
  ['Claude','https://claude.ai/chat/fixture','<div class="ProseMirror" contenteditable="true" data-placeholder="Message"></div>'],
  ['Gemini','https://gemini.google.com/app/fixture','<rich-textarea><div contenteditable="true"></div></rich-textarea>']
]) test(name + ' fixture sends once, scopes the button and observes the matching output', async () => {
  const page = providerPage(url,markup);
  try {
    page.install(); page.install();
    const command = page.payload({ text:'A question\nwith two lines' });
    assert.equal(page.snapshot(command.text,command.dispatchId).hasOutput,false);
    let wrongClicks = 0;
    page.$('aside button').onclick = () => wrongClicks++;
    const [a,b] = await Promise.all([page.receive(command),page.receive(command)]);
    assert.equal(a.success,true); assert.equal(b.success,true);
    assert.deepEqual(page.deliveries,[command.text]);
    assert.equal(wrongClicks,0);
    const state = page.snapshot(command.text,command.dispatchId);
    assert.ok(state.submitted && state.userMatchesPrompt && state.hasOutput && !state.hasDraft);
  } finally { page.close(); }
});

test('drafts, stale conversations and expired commands preserve the composer', async () => {
  const page = providerPage('https://chatgpt.com/c/test');
  try {
    page.install(); page.editor.value = 'My unsent work';
    assert.equal(page.snapshot('ignored','x').hasDraft,true);
    for (const overrides of [{}, {expectedConversation:'https://chatgpt.com/c/other'}, {expiresAt:Date.now()-1}]) {
      const result = await page.receive(page.payload(overrides));
      assert.equal(result.success,false); assert.equal(result.submitted,false);
    }
    assert.equal(page.editor.value,'My unsent work'); assert.equal(page.deliveries.length,0);
  } finally { page.close(); }
});

test('a cleared composer waits for the new user turn before recording conversation ownership', async () => {
  const page = providerPage('https://chatgpt.com/');
  try {
    page.install();
    const command = page.payload();
    page.button.onclick = () => { page.editor.value = ''; };
    let settled = false;
    const sending = page.receive(command).then(result => { settled = true; return result; });
    await sleep(50);
    const receipt = page.w.__qprompter__.dispatchReceipts.get(command.dispatchId);
    assert.ok(receipt);
    assert.equal(receipt.userElement, null);
    assert.equal(settled, false);
    page.w.history.pushState({}, '', '/c/created');
    const user = page.w.document.createElement('div');
    user.setAttribute('data-message-author-role', 'user');
    user.textContent = command.text;
    page.$('#thread').append(user);
    assert.equal((await sending).success, true);
    assert.equal(receipt.userElement, user);
    assert.equal(receipt.navigationInvalidated, false);
    assert.equal(receipt.expectedConversation, 'https://chatgpt.com/');
    assert.equal(page.w.__qprompter__.submittedDispatches.has(command.dispatchId), true);
  } finally { page.close(); }
});

test('a rejected click is uncertain, receives no success receipt and is never clicked twice', async () => {
  const page = providerPage('https://chatgpt.com/c/test');
  try {
    page.install(); page.rejectClick();
    const command = page.payload();
    const first = await page.receive(command);
    assert.equal(first.success,false); assert.equal(first.submitted,true);
    assert.equal(page.snapshot(command.text,command.dispatchId).submitted,false);
    assert.equal(page.w.__qprompter__.dispatchReceipts.has(command.dispatchId), false);
    await page.receive(command);
    assert.equal(page.deliveries.length,1); assert.equal(page.editor.value,command.text);
  } finally { page.close(); }
});

test('editing a draft while the Send button is disabled preserves the edit', async () => {
  const page = providerPage('https://chatgpt.com/c/test');
  try {
    page.install(); page.button.setAttribute('aria-disabled','true');
    const sending = page.receive(page.payload());
    await sleep(180);
    page.editor.value = 'My replacement';
    page.button.removeAttribute('aria-disabled');
    const result = await sending;
    assert.equal(result.success,false); assert.equal(result.submitted,false);
    assert.equal(page.editor.value,'My replacement'); assert.equal(page.deliveries.length,0);
  } finally { page.close(); }
});

for (const [name, markup] of [
  ['textarea', '<textarea id="prompt-textarea"></textarea>'],
  ['contenteditable', '<div id="prompt-textarea" contenteditable="true"></div>']
]) test(name + ' clears a confirmed-unsent draft so a new dispatch can retry', async () => {
  const page = providerPage('https://chatgpt.com/c/test', markup);
  try {
    page.install();
    page.button.disabled = true;
    const command = page.payload({ text: 'Retry this prompt\nwith two lines' });
    const result = await page.receive(command);
    assert.equal(result.success, false);
    assert.equal(result.submitted, false);
    assert.equal(page.editor.value ?? page.editor.textContent, '');
    assert.equal(page.snapshot(command.text, command.dispatchId).hasDraft, false);
    assert.equal(page.deliveries.length, 0);
    page.button.disabled = false;
    const retry = await page.receive({ ...command, dispatchId: crypto.randomUUID() });
    assert.equal(retry.success, true);
    assert.deepEqual(page.deliveries, [command.text]);
  } finally { page.close(); }
});

test('a missing Send button clears only the unchanged inserted draft', async () => {
  const page = providerPage('https://chatgpt.com/c/test');
  try {
    page.install();
    page.button.remove();
    const result = await page.receive(page.payload());
    assert.equal(result.success, false);
    assert.equal(result.submitted, false);
    assert.equal(page.editor.value, '');
    assert.equal(page.deliveries.length, 0);
  } finally { page.close(); }
});

for (const change of ['whitespace edit', 'edit and undo', 'conversation change', 'cancel']) {
  test('unsent cleanup preserves the draft after ' + change, async () => {
    const page = providerPage('https://chatgpt.com/c/test');
    try {
      page.install();
      page.button.disabled = true;
      const command = page.payload();
      const sending = page.receive(command);
      await sleep(50);
      if (change === 'whitespace edit') page.editor.value += '  ';
      if (change === 'edit and undo') {
        page.editor.value = 'User edit';
        page.editor.dispatchEvent(new page.w.Event('input', { bubbles: true }));
        page.editor.value = command.text;
      }
      if (change === 'conversation change') page.w.history.pushState({}, '', '/c/other');
      if (change === 'cancel') await page.receive({ action: 'CANCEL_PROMPT' });
      const expected = page.editor.value;
      const result = await sending;
      assert.equal(result.success, false);
      assert.equal(result.submitted, false);
      assert.equal(page.editor.value, expected);
      assert.equal(page.deliveries.length, 0);
    } finally { page.close(); }
  });
}

test('two actual content scripts and the worker deliver two queues to their original fixture tabs', async () => {
  const env = mockChrome();
  const pages = new Map([...env.tabs].map(([id,tab]) => [id,providerPage(tab.url)]));
  chrome.tabs.sendMessage = (id,message) => pages.get(id).receive(message);
  chrome.scripting.executeScript = async ({ target, files, func, args = [] }) => {
    const page = pages.get(target.tabId);
    if (files) { page.install(); return [{}]; }
    const result = page.w.eval('(' + func.toString() + ')')(...args);
    return [{ result }];
  };
  await import('../background.js?fixture=' + crypto.randomUUID());
  const send = (id,message) => new Promise(resolve => chrome.runtime.onMessage.listeners[0](
    {tabId:id,...message},{url:'chrome-extension://test/sidepanel.html?tabId=' + id},resolve));
  const waitFor = async check => {
    for (let i=0;i<200 && !check();i++) await sleep(15);
    assert.ok(check());
  };
  try {
    await Promise.all([1,2].map(async id => {
      await send(id,{type:'TAB_INITIALIZE'});
      await send(id,{type:'TAB_DATA_SET', values:{queue:['one','two'].map(word => ({
        id:word,text:id + '-' + word,status:'pending',delay:30,delayUnit:'seconds'}))}});
      assert.equal((await send(id,{type:'QUEUE_START'})).status,'started');
    }));
    for (const turn of [1,2]) {
      await waitFor(() => [...pages.values()].every(p => p.deliveries.length === turn));
      for (const [id,page] of pages) {
        const dispatch = env.data[tabKey(id,'queue')][turn-1];
        assert.ok(page.snapshot(dispatch.text,dispatch.dispatchId).submitted);
        await new Promise(resolve => chrome.runtime.onMessage.listeners[0]({
          action:'NOTIFY_GENERATION_COMPLETE', promptId:dispatch.id, dispatchId:dispatch.dispatchId
        },{tab:{id}},resolve));
      }
      if (turn === 1) {
        for (const id of [1,2]) {
          env.data[tabKey(id,'nextPromptTime')] = Date.now();
          chrome.alarms.onAlarm.listeners[0]({name:'qprompter:next:' + id});
        }
      }
    }
    for (const [id,page] of pages) {
      assert.deepEqual(page.deliveries,[id+'-one',id+'-two']);
      assert.equal(env.data[tabKey(id,'status')],'COMPLETE');
      assert.equal(env.data[tabKey(id,'history')].length,2);
    }
  } finally { for (const page of pages.values()) page.close(); }
});
