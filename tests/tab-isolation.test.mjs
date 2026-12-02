import test from 'node:test';
import assert from 'node:assert/strict';
import { createTabRunner, NEXT_ALARM, RESPONSE_ALARM } from '../tab-runner.js';
import { createTabStore, tabKey, conversationIdentity } from '../tab-state.js';

import { mockChrome } from './mock-chrome.mjs';

const item = id => ({ id, text: `Prompt ${id}`, status: 'pending', delay: 30, delayUnit: 'seconds' });
const runner = id => createTabRunner(id, {
  isSupportedTab: tab => /^https:\/\/(chatgpt.com|claude.ai)\//.test(tab.url), syncKeepAlive: async () => {}
});
async function flush() { for (let i = 0; i < 15; i++) await new Promise(resolve => setImmediate(resolve)); }
async function seed(id, items) {
  const r = runner(id);
  await r.initialize();
  await r.setData({ queue: items });
  return r;
}

test('two tabs run and complete independently; pausing one retains the other alarm', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a'), item('a2')]);
  const b = await seed(2, [item('b'), item('b2')]);
  await Promise.all([a.start(), b.start()]);
  await flush();
  assert.deepEqual(env.submissions.map(p => p.tabId).sort(), [1, 2]);
  const first = env.submissions.find(p => p.tabId === 1);
  await a.complete(first.promptId, first.dispatchId);
  await a.pause();
  assert.equal(env.data[tabKey(1, 'status')], 'PAUSED');
  assert.equal(env.data[tabKey(2, 'status')], 'RUNNING');
  assert.equal(env.alarms.has(RESPONSE_ALARM + 2), true);
  assert.equal(env.data[tabKey(2, 'queue')][0].status, 'running');
  assert.ok(env.broadcasts.filter(m => m.type === 'STATE_UPDATE').every(m => m.tabId === m.state.targetTabId));
});

test('stale completion cannot finish a different tab or dispatch', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a')]);
  const b = await seed(2, [item('b')]);
  await Promise.all([a.start(), b.start()]); await flush();
  const dispatch = env.submissions.find(p => p.tabId === 1);
  await b.complete(dispatch.promptId, dispatch.dispatchId);
  await a.complete(dispatch.promptId, 'stale-dispatch');
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'running');
  assert.equal(env.data[tabKey(2, 'queue')][0].status, 'running');
});

test('conversation changes pause, preserve remaining prompts and require explicit confirmation', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a'), item('next')]);
  await a.start(); await flush();
  const old = env.submissions[0];
  env.tabs.get(1).url = 'https://chatgpt.com/c/different';
  await a.onNavigation(env.tabs.get(1).url);
  assert.equal(env.data[tabKey(1, 'status')], 'PAUSED');
  assert.equal(env.data[tabKey(1, 'requiresConversationConfirmation')], true);
  assert.equal(env.data[tabKey(1, 'queue')][1].status, 'pending');
  await a.complete(old.promptId, old.dispatchId);
  await assert.rejects(a.start(), /Confirm/);
  assert.equal(env.submissions.length, 1);
  await a.start({ confirmConversationChange: true, confirmedConversation: env.tabs.get(1).url }); await flush();
  assert.equal(env.submissions.length, 2);
  assert.equal(env.submissions[1].promptId, 'next');
  assert.equal(env.submissions[1].expectedConversation, env.tabs.get(1).url);
});

test('assigning a first conversation URL is allowed, but switching to another is paused', async () => {
  const env = mockChrome();
  env.tabs.get(1).url = 'https://chatgpt.com/';
  const a = await seed(1, [item('a'), item('next')]);
  await a.start(); await flush();
  env.tabs.get(1).url = 'https://chatgpt.com/c/created';
  await a.onNavigation(env.tabs.get(1).url);
  assert.equal(env.data[tabKey(1, 'status')], 'RUNNING');
  env.tabs.get(1).url = 'https://chatgpt.com/c/other';
  await a.onNavigation(env.tabs.get(1).url);
  assert.equal(env.data[tabKey(1, 'status')], 'PAUSED');
});

