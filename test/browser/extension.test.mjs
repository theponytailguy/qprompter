import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';

const extension = process.env.QPROMPTER_EXTENSION_DIR;
assert.ok(extension, 'Point QPROMPTER_EXTENSION_DIR at the extracted release archive.');
const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
assert.equal(manifest.version, '1.5.0');
const origin = 'https://chatgpt.com';
const fixture = '<main><section id="thread"></section><form id="composer">' +
  '<textarea id="prompt-textarea"></textarea>' +
  '<button type="button" data-testid="send-button">Send</button></form></main>' +
  '<script>document.querySelector("button").onclick = () => {' +
  'const entry = document.querySelector("textarea");' +
  'if (!entry.value) return; const turn = document.createElement("p");' +
  'turn.dataset.messageAuthorRole = "user"; turn.textContent = entry.value; turn.dataset.fixtureSentAt = String(Date.now());' +
  'const answer = document.createElement("p"); answer.dataset.messageAuthorRole = "assistant";' +
  'answer.textContent = "Offline fixture answer " + entry.value;' +
  'document.querySelector("#thread").append(turn, answer); entry.value = "";' +
  '};</script>';

async function launch(profile = '') {
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', timeout: 20_000,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension]
  });
  await ctx.route(/^https?:\/\//, route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && /^\/c\/qprompter-fixture-\d+$/.test(url.pathname)) {
      return route.fulfill({ contentType: 'text/html', body: fixture });
    }
    return route.abort();
  });
  return ctx;
}

async function background(ctx) {
  const matches = w => /^chrome-extension:\/\/[^/]+\/background\.js$/.test(w.url());
  return ctx.serviceWorkers().find(matches) ??
    await ctx.waitForEvent('serviceworker', { predicate: matches, timeout: 10_000 });
}

async function openFixture(ctx, n) {
  const chat = await ctx.newPage();
  const url = origin + '/c/qprompter-fixture-' + n;
  await chat.goto(url);
  const worker = await background(ctx);
  const id = await worker.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url });
    return tab?.id;
  }, url);
  assert.ok(Number.isInteger(id), 'The extension can see its supported fixture tab');
  return { chat, url, id, worker };
}

async function openPanel(ctx, { id, worker }) {
  const path = 'sidepanel.html?tabId=' + id;
  const panel = await ctx.newPage();
  panel.setDefaultTimeout(10_000);
  await panel.goto(new URL(path, worker.url()).href);
  await panel.getByRole('heading', { name: 'Your queue is empty' }).waitFor();
  const settings = await worker.evaluate(id => chrome.sidePanel.getOptions({ tabId: id }), id);
  assert.equal(settings.path, path);
  assert.equal(settings.enabled, true);
  return panel;
}

async function add(panel, prompt) {
  await panel.locator('#inp-new-prompt').fill(prompt);
  await panel.locator('#btn-append-queue').click();
  await panel.locator('#queue-scrollbox').getByText(prompt, { exact: true }).waitFor();
}

const turns = chat => chat.locator('[data-message-author-role="user"]');

test('the release ZIP sends exactly one fixture prompt to each owning tab', { timeout: 75_000 }, async () => {
  const ctx = await launch();
  try {
    const a = await openFixture(ctx, 1);
    const b = await openFixture(ctx, 2);
    const panelA = await openPanel(ctx, a);
    const panelB = await openPanel(ctx, b);
    await add(panelA, 'Offline prompt for tab one');
    await add(panelB, 'Offline prompt for tab two');
    await panelA.locator('#btn-start').click();
    await panelB.locator('#btn-start').click();
    await panelA.close();
    await panelB.close();

    for (const [fixtureTab, expected] of [[a, 'Offline prompt for tab one'], [b, 'Offline prompt for tab two']]) {
      await turns(fixtureTab.chat).filter({ hasText: expected }).waitFor({ timeout: 15_000 });
    }
    for (const [fixtureTab, expected] of [[a, 'Offline prompt for tab one'], [b, 'Offline prompt for tab two']]) {
      assert.deepEqual(await turns(fixtureTab.chat).allTextContents(), [expected]);
    }
  } finally {
    await ctx.close();
  }
});

