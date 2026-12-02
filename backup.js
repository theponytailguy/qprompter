import { readTemplateLibrary } from './template-library.js';

// Read both current exports and the original flat JSON backup format.
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function readItems(items, history = false) {
  if (!Array.isArray(items)) throw new Error('Expected a list of prompts.');
  const ids = new Set();
  return items.map((item, index) => {
    if (!isRecord(item) || typeof item.text !== 'string' || !item.text.trim()) {
      throw new Error(`Prompt ${index + 1} needs text.`);
    }
    const status = item.status ?? (history ? 'sent' : 'pending');
    if (!['running', 'pending', 'sent', 'failed'].includes(status)) throw new Error('Unknown prompt status.');
    const id = typeof item.id === 'string' && item.id && !ids.has(item.id) ? item.id : crypto.randomUUID();
    ids.add(id);
    const delay = Number(item.delay ?? 30);
    const delayUnit = item.delayUnit ?? 'seconds';
    if (!Number.isSafeInteger(delay) || delay < 1 || !['minutes', 'seconds'].includes(delayUnit)) {
      throw new Error('Invalid prompt timer.');
    }
    const restored = { id, text: item.text, delay, delayUnit, imageMode: item.imageMode === true,
      status: status === 'running' ? 'failed' : status };
    if (status === 'running') restored.error = 'Interrupted run. Check the conversation before requeuing.';
    else if (typeof item.error === 'string') restored.error = item.error;
    if (typeof item.timestamp === 'string') restored.timestamp = item.timestamp;
    return restored;
  });
}

export function readBackup(backup) {
  if (!isRecord(backup)) throw new Error('Choose a QPrompter JSON backup.');
  const values = {};
  if ('queue' in backup) values.queue = readItems(backup.queue);
  if ('history' in backup) values.history = readItems(backup.history, true);
  if ('settings' in backup) {
    if (!isRecord(backup.settings)) throw new Error('Invalid backup settings.');
    const settings = {};
    for (const key of ['waitResponse', 'autoScroll', 'enableBackgroundMode', 'showNotification',
      'retryFailed', 'clearOnComplete', 'lightTheme', 'customTimerConfigured', 'useDefaultTimer', 'pauseNoTab']) {
      if (!(key in backup.settings)) continue;
      if (typeof backup.settings[key] !== 'boolean') throw new Error('Invalid backup setting: ' + key);
      settings[key] = backup.settings[key];
    }
    if ('defaultDelay' in backup.settings) {
      const delay = Number(backup.settings.defaultDelay);
      if (!Number.isSafeInteger(delay) || delay < 1) throw new Error('Invalid default gap.');
      settings.defaultDelay = delay;
    }
    if ('defaultDelayUnit' in backup.settings) {
      if (!['seconds', 'minutes'].includes(backup.settings.defaultDelayUnit)) throw new Error('Invalid default gap unit.');
      settings.defaultDelayUnit = backup.settings.defaultDelayUnit;
    }
    values.settings = settings;
  }
  if ('useDefaultTimer' in backup) {
    if (typeof backup.useDefaultTimer !== 'boolean') throw new Error('Invalid timer preference.');
    values.useDefaultTimer = backup.useDefaultTimer;
  }
  if ('templateLibrary' in backup) {
    if (!isRecord(backup.templateLibrary)) throw new Error('Invalid template library.');
    values.templateLibrary = readTemplateLibrary(backup.templateLibrary);
  }
  if ('savedTabQueues' in backup) {
    if (!Array.isArray(backup.savedTabQueues)) throw new Error('Invalid saved queues.');
    values.savedTabQueues = backup.savedTabQueues.map(saved => {
      if (!isRecord(saved) || !Number.isFinite(Date.parse(saved.savedAt))) throw new Error('Invalid saved queue.');
      return { tabId: saved.tabId, savedAt: saved.savedAt, queue: readItems(saved.queue),
        history: readItems(saved.history ?? [], true) };
    });
  }
  if (!Object.keys(values).length) throw new Error('This file has no QPrompter backup data.');
  return values;
}

export const archiveKey = saved => JSON.stringify([saved.tabId, saved.savedAt]);

export function mergeArchives(existing, imported) {
  const byId = new Map([...existing, ...imported].map(saved => [archiveKey(saved), saved]));
  return [...byId.values()].sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt)).slice(0, 30);
}