test('pausing an active response never resends it when resumed', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a'), item('next')]);
  await a.start(); await flush();
  const first = env.submissions[0];
  await a.pause();
  await a.start(); await flush();
  assert.equal(env.submissions.length, 1);
  await a.complete(first.promptId, first.dispatchId);
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'sent');
  env.data[tabKey(1, 'nextPromptTime')] = Date.now();
  await a.onAlarm(NEXT_ALARM + 1); await flush();
  assert.equal(env.submissions[1].promptId, 'next');
});

test('worker recovery restores tab alarms without duplicate submissions', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a')]);
  await a.start(); await flush();
  env.alarms.clear();
  const restarted = runner(1);
  await restarted.recover();
  assert.equal(env.alarms.has(RESPONSE_ALARM + 1), true);
  await restarted.processNext();
  assert.equal(env.submissions.length, 1);
});

test('network activity and shared preferences stay in their intended scopes', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a')]);
  const b = await seed(2, [item('b')]);
  await Promise.all([a.start(), b.start()]); await flush();
  await a.network({ requestId: 'request-a' }, true);
  assert.equal(env.data[tabKey(1, 'isNetworkStreaming')], true);
  assert.equal(env.data[tabKey(2, 'isNetworkStreaming')], false);
  await a.setData({ settings: { defaultDelay: 60 } });
  assert.deepEqual((await createTabStore(2).get(['settings'])).settings, { defaultDelay: 60 });
});

test('timeout pauses only its own queue and never marks the prompt successful', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a'), item('next')]);
  const b = await seed(2, [item('b')]);
  await Promise.all([a.start(), b.start()]); await flush();
  env.pages.set(1, { assistantCount: 1, fingerprint: 'still-generating', busy: true, hasOutput: true, ready: true, userMatchesPrompt: true });
  env.data[tabKey(1, 'queue')][0].runningAt = Date.now() - 11 * 60_000;
  await a.onAlarm(RESPONSE_ALARM + 1);
  assert.equal(env.data[tabKey(1, 'status')], 'PAUSED');
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'failed');
  assert.equal(env.data[tabKey(2, 'status')], 'RUNNING');
});

test('closing a tab saves its queue and does not clear another tab’s alarm', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a')]);
  const b = await seed(2, [item('b')]);
  await Promise.all([a.start(), b.start()]); await flush();
  await a.dispose();
  assert.equal(env.data.savedTabQueues[0].queue[0].id, 'a');
  assert.equal(env.alarms.has(RESPONSE_ALARM + 2), true);
});

test('background configures actual tab-specific panels and routes ownership from panel URL', async () => {
  const env = mockChrome();
  await import(`../background.js?test=${Date.now()}`);
  await flush();
  assert.ok(env.panels.some(p => p.tabId == null && p.enabled === false));
  assert.ok(env.panels.some(p => p.tabId === 1 && p.path === 'sidepanel.html?tabId=1' && p.enabled));
  const listener = chrome.runtime.onMessage.listeners[0];
  const send = (message, sender) => new Promise(resolve => listener(message, sender, resolve));
  const result = await send({ type: 'TAB_INITIALIZE', tabId: 2 }, { url: 'chrome-extension://test/sidepanel.html?tabId=1' });
  assert.match(result.error, /does not match/);
  const own = await send({ type: 'TAB_INITIALIZE', tabId: 1 }, { url: 'chrome-extension://test/sidepanel.html?tabId=1' });
  assert.equal(own.state.targetTabId, 1);
});

test('conversation identity ignores model selection and tracking parameters', () => {
  assert.equal(conversationIdentity('https://chatgpt.com/c/one?model=x#title'), 'https://chatgpt.com/c/one');
});

test('a conversation assigned after a non-waiting send does not pause the queue', async () => {
  const env = mockChrome();
  env.data.settings.waitResponse = false;
  env.tabs.get(1).url = 'https://chatgpt.com/';
  const a = await seed(1, [item('a'), item('next')]);
  await a.start(); await flush();
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'sent');
  env.tabs.get(1).url = 'https://chatgpt.com/c/created';
  await a.onNavigation(env.tabs.get(1).url);
  assert.equal(env.data[tabKey(1, 'status')], 'RUNNING');
  assert.equal(env.data[tabKey(1, 'conversationUrl')], env.tabs.get(1).url);
});

