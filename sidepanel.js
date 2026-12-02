import { createTabStore, conversationIdentity } from './tab-state.js';
import { readBackup, archiveKey, mergeArchives } from './backup.js';
import { TEMPLATE_CATEGORIES, templateVariables, fillTemplate, libraryCatalog, findTemplates, readTemplateLibrary, changeTemplateLibrary, mergeTemplateLibraries } from './template-library.js';

/**
 * Qprompter popup UI.
 * Keeps storage/message contracts compatible with the existing service worker.
 */

const DEFAULT_SETTINGS = {
  defaultDelay: 30,
  defaultDelayUnit: 'seconds',
  useDefaultTimer: false,
  customTimerConfigured: false,
  waitResponse: false,
  enableBackgroundMode: true,
  showNotification: true,
  autoScroll: true,
  retryFailed: false,
  pauseNoTab: true,
  clearOnComplete: false,
  lightTheme: false
};

const BUILT_IN_QUEUE_TIMER = {
  delay: 30,
  delayUnit: 'seconds'
};

const canUseChrome = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
const memoryStore = {
  queue: [],
  history: [],
  library: [],
  settings: { ...DEFAULT_SETTINGS },
  useDefaultTimer: false,
  status: 'IDLE',
  nextPromptTime: null,
  templateLibrary: { customTemplates: [], favoriteIds: [] },
  marketplaceUiState: { query: '', category: 'all', scope: 'all' }
};

let ownerTabId = null;
let tabStore = null;
let requiresConversationConfirmation = false;
let activeLastError = '';
let activeQueue = [];
let activeLibrary = [];
let activeHistory = [];
let activeSettings = { ...DEFAULT_SETTINGS };
let activeStatus = 'IDLE';
let activeTab = 'queue';
let activeTargetTabId = null;
let activeTargetTabTitle = '';
let syncDebounce = null;
let timerHandle = null;
let toastHandle = null;
let dragSourceId = null;
let editingQueueId = null;
let editingQueueDraft = '';
let editingQueueOriginal = '';
let editingQueueError = '';
let lastQueueRender = [];
let queueRevision = null;
let historyRevision = null;
const LIST_PAGE_SIZE = 50;
let queueLimit = LIST_PAGE_SIZE;
let historyLimit = LIST_PAGE_SIZE;
let queueEditNotice = null;
let queueEditNoticeHandle = null;
let queueSaveFlashId = null;
let queueSaveFlashHandle = null;
let marketplaceSearchDebounceTimer = null;
let clearConfirmTimeout = null;
let marketplaceObserver = null;
let marketplaceRenderedCount = 0;
let marketplaceLoading = false;
let marketplaceCurrentCategory = 'all';
let marketplaceLastQuery = '';
let libraryScope = 'all';
let templateEditorId = null;
let templateEditorRevision = null;
let marketplaceRequestSeq = 0;
let marketplacePreviewId = null;
const MARKETPLACE_BATCH_SIZE = 20;

document.addEventListener('DOMContentLoaded', async () => {
  if (canUseChrome) {
    const rawTabId = new URL(location.href).searchParams.get('tabId');
    if (rawTabId !== null) ownerTabId = Number(rawTabId);
    else if (location.pathname.endsWith('/popup.html')) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      ownerTabId = tab?.id;
    }
    if (!Number.isInteger(ownerTabId) || ownerTabId < 0) {
      document.body.textContent = 'Reopen Qprompter using its icon in the AI chat tab.';
      return;
    }
    tabStore = createTabStore(ownerTabId);
    const response = await sendRuntimeMessage({ type: 'TAB_INITIALIZE' });
    if (response?.error) {
      document.body.textContent = response.error;
      return;
    }
  }
  if (!canUseChrome) {
    document.querySelector('.workspace-badge').textContent = 'Preview';
    document.querySelector('.execution-note .note-desc').textContent = 'Load QPrompter in Chrome Extensions to run a queue.';
  }
  initializeTabs();
  registerStaticListeners();
  registerBackgroundMessageListener();
  await syncFullUI();
  await requestBackgroundState();
  timerHandle = window.setInterval(syncTimerUI, 1_000);
});

window.addEventListener('unload', () => {
  if (timerHandle) window.clearInterval(timerHandle);
  if (syncDebounce) window.clearTimeout(syncDebounce);
  if (toastHandle) window.clearTimeout(toastHandle);
  if (queueEditNoticeHandle) window.clearTimeout(queueEditNoticeHandle);
  if (queueSaveFlashHandle) window.clearTimeout(queueSaveFlashHandle);
  cleanupMarketplace();
});

function $(id) {
  return document.getElementById(id);
}

async function storageGet(keys) {
  if (!canUseChrome) return Object.fromEntries(keys.map(key => [key, memoryStore[key]]));
  return tabStore.get(keys);
}

async function storageSet(values) {
  const expected = {};
  if ('queue' in values) expected.queueRevision = queueRevision;
  if ('history' in values) expected.historyRevision = historyRevision;
  if (canUseChrome) {
    const response = await sendRuntimeMessage({ type: 'TAB_DATA_SET', values, expected });
    if (response?.error) {
      await syncFullUI();
      throw new Error(response.error);
    }
    if (response.state) {
      queueRevision = response.state.queueRevision ?? null;
      activeQueue = response.state.prompts;
      if ('history' in values) historyRevision = response.state.historyRevision ?? null;
    }
  } else Object.assign(memoryStore, values);
  if ('queue' in values && !canUseChrome) activeQueue = values.queue;
  if ('history' in values) activeHistory = values.history;
}

function reportUiError(error) {
  showToast(error.message || 'The change could not be saved.', 'error');
}

function sendRuntimeMessage(message) {
  return new Promise(resolve => {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
      try {
        const library = readTemplateLibrary(memoryStore.templateLibrary);
        const catalog = libraryCatalog(library);
        if (message.type === 'MARKETPLACE_CHANGE') {
          const next = changeTemplateLibrary(library, message.change);
          memoryStore.templateLibrary = next;
          resolve({ status: 'updated', id: message.change.id || next.customTemplates[0]?.id });
          return;
        }
        if (message.type === 'MARKETPLACE_STATUS') {
          resolve({ type: 'MARKETPLACE_STATUS_RESPONSE', ready: true, categoryCounts: libraryCategoryCounts(catalog) });
          return;
        }
        if (message.type === 'MARKETPLACE_GET' || message.type === 'MARKETPLACE_SEARCH') {
          const prompts = findTemplates(catalog, message).map(item => ({ ...item, variables: templateVariables(item.prompt) }));
          resolve({ type: 'MARKETPLACE_RESULTS', prompts, total: catalog.length, categoryCounts: libraryCategoryCounts(catalog) });
          return;
        }
        if (message.type === 'MARKETPLACE_GET_ONE') {
          resolve({ type: 'MARKETPLACE_DETAIL', prompt: catalog.find(item => item.id === message.id) || null });
          return;
        }
      } catch (error) { resolve({ error: error.message }); return; }
      resolve({ status: 'dev-mode' });
      return;
    }
    chrome.runtime.sendMessage({ ...message, tabId: ownerTabId }, response => {
      if (chrome.runtime.lastError) {
        resolve({ status: 'error', error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { status: 'ok' });
    });
  });
}

function initializeTabs() {
  const nav = document.querySelector('.tab-scroller');
  nav?.addEventListener('click', event => {
    const trigger = event.target.closest('[role="tab"]');
    if (trigger) switchTab(trigger.dataset.tab).catch(reportUiError);
  });
  nav?.addEventListener('keydown', event => {
    const tabs = [...nav.querySelectorAll('[role="tab"]')];
    const index = tabs.indexOf(event.target);
    if (index < 0) return;
    const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  });
}

async function switchTab(tabName) {
  if (!tabName || tabName === activeTab) {
    resetPaneScroll(tabName || activeTab);
    return;
  }

  const previousTab = activeTab;
  if (previousTab === 'library' && tabName !== 'library') {
    if (!closeTemplateEditor(true)) return;
    cleanupMarketplace();
  }
  activeTab = tabName;
  document.querySelectorAll('.tab-scroller [role="tab"]').forEach(trigger => {
    const isActive = trigger.dataset.tab === tabName;
    trigger.classList.toggle('active', isActive);
    trigger.setAttribute('aria-selected', String(isActive));
    trigger.tabIndex = isActive ? 0 : -1;
  });

  const settingsBtn = $('settings-toggle-btn');
  if (settingsBtn) {
    settingsBtn.classList.toggle('active', tabName === 'settings');
    settingsBtn.setAttribute('aria-selected', String(tabName === 'settings'));
  }

  document.querySelectorAll('.tab-pane').forEach(pane => {
    pane.classList.toggle('active', pane.id === `pane-${tabName}`);
  });

  resetPaneScroll(tabName);
  if (tabName === 'library') await initializeMarketplace();
}

function resetPaneScroll(tabName) {
  const pane = $(`pane-${tabName}`);
  if (!pane) return;
  pane.querySelectorAll('.scrollbox-list').forEach(list => { list.scrollTop = 0; });
}

function registerBackgroundMessageListener() {
  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) return;
  chrome.runtime.onMessage.addListener(message => {
    if (!message || !message.type) return;
    if (message.tabId != null && message.tabId !== ownerTabId) return;
    if (message.type === 'STATE_UPDATE') applyRunnerState(message.state);
    if (message.type === 'PROMPT_FIRED') showToast('Prompt dispatched in background.', 'success');
    if (message.type === 'QUEUE_COMPLETE') {
      activeStatus = 'COMPLETE';
      updateStatusDisplay();
      updateRunnerIndicator();
      showToast('Queue complete.', 'success');
    }
    if (message.type === 'QUEUE_ERROR') {
      showToast(message.message || 'Queue background error.', 'error');
      requestBackgroundState();
    }
    if (message.type === 'MARKETPLACE_STATUS_RESPONSE') {
      marketplaceLoading = !message.ready;
      populateMarketplaceCategories(message.categoryCounts || {});
      if (activeTab === 'library' && message.ready && !activeLibrary.length) {
        requestMarketplaceResults();
      }
    }

  });
}

async function requestBackgroundState() {
  const response = await sendRuntimeMessage({ type: 'GET_STATE' });
  if (response && response.state) applyRunnerState(response.state);
}

async function applyRunnerState(state) {
  if (!state) return;
  requiresConversationConfirmation = !!state.requiresConversationConfirmation;
  activeLastError = state.lastError || '';
  if (state.status) activeStatus = state.status;
  if (Array.isArray(state.prompts)) {
    activeQueue = state.prompts;
    queueRevision = state.queueRevision ?? null;
  }
  if (state.isRunning) activeStatus = 'RUNNING';
  else if (state.isPaused) activeStatus = 'PAUSED';
  else if (activeStatus === 'RUNNING' || activeStatus === 'PAUSED') activeStatus = 'IDLE';
  
  activeTargetTabId = state.targetTabId ?? null;
  if (activeTargetTabId) {
    try {
      const tab = await chrome.tabs.get(activeTargetTabId);
      activeTargetTabTitle = tab ? (tab.title || 'AI Chat') : '';
    } catch (_) {
      activeTargetTabTitle = 'Bound Tab';
    }
  } else {
    activeTargetTabTitle = '';
  }

  renderQueueList();
  updateStatusDisplay();
  updateFooterStats();
  updateRunnerIndicator();
}

