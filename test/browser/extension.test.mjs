import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';

const extensionPath = fileURLToPath(new URL('../../', import.meta.url));

function launchExtension(profile = '') {
  return chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    timeout: 20_000,
    args: [
      '--disable-extensions-except=' + extensionPath,
      '--load-extension=' + extensionPath
    ]
  });
}

async function getBackground(context) {
  const isBackground = worker => /^chrome-extension:\/\/[^/]+\/background\.js$/.test(worker.url());
  return context.serviceWorkers().find(isBackground) ??
    await context.waitForEvent('serviceworker', { predicate: isBackground, timeout: 10_000 });
}

test('the unpacked extension loads and the side panel persists a queued prompt', { timeout: 60_000 }, async () => {
  const context = await launchExtension();
  try {
    const background = await getBackground(context);
    const extension = new URL(background.url());
    assert.equal(await background.evaluate(() => chrome.runtime.id), extension.host);

    const page = await context.newPage();
    page.setDefaultTimeout(7_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('sidepanel.html', extension).href);
    await page.getByRole("heading", { name: "Your queue is empty" }).waitFor();

    const prompt = 'QPrompter browser smoke test';
    await page.locator('#inp-new-prompt').fill(prompt);
    await page.locator('#btn-append-queue').click();
    const queued = page.locator('#queue-scrollbox').getByText(prompt, { exact: true });
    await queued.waitFor();
    await page.waitForFunction(async expected => {
      const { queue } = await chrome.storage.local.get('queue');
      return queue?.some(entry => entry.text === expected);
    }, prompt);
    await page.reload();
    await queued.waitFor();
    await page.getByRole('button', { name: 'Remove prompt' }).click();
    await queued.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('a full browser restart preserves the queue and waits for a new chat', { timeout: 60_000 }, async () => {
  const profile = await mkdtemp(join(tmpdir(), 'qprompter-restart-'));
  let extensionUrl;
  try {
    const first = await launchExtension(profile);
    try {
      const worker = await getBackground(first);
      const page = await first.newPage();
      extensionUrl = new URL('sidepanel.html', worker.url()).href;
      await page.goto(extensionUrl);
      await page.getByRole('heading', { name: 'Your queue is empty' }).waitFor({ timeout: 7_000 });
      assert.equal(await page.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).status), 'ok');
      await worker.evaluate(async () => {
        const { settings } = await chrome.storage.local.get('settings');
        await chrome.storage.local.set({
          settings: { ...settings, pauseNoTab: false },
          status: 'RUNNING',
          currentTabId: 999999,
          nextPromptTime: Date.now() + 3600000,
          isNetworkStreaming: true,
          queue: [
            { id: 'sent', text: 'Already sent', status: 'sent' },
            { id: 'interrupted', text: 'Interrupted prompt', status: 'running', runningAt: Date.now() },
            { id: 'pending', text: 'Waiting prompt', status: 'pending' }
          ]
        });
        await chrome.alarms.create('qprompter_next_prompt', { delayInMinutes: 60 });
        await chrome.alarms.create('qprompter_retry_find_tab', { delayInMinutes: 60 });
      });
    } finally {
      await first.close();
    }

    const second = await launchExtension(profile);
    try {
      const panel = await second.newPage();
      await panel.goto(extensionUrl);
      const response = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_STATE' }));
      const worker = await getBackground(second);
      assert.equal(new URL(worker.url()).host, new URL(extensionUrl).host);

      const state = await worker.evaluate(async () => ({
        ...await chrome.storage.local.get(['status', 'queue', 'currentTabId', 'nextPromptTime', 'isNetworkStreaming', 'queueRunnerState']),
        alarms: (await chrome.alarms.getAll()).map(alarm => alarm.name)
      }));
      const diagnostic = JSON.stringify({
        responseStatus: response?.status,
        responseError: response?.error,
        status: state.status,
        currentTabId: state.currentTabId,
        items: state.queue?.map(item => [item.id, item.status]),
        pauseMessage: state.queueRunnerState?.lastError,
        alarms: state.alarms
      });
      assert.equal(response?.status, 'ok', diagnostic);
      assert.equal(state.status, 'PAUSED', diagnostic);
      assert.match(state.queueRunnerState?.lastError || '', /Chrome restarted.*select Resume/, diagnostic);
      assert.equal(state.currentTabId, null, diagnostic);
      assert.equal(state.nextPromptTime, null);
      assert.equal(state.isNetworkStreaming, false);
      assert.deepEqual(state.queue.map(({ id, text, status }) => [id, text, status]), [
        ['sent', 'Already sent', 'sent'],
        ['interrupted', 'Interrupted prompt', 'pending'],
        ['pending', 'Waiting prompt', 'pending']
      ]);
      assert.equal(state.queue[1].runningAt, undefined);
      assert.equal(state.alarms.some(name => [
        'qprompter_next_prompt', 'qprompter_retry_find_tab', 'qprompter_safety_timeout', 'keepAlive'
      ].includes(name)), false);
      await panel.getByText(/Chrome restarted.*select Resume/).waitFor({ timeout: 10_000 });
      await panel.getByRole('button', { name: 'Resume' }).waitFor({ timeout: 5_000 });
      const unsupported = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'QUEUE_RESUME' }));
      assert.equal(unsupported.status, 'error');
      assert.equal(await worker.evaluate(async () => (await chrome.storage.local.get('status')).status), 'PAUSED');
    } finally {
      await second.close();
    }
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});