test('simultaneously closing tabs preserves both saved queues', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a')]);
  const b = await seed(2, [item('b')]);
  await Promise.all([a.dispose(), b.dispose()]);
  assert.deepEqual(env.data.savedTabQueues.map(saved => saved.tabId).sort(), [1, 2]);
});

test('a second navigation invalidates an earlier conversation confirmation', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a'), item('next')]);
  await a.start(); await flush();
  env.tabs.get(1).url = 'https://chatgpt.com/c/second';
  await a.onNavigation(env.tabs.get(1).url);
  env.tabs.get(1).url = 'https://chatgpt.com/c/third';
  await assert.rejects(a.start({ confirmConversationChange: true, confirmedConversation: 'https://chatgpt.com/c/second' }), /changed again/);
  assert.equal(env.submissions.length, 1);
});

test('browser restart archives old tab IDs before a reused tab can access them', async () => {
  const env = mockChrome();
  env.data[tabKey(1, 'queue')] = [item('from-last-browser-session')];
  env.data[tabKey(1, 'status')] = 'RUNNING';
  await import(`../background.js?restart=${Date.now()}`);
  await flush();
  assert.equal(env.data[tabKey(1, 'queue')], undefined);
  assert.equal(env.data.savedTabQueues[0].queue[0].id, 'from-last-browser-session');
  assert.equal(env.submissions.length, 0);
});

test('retry setting retries only confirmed-unsent failures and only once', async () => {
  const env = mockChrome();
  env.data.settings.retryFailed = true;
  const a = await seed(1, [item('a')]);
  await a.start(); await flush();
  let dispatched = env.submissions[0];
  await a.fail(dispatched.promptId, dispatched.dispatchId, 'Input not found', { safeToRetry: true });
  assert.equal(env.data[tabKey(1, 'status')], 'RUNNING');
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'pending');
  env.data[tabKey(1, 'nextPromptTime')] = Date.now();
  await a.onAlarm(NEXT_ALARM + 1); await flush();
  dispatched = env.submissions[1];
  await a.fail(dispatched.promptId, dispatched.dispatchId, 'Input not found', { safeToRetry: true });
  assert.equal(env.data[tabKey(1, 'status')], 'PAUSED');
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'failed');
});

test('recovery never resets an existing prompt deadline', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a'), item('next')]);
  await a.start(); await flush();
  const sent = env.submissions[0];
  await a.complete(sent.promptId, sent.dispatchId);
  const alarm = env.alarms.get(NEXT_ALARM + 1);
  const restarted = runner(1);
  await restarted.recover();
  await restarted.recover();
  assert.equal(env.alarms.get(NEXT_ALARM + 1), alarm);
});

test('watchdog dispatches overdue work even if its alarm was lost and no panel is open', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a'), item('next')]);
  await a.start(); await flush();
  const sent = env.submissions[0];
  await a.complete(sent.promptId, sent.dispatchId);
  env.data[tabKey(1, 'nextPromptTime')] = Date.now() - 1000;
  env.alarms.delete(NEXT_ALARM + 1);
  await runner(1).watchdog(); await flush();
  assert.equal(env.submissions.length, 2);
  assert.equal(env.submissions[1].promptId, 'next');
});

test('worker watchdog confirms a stable hidden response without content-script timer messages', async t => {
  const env = mockChrome();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = await seed(1, [item('a'), item('next')]);
  await a.start(); await flush();
  await a.watchdog();
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'running');
  now += 30_000;
  // Progress is persisted, so another worker can finish this verification.
  await runner(1).watchdog();
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'sent');
  assert.equal(env.submissions.length, 1);
  assert.ok(env.alarms.has(NEXT_ALARM + 1));
});