function updateRunnerIndicator() {
  const indicator = $('background-runner-indicator');
  const text = $('background-runner-text');
  if (!indicator || !text) return;
  const normalized = String(activeStatus || 'IDLE').toUpperCase();
  if (normalized === 'RUNNING') {
    indicator.hidden = false;
    indicator.className = 'background-runner-indicator running';
    text.textContent = activeTargetTabTitle
      ? `Queue running on: ${activeTargetTabTitle}`
      : 'Queue running in background';
    return;
  }
  if (normalized === 'PAUSED') {
    indicator.hidden = false;
    indicator.className = 'background-runner-indicator paused';
    text.textContent = activeLastError || (activeTargetTabTitle
      ? `Queue paused on: ${activeTargetTabTitle}`
      : 'Queue paused');
    return;
  }
  indicator.hidden = true;
  indicator.className = 'background-runner-indicator idle';
  text.textContent = 'Idle';
}

function registerStaticListeners() {
  $('btn-append-queue')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Adding', appendNewPrompt, 'Prompt added to queue.');
  });

  $('btn-add-img-queue')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Queuing', appendImagePrompt, 'Image prompt queued.');
  });

  $('btn-clear')?.addEventListener('click', event => {
    const button = event.currentTarget;
    const label = button.querySelector('.btn-label') || button;
    if (button.classList.contains('confirm-pending')) {
      label.textContent = 'Clear';
      button.classList.remove('confirm-pending');
      if (clearConfirmTimeout) {
        clearTimeout(clearConfirmTimeout);
        clearConfirmTimeout = null;
      }
      runButtonAction(button, 'Clearing', clearQueue, 'Queue cleared.');
    } else {
      button.classList.add('confirm-pending');
      const originalText = label.textContent;
      label.textContent = 'Confirm?';
      clearConfirmTimeout = setTimeout(() => {
        button.classList.remove('confirm-pending');
        label.textContent = originalText;
      }, 3000);
    }
  });

  $('btn-start')?.addEventListener('click', event => {
    const action = activeStatus === 'PAUSED' ? 'QUEUE_RESUME' : 'QUEUE_START';
    const loading = activeStatus === 'PAUSED' ? 'Resuming' : 'Starting';
    const runTask = async () => {
      let confirmedConversation;
      if (requiresConversationConfirmation) {
        const tab = await chrome.tabs.get(ownerTabId);
        if (!window.confirm(`Send the remaining prompts into this conversation?\n\n${tab.title || 'AI chat'}\n${tab.url}`)) return { cancelled: true };
        confirmedConversation = conversationIdentity(tab.url);
      }
      return triggerBackground(action, { confirmConversationChange: requiresConversationConfirmation, confirmedConversation });
    };
    runButtonAction(event.currentTarget, loading, runTask, action === 'QUEUE_RESUME' ? 'Queue resumed.' : 'Queue started.');
  });

  $('btn-pause')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Pausing', () => triggerBackground('QUEUE_PAUSE'), 'Queue paused.');
  });

  $('btn-stop')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Stopping', () => triggerBackground('QUEUE_STOP'), 'Queue stopped.');
  });

  $('btn-import-txt')?.addEventListener('click', () => $('inp-file-import')?.click());
  $('inp-file-import')?.addEventListener('change', event => importPromptFile(event, false).catch(reportUiError));
  $('inp-img-file-import')?.addEventListener('change', event => importPromptFile(event, true).catch(reportUiError));

  $('inp-search-lib')?.addEventListener('input', handleMarketplaceSearchInput);
  $('marketplace-category-filter')?.addEventListener('change', handleMarketplaceCategoryChange);
  $('pane-library')?.addEventListener('click', event => {
    const scope = event.target.closest('[data-library-scope]');
    if (!scope) return;
    libraryScope = scope.dataset.libraryScope;
    refreshLibraryControls();
    requestMarketplaceResults().catch(reportUiError);
  });
  $('btn-reset-library')?.addEventListener('click', () => {
    marketplaceLastQuery = '';
    marketplaceCurrentCategory = 'all';
    $('inp-search-lib').value = '';
    $('marketplace-category-filter').value = 'all';
    requestMarketplaceResults().catch(reportUiError);
  });
  $('btn-new-template')?.addEventListener('click', () => openTemplateEditor());
  $('btn-cancel-template')?.addEventListener('click', () => closeTemplateEditor(true));
  $('template-editor-form')?.addEventListener('submit', event => savePersonalTemplate(event).catch(reportUiError));
  $('template-editor-form')?.addEventListener('input', () => { $('template-editor-error').textContent = ''; });
  $('template-editor-form')?.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closeTemplateEditor(true); }
  });
  $('inp-search-history')?.addEventListener('input', debounce(() => { historyLimit = LIST_PAGE_SIZE; renderHistoryList(); }, 120));

  $('btn-purge-history')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Removing', clearHistoryLogs, 'History cleared.');
  });

  $('btn-export-backup')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Exporting', exportBackup, 'Backup file downloaded.');
  });
  $('inp-import-backup')?.addEventListener('change', importBackup);
  $('btn-restore-saved-queue')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Restoring', restoreSavedQueue, 'Saved queue restored into this tab.');
  });
  $('btn-delete-saved-queue')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Deleting', deleteSavedQueue, 'Saved queue deleted.');
  });

  $('theme-toggle-btn')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Saving', toggleTheme, activeSettings.lightTheme ? 'Dark mode enabled.' : 'Light mode enabled.');
  });

  $('saved-queue-select')?.addEventListener('change', updateStatusDisplay);
  $('inp-delay-unit')?.addEventListener('change', renderQueueTimerControls);

  $('inp-img-waiter')?.addEventListener('change', event => {
    updateSettingField('waitResponse', event.target.checked, 'Smart Response Waiter saved.');
  });

  $('inp-use-default-timer')?.addEventListener('change', event => {
    updateSettingField('useDefaultTimer', event.target.checked, 'Queue timer preference saved.');
  });

  $('set-default-delay')?.addEventListener('change', event => {
    const value = parseInt(event.target.value, 10);
    if (Number.isSafeInteger(Number(event.target.value)) && value >= 30) {
      updateSettingField('defaultDelay', Math.max(30, value), 'Default gap saved.');
    } else {
      event.target.value = settingsTimerDelayMs() / 1000;
      showToast('Default gap must be at least 30 seconds.', 'error');
    }
  });

  [
    ['set-wait-response', 'waitResponse'],
    ['set-background', 'enableBackgroundMode'],
    ['set-notifications', 'showNotification'],
    ['set-scroll', 'autoScroll'],
    ['set-retry', 'retryFailed'],
    ['set-clear-complete', 'clearOnComplete'],
    ['set-light-theme', 'lightTheme']
  ].forEach(([id, key]) => {
    $(id)?.addEventListener('change', event => updateSettingField(key, event.target.checked, 'Setting saved.'));
  });

  $('insp-chips')?.addEventListener('click', event => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    $('inp-img-text').value = chip.dataset.text || '';
    $('inp-img-text').focus();
  });

  const queueList = $('queue-scrollbox');
  queueList?.addEventListener('click', event => handleQueueClick(event).catch(reportUiError));
  queueList?.addEventListener('input', handleQueueEditInput);
  queueList?.addEventListener('keydown', handleQueueTextKeydown);
  queueList?.addEventListener('dragstart', handleDragStart);
  queueList?.addEventListener('dragover', handleDragOver);
  queueList?.addEventListener('dragleave', handleDragLeave);
  queueList?.addEventListener('drop', event => handleDrop(event).catch(reportUiError));
  queueList?.addEventListener('dragend', handleDragEnd);

  $('library-scrollbox')?.addEventListener('click', event => handleLibraryClick(event).catch(reportUiError));
  $('library-scrollbox')?.addEventListener('keydown', handleLibraryKeydown);
  $('history-scrollbox')?.addEventListener('click', event => handleHistoryClick(event).catch(reportUiError));

  if (canUseChrome && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.templateLibrary && activeTab === 'library') {
        requestMarketplaceResults({ preservePreview: true }).catch(reportUiError);
      }
      const prefix = `qprompter:tab:${ownerTabId}:`;
      const keys = Object.keys(changes).filter(key => ['queue', 'history', 'status', 'lastError', 'requiresConversationConfirmation'].some(field => key === prefix + field) ||
        ['settings', 'useDefaultTimer', 'library', 'savedTabQueues', 'marketplaceReady', 'marketplaceVersion'].includes(key));
      if (!keys.length) return;
      window.clearTimeout(syncDebounce);
      syncDebounce = window.setTimeout(syncFullUI, 120);
    });
  }
}

async function syncFullUI() {
  const data = await storageGet(['queue', 'queueRevision', 'history', 'historyRevision', 'settings', 'useDefaultTimer', 'status', 'requiresConversationConfirmation', 'lastError']);
  activeQueue = Array.isArray(data.queue) ? data.queue : [];
  activeHistory = Array.isArray(data.history) ? data.history : [];
  queueRevision = data.queueRevision ?? null;
  historyRevision = data.historyRevision ?? null;
  activeSettings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
  if (typeof data.useDefaultTimer === 'boolean') {
    activeSettings.useDefaultTimer = data.useDefaultTimer;
  }
  activeStatus = data.status || 'IDLE';
  activeTargetTabId = ownerTabId;
  requiresConversationConfirmation = !!data.requiresConversationConfirmation;
  activeLastError = data.lastError || '';

  if (activeTargetTabId) {
    try {
      const tab = await chrome.tabs.get(activeTargetTabId);
      activeTargetTabTitle = tab ? (tab.title || 'AI Chat') : '';
    } catch (_) {
      activeTargetTabTitle = 'Bound Tab';
    }
  } else {
    activeTargetTabTitle = '';
  }

  applyThemeClass(!!activeSettings.lightTheme);
  updateThemeToggleIcon(!!activeSettings.lightTheme);
  renderQueueList();
  renderHistoryList();
  updateStatusDisplay();
  updateFooterStats();
  updateRunnerIndicator();
  loadSettingsInputs();
  await loadSavedQueues();

  const settingsBtn = $('settings-toggle-btn');
  if (settingsBtn) {
    settingsBtn.classList.toggle('active', activeTab === 'settings');
    settingsBtn.setAttribute('aria-selected', String(activeTab === 'settings'));
  }
}

