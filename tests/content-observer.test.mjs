import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

test('content observer tolerates slow starts and delegates timeout checks to the worker', async () => {
  const source = await readFile(new URL('../content.js', import.meta.url), 'utf8');
  let now = 0;
  let tick;
  const sent = [];
  const Clock = class extends Date {};
  Clock.now = () => now;
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, Date: Clock, AbortController,
    window: { __qprompter__: { injected: true, activeDispatchId: 'dispatch' } },
    document: { body: { textContent: '' }, querySelector: () => null, querySelectorAll: () => [] },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: callback => { tick = callback; return 1; }, clearInterval() {},
    chrome: { runtime: { sendMessage(message, callback) { sent.push(message); callback(); } } }
  });
  vm.runInContext(source + '\nglobalThis.startObserver = startGenerationObserver;', context);
  context.startObserver([], [], { promptId: 'prompt', dispatchId: 'dispatch' });
  for (let index = 0; index < 150; index++) { now += 300; tick(); }
  assert.equal(sent.length, 0, 'a slow 45-second start must not fail the queue');
  now = 601_000;
  tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'CHECK_PROGRESS');
  assert.equal(sent[0].dispatchId, 'dispatch');
});