test('a full restart exposes Saved queues and restores work only into the chosen tab', { timeout: 75_000 }, async () => {
  const profile = await mkdtemp(join(tmpdir(), 'qprompter-v150-'));
  try {
    const first = await launch(profile);
    try {
      const tab = await openFixture(first, 3);
      const panel = await openPanel(first, tab);
      await add(panel, 'Waiting fixture prompt');
      // Seed the point at which Chrome closed while waiting for a response.
      await tab.worker.evaluate(id => {
        const prefix = 'qprompter:tab:' + id + ':';
        return chrome.storage.local.set({
          [prefix + 'queue']: [
            { id: 'interrupted', text: 'Interrupted fixture prompt', status: 'running', delay: 30 },
            { id: 'waiting', text: 'Waiting fixture prompt', status: 'pending', delay: 30 }
          ],
          [prefix + 'history']: [
            { id: 'sent', text: 'Earlier fixture history', status: 'sent', delay: 30 }
          ],
          [prefix + 'status']: 'PAUSED'
        });
      }, tab.id);
    } finally {
      await first.close();
    }

    const second = await launch(profile);
    try {
      const other = await openFixture(second, 4);
      const chosen = await openFixture(second, 5);
      const otherPanel = await openPanel(second, other);
      const panel = await openPanel(second, chosen);
      const archives = await chosen.worker.evaluate(async () => (await chrome.storage.local.get('savedTabQueues')).savedTabQueues);
      const archive = (archives || []).find(x => x.queue?.some(i => i.id === 'waiting'));
      assert.ok(archive, 'No archived fixture queue found: ' + JSON.stringify(archives || []));
      assert.ok(archive.history.some(i => i.id === 'sent'));

      await panel.locator('#settings-toggle-btn').click();
      const select = panel.getByRole('combobox', { name: 'Saved queues' });
      await select.selectOption(JSON.stringify([archive.tabId, archive.savedAt]));
      assert.equal(await panel.locator('#queue-scrollbox').getByText('Waiting fixture prompt', { exact: true }).count(), 0);
      await panel.getByRole('button', { name: 'Restore saved queue' }).click();
      await panel.locator('#queue-scrollbox').getByText('Waiting fixture prompt', { exact: true }).waitFor();
      await panel.locator('#queue-scrollbox').getByText(/interrupted.*(?:review|check the conversation)/i).waitFor();
      await panel.getByRole('tab', { name: 'History' }).click();
      await panel.locator('#history-scrollbox .history-item-desc').filter({ hasText: 'Earlier fixture history' }).waitFor();
      const restored = await chosen.worker.evaluate(async ({ selected, other }) => {
        const field = id => 'qprompter:tab:' + id + ':history';
        const data = await chrome.storage.local.get([field(selected), field(other)]);
        return { chosen: data[field(selected)] || [], other: data[field(other)] || [] };
      }, { selected: chosen.id, other: other.id });
      assert.deepEqual(restored.chosen.map(i => [i.id, i.text, i.status]), [['sent', 'Earlier fixture history', 'sent']]);
      assert.deepEqual(restored.other, []);
      await otherPanel.getByRole('heading', { name: 'Your queue is empty' }).waitFor();
      assert.deepEqual(await turns(chosen.chat).allTextContents(), []);
      assert.deepEqual(await turns(other.chat).allTextContents(), []);
    } finally {
      await second.close();
    }
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

async function until(read, ready, description, timeout = 12_000) {
  const end = Date.now() + timeout;
  let last;
  do {
    last = await read();
    if (ready(last)) return last;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < end);
  assert.fail(description + ': ' + JSON.stringify(last));
}

async function stopWorker(ctx, worker, page) {
  const cdp = await ctx.newCDPSession(page);
  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const target = targetInfos.find(t => t.type === 'service_worker' && t.url === worker.url());
    assert.ok(target, 'The extension worker must be active before termination');
    const { success } = await cdp.send('Target.closeTarget', { targetId: target.targetId });
    assert.equal(success, true);
    await until(() => cdp.send('Target.getTargets'),
      list => !list.targetInfos.some(t => t.targetId === target.targetId),
      'Original worker target did not close');
  } finally {
    await cdp.detach();
  }
}

for (const terminate of [false, true]) {
  test('scheduled prompts stay in their owner tab with panel closed' +
       (terminate ? ' after worker termination' : ''), { timeout: 150_000 }, async () => {
    const ctx = await launch();
    try {
      const owner = await openFixture(ctx, 6);
      const other = await openFixture(ctx, 7);
      const panel = await openPanel(ctx, owner);
      const prompts = ['First background fixture prompt', 'Second background fixture prompt'];
      const gap = panel.locator('#inp-delay-val');
      for (const prompt of prompts) {
        await gap.fill('60');
        await add(panel, prompt);
      }
      await panel.locator('#btn-start').click();
      await panel.close();
      await other.chat.bringToFront();

      const worker = await background(ctx);
      const read = w => w.evaluate(async id => {
        const fields = ['queue', 'history', 'nextPromptTime', 'status'];
        const key = name => 'qprompter:tab:' + id + ':' + name;
        const data = await chrome.storage.local.get(fields.map(key));
        const alarm = await chrome.alarms.get('qprompter:next:' + id);
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        return { ...Object.fromEntries(fields.map(name => [name, data[key(name)]])),
          alarm: alarm?.scheduledTime, active: active?.id };
      }, owner.id);
      const scheduled = await until(() => read(worker), s =>
        s.history?.length === 1 && s.nextPromptTime > Date.now() && s.alarm === s.nextPromptTime,
        'First prompt did not persist a history row and a matching alarm');
      assert.equal(scheduled.status, 'RUNNING');
      assert.equal(scheduled.active, other.id, 'The unrelated fixture should be the active tab');
      assert.deepEqual(scheduled.history.map(i => [i.text, i.status]), [[prompts[0], 'sent']]);
      assert.equal(scheduled.queue.find(i => i.text === prompts[0])?.delay, 60);
      assert.deepEqual(await turns(owner.chat).allTextContents(), [prompts[0]]);
      assert.deepEqual(await turns(other.chat).allTextContents(), []);

      if (terminate) await stopWorker(ctx, worker, other.chat);
      await turns(owner.chat).filter({ hasText: prompts[1] }).waitFor({ timeout: 95_000 });
      const delivered = await turns(owner.chat).evaluateAll(rows => rows.map(row =>
        [row.textContent, Number(row.dataset.fixtureSentAt)]));
      assert.deepEqual(delivered.map(([prompt]) => prompt), prompts);
      assert.ok(delivered[1][1] >= scheduled.nextPromptTime,
        'Second fixture send was early: ' + JSON.stringify({ delivered, scheduled: scheduled.nextPromptTime }));
      assert.ok(delivered[1][1] - delivered[0][1] >= 60_000, 'Expected a full 60-second gap');
      assert.deepEqual(await turns(other.chat).allTextContents(), []);

      // The dispatch and timestamp assertions are complete. Read extension storage
      // from a passive packaged page rather than a potentially stale worker handle.
      const inspector = await ctx.newPage();
      await inspector.goto(new URL('offscreen.html', worker.url()).href);
      const done = await until(() => read(inspector), s => s.history?.length === 2 && s.status === 'COMPLETE',
        'Expected exactly two sent history rows and a completed queue');
      assert.deepEqual(done.history.map(i => [i.text, i.status]), prompts.slice().reverse().map(p => [p, 'sent']));
      assert.deepEqual(await turns(owner.chat).allTextContents(), prompts);
      console.log('Background fixture timing:', JSON.stringify({
        terminate, gapMs: delivered[1][1] - delivered[0][1],
        lateMs: delivered[1][1] - scheduled.nextPromptTime
      }));
    } finally {
      await ctx.close();
    }
  });
}