async function runButtonAction(button, loadingText, task, successMessage) {
  if (!button || button.disabled) return;
  const label = button.querySelector('.btn-label');
  const originalText = label ? label.textContent : button.textContent;
  const statusControlled = ['btn-start', 'btn-pause', 'btn-stop'].includes(button.id);

  button.disabled = true;
  button.classList.add('is-loading');
  if (label) label.textContent = loadingText;

  try {
    const result = await task();
    if (result && result.error) throw new Error(result.error);
    if (successMessage && !result?.cancelled) showToast(successMessage, 'success');
  } catch (error) {
    showToast(error.message || 'Action failed.', 'error');
  } finally {
    button.classList.remove('is-loading');
    if (label) label.textContent = originalText;
    if (!statusControlled) button.disabled = false;
    updateStatusDisplay();
  }
}

async function triggerBackground(action, extraPayload = {}) {
  const response = await sendRuntimeMessage({ type: action, ...extraPayload });
  if (response && response.state) applyRunnerState(response.state);
  else await requestBackgroundState();
  if (response && response.status === 'error') throw new Error(response.error || 'Background action failed.');
  return response;
}

async function appendNewPrompt() {
  const textInput = $('inp-new-prompt');
  const queueTimer = resolveQueueTimer();
  const imageMode = !!$('inp-image-mode')?.checked;
  const rawText = textInput.value.trim();
  if (!rawText) throw new Error('Write a prompt before adding it.');

  await storageSet({ queue: [...activeQueue, {
    id: uid(),
    text: imageMode ? adjustTextForImageMode(rawText) : rawText,
    delay: queueTimer.delay,
    delayUnit: queueTimer.delayUnit,
    imageMode,
    status: 'pending'
  }] });
  textInput.value = '';
  $('inp-image-mode').checked = false;
  renderQueueList();
  updateFooterStats();
}

async function appendImagePrompt() {
  const textInput = $('inp-img-text');
  const rawText = textInput.value.trim();
  if (!rawText) throw new Error('Write or choose an image prompt first.');
  const queueTimer = resolveQueueTimer();

  await storageSet({ queue: [...activeQueue, {
    id: uid(),
    text: adjustTextForImageMode(rawText),
    delay: queueTimer.delay,
    delayUnit: queueTimer.delayUnit,
    imageMode: true,
    status: 'pending'
  }] });
  textInput.value = '';
  await switchTab('queue');
  renderQueueList();
  updateFooterStats();
}

async function importPromptFile(event, imageMode) {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const quota = (canUseChrome && chrome.storage.local.QUOTA_BYTES) || 10 * 1024 * 1024;
  if (file.size > quota) throw new Error('This text file exceeds local storage. Split it into smaller files.');
  const text = await file.text();
  const timer = resolveQueueTimer();
  const imported = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const match of text.matchAll(/[^\r\n]+/g)) {
    const line = match[0].trim();
    if (!line) continue;
    const item = { id: uid(), text: imageMode ? adjustTextForImageMode(line) : line, ...timer, imageMode, status: 'pending' };
    bytes += encoder.encode(JSON.stringify(item)).length + 1;
    if (bytes > quota) throw new Error('This queue exceeds local storage. Split the list into smaller files.');
    imported.push(item);
  }
  if (!imported.length) throw new Error('No prompts found in that file.');
  await storageSet({ queue: [...activeQueue, ...imported] });
  if (imageMode) await switchTab('queue');
  renderQueueList();
  updateFooterStats();
  updateStatusDisplay();
  showToast(`${imported.length} prompt${imported.length === 1 ? '' : 's'} imported.`);
}

function parseDelayValue(value, fallback) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function hasCustomTimerSetting() {
  const parsed = parseInt(activeSettings.defaultDelay, 10);
  return Number.isFinite(parsed) && parsed > 0;
}

function resolveQueueTimer(validate = true) {
  if (activeSettings.useDefaultTimer && hasCustomTimerSetting()) {
    const unit = activeSettings.defaultDelayUnit || BUILT_IN_QUEUE_TIMER.delayUnit;
    const delay = parseDelayValue(activeSettings.defaultDelay, BUILT_IN_QUEUE_TIMER.delay);
    return {
      delay: unit === 'minutes' ? delay : Math.max(30, delay),
      delayUnit: unit
    };
  }

  // If not using default timer, read custom settings from the UI composer elements directly
  const delayVal = $('inp-delay-val');
  const delayUnit = $('inp-delay-unit');
  const delay = delayVal ? parseDelayValue(delayVal.value, BUILT_IN_QUEUE_TIMER.delay) : BUILT_IN_QUEUE_TIMER.delay;
  const unit = delayUnit ? delayUnit.value : BUILT_IN_QUEUE_TIMER.delayUnit;
  const minimum = unit === 'minutes' ? 1 : 30;
  if (validate && delayVal && (!Number.isSafeInteger(Number(delayVal.value)) || Number(delayVal.value) < minimum)) {
    throw new Error(`Enter a whole-number gap of at least ${minimum} ${unit} in the Queue tab.`);
  }
  return {
    delay: unit === 'minutes' ? delay : Math.max(30, delay),
    delayUnit: unit
  };
}

function settingsTimerDelayMs() {
  const delay = parseDelayValue(activeSettings.defaultDelay, BUILT_IN_QUEUE_TIMER.delay);
  const unit = activeSettings.defaultDelayUnit || BUILT_IN_QUEUE_TIMER.delayUnit;
  return (unit === 'minutes' ? delay * 60 : Math.max(30, delay)) * 1000;
}

function renderQueueTimerControls() {
  const toggle = $('inp-use-default-timer');
  const wrapper = $('use-default-timer-wrap');
  const hint = $('default-timer-hint');
  const delay = $('inp-delay-val');
  const unit = $('inp-delay-unit');
  const hasCustom = hasCustomTimerSetting();
  const timer = resolveQueueTimer(false);

  if (toggle) { toggle.checked = hasCustom && !!activeSettings.useDefaultTimer; toggle.disabled = !hasCustom; }
  if (hint) hint.hidden = hasCustom;
  if (wrapper) {
    wrapper.classList.toggle('is-muted', !hasCustom);
    wrapper.title = hasCustom ? 'Use the timer saved in Settings.' : 'Set a timer in Settings first.';
    const labelSpan = wrapper.querySelector('span');
    if (labelSpan) {
      if (hasCustom) {
        const defaultVal = activeSettings.defaultDelay || 30;
        const defaultUnit = activeSettings.defaultDelayUnit === 'minutes' ? 'min' : 'sec';
        labelSpan.textContent = `Use Default (${defaultVal} ${defaultUnit})`;
      } else {
        labelSpan.textContent = 'Use saved timer';
      }
    }
  }

  const useDefault = !!activeSettings.useDefaultTimer && hasCustom;
  if (delay) {
    delay.disabled = useDefault;
    if (useDefault) {
      delay.value = timer.delay;
      delay.title = 'Using timer from Settings.';
    } else {
      delay.title = 'Set a custom gap for this prompt.';
    }
  }
  if (delay) delay.min = (useDefault ? timer.delayUnit : unit?.value) === 'minutes' ? '1' : '30';
  if (unit) {
    unit.disabled = useDefault;
    if (useDefault) {
      unit.value = timer.delayUnit;
      unit.title = 'Using timer from Settings.';
    } else {
      unit.title = 'Set a custom gap unit for this prompt.';
    }
  }
}

async function clearQueue() {
  if (isQueueRunning()) throw new Error('Pause or stop the queue before clearing it.');
  await storageSet({ queue: [] });
  queueLimit = LIST_PAGE_SIZE;
  renderQueueList();
  updateFooterStats();
}

async function deleteQueueItem(id) {
  if (isQueueRunning()) {
    showQueueEditNotice(id, 'Pause the queue to remove prompts.');
    return;
  }
  if (editingQueueId === id) {
    editingQueueId = null;
    editingQueueDraft = '';
  }
  await storageSet({ queue: activeQueue.filter(item => item.id !== id) });
  renderQueueList();
  updateFooterStats();
  showToast('Prompt removed.', 'success');
}

async function duplicateQueueItem(id) {
  if (isQueueRunning()) {
    showQueueEditNotice(id, 'Pause the queue to duplicate prompts.');
    return;
  }
  const index = activeQueue.findIndex(item => item.id === id);
  if (index === -1) return;
  const source = activeQueue[index];
  if ((source.status || 'pending') !== 'pending') {
    showQueueEditNotice(id, 'Only remaining prompts can be duplicated.');
    return;
  }
  const copy = {
    id: uid(),
    text: source.text,
    delay: source.delay,
    delayUnit: source.delayUnit,
    imageMode: !!source.imageMode,
    status: 'pending'
  };
  const nextQueue = [...activeQueue];
  nextQueue.splice(index + 1, 0, copy);
  await storageSet({ queue: nextQueue });
  renderQueueList();
  updateFooterStats();
  showToast('Prompt duplicated.', 'success');
}

async function moveQueueItem(id, direction) {
  if (isQueueRunning()) {
    showQueueEditNotice(id, 'Pause the queue to reorder prompts.');
    return;
  }
  const index = activeQueue.findIndex(item => item.id === id);
  if (index === -1) return;
  const target = direction === 'up' ? index - 1 : index + 1;
  if (target < 0 || target >= activeQueue.length) return;
  const nextQueue = [...activeQueue];
  [nextQueue[index], nextQueue[target]] = [nextQueue[target], nextQueue[index]];
  await storageSet({ queue: nextQueue });
  renderQueueList();
  updateFooterStats();
}

async function reorderQueueItem(sourceId, targetId) {
  if (isQueueRunning()) {
    showQueueEditNotice(sourceId, 'Pause the queue to reorder prompts.');
    return;
  }
  if (!sourceId || !targetId || sourceId === targetId) return;
  const sourceIndex = activeQueue.findIndex(item => item.id === sourceId);
  const targetIndex = activeQueue.findIndex(item => item.id === targetId);
  if (sourceIndex < 0 || targetIndex < 0) return;
  const nextQueue = [...activeQueue];
  const [moved] = nextQueue.splice(sourceIndex, 1);
  nextQueue.splice(targetIndex, 0, moved);
  await storageSet({ queue: nextQueue });
  renderQueueList();
  updateFooterStats();
}

async function requeueItem(text, imageMode) {
  const queueTimer = resolveQueueTimer();
  await storageSet({ queue: [...activeQueue, {
    id: uid(),
    text: imageMode ? adjustTextForImageMode(text) : text,
    delay: queueTimer.delay,
    delayUnit: queueTimer.delayUnit,
    imageMode: !!imageMode,
    status: 'pending'
  }] });
  await switchTab('queue');
  renderQueueList();
  updateFooterStats();
  showToast('Added back to queue.', 'success');
}

async function clearHistoryLogs() {
  if (activeHistory.length && !window.confirm('Clear this tab’s prompt history?')) return { cancelled: true };
  await storageSet({ history: [] });
  historyLimit = LIST_PAGE_SIZE;
  renderHistoryList();
}