test('busy responses reject early completion and clear a stale stable-output observation', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a'), item('next')]);
  await a.start(); await flush();
  await a.watchdog();
  env.pages.get(1).busy = true;
  const sent = env.submissions[0];
  await a.complete(sent.promptId, sent.dispatchId);
  await a.watchdog();
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'running');
  assert.equal(env.data[tabKey(1, 'queue')][0].progress, null);
});

test('slow response starts remain running beyond 18 seconds', async t => {
  const env = mockChrome();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = await seed(1, [item('a')]);
  await a.start(); await flush();
  env.pages.set(1, { assistantCount: 0, fingerprint: 'empty', hasOutput: false, busy: false, ready: true, userMatchesPrompt: true });
  now += 45_000;
  await a.watchdog();
  assert.equal(env.data[tabKey(1, 'status')], 'RUNNING');
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'running');
});

test('target tab protection is restored and never activates a tab', async () => {
  const env = mockChrome();
  env.tabs.get(1).autoDiscardable = true;
  const a = await seed(1, [item('a')]);
  await a.start(); await flush();
  assert.equal(env.tabs.get(1).autoDiscardable, false);
  await a.stop();
  assert.equal(env.tabs.get(1).autoDiscardable, true);
  assert.ok(env.tabUpdates.every(update => !('active' in update)));
});

test('watchdog pauses on a provider usage limit instead of submitting more prompts', async () => {
  const env = mockChrome();
  const a = await seed(1, [item('a'), item('next')]);
  await a.start(); await flush();
  env.pages.get(1).blocked = 'You have reached your usage limit.';
  await a.watchdog();
  assert.equal(env.data[tabKey(1, 'status')], 'PAUSED');
  assert.equal(env.submissions.length, 1);
  assert.match(env.data[tabKey(1, 'lastError')], /usage limit/);
});

test('a frozen target pauses before dispatch rather than reporting success', async () => {
  const env = mockChrome();
  env.tabs.get(1).frozen = true;
  const a = await seed(1, [item('a')]);
  await a.start(); await flush();
  assert.equal(env.submissions.length, 0);
  assert.equal(env.data[tabKey(1, 'status')], 'PAUSED');
  assert.match(env.data[tabKey(1, 'lastError')], /froze/);
});

test('a loading background chat waits for its input before any submission', async () => {
  const env = mockChrome();
  env.pages.set(1, { ready: false });
  const a = await seed(1, [item('a')]);
  await a.start(); await flush();
  assert.equal(env.submissions.length, 0);
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'pending');
  assert.ok(env.alarms.has(NEXT_ALARM + 1));
  env.pages.set(1, { ready: true });
  env.data[tabKey(1, 'nextPromptTime')] = Date.now();
  await a.onAlarm(NEXT_ALARM + 1); await flush();
  assert.equal(env.submissions.length, 1);
});

test('an existing usage-limit banner pauses before entering any prompt', async () => {
  const env = mockChrome();
  env.pages.set(1, { blocked: 'You have reached your usage limit.' });
  const a = await seed(1, [item('a')]);
  await a.start(); await flush();
  assert.equal(env.submissions.length, 0);
  assert.equal(env.data[tabKey(1, 'status')], 'PAUSED');
  assert.equal(env.data[tabKey(1, 'queue')][0].status, 'pending');
});

test('stale edits cannot undo a newer queue or history write', async () => {
  const env = mockChrome();
  const a = await seed(1,[item('original')]);
  const before = await a.state();
  await a.setData({queue:[item('new')]},{queueRevision:before.queueRevision});
  await assert.rejects(a.setData({queue:[]},{queueRevision:before.queueRevision}),/data changed/);
  await a.setData({history:[item('log')]},{historyRevision:before.historyRevision});
  await assert.rejects(a.setData({history:[]},{historyRevision:before.historyRevision}),/data changed/);
  assert.equal(env.data[tabKey(1,'queue')][0].id,'new');
  assert.equal(env.data[tabKey(1,'history')][0].id,'log');
});

