import { readFileSync } from 'node:fs';
const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url)));

function event() {
  const listeners = [];
  return { listeners, addListener: listener => listeners.push(listener) };
}

export function mockChrome() {
  const data = {};
  const session = {};
  const alarms = new Map();
  const tabs = new Map([
    [1, { id: 1, url: 'https://chatgpt.com/c/one', status: 'complete' }],
    [2, { id: 2, url: 'https://claude.ai/chat/two', status: 'complete' }]
  ]);
  const submissions = [];
  const pages = new Map();
  const tabUpdates = [];
  const broadcasts = [];
  const panels = [];
  const changed = event();
  const clients = event();
  const area = state => ({
    get: async fields => structuredClone(fields == null ? state : Object.fromEntries(fields.map(field => [field, state[field]]))),
    set: async (values, callback) => {
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        if (JSON.stringify(state[key]) !== JSON.stringify(value)) changes[key] = { oldValue: state[key], newValue: value };
      }
      Object.assign(state, structuredClone(values));
      if (state === data && Object.keys(changes).length) {
        for (const listener of changed.listeners) listener(structuredClone(changes), 'local');
      }
      callback?.();
    },
    remove: async keys => keys.forEach(key => delete state[key])
  });
  globalThis.chrome = {
    storage: { local: area(data), session: area(session), onChanged: changed },
    runtime: {
      sendMessage: async message => { broadcasts.push(message); for (const listener of clients.listeners) listener(structuredClone(message)); },
      getManifest: () => manifest,
      getURL: path => `chrome-extension://test/${path}`,
      onMessage: event(), onInstalled: event(), onStartup: event(), onConnect: event()
    },
    tabs: {
      get: async id => { if (!tabs.has(id)) throw new Error('No tab'); return structuredClone(tabs.get(id)); },
      query: async () => [...tabs.values()], reload: async () => {},
      update: async (tabId, values) => { tabUpdates.push({ tabId, ...values }); Object.assign(tabs.get(tabId), values); return tabs.get(tabId); },
      sendMessage: async (tabId, payload) => {
        if (payload.action === 'QP_PING') return { success: true, protocol: 4 };
        if (payload.action === 'SEND_PROMPT_PAYLOAD') {
          submissions.push({ tabId, ...payload });
          const count = (pages.get(tabId)?.assistantCount || 0) + 1;
          pages.set(tabId, { assistantCount: count, fingerprint: `answer:${count}`, hasOutput: true, busy: false, ready: true, blocked: '', userMatchesPrompt: true, submitted: true,
            assignmentMatchesDispatch: true, submissionConversation: payload.expectedConversation });
        }
        return { success: true };
      },
      onCreated: event(), onUpdated: event(), onRemoved: event()
    },
    scripting: { executeScript: async options => options.func ? [{ result: {
      url: tabs.get(options.target.tabId).url,
      assistantCount: 0, fingerprint: 'empty', hasOutput: false, busy: false,
      ready: true, blocked: '', userMatchesPrompt: false, submitted: false,
      ...pages.get(options.target.tabId)
    } }] : [] },
    alarms: {
      create: async (name, options) => alarms.set(name, { name, ...options }),
      clear: async name => alarms.delete(name), get: async name => alarms.get(name), getAll: async () => [...alarms.values()], onAlarm: event()
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    sidePanel: { setOptions: async options => panels.push(options), setPanelBehavior: async () => {}, open: async () => {} },
    commands: { onCommand: event() },
    offscreen: { hasDocument: async () => false, createDocument: async () => {}, closeDocument: async () => {}, Reason: { AUDIO_PLAYBACK: 'AUDIO_PLAYBACK' } },
    webRequest: { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() }
  };
  data.settings = { waitResponse: true, defaultDelay: 30 };
  return { data, session, alarms, tabs, submissions, broadcasts, panels, pages, tabUpdates, clients };
}
