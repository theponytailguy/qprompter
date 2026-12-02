import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { probeConversation } from '../page-probe.js';
import { createTabRunner } from '../tab-runner.js';
import { tabKey } from '../tab-state.js';
import { mockChrome } from './mock-chrome.mjs';

const source = await readFile(new URL('../content.js', import.meta.url), 'utf8');
function pageFixture({ userMarkup = '<div data-message-author-role="user"></div>', clearOnly = false, deferUser = false } = {}) {
  const dom = new JSDOM('<a id="old-chat" href="/c/old">Old chat</a><button id="old-chat-button">Old chat</button><main></main><form><textarea id="prompt-textarea"></textarea><button type="button" aria-label="Send">Send</button></form>', {
    url: 'https://chatgpt.com/', runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  w.HTMLElement.prototype.getClientRects = () => [{ width: 100, height: 30 }];
  w.console = { log() {}, warn() {}, error() {} };
  w.scrollTo = () => {};
  const clickListeners = [];
  const keyListeners = [];
  const addListener = w.document.addEventListener.bind(w.document);
  w.document.addEventListener = (type, callback, options) => {
    if (type === 'click' && options === true) clickListeners.push(callback);
    if (type === 'keydown' && options === true) keyListeners.push(callback);
    addListener(type, callback, options);
  };
  let receiveMessage;
  w.chrome = { runtime: { onMessage: { addListener: callback => { receiveMessage = callback; } } } };
  let renderUser;
  w.document.querySelector('form button').onclick = () => {
    const editor = w.document.querySelector('textarea');
    const text = editor.value;
    renderUser = () => {
      const template = w.document.createElement('template');
      template.innerHTML = userMarkup;
      const user = template.content.firstElementChild;
      (user.querySelector('.query-text') || user).textContent = text;
      w.document.querySelector('main').append(user);
    };
    if (!clearOnly && !deferUser) renderUser();
    editor.value = '';
  };
  w.eval(source);
  const command = { action: 'SEND_PROMPT_PAYLOAD', promptId: 'first', dispatchId: 'dispatch', text: 'Repeated prompt', expectedConversation: 'https://chatgpt.com/' };
  return {
    w, command,
    receive: message => new Promise(resolve => receiveMessage(message, {}, resolve)),
    snapshot: (text = command.text, dispatchId = command.dispatchId) => w.eval('(' + probeConversation.toString() + ')')(text, dispatchId),
    clickLink: properties => clickListeners.forEach(listener => listener({
      type: 'click', isTrusted: true, button: 0, target: w.document.querySelector('a'), ...properties
    })),
    pressNavigationKey: () => keyListeners.forEach(listener => listener({
      type: 'keydown', isTrusted: true, key: 'Enter', target: w.document.querySelector('#old-chat-button')
    })),
    renderUser: () => renderUser(),
    close: () => w.close()
  };
}

for (const markup of ['<div data-message-author-role="user"></div>', '<user-query><span class="query-text"></span></user-query>']) {
  test('only the accepted user turn proves a new-chat assignment for ' + markup, async () => {
    const page = pageFixture({ userMarkup: markup });
    try {
      assert.equal((await page.receive(page.command)).success, true);
      page.w.history.pushState({}, '', '/c/created');
      let state = page.snapshot();
      assert.equal(state.assignmentMatchesDispatch, true);
      assert.equal(state.submissionConversation, page.command.expectedConversation);
      const user = page.w.document.querySelector('main').firstElementChild;
      user.replaceWith(user.cloneNode(true));
      state = page.snapshot();
      assert.equal(state.userMatchesPrompt, true);
      assert.equal(state.assignmentMatchesDispatch, false);
      assert.equal(page.snapshot(page.command.text, 'different-dispatch').assignmentMatchesDispatch, false);
    } finally { page.close(); }
  });
}

test('composer clearing without a new user turn supplies no automatic assignment evidence', async () => {
  const page = pageFixture({ clearOnly: true });
  try {
    assert.equal((await page.receive(page.command)).success, true);
    assert.equal(page.snapshot().submitted, true);
    assert.equal(page.snapshot().assignmentMatchesDispatch, false);
  } finally { page.close(); }
});

for (const navigation of ['link', 'button', 'keyboard', 'history']) {
  test(navigation + ' navigation invalidates the receipt before the old DOM is replaced', async () => {
    const page = pageFixture();
    try {
      await page.receive(page.command);
      if (navigation === 'link') page.clickLink();
      else if (navigation === 'button') page.clickLink({ target: page.w.document.querySelector('#old-chat-button') });
      else if (navigation === 'keyboard') page.pressNavigationKey();
      else page.w.dispatchEvent(new page.w.PopStateEvent('popstate'));
      page.w.history.pushState({}, '', '/c/old');
      assert.equal(page.snapshot().userMatchesPrompt, true);
      assert.equal(page.snapshot().assignmentMatchesDispatch, false);
    } finally { page.close(); }
  });
}

test('links opening another tab preserve assignment evidence', async () => {
  const page = pageFixture();
  try {
    await page.receive(page.command);
    page.clickLink({ ctrlKey: true });
    assert.equal(page.snapshot().assignmentMatchesDispatch, true);
    page.w.document.querySelector('a').target = '_blank';
    page.clickLink();
    assert.equal(page.snapshot().assignmentMatchesDispatch, true);
  } finally { page.close(); }
});

for (const manual of [false, true]) {
  test('runner uses actual content receipts for ' + (manual ? 'manual navigation with stale DOM' : 'automatic assignment'), async () => {
    const env = mockChrome();
    env.data.settings.waitResponse = false;
    env.tabs.get(1).url = 'https://chatgpt.com/';
    const page = pageFixture();
    try {
      chrome.tabs.sendMessage = async (tabId, message) => {
        if (message.action === 'SEND_PROMPT_PAYLOAD') env.submissions.push(message);
        if (message.action === 'UPDATE_NETWORK_STREAM_STATUS') return {};
        return page.receive(message);
      };
      chrome.scripting.executeScript = async options => [{ result: page.snapshot(...options.args) }];
      const runner = createTabRunner(1, { isSupportedTab: () => true });
      await runner.initialize();
      await runner.setData({ queue: ['first', 'second'].map(id => ({ id, text: page.command.text, status: 'pending', delay: 300 })) });
      await runner.start();
      for (let index = 0; index < 20; index++) await new Promise(setImmediate);
      assert.equal(env.submissions.length, 1);
      if (manual) page.clickLink();
      const assigned = manual ? '/c/old' : '/c/created';
      page.w.history.pushState({}, '', assigned);
      env.tabs.get(1).url = page.w.location.href;
      await runner.onNavigation(page.w.location.href);
      assert.equal(env.data[tabKey(1, 'status')], manual ? 'PAUSED' : 'RUNNING');
      assert.equal(env.data[tabKey(1, 'requiresConversationConfirmation')], manual);
      assert.equal(env.submissions.length, 1);
    } finally { page.close(); }
  });
}

test('URL assignment during delayed acceptance waits for its submitted turn', async () => {
  const env = mockChrome();
  env.data.settings.waitResponse = false;
  env.tabs.get(1).url = 'https://chatgpt.com/';
  const page = pageFixture({ deferUser: true });
  try {
    chrome.tabs.sendMessage = async (tabId, message) => {
      if (message.action === 'SEND_PROMPT_PAYLOAD') env.submissions.push(message);
      return page.receive(message);
    };
    chrome.scripting.executeScript = async options => [{ result: page.snapshot(...options.args) }];
    const runner = createTabRunner(1, { isSupportedTab: () => true });
    await runner.initialize();
    await runner.setData({ queue: ['first', 'second'].map(id => ({ id, text: page.command.text, status: 'pending' })) });
    await runner.start();
    for (let index = 0; index < 20; index++) await new Promise(setImmediate);
    assert.equal(env.submissions.length, 1);
    page.w.history.pushState({}, '', '/c/created');
    env.tabs.get(1).url = page.w.location.href;
    await runner.onNavigation(page.w.location.href);
    assert.equal(env.data[tabKey(1, 'status')], 'RUNNING');
    assert.equal(env.data[tabKey(1, 'conversationUrl')], 'https://chatgpt.com/');
    page.renderUser();
    for (let index = 0; index < 20; index++) await new Promise(setImmediate);
    assert.equal(env.data[tabKey(1, 'conversationUrl')], 'https://chatgpt.com/c/created');
    assert.equal(env.data[tabKey(1, 'queue')][0].status, 'sent');
    assert.equal(env.data[tabKey(1, 'requiresConversationConfirmation')], false);
    assert.equal(env.submissions.length, 1);
  } finally { page.close(); }
});