async function updateSettingField(key, value, successMessage) {
  const patch = { [key]: value };
  if (key === 'defaultDelay') Object.assign(patch, { defaultDelayUnit: 'seconds', customTimerConfigured: true });
  try {
    if (canUseChrome) {
      const response = await sendRuntimeMessage({ type: 'PREFERENCES_UPDATE', settings: patch });
      if (response.error) throw new Error(response.error);
    } else {
      Object.assign(memoryStore.settings, patch);
      if (key === 'useDefaultTimer') memoryStore.useDefaultTimer = value;
    }
  } catch (error) {
    await syncFullUI();
    reportUiError(error);
    return { error: error.message };
  }
  Object.assign(activeSettings, patch);
  loadSettingsInputs();
  if (key === 'lightTheme') {
    applyThemeClass(!!value);
    updateThemeToggleIcon(!!value);
  }
  if (key === 'waitResponse') {
    const imageWaiter = $('inp-img-waiter');
    const settingsWaiter = $('set-wait-response');
    if (imageWaiter) imageWaiter.checked = !!value;
    if (settingsWaiter) settingsWaiter.checked = !!value;
  }
  if (['defaultDelay', 'defaultDelayUnit', 'useDefaultTimer'].includes(key)) {
    renderQueueTimerControls();
  }
  if (key === 'defaultDelay' || key === 'defaultDelayUnit') {
    sendRuntimeMessage({ type: 'TIMER_UPDATE', delay: settingsTimerDelayMs() });
  }
  if (successMessage) showToast(successMessage, 'success');
}

async function toggleTheme() {
  return updateSettingField('lightTheme', !activeSettings.lightTheme);
}

function updateThemeToggleIcon(isLight) {
  const icon = $('theme-toggle-icon');
  const button = $('theme-toggle-btn');
  if (!icon || !button) return;
  if (isLight) {
    icon.innerHTML = '<circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"></path>';
    button.title = 'Switch to Dark Mode';
    button.setAttribute('aria-label', 'Switch to Dark Mode');
  } else {
    icon.innerHTML = '<path d="M21 12.8A8.5 8.5 0 1 1 11.2 3 6.5 6.5 0 0 0 21 12.8z"></path>';
    button.title = 'Switch to Light Mode';
    button.setAttribute('aria-label', 'Switch to Light Mode');
  }
}

function applyThemeClass(isLight) {
  document.body.classList.toggle('theme-light', isLight);
  document.body.classList.toggle('theme-dark', !isLight);
}

function adjustTextForImageMode(text) {
  return /^image prompt:/i.test(text) ? text : `Image prompt: ${text}`;
}

function renderQueueList() {
  const container = $('queue-scrollbox');
  if (!container) return;
  if (isQueueRunning() && editingQueueId) {
    editingQueueId = null;
    editingQueueDraft = '';
  }
  const renderState = [queueRevision ?? activeQueue, activeStatus, queueLimit, editingQueueId, queueEditNotice, queueSaveFlashId];
  if (renderState.every((value, index) => lastQueueRender[index] === value)) return;
  lastQueueRender = renderState;
  if (!activeQueue.length) {
    editingQueueId = null;
    editingQueueDraft = '';
    container.innerHTML = queueEmptyStateMarkup();
    return;
  }
  const editor = container.querySelector('[data-edit-area]');
  const focused = editor && editor === document.activeElement && editor.dataset.id === editingQueueId;
  const selection = focused ? [editor.selectionStart, editor.selectionEnd] : null;
  container.innerHTML = activeQueue.slice(0, queueLimit).map(queueCardMarkup).join('') +
    moreButton('queue', activeQueue.length - queueLimit);
  if (focused) focusQueueEditor(editingQueueId, selection);

}

function queueCardMarkup(item, index) {
  const status = item.status || 'pending';
  const queueRunning = isQueueRunning();
  const canEdit = status === 'pending' && !queueRunning;
  const canRemove = !queueRunning && status !== 'running';
  const stateLabel = status === 'running' ? 'sending' : status;
  const safeId = escapeHtml(item.id);
  const isEditing = editingQueueId === item.id;
  const notice = queueEditNotice?.id === item.id ? queueEditNotice.message : '';
  const saved = queueSaveFlashId === item.id;
  const promptBody = isEditing ? `
        <div class="prompt-edit-wrap">
          <textarea class="prompt-edit-area" data-edit-area data-id="${safeId}" spellcheck="false">${escapeHtml(editingQueueDraft)}</textarea>
          <div class="prompt-edit-footer">
            <span class="prompt-edit-error" data-edit-error role="status">${escapeHtml(editingQueueError)}</span>
          </div>
        </div>
      ` : `
        <div class="prompt-item-text" data-prompt-text>${escapeHtml(item.text || '')}</div>
      `;
  const editAction = isEditing ? `
          <button class="btn-edit-action save" type="button" data-action="save-edit" data-id="${safeId}" title="Save edit" aria-label="Save prompt edit">&#10003;</button>
          <button class="btn-edit-action cancel" type="button" data-action="cancel-edit" data-id="${safeId}" title="Cancel edit" aria-label="Cancel prompt edit">&#10005;</button>
        ` : `
          <button class="btn-edit-prompt" type="button" data-action="edit" data-id="${safeId}" ${canEdit ? '' : 'disabled'} title="${isQueueRunning() ? 'Pause the queue to edit prompts.' : 'Edit prompt'}" aria-label="Edit prompt">&#9998;</button>
        `;
  return `
    <article class="prompt-item-card ${escapeHtml(status)} ${isEditing ? 'editing' : ''}" data-id="${safeId}" ${canEdit && !isEditing ? 'draggable="true"' : ''}>
      <div class="prompt-item-row">
        ${canEdit ? '<div class="drag-handle" title="Drag to reorder" aria-hidden="true">|||</div>' : ''}
        ${promptBody}
        <div class="seq-controls-row queue-row-actions">
          ${canEdit && !isEditing ? `
            <button class="btn-seq" type="button" data-action="move-up" data-id="${safeId}" ${index === 0 ? 'disabled' : ''} title="Move up" aria-label="Move prompt up">▲</button>
            <button class="btn-seq" type="button" data-action="move-down" data-id="${safeId}" ${index === activeQueue.length - 1 ? 'disabled' : ''} title="Move down" aria-label="Move prompt down">▼</button>
          ` : ''}
          ${editAction}
          <button class="btn-duplicate" type="button" data-action="duplicate" data-id="${safeId}" ${canEdit ? '' : 'disabled'} title="${canEdit ? 'Duplicate prompt' : 'Pause the queue to duplicate prompts.'}" aria-label="Duplicate prompt">&#10697;</button>
          <button class="btn-trash" type="button" data-action="delete" data-id="${safeId}" ${canRemove ? '' : 'disabled'} title="${canRemove ? 'Remove' : 'Pause the queue to remove prompts.'}" aria-label="Remove prompt">&times;</button>
        </div>
      </div>
      ${notice ? `<div class="prompt-inline-notice">${escapeHtml(notice)}</div>` : ''}
      ${status === 'failed' && item.error ? `<div class="prompt-inline-notice">${escapeHtml(item.error)}</div>` : ''}
      ${saved ? '<div class="prompt-save-flash">&#10003; Saved</div>' : ''}
      <div class="prompt-item-meta">
        <div class="item-badges">
      <span class="item-badg">${escapeHtml(String(item.delay || 30))} ${item.delayUnit === 'minutes' ? 'min' : 'sec'}</span>
          ${item.imageMode ? '<span class="item-badg img-badge">IMG</span>' : ''}
        </div>
        <span class="item-status-txt ${escapeHtml(status)}">${escapeHtml(stateLabel)}</span>
      </div>
    </article>`;
}

function renderLibraryList({ preservePreview = false } = {}) {
  const container = $('library-scrollbox');
  if (!container) return;
  const openPanels = preservePreview ? [...container.querySelectorAll('.marketplace-preview-panel, .placeholder-form-panel')] : [];
  const openId = preservePreview ? marketplacePreviewId : null;
  const focused = document.activeElement;
  const selection = focused?.tagName === 'TEXTAREA' ? [focused.selectionStart, focused.selectionEnd] : null;
  openPanels.forEach(panel => panel.remove());
  disconnectMarketplaceObserver();
  marketplaceRenderedCount = 0;
  marketplacePreviewId = null;
  if (marketplaceLoading) {
    container.innerHTML = marketplaceSkeletonMarkup();
    return;
  }
  if (!activeLibrary.length) {
    const hasFilters = !!marketplaceLastQuery || marketplaceCurrentCategory !== 'all';
    const title = hasFilters ? 'No matching templates' : libraryScope === 'favorites' ? 'Keep your favorites close' : libraryScope === 'mine' ? 'Make a template your own' : 'No templates found';
    const message = hasFilters ? 'Try another phrase or clear the filters.' : libraryScope === 'favorites'
      ? 'Select the star on a template to save it here.' : 'Create a template, or save a copy of one from the library.';
    container.innerHTML = emptyStateMarkup(title, message);
    return;
  }
  container.innerHTML = '';
  renderNextMarketplaceBatch();
  if (openId && activeLibrary.some(item => item.id === openId)) {
    let card = document.querySelector(`.prompt-card[data-id="${cssEscape(openId)}"]`);
    while (!card && marketplaceRenderedCount < activeLibrary.length) {
      renderNextMarketplaceBatch();
      card = document.querySelector(`.prompt-card[data-id="${cssEscape(openId)}"]`);
    }
    marketplacePreviewId = openId;
    card.classList.add('expanded');
    card.querySelector('.template-open').setAttribute('aria-expanded', 'true');
    let after = card;
    for (const panel of openPanels) { after.after(panel); after = panel; }
    if (focused?.isConnected) {
      focused.focus({ preventScroll: true });
      if (selection) focused.setSelectionRange(...selection);
    }
  }
}

function marketplaceSkeletonMarkup() {
  return Array.from({ length: 6 }).map(() => `
    <article class="lib-card marketplace-skeleton" aria-hidden="true">
      <div class="skeleton-line wide"></div>
      <div class="skeleton-line short"></div>
      <div class="skeleton-line"></div>
      <div class="skeleton-line mid"></div>
    </article>`).join('');
}

function renderNextMarketplaceBatch() {
  const container = $('library-scrollbox');
  if (!container) return;
  const start = performance.now();
  const batch = activeLibrary.slice(marketplaceRenderedCount, marketplaceRenderedCount + MARKETPLACE_BATCH_SIZE);
  if (!batch.length) return;
  container.insertAdjacentHTML('beforeend', batch.map(marketplaceCardMarkup).join(''));
  marketplaceRenderedCount += batch.length;
  perfLogPopup('Marketplace batch render', start);
  observeLastMarketplaceCard();
}