test('a pre-existing draft keeps the unsent head of the queue available for Resume', async () => {
  const env = mockChrome();
  const a = await seed(1,[item('a')]);
  env.pages.set(1,{hasDraft:true});
  await a.start(); await flush();
  assert.equal(env.submissions.length,0);
  assert.equal(env.data[tabKey(1,'status')],'PAUSED');
  assert.equal(env.data[tabKey(1,'queue')][0].status,'pending');
  env.pages.set(1,{hasDraft:false});
  await a.start(); await flush();
  assert.equal(env.submissions.length,1);
});

test('Stop during the content connection prevents a late submission', async () => {
  const env = mockChrome();
  const a = await seed(1,[item('a')]);
  let connected;
  const original = chrome.tabs.sendMessage;
  chrome.tabs.sendMessage = (id, message) => message.action === 'QP_PING'
    ? new Promise(resolve => { connected = resolve; }) : original(id,message);
  await a.start(); await flush();
  assert.ok(connected);
  await a.stop();
  connected({protocol:4});
  await flush();
  assert.equal(env.submissions.length,0);
  assert.equal(env.data[tabKey(1,'status')],'IDLE');
});

test('a paused last response finishes and its history survives clear-on-complete and tab closure', async () => {
  const env = mockChrome();
  env.data.settings.clearOnComplete = true;
  const a = await seed(1,[item('a')]);
  await a.start(); await flush();
  await a.pause();
  const {promptId,dispatchId} = env.submissions[0];
  await a.complete(promptId,dispatchId);
  assert.equal(env.data[tabKey(1,'status')],'COMPLETE');
  assert.deepEqual(env.data[tabKey(1,'queue')],[]);
  await a.dispose();
  assert.equal(env.data.savedTabQueues[0].history[0].text,'Prompt a');
  assert.equal('baseline' in env.data.savedTabQueues[0].history[0],false);
});

test('old backups restore safely, invalid entries leave the whole workspace intact', async () => {
  const env = mockChrome();
  const a = await seed(1,[item('current')]);
  const backup = {version:'1.2.0',queue:[{text:'old',status:'running'}],history:[],
    settings:{defaultDelay:45},useDefaultTimer:true};
  await a.restoreBackup(backup);
  assert.equal(env.data[tabKey(1,'queue')][0].status,'failed');
  assert.ok(env.data[tabKey(1,'queue')][0].id);
  assert.equal(env.data[tabKey(1,'status')],'IDLE');
  const before = structuredClone(env.data);
  await assert.rejects(a.restoreBackup({queue:[item('x')],savedTabQueues:[{}]}),/Invalid saved queue/);
  assert.deepEqual(env.data,before);
});

test('real chat host configuration, unsupported toolbar state and the keyboard command', async () => {
  const env = mockChrome();
  for (const [i,host] of ['chat.deepseek.com','chat.mistral.ai','www.perplexity.ai','www.bing.com/search','example.org'].entries()) {
    env.tabs.set(i+10,{id:i+10,url:'https://'+host+'/'});
  }
  const disabled = [], enabled = [], opened = [];
  chrome.action.disable = async id => disabled.push(id);
  chrome.action.enable = async id => enabled.push(id);
  chrome.sidePanel.open = async options => opened.push(options);
  await import('../background.js?fixture=' + crypto.randomUUID()); await flush();
  assert.ok([10,11,12].every(id=>enabled.includes(id)));
  assert.ok([13,14].every(id=>disabled.includes(id)));
  chrome.commands.onCommand.listeners[0]('open_side_panel',env.tabs.get(1));
  chrome.commands.onCommand.listeners[0]('open_side_panel',env.tabs.get(14));
  assert.deepEqual(opened,[{tabId:1}]);
});

test('concurrent settings changes from different panels preserve both preferences', async () => {
  const env = mockChrome();
  await import('../background.js?fixture=' + crypto.randomUUID()); await flush();
  const send = (id,settings) => new Promise(resolve => chrome.runtime.onMessage.listeners[0](
    {type:'PREFERENCES_UPDATE',settings,tabId:id},{url:'chrome-extension://test/sidepanel.html?tabId='+id},resolve));
  const results = await Promise.all([send(1,{retryFailed:true}),send(2,{defaultDelay:72})]);
  assert.ok(results.every(result => result.status === 'updated'));
  assert.equal(env.data.settings.retryFailed,true);
  assert.equal(env.data.settings.defaultDelay,72);
});

