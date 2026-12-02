import { createTabStore, archiveTabQueue, conversationIdentity, isNewConversationAssignment, serializeSharedWrite } from './tab-state.js';
import { probeConversation } from './page-probe.js';
import { readBackup, mergeArchives } from './backup.js';
import { mergeTemplateLibraries } from './template-library.js';

const MIN_DELAY_MS = 30_000;
const RESPONSE_TIMEOUT_MS = 10 * 60_000;
export const NEXT_ALARM = 'qprompter:next:';
export const RESPONSE_ALARM = 'qprompter:response:';

// Each runner has its own mutation chain, dispatch guard, alarms and storage.
// Slow page messaging happens outside the chain so navigation/pause can cancel it.
export function createTabRunner(tabId, { isSupportedTab, syncKeepAlive } = {}) {
  const store = createTabStore(tabId);
  let mutations = Promise.resolve();
  let dispatching = false;
  let disposed = false;
  let checkingProgress = false;
  const requests = new Set();
  const serial = operation => {
    const task = mutations.then(() => disposed ? undefined : operation());
    mutations = task.catch(() => {});
    return task;
  };
  const emit = message => {
    chrome.runtime.sendMessage({ ...message, tabId }).catch(() => {});
  };
  const tellPage = message => chrome.tabs.sendMessage(tabId, message).catch(() => {});
  const clearAlarms = () => Promise.all([
    chrome.alarms.clear(NEXT_ALARM + tabId),
    chrome.alarms.clear(RESPONSE_ALARM + tabId)
  ]);
  function notify(message) {
    chrome.notifications?.create({
      type: 'basic', iconUrl: 'icons/icon128.png', title: 'Qprompter', message
    }).catch(() => {});
  }

  async function protectTab() {
    const tab = await chrome.tabs.get(tabId);
    const { originalAutoDiscardable, settings } = await store.get(['originalAutoDiscardable', 'settings']);
    if (settings?.enableBackgroundMode === false) return;
    if (originalAutoDiscardable == null) await store.set({ originalAutoDiscardable: tab.autoDiscardable !== false });
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  }

  async function releaseTab() {
    const { originalAutoDiscardable } = await store.get(['originalAutoDiscardable']);
    if (originalAutoDiscardable == null) return;
    await chrome.tabs.update(tabId, { autoDiscardable: originalAutoDiscardable }).catch(() => {});
    await store.set({ originalAutoDiscardable: null });
  }

  async function snapshot(item) {
    let timeout;
    try {
      const result = await Promise.race([
        chrome.scripting.executeScript({ target: { tabId }, func: probeConversation, args: [item.text, item.dispatchId || ''] }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('The target tab is not responding.')), 10_000); })
      ]);
      return result?.[0]?.result || null;
    } finally { clearTimeout(timeout); }
  }

  async function ensureContentScript() {
    const connection = await chrome.tabs.sendMessage(tabId, { action: 'QP_PING' }).catch(() => null);
    if (connection?.protocol === 4) return;
    // After an extension update, old window flags can outlive their invalid
    // listeners. Reset those flags before installing a fresh message handler.
    await chrome.scripting.executeScript({ target: { tabId }, func: () => {
      window.__qprompter__?.observerAbort?.abort();
      try { window.__qprompter__?.port?.disconnect(); } catch (_) {}
      window.__qprompter__ = undefined;
    } });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  }

  const hasNewResponse = (item, page) => !!page?.userMatchesPrompt && !!page.hasOutput &&
    !!item.baseline && (page.assistantCount > item.baseline.assistantCount || page.fingerprint !== item.baseline.fingerprint);

  async function ensureAlarm(name, when) {
    // Recreating an existing alarm on every wake can keep pushing it into the
    // future, because packed Chrome extensions clamp near-term alarms to 30s.
    if (!await chrome.alarms.get(name)) await chrome.alarms.create(name, { when });
  }

  async function readState() {
    const data = await store.get(['queue', 'queueRevision', 'historyRevision', 'status', 'settings', 'lastError', 'requiresConversationConfirmation']);
    const queue = data.queue || [];
    let index = queue.findIndex(item => item.status === 'running');
    if (index < 0) index = queue.findIndex(item => (item.status || 'pending') === 'pending');
    return {
      prompts: queue, queueRevision: data.queueRevision ?? null, historyRevision: data.historyRevision ?? null,
      currentIndex: index < 0 ? queue.length : index,
      status: data.status || 'IDLE', isRunning: data.status === 'RUNNING',
      isPaused: data.status === 'PAUSED', targetTabId: tabId,
      timerDelay: delayFor(queue[index] || {}, data.settings), timerId: null,
      lastError: data.lastError || '',
      requiresConversationConfirmation: !!data.requiresConversationConfirmation
    };
  }
  async function publish() {
    const state = await readState();
    await Promise.allSettled([
      chrome.action.setBadgeText({ tabId, text: state.isRunning ? '▶' : state.isPaused ? '⏸' : '' }),
      chrome.action.setBadgeBackgroundColor({ tabId, color: state.isPaused ? '#D9A94A' : '#4CAF82' })
    ]);
    emit({ type: 'STATE_UPDATE', state });
    return state;
  }

  function delayFor(item, settings = {}) {
    const raw = Number(item.delay ?? settings?.defaultDelay ?? 30);
    const unit = item.delay != null ? item.delayUnit : settings?.defaultDelayUnit;
    return Math.max(MIN_DELAY_MS, (Number.isFinite(raw) ? raw : 30) * (unit === 'minutes' ? 60_000 : 1000));
  }

  function historyEntry(item, status, error = '') {
    return {
      text: item.text, delay: item.delay, delayUnit: item.delayUnit, imageMode: !!item.imageMode,
      id: crypto.randomUUID(), status, error, timestamp: new Date().toISOString()
    };
  }

  async function addHistory(item, status, error = '') {
    const { history = [] } = await store.get(['history']);
    await store.set({ history: [historyEntry(item, status, error), ...history].slice(0, 1000) });
  }

  async function schedule(item, settings) {
    const { status } = await store.get(['status']);
    if (status !== 'RUNNING') return;
    const when = Date.now() + delayFor(item, settings);
    await store.set({ nextPromptTime: when });
    await chrome.alarms.create(NEXT_ALARM + tabId, { when });
  }

  async function finishOrSchedule(item, settings) {
    const { queue, status } = await store.get(['queue', 'status']);
    if (status !== 'RUNNING' && status !== 'PAUSED') return;
    if ((queue || []).some(entry => (entry.status || 'pending') === 'pending')) {
      if (status === 'RUNNING') await schedule(item, settings);
    } else if (!(queue || []).some(entry => entry.status === 'running')) {
      await clearAlarms();
      await store.set({ status: 'COMPLETE', nextPromptTime: null, isNetworkStreaming: false });
      if (settings?.clearOnComplete) await store.set({ queue: [] });
      await publish();
      emit({ type: 'QUEUE_COMPLETE' });
      await releaseTab();
      if (settings?.showNotification) notify('This tab’s queue has finished.');
      await syncKeepAlive?.();
    }
  }

  async function pauseForNavigation() {
    const { queue = [], settings } = await store.get(['queue', 'settings']);
    const error = 'Conversation changed. Review remaining prompts, then confirm Resume to use this conversation.';
    for (const item of queue.filter(entry => entry.status === 'running')) {
      await addHistory(item, 'failed', 'Interrupted by navigation; review the previous conversation before retrying.');
    }
    await clearAlarms();
    requests.clear();
    await store.set({
      queue: queue.map(item => item.status === 'running' ? { ...item, status: 'failed', error: 'Interrupted by navigation; review before retrying.' } : item),
      status: 'PAUSED', nextPromptTime: null, isNetworkStreaming: false,
      requiresConversationConfirmation: true, lastError: error
    });
    await tellPage({ action: 'CANCEL_PROMPT' });
    await releaseTab();
    await publish();
    emit({ type: 'QUEUE_ERROR', message: error });
    if (settings?.showNotification) notify(error);
    await syncKeepAlive?.();
  }

  async function checkConversation(url) {
    const data = await store.get(['conversationUrl', 'status', 'queue', 'requiresConversationConfirmation']);
    if (!data.conversationUrl || conversationIdentity(data.conversationUrl) === conversationIdentity(url)) return true;
    if (data.requiresConversationConfirmation) return false;
    // A new URL alone cannot distinguish a provider-created chat from a
    // manually selected old chat. Require the user turn captured at submission.
    if (data.status === 'RUNNING' && isNewConversationAssignment(data.conversationUrl, url)) {
      const submitted = data.queue?.findLast(item => item.dispatchId && ['running', 'sent'].includes(item.status));
      const page = submitted && await snapshot(submitted).catch(() => null);
      if (page?.assignmentMatchesDispatch && conversationIdentity(page.url) === conversationIdentity(url) &&
          conversationIdentity(page.submissionConversation) === conversationIdentity(data.conversationUrl)) {
        await store.set({ conversationUrl: url });
        return true;
      }
      // The provider may assign its URL while the submitted user turn is still
      // rendering. The content receipt resolves after the bounded acceptance wait.
      if (page?.assignmentPending && conversationIdentity(page.url) === conversationIdentity(url) &&
          conversationIdentity(page.submissionConversation) === conversationIdentity(data.conversationUrl)) return false;
    }
    if ((data.queue || []).length && ['RUNNING', 'PAUSED'].includes(data.status)) {
      await pauseForNavigation();
      return false;
    }
    return true;
  }

  async function initialize() {
    return serial(async () => {
      const data = await store.get(['queue', 'history', 'status']);
      const updates = {};
      if (!data.queue) updates.queue = [];
      if (!data.history) updates.history = [];
      if (!data.status) updates.status = 'IDLE';
      if (Object.keys(updates).length) await store.set(updates);
      return publish();
    });
  }

  async function start({ confirmConversationChange = false, confirmedConversation } = {}) {
    const state = await serial(async () => {
      let data = await store.get(['queue', 'status', 'requiresConversationConfirmation', 'conversationUrl']);
      if (data.status === 'RUNNING') return publish();
      const tab = await chrome.tabs.get(tabId);
      if (!isSupportedTab(tab)) throw new Error('Open Qprompter in a supported AI chat tab.');
      if (data.requiresConversationConfirmation && !confirmConversationChange) {
        throw new Error('Confirm the conversation change before resuming.');
      }
      if (confirmConversationChange && confirmedConversation !== conversationIdentity(tab.url)) {
        throw new Error('The conversation changed again. Review it and confirm Resume again.');
      }
      if (data.conversationUrl && !await checkConversation(tab.url) && !confirmConversationChange) {
        throw new Error('Conversation changed. Review the queue and click Resume.');
      }
      data = await store.get(['queue']);
      if (!(data.queue || []).some(item => ['pending', 'running'].includes(item.status || 'pending'))) {
        throw new Error('Add at least one pending prompt before starting the queue.');
      }
      await clearAlarms();
      await protectTab();
      await store.set({
        status: 'RUNNING', conversationUrl: tab.url,
        requiresConversationConfirmation: false, lastError: '', nextPromptTime: null
      });
      // Persist a wake-up before responding to the panel; the panel may close
      // and the worker may suspend before the immediate dispatch starts.
      await chrome.alarms.create(NEXT_ALARM + tabId, { when: Date.now() + MIN_DELAY_MS });
      const running = (data.queue || []).find(item => item.status === 'running');
      if (running) await chrome.alarms.create(RESPONSE_ALARM + tabId, { when: Date.now() + RESPONSE_TIMEOUT_MS });
      await syncKeepAlive?.();
      return publish();
    });
    void processNext().catch(reportError);
    return state;
  }

  async function pause() {
    return serial(async () => {
      // Keep the in-flight item: its acknowledgement/completion may still arrive.
      await chrome.alarms.clear(NEXT_ALARM + tabId);
      await store.set({ status: 'PAUSED', nextPromptTime: null });
      const { queue = [] } = await store.get(['queue']);
      if (!queue.some(item => item.status === 'running')) await releaseTab();
      await syncKeepAlive?.();
      return publish();
    });
  }

  async function stop() {
    return serial(async () => {
      const { queue = [] } = await store.get(['queue']);
      await clearAlarms();
      await tellPage({ action: 'CANCEL_PROMPT' });
      await releaseTab();
      for (const item of queue.filter(entry => entry.status === 'running')) {
        await addHistory(item, 'failed', 'Stopped during dispatch. Review the chat before requeuing.');
      }
      await store.set({
        queue: queue.map(item => item.status === 'running' ? { ...item, status: 'failed', error: 'Stopped after dispatch; review before retrying.' } : item),
        status: 'IDLE', nextPromptTime: null, isNetworkStreaming: false, lastError: ''
      });
      requests.clear();
      await syncKeepAlive?.();
      return publish();
    });
  }

  async function processNext() {
    if (dispatching || disposed) return;
    dispatching = true;
    try {
      const dispatch = await serial(async () => {
        const data = await store.get(['queue', 'status', 'settings', 'requiresConversationConfirmation', 'nextPromptTime']);
        if (data.status !== 'RUNNING' || data.requiresConversationConfirmation) return;
        const queue = data.queue || [];
        if (queue.some(item => item.status === 'running')) return;
        if (data.nextPromptTime > Date.now()) {
          await ensureAlarm(NEXT_ALARM + tabId, data.nextPromptTime);
          return;
        }
        const index = queue.findIndex(item => (item.status || 'pending') === 'pending');
        if (index < 0) { await finishOrSchedule({}, data.settings); return; }
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab || !isSupportedTab(tab)) { await pauseForNavigation(); return; }
        if (!await checkConversation(tab.url)) return;
        if (tab.frozen) {
          const error = 'Chrome froze this chat tab. Open it once, then resume the queue.';
          await store.set({ status: 'PAUSED', nextPromptTime: null, lastError: error });
          await clearAlarms();
          await releaseTab();
          await publish();
          if (data.settings?.showNotification) notify(error);
          await syncKeepAlive?.();
          return;
        }
        if (tab.discarded) {
          await chrome.tabs.reload(tabId);
          await schedule(queue[index], data.settings);
          return;
        }
        await protectTab();
        const baseline = await snapshot(queue[index]).catch(() => null);
        if (!baseline || baseline.blocked || baseline.hasDraft) {
          const error = baseline?.blocked || (baseline?.hasDraft
            ? 'There is an unsent draft in this chat. Save or send it, then resume the queue.'
            : 'Cannot inspect this chat tab. Open it, refresh the page, then resume.');
          await store.set({ status: 'PAUSED', nextPromptTime: null, lastError: error });
          await clearAlarms();
          await releaseTab();
          await publish();
          emit({ type: 'QUEUE_ERROR', message: error });
          if (data.settings?.showNotification) notify(error);
          await syncKeepAlive?.();
          return;
        }
        if (!baseline.ready) {
          const waitingSince = queue[index].waitingSince || Date.now();
          if (Date.now() - waitingSince > 120_000) {
            delete queue[index].waitingSince;
            const error = 'The chat input is not ready. Open the tab, finish signing in, then resume.';
            await store.set({ queue, status: 'PAUSED', nextPromptTime: null, lastError: error });
            await clearAlarms();
            await releaseTab();
            await publish();
            if (data.settings?.showNotification) notify(error);
            await syncKeepAlive?.();
          } else {
            queue[index] = { ...queue[index], waitingSince };
            await store.set({ queue });
            await schedule(queue[index], data.settings);
          }
          return;
        }
        if (baseline?.busy) { await schedule(queue[index], data.settings); return; }
        const item = {
          ...queue[index], status: 'running', runningAt: Date.now(), dispatchId: crypto.randomUUID(),
          waitResponse: !!data.settings?.waitResponse, baseline,
          submissionConfirmed: false, progress: null, waitingSince: undefined
        };
        queue[index] = item;
        await store.set({ queue, nextPromptTime: null, isNetworkStreaming: false });
        requests.clear();
        // Arm before injection: an early completion must be able to clear it.
        await chrome.alarms.create(RESPONSE_ALARM + tabId, { when: Date.now() + RESPONSE_TIMEOUT_MS });
        await publish();
        emit({ type: 'PROMPT_FIRED', index, prompt: item.text });
        return { item, settings: data.settings || {}, url: tab.url };
      });
      if (!dispatch) return;
      const { item, settings, url } = dispatch;
      let deliveryStarted = false;
      try {
        await ensureContentScript();
        const stillActive = await serial(async () => {
          const { status, queue = [] } = await store.get(['status', 'queue']);
          const current = queue.find(entry => entry.status === 'running' && entry.dispatchId === item.dispatchId);
          if (!current) return false;
          if (status === 'PAUSED') {
            current.status = 'pending';
            delete current.dispatchId;
            await store.set({ queue });
            await chrome.alarms.clear(RESPONSE_ALARM + tabId);
            await releaseTab();
            await syncKeepAlive?.();
            await publish();
          }
          return status === 'RUNNING';
        });
        if (!stillActive) return;
        deliveryStarted = true;
        const result = await sendWithTimeout({
          action: 'SEND_PROMPT_PAYLOAD', promptId: item.id, dispatchId: item.dispatchId,
          expiresAt: Date.now() + 14_000,
          expectedConversation: conversationIdentity(url), text: item.text,
          waitResponse: !!settings.waitResponse, imageMode: !!item.imageMode, autoScroll: settings.autoScroll !== false
        });
        if (!result?.success) {
          const error = new Error(result?.error || 'Prompt submission was not confirmed.');
          error.safeToRetry = result?.submitted === false;
          throw error;
        }
      } catch (error) {
        await fail(item.id, item.dispatchId, error.message, { safeToRetry: !deliveryStarted || error.safeToRetry });
        return;
      }
      // A storage failure after confirmed delivery must leave the dispatch
      // recoverable. It is not a submission failure and must never cause a resend.
      await serial(async () => {
        const { queue = [] } = await store.get(['queue']);
        const current = queue.find(entry => entry.status === 'running' && entry.dispatchId === item.dispatchId);
        if (current) { current.submissionConfirmed = true; await store.set({ queue }); }
      });
      if (!settings.waitResponse) await complete(item.id, item.dispatchId);
    } finally {
      dispatching = false;
      // A user may stop/restart while the old page message is still settling.
      // Ensure that request cannot strand the newly started queue.
      await serial(async () => {
        const data = await store.get(['status', 'queue', 'nextPromptTime', 'settings']);
        if (data.status === 'RUNNING' && data.nextPromptTime == null &&
            !(data.queue || []).some(item => item.status === 'running')) {
          await finishOrSchedule({}, data.settings);
        }
      });
    }
  }

  async function sendWithTimeout(payload) {
    let timer;
    try {
      return await Promise.race([
        chrome.tabs.sendMessage(tabId, payload),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Submission timed out; review the chat before retrying.')), 15_000); })
      ]);
    } finally { clearTimeout(timer); }
  }

  async function complete(promptId, dispatchId, { verified = false } = {}) {
    return serial(async () => {
      const data = await store.get(['queue', 'history', 'status', 'settings']);
      if (!['RUNNING', 'PAUSED'].includes(data.status)) return;
      const queue = data.queue || [];
      const index = queue.findIndex(item => item.status === 'running' && item.id === promptId && item.dispatchId === dispatchId);
      if (index < 0) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || !await checkConversation(tab.url)) return;
      if (queue[index].waitResponse && !verified) {
        const page = await snapshot(queue[index]).catch(() => null);
        if (!page || page.busy || page.blocked || !page.ready || !hasNewResponse(queue[index], page) ||
            conversationIdentity(page.url) !== conversationIdentity(tab.url)) return;
      }
      const item = { ...queue[index], status: 'sent', error: '', runningAt: undefined };
      queue[index] = item;
      const pending = queue.some(entry => (entry.status || 'pending') === 'pending');
      // Commit the receipt, history and gap together. A rejected write leaves
      // the running item available for recovery, and a worker restart sees the gap.
      await store.set({
        queue,
        history: [historyEntry(item, 'sent'), ...(data.history || [])].slice(0, 1000),
        nextPromptTime: data.status === 'RUNNING' && pending ? Date.now() + delayFor(item, data.settings) : null
      });
      await chrome.alarms.clear(RESPONSE_ALARM + tabId);
      await finishOrSchedule(item, data.settings);
      if (data.status === 'PAUSED') await releaseTab();
      await syncKeepAlive?.();
      return publish();
    });
  }

  async function fail(promptId, dispatchId, error, { safeToRetry = false } = {}) {
    return serial(async () => {
      const { queue = [], status, settings } = await store.get(['queue', 'status', 'settings']);
      const index = queue.findIndex(item => item.status === 'running' && item.id === promptId && item.dispatchId === dispatchId);
      if (index < 0) return;
      await clearAlarms();
      if (safeToRetry && status === 'RUNNING' && settings?.retryFailed && (queue[index].retryCount || 0) < 1) {
        queue[index] = { ...queue[index], status: 'pending', retryCount: (queue[index].retryCount || 0) + 1, error };
        await store.set({ queue, lastError: `Retrying an unsent prompt: ${error}` });
        await schedule(queue[index], settings);
        return publish();
      }
      const item = { ...queue[index], status: 'failed', error };
      queue[index] = item;
      await store.set({ queue, status: 'PAUSED', nextPromptTime: null, lastError: error });
      await addHistory(item, 'failed', error);
      await releaseTab();
      await publish();
      emit({ type: 'QUEUE_ERROR', message: error });
      if (settings?.showNotification) notify(error);
      await syncKeepAlive?.();
    });
  }

  async function onAlarm(name) {
    if (name === NEXT_ALARM + tabId) return processNext();
    if (name === RESPONSE_ALARM + tabId) {
      // Inspect first: a backgrounded page may have finished without its
      // throttled interval ever sending the completion message.
      return watchdog();
    }
  }

  async function checkRevisions(expected = {}) {
    const fields = ['queueRevision', 'historyRevision'].filter(key => key in expected);
    if (!fields.length) return;
    const revisions = await store.get(fields);
    if (fields.some(key => (revisions[key] ?? null) !== expected[key])) {
      throw new Error('This tab’s data changed. Review the updated list and try again.');
    }
  }

  async function setData(values, expected) {
    return serial(async () => {
      await checkRevisions(expected);
      const allowed = ['queue', 'history', 'settings', 'useDefaultTimer'];
      if (Object.keys(values).some(key => !allowed.includes(key))) throw new Error('Invalid queue update.');
      if ('queue' in values) {
        const { status, queue = [] } = await store.get(['status', 'queue']);
        if (status === 'RUNNING') throw new Error('Pause this tab’s queue before editing it.');
        if (!Array.isArray(values.queue)) throw new Error('Invalid queue.');
        if (values.queue.some(item => !item || typeof item.text !== 'string' || !item.text.trim())) {
          throw new Error('Every queued prompt needs text.');
        }
        // A paused in-flight response remains tracked, even if the UI edits other items.
        const running = queue.find(item => item.status === 'running');
        if (running && !values.queue.some(item => item.id === running.id && item.dispatchId === running.dispatchId && item.status === 'running')) {
          throw new Error('Wait for the current response to finish, or stop the queue before removing it.');
        }
      }
      await store.set(values);
      return publish();
    });
  }

  function restoreBackup(backup, expected) {
    return serial(async () => {
      await checkRevisions(expected);
      const { queue = [], status } = await store.get(['queue', 'status']);
      if (status === 'RUNNING' || queue.some(item => item.status === 'running')) {
        throw new Error('Stop this tab’s queue before restoring a backup.');
      }
      const values = readBackup(backup);
      await serializeSharedWrite(async () => {
        if (values.templateLibrary) {
          const { templateLibrary } = await store.get(['templateLibrary']);
          values.templateLibrary = mergeTemplateLibraries(templateLibrary, values.templateLibrary);
        }
        if (values.settings) {
          const { settings } = await store.get(['settings']);
          if (!('useDefaultTimer' in values) && 'useDefaultTimer' in values.settings) values.useDefaultTimer = values.settings.useDefaultTimer;
          values.settings = { ...settings, ...values.settings };
        }
        if (values.savedTabQueues) {
          const { savedTabQueues = [] } = await store.get(['savedTabQueues']);
          values.savedTabQueues = mergeArchives(savedTabQueues, values.savedTabQueues);
        }
        if (values.queue) Object.assign(values, { status: 'IDLE', lastError: '', conversationUrl: null,
          requiresConversationConfirmation: false, nextPromptTime: null, isNetworkStreaming: false });
        await store.set(values);
      });
      return publish();
    });
  }

  async function onNavigation(url) { return serial(() => checkConversation(url)); }

  function refreshProtection() {
    return serial(async () => {
      const { status, settings, queue = [] } = await store.get(['status', 'settings', 'queue']);
      const active = status === 'RUNNING' || (status === 'PAUSED' && queue.some(item => item.status === 'running'));
      if (active && settings?.enableBackgroundMode !== false) await protectTab();
      else await releaseTab();
    });
  }

  async function recover() {
    return serial(async () => {
      const data = await store.get(['queue', 'status', 'nextPromptTime']);
      if (data.status !== 'RUNNING') return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || !await checkConversation(tab.url)) return;
      await protectTab();
      const running = (data.queue || []).find(item => item.status === 'running');
      if (running) {
        await ensureAlarm(RESPONSE_ALARM + tabId, (running.runningAt || Date.now()) + RESPONSE_TIMEOUT_MS);
      } else {
        await ensureAlarm(NEXT_ALARM + tabId, data.nextPromptTime || Date.now() + MIN_DELAY_MS);
      }
      await publish();
    });
  }

  async function watchdog() {
    if (checkingProgress || disposed) return;
    checkingProgress = true;
    let decision;
    try {
      decision = await serial(async () => {
        const data = await store.get(['queue', 'status', 'nextPromptTime']);
        if (!['RUNNING', 'PAUSED'].includes(data.status)) return;
        const item = (data.queue || []).find(entry => entry.status === 'running');
        if (data.status === 'PAUSED' && !item) return;
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab || !await checkConversation(tab.url)) return;
        await store.set({ backgroundCheckedAt: Date.now() });
        if (!item) {
          if (data.nextPromptTime == null || data.nextPromptTime <= Date.now()) return { type: 'dispatch' };
          await ensureAlarm(NEXT_ALARM + tabId, data.nextPromptTime);
          return;
        }
        const page = !tab.frozen && !tab.discarded ? await snapshot(item).catch(() => null) : null;
        if (page?.url && conversationIdentity(page.url) !== conversationIdentity(tab.url)) return;
        if (page?.blocked) return { type: 'fail', item, error: page.blocked };
        if (!item.waitResponse && (item.submissionConfirmed || page?.submitted || hasNewResponse(item, page))) {
          return { type: 'complete', item };
        }
        if (page && hasNewResponse(item, page) && !page.busy && page.ready) {
          const previous = item.progress;
          if (previous?.fingerprint === page.fingerprint && Date.now() - previous.observedAt >= 2000) {
            return { type: 'complete', item };
          }
          item.progress = { fingerprint: page.fingerprint, observedAt: Date.now() };
          await store.set({ queue: data.queue });
        } else if (item.progress) {
          item.progress = null;
          await store.set({ queue: data.queue });
        }
        if (Date.now() - item.runningAt >= RESPONSE_TIMEOUT_MS) {
          return { type: 'fail', item, error: tab.frozen
            ? 'Chrome froze the chat tab. Open it and review the response before resuming.'
            : 'Response timed out. Review the chat before retrying.' };
        }
        await ensureAlarm(RESPONSE_ALARM + tabId, item.runningAt + RESPONSE_TIMEOUT_MS);
      });
      // Completion/failure/dispatch use the same mutation chain; call them
      // after releasing it rather than nesting and deadlocking that chain.
      if (decision?.type === 'dispatch') await processNext();
      if (decision?.type === 'complete') await complete(decision.item.id, decision.item.dispatchId, { verified: true });
      if (decision?.type === 'fail') await fail(decision.item.id, decision.item.dispatchId, decision.error);
    } finally { checkingProgress = false; }
  }

  async function network(details, active) {
    return serial(async () => {
      const { status } = await store.get(['status']);
      if (status !== 'RUNNING') return;
      if (active) requests.add(details.requestId); else requests.delete(details.requestId);
      const streaming = requests.size > 0;
      await store.set({ isNetworkStreaming: streaming });
      await tellPage({ action: 'UPDATE_NETWORK_STREAM_STATUS', isNetworkStreaming: streaming });
    });
  }

  async function dispose() {
    await serial(async () => {
      const data = await store.get(['queue', 'history']);
      await clearAlarms();
      // Retain closed-tab work for recovery without attaching it to a reused ID.
      await archiveTabQueue(tabId, data);
      await releaseTab();
      disposed = true;
    });
  }

  function reportError(error) { emit({ type: 'QUEUE_ERROR', message: error.message }); }
  return { initialize, start, pause, stop, complete, fail, processNext, onAlarm, setData, restoreBackup, refreshProtection, onNavigation, recover, watchdog, network, dispose, state: () => serial(readState) };
}
