// Queue data belongs to one browser tab; preferences and templates are shared.
export const TAB_FIELDS = new Set([
  'queue', 'history', 'status', 'queueRunnerState', 'nextPromptTime',
  'conversationUrl', 'requiresConversationConfirmation', 'lastError',
  'isNetworkStreaming', 'originalAutoDiscardable', 'backgroundCheckedAt', 'queueRevision', 'historyRevision'
]);

export function tabKey(tabId, field) {
  if (!Number.isInteger(tabId) || tabId < 0) throw new Error('A valid owning tab is required.');
  return `qprompter:tab:${tabId}:${field}`;
}

export function createTabStore(tabId) {
  const keyFor = field => TAB_FIELDS.has(field) ? tabKey(tabId, field) : field;
  return {
    async get(fields) {
      const data = await chrome.storage.local.get(fields.map(keyFor));
      return Object.fromEntries(fields.map(field => [field, data[keyFor(field)]]));
    },
    async set(values) {
      const changes = Object.fromEntries(
        Object.entries(values).map(([field, value]) => [keyFor(field), value])
      );
      for (const field of ['queue', 'history']) {
        if (field in values) changes[keyFor(field + 'Revision')] = crypto.randomUUID();
      }
      await chrome.storage.local.set(changes);
    }
  };
}

let sharedWrites = Promise.resolve();
// Archives and preference patches are shared by otherwise independent tab runners.
export function serializeSharedWrite(operation) {
  const task = sharedWrites.then(operation);
  sharedWrites = task.catch(() => {});
  return task;
}

// Move the large values in the same storage write as the archive. The quota
// check can then account for the space released by the closed tab.
export function archivedTabValues(tabId) {
  return { [tabKey(tabId, 'queue')]: [], [tabKey(tabId, 'history')]: [], [tabKey(tabId, 'queueRunnerState')]: null };
}
export function archiveTabQueue(tabId, data) {
  return serializeSharedWrite(async () => {
    if (!data.queue?.length && !data.history?.length) return;
    const { savedTabQueues = [] } = await chrome.storage.local.get(['savedTabQueues']);
    await chrome.storage.local.set({ ...archivedTabValues(tabId), savedTabQueues: [
      { tabId, ...data, savedAt: new Date().toISOString() }, ...savedTabQueues
    ].slice(0, 30) });
  });
}

export function conversationIdentity(url) {
  try {
    const parsed = new URL(url);
    // Model selections/tracking parameters do not identify a conversation.
    return parsed.origin + (parsed.pathname.replace(/\/+$/, '') || '/') +
      (parsed.hash.startsWith('#/') ? parsed.hash : '');
  } catch (_) { return ''; }
}

export function isNewConversationAssignment(previous, next) {
  try {
    const from = new URL(previous);
    const to = new URL(next);
    if (from.origin !== to.origin) return false;
    const paths = {
      'chatgpt.com': [/^\/$/, /^\/c\/[^/]+$/],
      'chat.openai.com': [/^\/$/, /^\/c\/[^/]+$/],
      'claude.ai': [/^\/(new)?$/, /^\/chat\/[^/]+$/],
      'gemini.google.com': [/^\/app\/?$/, /^\/app\/[^/]+$/],
      'grok.com': [/^\/$/, /^\/c\/[^/]+$/]
    }[from.hostname];
    return !!paths && paths[0].test(from.pathname) && paths[1].test(to.pathname);
  } catch (_) { return false; }
}
