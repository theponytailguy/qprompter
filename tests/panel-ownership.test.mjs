import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Exercise the actual UI message/storage boundary without opening real AI chats.
for (const file of ['sidepanel.js', 'popup.js']) {
  test(`${file}: messages and reads stay attached to their original tab`, async () => {
    const messages = [];
    const listeners = [];
    const scopedReads = [];
    const applied = [];
    const entry = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    const implementation = entry.includes("import './sidepanel.js'")
      ? await readFile(new URL('../sidepanel.js', import.meta.url), 'utf8') : entry;
    const source = implementation.replace(/^import .*;$/gm, '');
    const context = {
      console, URL, setTimeout, clearTimeout,
      document: { addEventListener() {}, getElementById() {} },
      window: { addEventListener() {} },
      chrome: {
        storage: { local: {} },
        runtime: {
          sendMessage(message, callback) { messages.push(message); callback({ status: 'ok' }); },
          onMessage: { addListener(listener) { listeners.push(listener); } }
        }
      },
      createTabStore: tabId => ({ get: async keys => { scopedReads.push({ tabId, keys }); return {}; } })
    };
    // Obtain the exported test boundary from the same context used for execution.
    // vm contexts retain top-level functions while production files stay modules.
    const sandbox = vm.createContext({ ...context, applied });
    vm.runInContext(source + `
      ownerTabId = 42;
      tabStore = createTabStore(ownerTabId);
      applyRunnerState = state => applied.push(state);
      globalThis.boundary = { storageGet, storageSet, sendRuntimeMessage, registerBackgroundMessageListener };
    `, sandbox);
    const ui = sandbox.boundary;
    await ui.sendRuntimeMessage({ type: 'QUEUE_START', tabId: 99 });
    await ui.storageSet({ queue: [] });
    await ui.storageGet(['queue', 'settings']);
    assert.equal(messages[0].tabId, 42);
    assert.equal(messages[1].type, 'TAB_DATA_SET');
    assert.equal(messages[1].tabId, 42);
    assert.equal(scopedReads[0].tabId, 42);
    ui.registerBackgroundMessageListener();
    const listener = listeners[0];
    listener({ type: 'STATE_UPDATE', tabId: 99, state: { targetTabId: 99 } });
    assert.equal(applied.length, 0);
    listener({ type: 'STATE_UPDATE', tabId: 42, state: { targetTabId: 42 } });
    assert.equal(applied.length, 1);
  });
}