test('restoring a backup during a live or paused in-flight dispatch cannot replace it', async () => {
  const env = mockChrome();
  const a = await seed(1,[item('a')]);
  await a.start(); await flush();
  await assert.rejects(a.restoreBackup({queue:[]}), /Stop/);
  await a.pause();
  await assert.rejects(a.restoreBackup({queue:[]}), /Stop/);
  assert.equal(env.data[tabKey(1,'queue')][0].status,'running');
});

test('desktop alerts honor the setting on completion and on an actionable failure', async () => {
  const env = mockChrome();
  const alerts = [];
  chrome.notifications = {create:async options => alerts.push(options.message)};
  env.data.settings.showNotification = true;
  const a = await seed(1,[item('a')]);
  env.pages.set(1,{blocked:'You reached a usage limit.'});
  await a.start(); await flush();
  assert.deepEqual(alerts,['You reached a usage limit.']);
  env.pages.set(1,{blocked:''});
  await a.start(); await flush();
  const dispatch = env.submissions[0];
  await a.complete(dispatch.promptId,dispatch.dispatchId);
  assert.equal(alerts.length,2);
  env.data.settings.showNotification = false;
  const b = await seed(2,[item('b')]);
  env.pages.set(2,{blocked:'Usage limit'});
  await b.start(); await flush();
  assert.equal(alerts.length,2);
});

test('changing tab protection during a run restores the original flag immediately', async () => {
  const env = mockChrome();
  env.tabs.get(1).autoDiscardable = true;
  await import('../background.js?fixture=' + crypto.randomUUID()); await flush();
  const send = msg => new Promise(resolve=>chrome.runtime.onMessage.listeners[0](
    {tabId:1,...msg},{url:'chrome-extension://test/sidepanel.html?tabId=1'},resolve));
  await send({type:'TAB_INITIALIZE'});
  await send({type:'TAB_DATA_SET',values:{queue:[item('a')]}});
  await send({type:'QUEUE_START'}); await flush();
  assert.equal(env.tabs.get(1).autoDiscardable,false);
  await send({type:'PREFERENCES_UPDATE',settings:{enableBackgroundMode:false}});
  assert.equal(env.tabs.get(1).autoDiscardable,true);
  await send({type:'PREFERENCES_UPDATE',settings:{enableBackgroundMode:true}});
  assert.equal(env.tabs.get(1).autoDiscardable,false);
  await send({type:'QUEUE_STOP'});
  assert.equal(env.tabs.get(1).autoDiscardable,true);
});

test('an early or duplicate alarm cannot shorten the saved prompt gap', async () => {
  const env = mockChrome();
  env.data.settings.waitResponse = false;
  const a = await seed(1,[item('first'),item('second')]);
  await a.start(); await flush();
  const due = env.data[tabKey(1,'nextPromptTime')];
  assert.ok(due > Date.now());
  await a.onAlarm(NEXT_ALARM+1); await flush();
  assert.equal(env.submissions.length,1);
  assert.equal(env.data[tabKey(1,'nextPromptTime')],due);
  env.data[tabKey(1,'nextPromptTime')] = Date.now();
  await a.onAlarm(NEXT_ALARM+1); await flush();
  assert.equal(env.submissions.length,2);
});

test('archiving near quota reuses the space occupied by the closing tab in one write', async () => {
  const env = mockChrome();
  const a = await seed(1,[{ ...item('large'), text:'x'.repeat(9000) }]);
  const bytes = state => Buffer.byteLength(JSON.stringify(state));
  const limit = bytes(env.data) + 400;
  const write = chrome.storage.local.set;
  chrome.storage.local.set = async values => {
    if (bytes({...env.data,...values}) > limit) throw new Error('Quota exceeded');
    return write(values);
  };
  await a.dispose();
  assert.equal(env.data.savedTabQueues[0].queue[0].text.length,9000);
  assert.deepEqual(env.data[tabKey(1,'queue')],[]);
});
