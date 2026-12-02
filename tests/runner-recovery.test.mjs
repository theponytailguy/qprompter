import test from 'node:test';
import assert from 'node:assert/strict';
import { createTabRunner, NEXT_ALARM, RESPONSE_ALARM } from '../tab-runner.js';
import { tabKey } from '../tab-state.js';
import { mockChrome } from './mock-chrome.mjs';

const key = field => tabKey(1, field);
const newRunner = () => createTabRunner(1, { isSupportedTab: () => true });
async function flush() {
  for (let index = 0; index < 20; index++) await new Promise(setImmediate);
}
async function seed() {
  const runner = newRunner();
  await runner.initialize();
  await runner.setData({ queue: ['first', 'second'].map(id => ({
    id, text: 'Prompt ' + id, status: 'pending', delay: 300, delayUnit: 'seconds'
  })) });
  return runner;
}

for (const waitResponse of [true, false]) {
  test(`a rejected completion write preserves delivery and its gap with waitResponse=${waitResponse}`, async t => {
    const env = mockChrome();
    env.data.settings.waitResponse = waitResponse;
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const runner = await seed();
    const set = chrome.storage.local.set;
    let rejectHistory = true;
    chrome.storage.local.set = async values => {
      if (rejectHistory && values[key('history')]?.length) throw new Error('QUOTA_BYTES quota exceeded');
      return set(values);
    };
    await runner.start();
    await flush();
    const first = env.submissions[0];
    if (waitResponse) await assert.rejects(runner.complete(first.promptId, first.dispatchId), /QUOTA_BYTES/);
    assert.equal(env.data[key('queue')][0].status, 'running');
    assert.equal(env.data[key('queue')][0].submissionConfirmed, true);
    assert.equal(env.data[key('history')].length, 0);
    assert.ok(env.alarms.has(RESPONSE_ALARM + 1));
    await runner.processNext();
    assert.equal(env.submissions.length, 1);

    rejectHistory = false;
    const recovered = newRunner();
    await recovered.recover();
    await recovered.watchdog();
    now += 30_000;
    await recovered.watchdog();
    assert.equal(env.data[key('queue')][0].status, 'sent');
    assert.equal(env.data[key('history')].length, 1);
    const deadline = env.data[key('nextPromptTime')];
    assert.ok(deadline > now);
    await recovered.complete(first.promptId, first.dispatchId);
    assert.equal(env.data[key('history')].length, 1);
    assert.equal(env.data[key('nextPromptTime')], deadline);
    now = deadline - 1;
    await recovered.watchdog();
    await recovered.onAlarm(NEXT_ALARM + 1);
    assert.equal(env.submissions.length, 1);
    now = deadline;
    await recovered.watchdog();
    await flush();
    assert.deepEqual(env.submissions.map(item => item.promptId), ['first', 'second']);
  });
}

test('a worker interruption after the completion commit retains the gap and one history entry', async t => {
  const env = mockChrome();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const runner = await seed();
  await runner.start(); await flush();
  const first = env.submissions[0];
  const clear = chrome.alarms.clear;
  chrome.alarms.clear = async name => {
    if (name === RESPONSE_ALARM + 1) throw new Error('worker interrupted');
    return clear(name);
  };
  await assert.rejects(runner.complete(first.promptId, first.dispatchId), /interrupted/);
  assert.equal(env.data[key('queue')][0].status, 'sent');
  assert.equal(env.data[key('history')].length, 1);
  assert.equal(env.data[key('nextPromptTime')], now + 300_000);
  chrome.alarms.clear = clear;
  env.alarms.clear();
  const recovered = newRunner();
  await recovered.recover();
  now += 30_000;
  await recovered.watchdog();
  assert.equal(env.submissions.length, 1);
  assert.equal(env.data[key('history')].length, 1);
});