function getCategoryIcon(category) {
  const norm = String(category || '').trim().toLowerCase();
  switch (norm) {
    case 'writing & content':
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>`;
    case 'marketing & seo':
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><circle cx="12" cy="12" r="6"></circle><circle cx="12" cy="12" r="2"></circle></svg>`;
    case 'social media':
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"></circle><circle cx="6" cy="12" r="3"></circle><circle cx="18" cy="19" r="3"></circle><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line></svg>`;
    case 'business & productivity':
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2" ry="2"></rect><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"></path></svg>`;
    case 'coding & engineering':
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>`;
    case 'data & research':
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"></path></svg>`;
    case 'education & training':
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"></path></svg>`;
    case 'creative writing':
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>`;
    case 'image generation':
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>`;
    case 'personal & career':
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="7"></circle><polyline points="8.21 13.89 7 23 12 20 17 23 15.79 13.88"></polyline></svg>`;
    default:
      return `<svg class="category-icon" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path></svg>`;
  }
}

function favoriteButton(item) {
  return `<button class="template-favorite" type="button" data-action="favorite-template" data-id="${escapeHtml(item.id)}"
    aria-pressed="${item.favorite === true}" aria-label="${item.favorite ? 'Remove from favorites' : 'Add to favorites'}" title="${item.favorite ? 'Remove from favorites' : 'Add to favorites'}">
    <svg viewBox="0 0 24 24" width="17" height="17" fill="${item.favorite ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z"/></svg>
  </button>`;
}

function marketplaceCardMarkup(item) {
  const fields = item.variables?.length || 0;
  return `<article class="lib-card prompt-card" data-id="${escapeHtml(item.id)}">
    <button class="template-open" type="button" data-action="preview-marketplace" data-id="${escapeHtml(item.id)}" aria-expanded="false">
      <span class="template-card-top"><span class="lib-card-icon-wrap" aria-hidden="true">${getCategoryIcon(item.category)}</span>
        <span class="lib-card-title">${escapeHtml(item.name)}</span></span>
      ${item.description ? `<span class="template-card-description">${escapeHtml(item.description)}</span>` : ''}
      <span class="template-card-meta"><span>${escapeHtml(item.category)}</span><span>${item.custom ? 'Personal · ' : ''}${fields ? `${fields} field${fields === 1 ? '' : 's'}` : 'Ready to use'}</span></span>
    </button>
    ${favoriteButton(item)}
  </article>`;
}

function observeLastMarketplaceCard() {
  const container = $('library-scrollbox');
  if (!container || marketplaceRenderedCount >= activeLibrary.length) return;
  disconnectMarketplaceObserver();
  const cards = container.querySelectorAll('.prompt-card');
  const lastCard = cards[cards.length - 1];
  if (!lastCard || typeof IntersectionObserver === 'undefined') {
    renderNextMarketplaceBatch();
    return;
  }
  marketplaceObserver = new IntersectionObserver(entries => {
    if (entries[0]?.isIntersecting) {
      disconnectMarketplaceObserver();
      renderNextMarketplaceBatch();
    }
  }, { root: container, threshold: 0.5 });
  marketplaceObserver.observe(lastCard);
}

function disconnectMarketplaceObserver() {
  if (marketplaceObserver) {
    marketplaceObserver.disconnect();
    marketplaceObserver = null;
  }
}

function renderHistoryList() {
  const container = $('history-scrollbox');
  if (!container) return;
  const query = ($('inp-search-history')?.value || '').trim().toLowerCase();
  const items = activeHistory
    .map((item, sourceIndex) => ({ item, sourceIndex }))
    .filter(({ item }) => !query || `${item.text || ''} ${item.status || ''}`.toLowerCase().includes(query));

  if (!items.length) {
    container.innerHTML = emptyStateMarkup(query ? 'No matching history' : 'No history yet', query ? 'Try a broader search term.' : 'Completed prompts will be saved here for quick requeueing.');
    return;
  }

  container.innerHTML = items.slice(0, historyLimit).map(({ item, sourceIndex }) => {
    const time = item.timestamp ? new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '--:--:--';
    const delayUnit = item.delayUnit === 'minutes' ? 'm' : 's';
    const isFailed = item.status === 'failed';
    return `
      <article class="history-card ${isFailed ? 'failed' : 'sent'}" data-index="${sourceIndex}">
        <div class="prompt-item-row">
          <div class="history-item-desc"><span class="history-time">[${escapeHtml(time)}]</span>${escapeHtml(item.text || '')}</div>
        </div>
        ${isFailed && item.error ? `
        <div class="history-error-banner">
          <svg class="error-icon" viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="8" x2="12" y2="12"></line>
            <line x1="12" y1="16" x2="12.01" y2="16"></line>
          </svg>
          <span class="error-msg">${escapeHtml(item.error)}</span>
        </div>
        ` : ''}
        <div class="prompt-item-meta">
          <div class="history-meta-left">
            <span class="history-item-meta">Delay: ${escapeHtml(String(item.delay || 30))}${delayUnit}</span>
            <span class="item-status-txt ${isFailed ? 'failed' : 'sent'}">${isFailed ? 'failed' : 'sent'}</span>
          </div>
          <div class="history-actions-group">
            <button class="btn btn-ghost btn-small" type="button" data-action="copy-history" data-index="${sourceIndex}" title="Copy prompt text">
              <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" stroke-width="2" fill="none" aria-hidden="true">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
              </svg>
              <span class="btn-label">Copy</span>
            </button>
            <button class="btn btn-ghost btn-small" type="button" data-action="requeue-history" data-index="${sourceIndex}" title="Requeue prompt">
              <span class="btn-label">Re-Q</span>
            </button>
            <button class="btn btn-ghost btn-small btn-delete-history" type="button" data-action="delete-history" data-index="${sourceIndex}" title="Delete history entry">
              <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" stroke-width="2" fill="none" aria-hidden="true">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
              <span class="btn-label">Delete</span>
            </button>
          </div>
        </div>
      </article>`;
  }).join('') + moreButton('history', items.length - historyLimit);
}

function moreButton(list, remaining) {
  if (remaining <= 0) return '';
  return `<button class="btn btn-ghost" type="button" data-action="more-${list}">Show ${Math.min(LIST_PAGE_SIZE, remaining)} more</button>`;
}

function emptyStateMarkup(title, message) {
  return `
    <div class="empty-state">
      <h3>${escapeHtml(title)}</h3>
      <p>${escapeHtml(message)}</p>
    </div>`;
}

function queueEmptyStateMarkup() {
  return `
    <div class="empty-state queue-empty-state">
      <div class="empty-state-icon">
        <svg viewBox="0 0 24 24" width="48" height="48" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round">
          <line x1="8" y1="6" x2="21" y2="6"></line>
          <line x1="8" y1="12" x2="21" y2="12"></line>
          <line x1="8" y1="18" x2="21" y2="18"></line>
          <line x1="3" y1="6" x2="3.01" y2="6"></line>
          <line x1="3" y1="12" x2="3.01" y2="12"></line>
          <line x1="3" y1="18" x2="3.01" y2="18"></line>
        </svg>
      </div>
      <h3>Your queue is empty</h3>
      <p>Add a prompt above, import a text file, or choose from pre-made templates to start automating.</p>
      <div class="empty-state-actions">
        <button class="btn btn-ghost btn-small" type="button" data-action="empty-import-txt">
          <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="margin-right: 4px;">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="17 8 12 3 7 8"></polyline>
            <line x1="12" y1="3" x2="12" y2="15"></line>
          </svg>
          <span>Import .txt</span>
        </button>
        <button class="btn btn-ghost btn-small" type="button" data-action="empty-browse-templates">
          <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="margin-right: 4px;">
            <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
          </svg>
          <span>Browse Templates</span>
        </button>
      </div>
    </div>`;
}

function perfLogPopup(label, startTime) {
  const DEV_MODE = false;
  if (!DEV_MODE) return;
  console.log(`[Qprompter Perf] ${label}: ${Math.round(performance.now() - startTime)}ms`);
}

async function initializeMarketplace() {
  cleanupMarketplace({ clearControls: false });
  marketplaceLoading = true;
  renderLibraryList();

  const uiState = await storageGet(['marketplaceUiState']);
  const savedState = uiState.marketplaceUiState || {};
  marketplaceLastQuery = typeof savedState.query === 'string' ? savedState.query : marketplaceLastQuery;
  marketplaceCurrentCategory = savedState.category || marketplaceCurrentCategory || 'all';
  libraryScope = ['all', 'favorites', 'mine'].includes(savedState.scope) ? savedState.scope : libraryScope;
  refreshLibraryControls();
  const input = $('inp-search-lib');
  const category = $('marketplace-category-filter');
  if (input) input.value = marketplaceLastQuery;
  if (category) category.value = marketplaceCurrentCategory;

  const status = await sendRuntimeMessage({ type: 'MARKETPLACE_STATUS' });
  if (status?.type === 'MARKETPLACE_STATUS_RESPONSE') {
    marketplaceLoading = !status.ready;
    populateMarketplaceCategories(status.categoryCounts || {});
  }
  await requestMarketplaceResults();
}

function populateMarketplaceCategories(categoryCounts) {
  const select = $('marketplace-category-filter');
  if (!select) return;
  const previous = marketplaceCurrentCategory || select.value || 'all';
  const categories = Object.keys(categoryCounts).sort((a, b) => a.localeCompare(b));
  select.innerHTML = [
    `<option value="all">All categories (${Object.values(categoryCounts).reduce((sum, count) => sum + count, 0) || 'all'})</option>`,
    ...categories.map(category => `<option value="${escapeHtml(category)}">${escapeHtml(category)} (${escapeHtml(String(categoryCounts[category]))})</option>`)
  ].join('');
  select.value = categories.includes(previous) ? previous : 'all';
  marketplaceCurrentCategory = select.value;
}

function handleMarketplaceSearchInput(event) {
  marketplaceLastQuery = event.target.value.trim();
  marketplaceRequestSeq += 1;
  window.clearTimeout(marketplaceSearchDebounceTimer);
  marketplaceSearchDebounceTimer = window.setTimeout(() => {
    requestMarketplaceResults().catch(reportUiError);
  }, 200);
}

function handleMarketplaceCategoryChange(event) {
  marketplaceCurrentCategory = event.target.value || 'all';
  window.clearTimeout(marketplaceSearchDebounceTimer);
  requestMarketplaceResults().catch(reportUiError);
}

async function requestMarketplaceResults({ preservePreview = false } = {}) {
  const query = ($('inp-search-lib')?.value ?? marketplaceLastQuery).trim();
  const category = $('marketplace-category-filter')?.value || marketplaceCurrentCategory || 'all';
  marketplaceLastQuery = query;
  marketplaceCurrentCategory = category;
  if (!preservePreview) { marketplaceLoading = true; renderLibraryList(); }
  $('library-scrollbox').setAttribute('aria-busy', 'true');
  refreshLibraryControls();
  const requestId = ++marketplaceRequestSeq;
  const start = performance.now();

  if (canUseChrome) {
    chrome.storage.local.set({ marketplaceUiState: { query, category, scope: libraryScope } }, () => void chrome.runtime.lastError);
  } else {
    memoryStore.marketplaceUiState = { query, category, scope: libraryScope };
  }

  const response = await sendRuntimeMessage(query
    ? { type: 'MARKETPLACE_SEARCH', query, category, scope: libraryScope }
    : { type: 'MARKETPLACE_GET', category, scope: libraryScope });

  if (requestId !== marketplaceRequestSeq) return;
  if (activeTab !== 'library') return;
  perfLogPopup('Marketplace message round-trip', start);
  if (!response || response.type !== 'MARKETPLACE_RESULTS') {
    marketplaceLoading = false;
    activeLibrary = [];
    $('library-scrollbox').setAttribute('aria-busy', 'false');
    $('library-results-count').textContent = 'Templates could not be loaded.';
    renderLibraryList();
    showToast(response?.error || 'Marketplace results could not be loaded.', 'error');
    return;
  }
  applyMarketplaceResults(response, { preservePreview });
}

function applyMarketplaceResults(response, options) {
  marketplaceLoading = false;
  activeLibrary = Array.isArray(response.prompts) ? response.prompts : [];
  $('library-scrollbox').setAttribute('aria-busy', 'false');
  populateMarketplaceCategories(response.categoryCounts || libraryCategoryCounts(activeLibrary));
  const count = activeLibrary.length;
  $('library-results-count').textContent = `${count} template${count === 1 ? '' : 's'}${marketplaceLastQuery ? ` matching “${marketplaceLastQuery}”` : ''}`;
  renderLibraryList(options);
}

function cleanupMarketplace(options = {}) {
  const { clearControls = false } = options;
  marketplaceRequestSeq += 1;
  window.clearTimeout(marketplaceSearchDebounceTimer);
  marketplaceSearchDebounceTimer = null;
  disconnectMarketplaceObserver();
  marketplaceRenderedCount = 0;
  marketplaceLoading = false;
  marketplacePreviewId = null;
  activeLibrary = [];
  document.querySelectorAll('.marketplace-preview-panel').forEach(panel => panel.remove());
  document.querySelectorAll('.prompt-card').forEach(card => { card.classList.remove('expanded'); card.querySelector('.template-open')?.setAttribute('aria-expanded', 'false'); });
  const container = $('library-scrollbox');
  if (container) container.innerHTML = '';
  if (clearControls) {
    const input = $('inp-search-lib');
    if (input) input.value = '';
    const category = $('marketplace-category-filter');
    if (category) category.value = 'all';
    marketplaceLastQuery = '';
    marketplaceCurrentCategory = 'all';
  }
}

async function handleQueueClick(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  if (button.dataset.action === 'more-queue') { queueLimit += LIST_PAGE_SIZE; renderQueueList(); return; }
  const id = button.dataset.id;
  if (button.dataset.action === 'edit') beginQueueEdit(id);
  if (button.dataset.action === 'save-edit') await saveQueueEdit(id);
  if (button.dataset.action === 'cancel-edit') cancelQueueEdit();
  if (button.dataset.action === 'delete') await deleteQueueItem(id);
  if (button.dataset.action === 'move-up') await moveQueueItem(id, 'up');
  if (button.dataset.action === 'move-down') await moveQueueItem(id, 'down');
  if (button.dataset.action === 'duplicate') await duplicateQueueItem(id);
  if (button.dataset.action === 'empty-import-txt') $('inp-file-import')?.click();
  if (button.dataset.action === 'empty-browse-templates') await switchTab('library');
}

function beginQueueEdit(id) {
  const item = activeQueue.find(entry => entry.id === id);
  if (!item) return;
  if (isQueueRunning()) {
    showQueueEditNotice(id, 'Pause the queue to edit prompts.');
    return;
  }
  if (item.status !== 'pending') {
    showQueueEditNotice(id, 'Only remaining prompts can be edited.');
    return;
  }
  editingQueueId = id;
  editingQueueDraft = item.text || '';
  editingQueueOriginal = editingQueueDraft;
  editingQueueError = '';
  clearQueueTransientFeedback();
  renderQueueList();
  focusQueueEditor(id);
}

function cancelQueueEdit() {
  editingQueueId = null;
  editingQueueDraft = '';
  renderQueueList();
}

async function saveQueueEdit(id) {
  if (editingQueueId !== id) return;
  const card = document.querySelector(`.prompt-item-card[data-id="${cssEscape(id)}"]`);
  const textarea = card?.querySelector('[data-edit-area]');
  const itemIndex = activeQueue.findIndex(entry => entry.id === id);
  if (!textarea || itemIndex === -1) return;

  const nextText = textarea.value.trim();
  if (activeQueue[itemIndex].text !== editingQueueOriginal) {
    setQueueEditError(card, 'This prompt changed in another view. Cancel and reopen it to edit the latest text.');
    return;
  }
  if (!nextText) {
    setQueueEditError(card, 'Prompt cannot be empty');
    autoResizeQueueEditor(textarea);
    return;
  }

  await storageSet({ queue: activeQueue.map((item, index) => index === itemIndex ? { ...item, text: nextText } : item) });
  editingQueueId = null;
  editingQueueDraft = '';
  queueSaveFlashId = id;
  window.clearTimeout(queueSaveFlashHandle);
  queueSaveFlashHandle = window.setTimeout(() => {
    queueSaveFlashId = null;
    renderQueueList();
  }, 1500);
  renderQueueList();
}

function handleQueueEditInput(event) {
  const textarea = event.target.closest('[data-edit-area]');
  if (!textarea) return;
  editingQueueDraft = textarea.value;
  autoResizeQueueEditor(textarea);
  const card = textarea.closest('.prompt-item-card');
  setQueueEditError(card, '');
}

function handleQueueTextKeydown(event) {
  const textarea = event.target.closest('[data-edit-area]');
  if (!textarea) return;
  if (event.key === 'Enter' && event.ctrlKey) {
    event.preventDefault();
    saveQueueEdit(textarea.dataset.id).catch(reportUiError);
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    cancelQueueEdit();
  }
}

function focusQueueEditor(id, selection) {
  window.requestAnimationFrame(() => {
    if (activeTab !== 'queue' || editingQueueId !== id) return;
    const textarea = document.querySelector(`.prompt-item-card[data-id="${cssEscape(id)}"] [data-edit-area]`);
    if (!textarea) return;
    autoResizeQueueEditor(textarea);
    textarea.focus();
    textarea.setSelectionRange(...(selection || [textarea.value.length, textarea.value.length]));
  });
}

function autoResizeQueueEditor(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.max(textarea.scrollHeight, 44)}px`;
}

function setQueueEditError(card, message) {
  editingQueueError = message || '';
  const error = card?.querySelector('[data-edit-error]');
  if (error) error.textContent = message || '';
}

function showQueueEditNotice(id, message) {
  queueEditNotice = { id, message };
  window.clearTimeout(queueEditNoticeHandle);
  queueEditNoticeHandle = window.setTimeout(() => {
    queueEditNotice = null;
    renderQueueList();
  }, 1600);
  renderQueueList();
}

function clearQueueTransientFeedback() {
  queueEditNotice = null;
  queueSaveFlashId = null;
  window.clearTimeout(queueEditNoticeHandle);
  window.clearTimeout(queueSaveFlashHandle);
}

function cssEscape(value) {
  if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(value);
  return String(value || '').replace(/["\\]/g, '\\$&');
}

function isQueueRunning() {
  return String(activeStatus || '').toUpperCase() === 'RUNNING';
}

function handleDragStart(event) {
  const card = event.target.closest('.prompt-item-card[draggable="true"]');
  if (!card) return;
  dragSourceId = card.dataset.id;
  card.classList.add('dragging');
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', dragSourceId);
}

function handleDragOver(event) {
  const card = event.target.closest('.prompt-item-card');
  if (!card || !dragSourceId || card.dataset.id === dragSourceId) return;
  event.preventDefault();
  card.classList.add('drag-over');
}

function handleDragLeave(event) {
  event.target.closest('.prompt-item-card')?.classList.remove('drag-over');
}

function handleDragEnd() {
  dragSourceId = null;
  document.querySelectorAll('.prompt-item-card').forEach(card => card.classList.remove('dragging', 'drag-over'));
}

async function handleDrop(event) {
  const card = event.target.closest('.prompt-item-card');
  if (!card) return;
  event.preventDefault();
  const sourceId = event.dataTransfer.getData('text/plain') || dragSourceId;
  await reorderQueueItem(sourceId, card.dataset.id);
  handleDragEnd();
}

async function handleLibraryClick(event) {
  const button = event.target.closest('button[data-action]');
  if (button?.disabled) return;
  if (button?.dataset.action === 'close-preview') return previewMarketplacePrompt(marketplacePreviewId);
  const id = button?.dataset.id || event.target.closest('.prompt-card')?.dataset.id;
  if (!id) return;
  const action = button?.dataset.action || 'preview-marketplace';
  if (action === 'preview-marketplace') return previewMarketplacePrompt(id);
  if (action === 'use-marketplace') return useMarketplacePrompt(id, button);
  if (action === 'favorite-template') {
    button.disabled = true;
    const value = button.getAttribute('aria-pressed') !== 'true';
    try {
      await changeLibrary({ operation: 'favorite', id, value });
      await requestMarketplaceResults({ preservePreview: true });
    } finally { button.disabled = false; }
    return;
  }
  const { prompt } = await sendRuntimeMessage({ type: 'MARKETPLACE_GET_ONE', id });
  if (!prompt) throw new Error('That template is no longer available.');
  if (action === 'copy-template') {
    await navigator.clipboard.writeText(prompt.prompt);
    showToast('Template copied.');
  }
  if (action === 'edit-template') openTemplateEditor(prompt);
  if (action === 'delete-template') {
    if (!window.confirm(`Delete “${prompt.name}” from your templates?`)) return;
    await changeLibrary({ operation: 'delete', id, expectedRevision: prompt.revision });
    marketplacePreviewId = null;
    await requestMarketplaceResults();
    showToast('Template deleted.');
  }
}

function handleLibraryKeydown(event) {
  if (event.key === 'Escape') {
    if (event.target.closest('.placeholder-form-panel')) event.target.closest('.placeholder-form-panel').querySelector('[data-action="close-form"]').click();
    else if (marketplacePreviewId) previewMarketplacePrompt(marketplacePreviewId).catch(reportUiError);
    return;
  }
  if (!['Enter', ' '].includes(event.key) || !event.target.matches('.template-open')) return;
  event.preventDefault();
  event.target.click();
}

async function previewMarketplacePrompt(id) {
  if (!id) return;
  if (marketplacePreviewId === id) {
    document.querySelectorAll('.marketplace-preview-panel, .placeholder-form-panel').forEach(panel => panel.remove());
    const card = document.querySelector(`.lib-card[data-id="${cssEscape(id)}"]`);
    card?.classList.remove('expanded');
    card?.querySelector('.template-open')?.setAttribute('aria-expanded', 'false');
    card?.querySelector('.template-open')?.focus({ preventScroll: true });
    marketplacePreviewId = null;
    return;
  }
  marketplacePreviewId = id;
  const response = await sendRuntimeMessage({ type: 'MARKETPLACE_GET_ONE', id });
  if (marketplacePreviewId !== id || activeTab !== 'library') return;
  if (!response || response.type !== 'MARKETPLACE_DETAIL' || !response.prompt) {
    marketplacePreviewId = null;
    showToast('Prompt preview could not be loaded.', 'error');
    return;
  }
  renderMarketplacePreview(response.prompt);
}

function renderMarketplacePreview(prompt) {
  document.querySelectorAll('.marketplace-preview-panel, .placeholder-form-panel').forEach(panel => panel.remove());
  document.querySelectorAll('.prompt-card').forEach(card => { card.classList.remove('expanded'); card.querySelector('.template-open')?.setAttribute('aria-expanded', 'false'); });

  const card = document.querySelector(`.lib-card[data-id="${cssEscape(prompt.id)}"]`);
  if (!card) return;

  card.classList.add('expanded');
  card.querySelector('.template-open').setAttribute('aria-expanded', 'true');

  card.insertAdjacentHTML('afterend', `
    <div class="marketplace-preview-panel" data-preview-id="${escapeHtml(prompt.id)}">
      <div class="marketplace-preview-head">
        <div class="preview-meta">
          <span class="preview-category-tag">${escapeHtml(prompt.category)}</span>
          <h4 class="preview-title">${escapeHtml(prompt.name)}</h4>
        </div>
        <button class="btn-edit-action cancel" type="button" data-action="close-preview" aria-label="Close preview">&times;</button>
      </div>
      <div class="marketplace-preview-body">
        <p class="preview-desc">${escapeHtml(prompt.description || '')}</p>
        <div class="preview-prompt-box">
          <div class="preview-prompt-box-header">
            <span>PROMPT TEMPLATE</span>
          </div>
          <pre class="preview-prompt-text"><code>${escapeHtml(prompt.prompt)}</code></pre>
        </div>
      </div>
      <div class="template-preview-tags">${(prompt.tags || []).slice(0, 4).map(tag => `<span>${escapeHtml(tag)}</span>`).join('')}</div>
      <div class="marketplace-preview-actions">
        <button class="btn btn-accent btn-block" type="button" data-action="use-marketplace" data-id="${escapeHtml(prompt.id)}">
          <span class="btn-label">${templateVariables(prompt.prompt).length ? 'Customize template' : 'Add to queue'}</span>
        </button>
        <button class="btn btn-ghost btn-small" type="button" data-action="copy-template" data-id="${escapeHtml(prompt.id)}">Copy template</button>
        <button class="btn btn-ghost btn-small" type="button" data-action="edit-template" data-id="${escapeHtml(prompt.id)}">${prompt.custom ? 'Edit template' : 'Save a copy'}</button>
        ${prompt.custom ? `<button class="btn-text-danger" type="button" data-action="delete-template" data-id="${escapeHtml(prompt.id)}">Delete template</button>` : ''}
      </div>
    </div>`);

  const panel = document.querySelector(`.marketplace-preview-panel[data-preview-id="${cssEscape(prompt.id)}"]`);
  panel?.querySelector('button')?.focus({ preventScroll: true });
  panel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  

}

async function useMarketplacePrompt(id, button) {
  if (!id) return;
  if (button) button.disabled = true;
  const label = button?.querySelector('.btn-label');
  const original = label?.textContent;
  if (label) label.textContent = 'Checking';

  try {
    const response = await sendRuntimeMessage({ type: 'MARKETPLACE_GET_ONE', id });
    if (!response || response.type !== 'MARKETPLACE_DETAIL' || !response.prompt) {
      throw new Error('Prompt details could not be loaded.');
    }

    if (activeTab !== 'library' || !button?.isConnected) return;
    const promptText = response.prompt.prompt;
    const placeholders = parsePlaceholders(promptText);

    if (placeholders.length > 0) {
      renderPlaceholderForm(response.prompt, placeholders, button);
    } else {
      if (isQueueRunning()) throw new Error('Pause this tab’s queue before adding prompts.');
      if (label) label.textContent = 'Adding';
      const queueTimer = resolveQueueTimer();
      const queueItem = {
        id: `marketplace-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        text: promptText,
        delay: queueTimer.delay,
        delayUnit: queueTimer.delayUnit,
        imageMode: response.prompt.category === 'Image Generation',
        status: 'pending'
      };

      await storageSet({ queue: [...activeQueue, queueItem] });
      showToast(`${response.prompt.name || 'Prompt'} added to queue.`, 'success');
      await requestBackgroundState();
      await switchTab('queue');
    }
  } catch (error) {
    showToast(error.message || 'Prompt could not be added.', 'error');
  } finally {
    if (label && original) label.textContent = original;
    if (button) button.disabled = false;
  }
}

async function handleHistoryClick(event) {
  if (event.target.closest('[data-action="more-history"]')) { historyLimit += LIST_PAGE_SIZE; renderHistoryList(); return; }
  const requeueBtn = event.target.closest('button[data-action="requeue-history"]');
  if (requeueBtn) {
    const item = activeHistory[parseInt(requeueBtn.dataset.index, 10)];
    if (item) await requeueItem(item.text, item.imageMode);
    return;
  }

  const copyBtn = event.target.closest('button[data-action="copy-history"]');
  if (copyBtn) {
    const item = activeHistory[parseInt(copyBtn.dataset.index, 10)];
    if (item && item.text) {
      try {
        await navigator.clipboard.writeText(item.text);
        showToast('Prompt copied to clipboard.', 'success');
      } catch (err) {
        showToast('Failed to copy: ' + err.message, 'error');
      }
    }
    return;
  }

  const deleteBtn = event.target.closest('button[data-action="delete-history"]');
  if (deleteBtn) {
    const index = parseInt(deleteBtn.dataset.index, 10);
    if (Number.isFinite(index) && index >= 0 && index < activeHistory.length) {
      await storageSet({ history: activeHistory.filter((_, i) => i !== index) });
      showToast('History log entry deleted.', 'success');
      renderHistoryList();
    }
    return;
  }
}

function updateStatusDisplay() {
  const badge = $('status-display');
  const startButton = $('btn-start');
  const pauseButton = $('btn-pause');
  const stopButton = $('btn-stop');
  const clearButton = $('btn-clear');
  const normalized = String(activeStatus || 'IDLE').toUpperCase();
  const isRunning = normalized === 'RUNNING';
  const isPaused = normalized === 'PAUSED';

  if (badge) {
    badge.className = `status-indicator ${normalized.toLowerCase()}`;
    if (normalized === 'IDLE' && activeQueue.length > 0) {
      badge.textContent = `IDLE (${activeQueue.length} PROMPT${activeQueue.length === 1 ? '' : 'S'})`;
    } else {
      badge.textContent = normalized;
    }
  }
  if (startButton && !startButton.classList.contains('is-loading')) {
    startButton.disabled = !canUseChrome || isRunning || !activeQueue.some(item => ['pending', 'running'].includes(item.status || 'pending'));
    startButton.querySelector('.btn-label').textContent = isPaused ? 'Resume' : 'Start';
  }
  if (pauseButton && !pauseButton.classList.contains('is-loading')) pauseButton.disabled = !isRunning;
  if (stopButton && !stopButton.classList.contains('is-loading')) stopButton.disabled = !isRunning && !isPaused;
  for (const id of ['btn-append-queue', 'btn-add-img-queue', 'btn-import-txt', 'inp-file-import', 'inp-img-file-import']) {
    const control = $(id);
    if (control && !control.classList.contains('is-loading')) control.disabled = isRunning;
  }
  const inFlight = activeQueue.some(item => item.status === 'running');
  const restore = $('btn-restore-saved-queue');
  if (restore && !restore.classList.contains('is-loading')) restore.disabled = isRunning || inFlight || !$('saved-queue-select')?.value;
  const removeSaved = $('btn-delete-saved-queue');
  if (removeSaved && !removeSaved.classList.contains('is-loading')) removeSaved.disabled = !$('saved-queue-select')?.value;
  if ($('btn-purge-history') && !$('btn-purge-history').classList.contains('is-loading')) $('btn-purge-history').disabled = !activeHistory.length;
  if (clearButton && !clearButton.classList.contains('is-loading')) {
    clearButton.disabled = isRunning || inFlight || !activeQueue.length;
    if (isRunning && clearButton.classList.contains('confirm-pending')) {
      clearButton.classList.remove('confirm-pending');
      const label = clearButton.querySelector('.btn-label') || clearButton;
      label.textContent = 'Clear';
      if (clearConfirmTimeout) {
        clearTimeout(clearConfirmTimeout);
        clearConfirmTimeout = null;
      }
    }
  }
}

function updateFooterStats() {
  const pending = activeQueue.filter(item => item.status === 'pending').length;
  const total = activeQueue.length;
  const footer = $('task-completion-banner');
  const header = $('queue-header-txt');
  if (footer) footer.textContent = `Queue Total: ${total} - ${pending} Pending`;
  if (header) header.textContent = `Queue (${pending} Remaining)`;
}

function loadSettingsInputs() {
  const delay = $('set-default-delay');
  if (delay) delay.value = settingsTimerDelayMs() / 1000;
  setChecked('set-wait-response', activeSettings.waitResponse === true);
  setChecked('inp-img-waiter', activeSettings.waitResponse === true);
  setChecked('set-background', activeSettings.enableBackgroundMode !== false);
  setChecked('set-notifications', activeSettings.showNotification !== false);
  setChecked('set-scroll', activeSettings.autoScroll !== false);
  setChecked('set-retry', activeSettings.retryFailed === true);
  setChecked('set-clear-complete', activeSettings.clearOnComplete === true);
  setChecked('set-light-theme', activeSettings.lightTheme === true);
  renderQueueTimerControls();
}

function setChecked(id, value) {
  const input = $(id);
  if (input) input.checked = !!value;
}

async function syncTimerUI() {
  const timer = $('countdown-timer');
  if (!timer) return;
  if (activeStatus !== 'RUNNING') {
    timer.hidden = true;
    return;
  }
  const data = await storageGet(['nextPromptTime']);
  if (!data.nextPromptTime) {
    timer.hidden = true;
    return;
  }
  const seconds = Math.max(0, Math.round((data.nextPromptTime - Date.now()) / 1000));
  timer.hidden = seconds <= 0;
  timer.textContent = `Next Prompt: ${seconds}s`;
}

function showToast(message, type = 'success') {
  const region = $('toast-region');
  if (!region) return;
  region.innerHTML = `<div class="toast ${escapeHtml(type)}">${escapeHtml(message)}</div>`;
  window.clearTimeout(toastHandle);
  toastHandle = window.setTimeout(() => { region.innerHTML = ''; }, 2600);
}

function debounce(fn, delay) {
  let handle = null;
  return (...args) => {
    window.clearTimeout(handle);
    handle = window.setTimeout(() => fn(...args), delay);
  };
}

function truncate(text, length) {
  return text.length > length ? `${text.slice(0, length - 1)}...` : text;
}

function uid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/* Production Customization & Backup helpers */
function parsePlaceholders(text) {
  return templateVariables(text);
}

function renderPlaceholderForm(prompt, placeholders, triggerButton) {
  document.querySelectorAll('.placeholder-form-panel').forEach(panel => panel.remove());
  const previewPanel = triggerButton.closest('.marketplace-preview-panel');
  const hints = { topic: 'e.g. How solar panels work', audience: 'e.g. First-year science students',
    content: 'Paste the material you want to work with…', notes: 'Paste your notes…', code: 'Paste your code…',
    context: 'Add background, constraints and source material…', goal: 'What should the result achieve?',
    product: 'Describe the product and its verified features…', source_material: 'Paste your source material…' };
  const fields = placeholders.map((name, index) => `<div class="form-group">
    <label for="inp-placeholder-${index}">${escapeHtml(name.replace(/[_-]/g, ' ').replace(/^./u, letter => letter.toUpperCase()))}</label>
    <textarea id="inp-placeholder-${index}" class="inp-placeholder" rows="2" placeholder="${escapeHtml(hints[name] || `Add ${name.replace(/[_-]/g, ' ')}…`)}" required></textarea>
  </div>`).join('');
  const formHtml = `<div class="placeholder-form-panel" data-prompt-id="${escapeHtml(prompt.id)}">
    <div class="placeholder-form-head"><strong>Customize ${escapeHtml(prompt.name)}</strong>
      <button class="btn-edit-action cancel" type="button" data-action="close-form" aria-label="Cancel">&times;</button></div>
    <form id="placeholder-customization-form">
      <div class="placeholder-fields-container">${fields}</div>
      <details class="template-filled-preview" open><summary>Preview your prompt</summary><pre class="filled-prompt-text"></pre></details>
      <p class="form-error" data-form-error role="alert"></p>
      <div class="placeholder-form-actions">
        <button class="btn btn-accent btn-small" type="submit"><span class="btn-label">Add to queue</span></button>
        <button class="btn btn-ghost btn-small" type="button" data-action="copy-customized">Copy prompt</button>
        <button class="btn btn-ghost btn-small" type="button" data-action="close-form"><span class="btn-label">Cancel</span></button>
      </div>
    </form>
  </div>`;
  previewPanel.insertAdjacentHTML('afterend', formHtml);
  previewPanel.hidden = true;
  const panel = document.querySelector(`.placeholder-form-panel[data-prompt-id="${cssEscape(prompt.id)}"]`);
  const inputs = [...panel.querySelectorAll('.inp-placeholder')];
  const values = () => new Map(placeholders.map((name, index) => [name, inputs[index].value.trim()]));
  const updatePreview = () => {
    panel.querySelector('.filled-prompt-text').textContent = fillTemplate(prompt.prompt, values());
    panel.querySelector('[data-form-error]').textContent = '';
  };
  const validatedText = () => {
    const empty = inputs.find(input => !input.value.trim());
    if (empty) { empty.focus(); throw new Error('Fill in each field before using this prompt.'); }
    return fillTemplate(prompt.prompt, values());
  };
  panel.addEventListener('input', updatePreview);
  updatePreview();
  inputs[0]?.focus({ preventScroll: true });
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  for (const button of panel.querySelectorAll('[data-action="close-form"]')) button.addEventListener('click', () => {
    panel.remove(); previewPanel.hidden = false; triggerButton.focus();
  });
  panel.querySelector('[data-action="copy-customized"]').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try { await navigator.clipboard.writeText(validatedText()); showToast('Prompt copied.'); }
    catch (error) { panel.querySelector('[data-form-error]').textContent = error.message; }
    finally { button.disabled = false; }
  });
  panel.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = panel.querySelector('[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    try {
      if (isQueueRunning()) throw new Error('Pause this tab’s queue before adding prompts.');
      const queueItem = { id: uid(), text: validatedText(), ...resolveQueueTimer(),
        imageMode: prompt.category === 'Image Generation', status: 'pending' };
      await storageSet({ queue: [...activeQueue, queueItem] });
      panel.remove(); previewPanel.remove(); marketplacePreviewId = null;
      showToast('Prompt added to this tab’s queue.');
      await requestBackgroundState();
      await switchTab('queue');
    } catch (error) { panel.querySelector('[data-form-error]').textContent = error.message; }
    finally { button.disabled = false; }
  });
}

function libraryCategoryCounts(catalog) {
  return catalog.reduce((counts, item) => { counts[item.category] = (counts[item.category] || 0) + 1; return counts; }, {});
}

function refreshLibraryControls() {
  document.querySelectorAll('[data-library-scope]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.libraryScope === libraryScope));
  });
  $('btn-reset-library').hidden = !marketplaceLastQuery && marketplaceCurrentCategory === 'all';
}

async function changeLibrary(change) {
  const response = await sendRuntimeMessage({ type: 'MARKETPLACE_CHANGE', change });
  if (response?.error) throw new Error(response.error);
  return response;
}

function templateEditorValue() {
  return { name: $('template-name').value, category: $('template-category').value,
    description: $('template-description').value, prompt: $('template-prompt').value,
    tags: $('template-tags').value.split(',').map(tag => tag.trim()).filter(Boolean) };
}

function openTemplateEditor(prompt) {
  if (!closeTemplateEditor(true)) return;
  templateEditorId = prompt?.custom ? prompt.id : null;
  templateEditorRevision = prompt?.custom ? prompt.revision : null;
  $('template-editor-title').textContent = prompt?.custom ? 'Edit template' : prompt ? 'Save a personal copy' : 'New template';
  $('template-category').replaceChildren(...TEMPLATE_CATEGORIES.map(category => new Option(category, category)));
  $('template-name').value = prompt ? prompt.name + (prompt.custom ? '' : ' (copy)') : '';
  $('template-category').value = prompt?.category || TEMPLATE_CATEGORIES[0];
  $('template-description').value = prompt?.description || '';
  $('template-prompt').value = prompt?.prompt || '';
  $('template-tags').value = (prompt?.tags || []).join(', ');
  $('template-editor-error').textContent = '';
  $('template-editor-form').dataset.original = JSON.stringify(templateEditorValue());
  $('template-editor').hidden = false;
  $('library-scrollbox').hidden = true;
  $('template-name').focus();
  $('template-editor').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function closeTemplateEditor(confirmDiscard = false) {
  const editor = $('template-editor');
  if (!editor || editor.hidden) return true;
  const dirty = JSON.stringify(templateEditorValue()) !== $('template-editor-form').dataset.original;
  if (confirmDiscard && dirty && !window.confirm('Discard your unsaved template changes?')) return false;
  editor.hidden = true;
  $('library-scrollbox').hidden = false;
  templateEditorId = null;
  templateEditorRevision = null;
  $('btn-new-template').focus({ preventScroll: true });
  return true;
}

async function savePersonalTemplate(event) {
  event.preventDefault();
  const button = $('btn-save-template');
  if (button.disabled) return;
  button.disabled = true;
  try {
    await changeLibrary({ operation: 'save', id: templateEditorId, expectedRevision: templateEditorRevision,
      template: templateEditorValue() });
    closeTemplateEditor();
    libraryScope = 'mine';
    marketplaceCurrentCategory = 'all';
    marketplaceLastQuery = '';
    $('inp-search-lib').value = '';
    $('marketplace-category-filter').value = 'all';
    await requestMarketplaceResults();
    showToast('Template saved.');
  } catch (error) { $('template-editor-error').textContent = error.message; }
  finally { button.disabled = false; }
}

async function exportBackup() {
  const data = await storageGet(['queue', 'history', 'settings', 'useDefaultTimer', 'savedTabQueues', 'templateLibrary']);
  const backup = {
    version: canUseChrome ? chrome.runtime.getManifest().version : '1.5.0',
    timestamp: new Date().toISOString(),
    queue: data.queue || [],
    history: data.history || [],
    savedTabQueues: data.savedTabQueues || [],
    templateLibrary: readTemplateLibrary(data.templateLibrary),
    settings: data.settings || {},
    useDefaultTimer: !!data.useDefaultTimer
  };

  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `qprompter_backup_${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importBackup(event) {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;

  try {
    const text = await file.text();
    const backup = JSON.parse(text);

    const values = readBackup(backup);
    if (!window.confirm('Restore this backup? Included queue, history and preferences will replace their current values. Saved queues are merged.')) return;
    await restoreData(values);
    await syncFullUI();
    showToast('Backup restored successfully.', 'success');
  } catch (err) {
    showToast('Failed to restore backup: ' + err.message, 'error');
  }
}

async function loadSavedQueues() {
  const select = $('saved-queue-select');
  if (!select) return;
  const previous = select.value;
  const { savedTabQueues = [] } = await storageGet(['savedTabQueues']);
  select.replaceChildren(new Option('Choose a saved queue', ''));
  savedTabQueues.forEach(saved => {
    select.add(new Option(`${saved.queue?.length || 0} prompts · ${new Date(saved.savedAt).toLocaleString()}`, archiveKey(saved)));
  });
  select.value = [...select.options].some(option => option.value === previous) ? previous : '';
  updateStatusDisplay();
}

async function restoreSavedQueue() {
  const value = $('saved-queue-select')?.value;
  if (!value) throw new Error('Choose a saved queue first.');
  const { savedTabQueues = [] } = await storageGet(['savedTabQueues']);
  const saved = savedTabQueues.find(entry => archiveKey(entry) === value);
  if (!saved) throw new Error('That saved queue is no longer available.');
  if ((activeQueue.length || activeHistory.length) && !window.confirm('Replace this tab’s queue and history with the saved work?')) return { cancelled: true };
  await restoreData({ queue: saved.queue, history: saved.history || [] });
  await syncFullUI();
  await switchTab('queue');
}

async function restoreData(backup) {
  if (canUseChrome) {
    const response = await sendRuntimeMessage({ type: 'RESTORE_BACKUP', backup, expected: { queueRevision, historyRevision } });
    if (response.error) throw new Error(response.error);
  } else {
    const values = readBackup(backup);
    if (values.savedTabQueues) values.savedTabQueues = mergeArchives(memoryStore.savedTabQueues || [], values.savedTabQueues);
    if (values.templateLibrary) values.templateLibrary = mergeTemplateLibraries(memoryStore.templateLibrary, values.templateLibrary);
    Object.assign(memoryStore, values);
  }
}

async function deleteSavedQueue() {
  const key = $('saved-queue-select').value;
  if (!key || !window.confirm('Delete this saved queue and its archived history?')) return { cancelled: true };
  if (canUseChrome) {
    const response = await sendRuntimeMessage({ type: 'DELETE_SAVED_QUEUE', key });
    if (response.error) throw new Error(response.error);
  } else memoryStore.savedTabQueues = (memoryStore.savedTabQueues || []).filter(saved => archiveKey(saved) !== key);
  await loadSavedQueues();
}
