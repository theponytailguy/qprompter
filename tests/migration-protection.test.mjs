import test from 'node:test';
import assert from 'node:assert/strict';
import { tabKey } from '../tab-state.js';
import { mockChrome } from './mock-chrome.mjs';

const prompt = id => ({ id, text: `Prompt ${id}`, status: 'pending', delay: 30, delayUnit: 'seconds' });
const historyEntry = id => ({ ...prompt(id), status: 'sent', timestamp: '2026-11-20T10:00:00.000Z' });
async function flush() {
  for (let index = 0; index < 20; index++) await new Promise(setImmediate);
}
async function startWorker() {
  await import(`../background.js?migration-protection=${crypto.randomUUID()}`);
  await flush();
  const listener = chrome.runtime.onMessage.listeners[0];
  return (tabId, message) => new Promise(resolve => listener(
    { ...message, tabId }, { url: `chrome-extension://test/sidepanel.html?tabId=${tabId}` }, resolve
  ));
}

test('legacy history without a queue appears in its owning panel exactly once', async () => {
  const env = mockChrome();
  env.data.queue = [];
  env.data.history = [historyEntry('legacy-history')];
  env.data.currentTabId = 1;
  const send = await startWorker();
  await send(2, { type: 'TAB_INITIALIZE' });
  assert.equal(env.data.legacyQueueMigrated, undefined);
  assert.deepEqual(env.data[tabKey(2, 'history')], []);
  const result = await send(1, { type: 'TAB_INITIALIZE' });
  assert.equal(result.status, 'ok');
  assert.deepEqual(env.data[tabKey(1, 'history')], env.data.history);
  assert.equal(env.data[tabKey(1, 'status')], 'IDLE');
  assert.equal(env.data.legacyQueueMigrated, true);
  await send(1, { type: 'TAB_INITIALIZE' });
  await send(2, { type: 'TAB_INITIALIZE' });
  assert.equal(env.data[tabKey(1, 'history')].length, 1);
  assert.deepEqual(env.data[tabKey(2, 'history')], []);
  assert.equal(env.submissions.length, 0);
});

test('legacy work is recoverable from Saved queues when the destination already has work', async () => {
  const env = mockChrome();
  env.session.qprompterTabSession = true;
  env.data.queue = [{ ...prompt('legacy-running'), status: 'running' }];
  env.data.history = [historyEntry('legacy-history')];
  env.data[tabKey(1, 'queue')] = [prompt('current')];
  env.data[tabKey(1, 'history')] = [historyEntry('current-history')];
  env.data[tabKey(1, 'status')] = 'PAUSED';
  const send = await startWorker();
  await send(1, { type: 'TAB_INITIALIZE' });
  assert.deepEqual(env.data[tabKey(1, 'queue')], [prompt('current')]);
  assert.deepEqual(env.data[tabKey(1, 'history')], [historyEntry('current-history')]);
  assert.equal(env.data.savedTabQueues.length, 1);
  assert.equal(env.data.savedTabQueues[0].queue[0].status, 'failed');
  assert.deepEqual(env.data.savedTabQueues[0].history, env.data.history);
  await send(1, { type: 'TAB_INITIALIZE' });
  assert.equal(env.data.savedTabQueues.length, 1);
});

test('history skipped by an older completed migration is recovered once after upgrade', async () => {
  const env = mockChrome();
  env.data.legacyQueueMigrated = true;
  env.data.queue = [];
  env.data.history = [historyEntry('previously-skipped')];
  const send = await startWorker();
  await send(1, { type: 'TAB_INITIALIZE' });
  assert.deepEqual(env.data[tabKey(1, 'history')], env.data.history);
  assert.equal(env.data.legacyHistoryMigrated, true);
  await send(1, { type: 'TAB_DATA_SET', values: { history: [] } });
  await send(1, { type: 'TAB_INITIALIZE' });
  assert.deepEqual(env.data[tabKey(1, 'history')], []);
  assert.equal(env.data.savedTabQueues, undefined);
});

test('history-only migration is retryable after a rejected storage write', async () => {
  const env = mockChrome();
  env.data.history = [historyEntry('legacy-history')];
  const send = await startWorker();
  const set = chrome.storage.local.set;
  let rejectMigration = true;
  chrome.storage.local.set = async values => {
    if (rejectMigration && values.legacyQueueMigrated) throw new Error('QUOTA_BYTES exceeded');
    return set(values);
  };
  const failed = await send(1, { type: 'TAB_INITIALIZE' });
  assert.match(failed.error, /QUOTA_BYTES/);
  assert.equal(env.data.legacyQueueMigrated, undefined);
  assert.equal(env.data[tabKey(1, 'history')], undefined);
  rejectMigration = false;
  assert.equal((await send(1, { type: 'TAB_INITIALIZE' })).status, 'ok');
  assert.deepEqual(env.data[tabKey(1, 'history')], env.data.history);
  assert.equal(env.data.legacyQueueMigrated, true);
});

for (const paused of [false, true]) {
  test(`backup protection changes apply to ${paused ? 'paused in-flight' : 'running'} tabs and restore original flags`, async () => {
    const env = mockChrome();
    env.tabs.get(1).autoDiscardable = true;
    env.tabs.get(2).autoDiscardable = false;
    env.tabs.set(3, { id: 3, url: 'https://chatgpt.com/c/import', status: 'complete', autoDiscardable: true });
    const send = await startWorker();
    for (const tabId of [1, 2, 3]) await send(tabId, { type: 'TAB_INITIALIZE' });
    for (const tabId of [1, 2]) {
      await send(tabId, { type: 'TAB_DATA_SET', values: { queue: [prompt(`tab-${tabId}`)] } });
      await send(tabId, { type: 'QUEUE_START' });
    }
    await flush();
    if (paused) for (const tabId of [1, 2]) await send(tabId, { type: 'QUEUE_PAUSE' });
    assert.equal(env.tabs.get(1).autoDiscardable, false);
    assert.equal(env.tabs.get(2).autoDiscardable, false);
    assert.equal(env.data[tabKey(1, 'queue')][0].status, 'running');

    const restore = enabled => send(3, { type: 'RESTORE_BACKUP', backup: { settings: { enableBackgroundMode: enabled } } });
    assert.equal((await restore(false)).status, 'updated');
    assert.equal(env.tabs.get(1).autoDiscardable, true);
    assert.equal(env.tabs.get(2).autoDiscardable, false);
    assert.equal(env.data[tabKey(1, 'originalAutoDiscardable')], null);
    assert.equal(env.data[tabKey(2, 'originalAutoDiscardable')], null);
    assert.equal((await restore(true)).status, 'updated');
    assert.equal(env.tabs.get(1).autoDiscardable, false);
    assert.equal(env.data[tabKey(1, 'originalAutoDiscardable')], true);
    assert.equal(env.data[tabKey(2, 'originalAutoDiscardable')], false);
    assert.equal(env.tabs.get(3).autoDiscardable, true);
    assert.equal(env.submissions.length, 2);
    for (const tabId of [1, 2]) await send(tabId, { type: 'QUEUE_STOP' });
    assert.equal(env.tabs.get(1).autoDiscardable, true);
    assert.equal(env.tabs.get(2).autoDiscardable, false);
  });
}