test('paused completion and clear-on-complete commit history before removing work', async () => {
  const env = mockChrome();
  env.data.settings.clearOnComplete = true;
  const runner = await seed();
  await runner.setData({ queue: [{ id: 'only', text: 'One prompt', status: 'pending' }] });
  await runner.start(); await flush();
  await runner.pause();
  const first = env.submissions[0];
  const set = chrome.storage.local.set;
  chrome.storage.local.set = async values => {
    if (values[key('history')]?.length) throw new Error('quota');
    return set(values);
  };
  await assert.rejects(runner.complete(first.promptId, first.dispatchId), /quota/);
  assert.equal(env.data[key('status')], 'PAUSED');
  assert.equal(env.data[key('queue')][0].status, 'running');
  chrome.storage.local.set = set;
  await runner.complete(first.promptId, first.dispatchId);
  assert.equal(env.data[key('status')], 'COMPLETE');
  assert.deepEqual(env.data[key('queue')], []);
  assert.equal(env.data[key('history')].length, 1);
});

for (const waitResponse of [true, false]) {
  test(`manual selection of an existing chat requires confirmation with waitResponse=${waitResponse}`, async () => {
    const env = mockChrome();
    env.data.settings.waitResponse = waitResponse;
    env.tabs.get(1).url = 'https://chatgpt.com/';
    const runner = await seed();
    await runner.start(); await flush();
    env.tabs.get(1).url = 'https://chatgpt.com/c/existing';
    // Even an old turn with identical text is insufficient without its receipt.
    env.pages.get(1).assignmentMatchesDispatch = false;
    env.pages.get(1).userMatchesPrompt = true;
    await runner.onNavigation(env.tabs.get(1).url);
    assert.equal(env.data[key('status')], 'PAUSED');
    assert.equal(env.data[key('requiresConversationConfirmation')], true);
    assert.equal(env.data[key('conversationUrl')], 'https://chatgpt.com/');
    await runner.watchdog();
    await assert.rejects(runner.start(), /Confirm/);
    assert.equal(env.submissions.length, 1);
    await runner.start({ confirmConversationChange: true, confirmedConversation: env.tabs.get(1).url });
    await flush();
    assert.equal(env.submissions[1].expectedConversation, env.tabs.get(1).url);
  });
}

test('navigation before submission cannot claim a newly assigned conversation', async () => {
  const env = mockChrome();
  env.tabs.get(1).url = 'https://chatgpt.com/';
  const send = chrome.tabs.sendMessage;
  let connect;
  chrome.tabs.sendMessage = (id, message) => message.action === 'QP_PING'
    ? new Promise(resolve => { connect = resolve; }) : send(id, message);
  const runner = await seed();
  await runner.start(); await flush();
  env.tabs.get(1).url = 'https://chatgpt.com/c/existing';
  await runner.onNavigation(env.tabs.get(1).url);
  connect({ protocol: 4 }); await flush();
  assert.equal(env.submissions.length, 0);
  assert.equal(env.data[key('requiresConversationConfirmation')], true);
});

for (const [draft, assigned] of [
  ['https://chatgpt.com/', 'https://chatgpt.com/c/new'],
  ['https://claude.ai/new', 'https://claude.ai/chat/new'],
  ['https://gemini.google.com/app', 'https://gemini.google.com/app/new'],
  ['https://grok.com/', 'https://grok.com/c/new']
]) {
  test('a verified delayed assignment survives worker recreation on ' + new URL(draft).hostname, async () => {
    const env = mockChrome();
    env.data.settings.waitResponse = false;
    env.tabs.get(1).url = draft;
    const runner = await seed();
    await runner.start(); await flush();
    env.tabs.get(1).url = assigned;
    const recovered = newRunner();
    await recovered.recover();
    assert.equal(env.data[key('conversationUrl')], assigned);
    assert.equal(env.data[key('requiresConversationConfirmation')], false);
    assert.equal(env.submissions.length, 1);
  });
}
