import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';

const extensionPath = fileURLToPath(new URL('../../', import.meta.url));

test('the unpacked extension loads and the side panel persists a queued prompt', { timeout: 60_000 }, async () => {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    timeout: 20_000,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`
    ]
  });

  try {
    const isBackground = worker => /^chrome-extension:\/\/[^/]+\/background\.js$/.test(worker.url());
    const background = context.serviceWorkers().find(isBackground) ??
      await context.waitForEvent('serviceworker', { predicate: isBackground, timeout: 10_000 });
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
