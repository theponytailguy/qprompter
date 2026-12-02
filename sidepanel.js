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
  marketplaceUiState: { query: '', category: 'all' }
};

let activeQueue = [];
let activeLibrary = [];
let activeHistory = [];
let activeSettings = { ...DEFAULT_SETTINGS };
let activeStatus = 'IDLE';
let activeTab = 'queue';
let activeTargetTabId = null;
let activeTargetTabTitle = '';
let activePauseMessage = '';
let syncDebounce = null;
let timerHandle = null;
let toastHandle = null;
let dragSourceId = null;
let editingQueueId = null;
let editingQueueOriginalText = '';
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
let marketplaceRequestSeq = 0;
let marketplacePreviewId = null;
const MARKETPLACE_BATCH_SIZE = 20;

document.addEventListener('DOMContentLoaded', async () => {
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

function storageGet(keys) {
  return new Promise(resolve => {
    if (!canUseChrome) {
      const result = {};
      keys.forEach(key => { result[key] = memoryStore[key]; });
      resolve(result);
      return;
    }
    chrome.storage.local.get(keys, resolve);
  });
}

function storageSet(values) {
  if (!canUseChrome) {
    Object.assign(memoryStore, values);
    return Promise.resolve();
  }
  return new Promise(resolve => {
    chrome.storage.local.set(values, () => resolve());
  }).then(() => {
    if (Object.prototype.hasOwnProperty.call(values, 'queue')) {
      return sendRuntimeMessage({ type: 'QUEUE_UPDATE', prompts: values.queue }).then(() => undefined);
    }
    return undefined;
  });
}

function sendRuntimeMessage(message) {
  return new Promise(resolve => {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
      if (message.type === 'MARKETPLACE_STATUS') {
        resolve({
          type: 'MARKETPLACE_STATUS_RESPONSE',
          ready: true,
          categoryCounts: {
            'Writing & Content': 2,
            'Marketing & SEO': 1,
            'Social Media': 1,
            'Coding & Engineering': 1
          }
        });
        return;
      }
      if (message.type === 'MARKETPLACE_GET' || message.type === 'MARKETPLACE_SEARCH') {
        const mockPrompts = [
          {
            id: 'writing-001',
            name: 'Long-Form Blog Post Generator',
            description: 'Create a structured SEO-friendly blog post with headings, examples, and a clear conclusion.',
            category: 'Writing & Content',
            tags: ['blog', 'seo', 'article']
          },
          {
            id: 'writing-002',
            name: 'Newsletter Issue Builder',
            description: 'Draft a complete newsletter issue with subject lines, intro copy, sections, and CTA.',
            category: 'Writing & Content',
            tags: ['newsletter', 'email', 'content']
          },
          {
            id: 'marketing-001',
            name: 'SEO Cluster Planner',
            description: 'Plan pillar and cluster pages around a target topic.',
            category: 'Marketing & SEO',
            tags: ['seo', 'keyword', 'cluster']
          },
          {
            id: 'social-001',
            name: 'LinkedIn Authority Post',
            description: 'Write a professional post with insight, story, and discussion prompt.',
            category: 'Social Media',
            tags: ['linkedin', 'authority', 'post']
          },
          {
            id: 'coding-001',
            name: 'Bug Triage Assistant',
            description: 'Analyze a bug report and propose likely causes and fixes.',
            category: 'Coding & Engineering',
            tags: ['bug', 'debugging', 'engineering']
          }
        ];

        let filtered = mockPrompts;
        if (message.category && message.category !== 'all') {
          filtered = filtered.filter(p => p.category === message.category);
        }
        if (message.query) {
          const queryTokens = message.query.toLowerCase().split(/\s+/).filter(Boolean);
          if (queryTokens.length > 0) {
            filtered = filtered.filter(p => {
              const nameLower = p.name.toLowerCase();
              const descLower = p.description.toLowerCase();
              const catLower = p.category.toLowerCase();
              return queryTokens.every(token =>
                nameLower.includes(token) ||
                descLower.includes(token) ||
                catLower.includes(token) ||
                p.tags.some(t => t.toLowerCase().includes(token))
              );
            });
          }
        }

        resolve({
          type: 'MARKETPLACE_RESULTS',
          prompts: filtered
        });
        return;
      }
      if (message.type === 'MARKETPLACE_GET_ONE') {
        const details = {
          'writing-001': {
            id: 'writing-001',
            name: 'Long-Form Blog Post Generator',
            description: 'Create a structured SEO-friendly blog post with headings, examples, and a clear conclusion.',
            category: 'Writing & Content',
            prompt: 'Write a long-form blog post about {topic}. Include an engaging introduction, H2/H3 headings, practical examples, SEO keywords, a summary, and a clear call to action.'
          },
          'writing-002': {
            id: 'writing-002',
            name: 'Newsletter Issue Builder',
            description: 'Draft a complete newsletter issue with subject lines, intro copy, sections, and CTA.',
            category: 'Writing & Content',
            prompt: 'Create a newsletter issue for {audience} about {topic}. Include 5 subject lines, preview text, a warm intro, 3 content sections, and a concise CTA.'
          },
          'marketing-001': {
            id: 'marketing-001',
            name: 'SEO Cluster Planner',
            description: 'Plan pillar and cluster pages around a target topic.',
            category: 'Marketing & SEO',
            prompt: 'Create an SEO topic cluster for {topic}. Include pillar page angle, 12 cluster article ideas, target intent, keywords, and internal linking recommendations.'
          },
          'social-001': {
            id: 'social-001',
            name: 'LinkedIn Authority Post',
            description: 'Write a professional post with insight, story, and discussion prompt.',
            category: 'Social Media',
            prompt: 'Write a LinkedIn post about {topic}. Use a strong hook, personal insight, useful takeaway, short paragraphs, and a question that invites comments.'
          },
          'coding-001': {
            id: 'coding-001',
            name: 'Bug Triage Assistant',
            description: 'Analyze a bug report and propose likely causes and fixes.',
            category: 'Coding & Engineering',
            prompt: 'Analyze this bug report: {bug_report}. Identify likely root causes, reproduction steps, impacted areas, diagnostics, and a fix plan.'
          }
        };
        resolve({
          type: 'MARKETPLACE_DETAIL',
          prompt: details[message.id] || null
        });
        return;
      }
      resolve({ status: 'dev-mode' });
      return;
    }
    chrome.runtime.sendMessage(message, response => {
      if (chrome.runtime.lastError) {
        resolve({ status: 'error', error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { status: 'ok' });
    });
  });
}

function initializeTabs() {
  document.querySelector('.tab-scroller')?.addEventListener('click', async event => {
    const trigger = event.target.closest('.tab-trigger');
    if (!trigger) return;
    await switchTab(trigger.dataset.tab);
  });
}

async function switchTab(tabName) {
  if (!tabName || tabName === activeTab) {
    resetPaneScroll(tabName || activeTab);
    return;
  }

  const previousTab = activeTab;
  if (previousTab === 'library' && tabName !== 'library') cleanupMarketplace();
  activeTab = tabName;
  document.querySelectorAll('.tab-trigger').forEach(trigger => {
    const isActive = trigger.dataset.tab === tabName;
    trigger.classList.toggle('active', isActive);
    trigger.setAttribute('aria-selected', String(isActive));
  });

  const settingsBtn = $('settings-toggle-btn');
  if (settingsBtn) {
    settingsBtn.classList.toggle('active', tabName === 'settings');
  }

  document.querySelectorAll('.tab-pane').forEach(pane => {
    pane.classList.toggle('active', pane.id === `pane-${tabName}`);
  });

  resetPaneScroll(tabName);
  if (tabName === 'image') await applyImageModeToQueue();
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
    if (message.type === 'MARKETPLACE_RESULTS') applyMarketplaceResults(message);
  });
}

async function requestBackgroundState() {
  const response = await sendRuntimeMessage({ type: 'GET_STATE' });
  if (response && response.state) applyRunnerState(response.state);
}

async function applyRunnerState(state) {
  if (!state) return;
  if (Array.isArray(state.prompts)) activeQueue = state.prompts;
  if (state.isRunning) activeStatus = 'RUNNING';
  else if (state.isPaused) activeStatus = 'PAUSED';
  else if (activeStatus === 'RUNNING' || activeStatus === 'PAUSED') activeStatus = 'IDLE';
  
  activeTargetTabId = state.targetTabId ?? null;
  activePauseMessage = state.isPaused && activeTargetTabId == null ? state.lastError || '' : '';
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
    text.textContent = activeTargetTabTitle
      ? `Queue paused on: ${activeTargetTabTitle}`
      : activePauseMessage || 'Queue paused';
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
      let tabId = null;
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        tabId = tab?.id;
      } catch (_) {}
      return triggerBackground(action, { tabId });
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
  $('inp-file-import')?.addEventListener('change', processTXTImportFile);
  $('inp-img-file-import')?.addEventListener('change', processImageTXTImport);

  $('inp-search-lib')?.addEventListener('input', handleMarketplaceSearchInput);
  $('marketplace-category-filter')?.addEventListener('change', handleMarketplaceCategoryChange);
  $('inp-search-history')?.addEventListener('input', debounce(renderHistoryList, 120));

  $('btn-purge-history')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Removing', clearHistoryLogs, 'History cleared.');
  });

  $('btn-export-backup')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Exporting', exportBackup, 'Backup file downloaded.');
  });
  $('inp-import-backup')?.addEventListener('change', importBackup);

  $('theme-toggle-btn')?.addEventListener('click', event => {
    runButtonAction(event.currentTarget, 'Saving', toggleTheme, activeSettings.lightTheme ? 'Dark mode enabled.' : 'Light mode enabled.');
  });

  $('settings-toggle-btn')?.addEventListener('click', () => {
    switchTab('settings');
  });


  $('inp-img-waiter')?.addEventListener('change', event => {
    updateSettingField('waitResponse', event.target.checked, 'Smart Response Waiter saved.');
  });

  $('inp-image-mode')?.addEventListener('change', event => {
    if (event.target.checked) applyImageModeToQueue();
  });

  $('inp-use-default-timer')?.addEventListener('change', event => {
    updateSettingField('useDefaultTimer', event.target.checked, 'Queue timer preference saved.');
  });

  $('set-default-delay')?.addEventListener('change', event => {
    const value = parseInt(event.target.value, 10);
    if (Number.isFinite(value) && value > 0) {
      updateSettingField('defaultDelay', Math.max(30, value), 'Default gap saved.');
    } else {
      event.target.value = activeSettings.defaultDelay || 30;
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
  queueList?.addEventListener('click', handleQueueClick);
  queueList?.addEventListener('input', handleQueueEditInput);
  queueList?.addEventListener('keydown', handleQueueTextKeydown);
  queueList?.addEventListener('dragstart', handleDragStart);
  queueList?.addEventListener('dragover', handleDragOver);
  queueList?.addEventListener('dragleave', handleDragLeave);
  queueList?.addEventListener('drop', handleDrop);
  queueList?.addEventListener('dragend', handleDragEnd);

  $('library-scrollbox')?.addEventListener('click', handleLibraryClick);
  $('library-scrollbox')?.addEventListener('keydown', handleLibraryKeydown);
  $('history-scrollbox')?.addEventListener('click', handleHistoryClick);

  if (canUseChrome && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const keys = Object.keys(changes);
      if (keys.length === 1 && (keys[0] === 'nextPromptTime' || keys[0] === 'marketplaceUiState')) return;
      window.clearTimeout(syncDebounce);
      syncDebounce = window.setTimeout(syncFullUI, 120);
    });
  }
}

async function syncFullUI() {
  const data = await storageGet(['queue', 'history', 'settings', 'useDefaultTimer', 'status', 'queueRunnerState']);
  activeQueue = Array.isArray(data.queue) ? data.queue : [];
  activeHistory = Array.isArray(data.history) ? data.history : [];
  activeSettings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
  if (typeof data.useDefaultTimer === 'boolean') {
    activeSettings.useDefaultTimer = data.useDefaultTimer;
  }
  activeStatus = data.status || 'IDLE';
  activeTargetTabId = null;
  if (data.queueRunnerState) {
    if (Array.isArray(data.queueRunnerState.prompts)) activeQueue = data.queueRunnerState.prompts;
    if (data.queueRunnerState.isRunning) activeStatus = 'RUNNING';
    else if (data.queueRunnerState.isPaused) activeStatus = 'PAUSED';
    activeTargetTabId = data.queueRunnerState.targetTabId ?? null;
  }

  activePauseMessage = activeStatus === 'PAUSED' && activeTargetTabId == null
    ? data.queueRunnerState?.lastError || ''
    : '';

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
  if (activeTab === 'library') renderLibraryList();
  renderHistoryList();
  updateStatusDisplay();
  updateFooterStats();
  updateRunnerIndicator();
  loadSettingsInputs();

  const settingsBtn = $('settings-toggle-btn');
  if (settingsBtn) {
    settingsBtn.classList.toggle('active', activeTab === 'settings');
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
    if (successMessage) showToast(successMessage, 'success');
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

  activeQueue = [...activeQueue, {
    id: uid(),
    text: imageMode ? adjustTextForImageMode(rawText) : rawText,
    delay: queueTimer.delay,
    delayUnit: queueTimer.delayUnit,
    imageMode,
    status: 'pending'
  }];

  await storageSet({ queue: activeQueue });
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

  activeQueue = [...activeQueue, {
    id: uid(),
    text: adjustTextForImageMode(rawText),
    delay: queueTimer.delay,
    delayUnit: queueTimer.delayUnit,
    imageMode: true,
    status: 'pending'
  }];

  await storageSet({ queue: activeQueue });
  textInput.value = '';
  await switchTab('queue');
  renderQueueList();
  updateFooterStats();
}

async function processTXTImportFile(event) {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const text = await file.text();
  const lines = parsePromptLines(text);
  if (!lines.length) {
    showToast('No prompts found in that file.', 'error');
    return;
  }

  const queueTimer = resolveQueueTimer();
  const imported = lines.map(line => ({
    id: uid(),
    text: line,
    delay: queueTimer.delay,
    delayUnit: queueTimer.delayUnit,
    imageMode: false,
    status: 'pending'
  }));

  activeQueue = [...activeQueue, ...imported];
  await storageSet({ queue: activeQueue });
  renderQueueList();
  updateFooterStats();
  showToast(`${imported.length} prompt${imported.length === 1 ? '' : 's'} imported.`, 'success');
}

async function processImageTXTImport(event) {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const text = await file.text();
  const lines = parsePromptLines(text);
  if (!lines.length) {
    showToast('No image prompts found in that file.', 'error');
    return;
  }

  const queueTimer = resolveQueueTimer();
  const imported = lines.map(line => ({
    id: uid(),
    text: adjustTextForImageMode(line),
    delay: queueTimer.delay,
    delayUnit: queueTimer.delayUnit,
    imageMode: true,
    status: 'pending'
  }));

  activeQueue = [...activeQueue, ...imported];
  await storageSet({ queue: activeQueue });
  await switchTab('queue');
  renderQueueList();
  updateFooterStats();
  showToast(`${imported.length} image prompt${imported.length === 1 ? '' : 's'} imported.`, 'success');
}

function parsePromptLines(text) {
  return String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function parseDelayValue(value, fallback) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function hasCustomTimerSetting() {
  const parsed = parseInt(activeSettings.defaultDelay, 10);
  const changedFromBuiltIn = parsed !== BUILT_IN_QUEUE_TIMER.delay || activeSettings.defaultDelayUnit !== BUILT_IN_QUEUE_TIMER.delayUnit;
  return Number.isFinite(parsed) && parsed > 0 && (activeSettings.customTimerConfigured === true || changedFromBuiltIn);
}

function resolveQueueTimer() {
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
  const timer = resolveQueueTimer();

  if (toggle) toggle.checked = !!activeSettings.useDefaultTimer;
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
        labelSpan.textContent = 'Use Default Timer';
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
  activeQueue = [];
  await storageSet({ queue: [] });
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
    editingQueueOriginalText = '';
  }
  activeQueue = activeQueue.filter(item => item.id !== id);
  await storageSet({ queue: activeQueue });
  renderQueueList();
  updateFooterStats();
  showToast('Prompt removed.', 'success');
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
  activeQueue = nextQueue;
  await storageSet({ queue: activeQueue });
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
  activeQueue = nextQueue;
  await storageSet({ queue: activeQueue });
  renderQueueList();
  updateFooterStats();
}

async function requeueItem(text, imageMode) {
  const queueTimer = resolveQueueTimer();
  activeQueue = [...activeQueue, {
    id: uid(),
    text: imageMode ? adjustTextForImageMode(text) : text,
    delay: queueTimer.delay,
    delayUnit: queueTimer.delayUnit,
    imageMode: !!imageMode,
    status: 'pending'
  }];
  await storageSet({ queue: activeQueue });
  await switchTab('queue');
  renderQueueList();
  updateFooterStats();
  showToast('Added back to queue.', 'success');
}

async function clearHistoryLogs() {
  activeHistory = [];
  await storageSet({ history: [] });
  renderHistoryList();
}

async function updateSettingField(key, value, successMessage) {
  activeSettings = { ...activeSettings, [key]: value };
  if (key === 'defaultDelay') activeSettings.customTimerConfigured = true;
  const values = { settings: activeSettings };
  if (key === 'useDefaultTimer') values.useDefaultTimer = !!value;
  await storageSet(values);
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
  await updateSettingField('lightTheme', !activeSettings.lightTheme);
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

async function applyImageModeToQueue() {
  let changed = false;
  activeQueue = activeQueue.map(item => {
    if (item.status !== 'pending') return item;
    const adjusted = adjustTextForImageMode(item.text);
    if (adjusted !== item.text || !item.imageMode) changed = true;
    return { ...item, text: adjusted, imageMode: true };
  });
  if (!changed) return;
  await storageSet({ queue: activeQueue });
  renderQueueList();
  updateFooterStats();
  showToast('Pending queue prompts adjusted for Image Mode.', 'success');
}

function adjustTextForImageMode(text) {
  let output = String(text || '');
  output = output.replace(/```[a-z0-9_-]*\s*([\s\S]*?)```/gi, ' $1 ');
  output = output.replace(/`([^`]*)`/g, '$1');
  output = output.replace(/^#{1,6}\s*/gm, '');
  output = output.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '');
  output = output.replace(/^>\s*/gm, '');
  output = output.replace(/\b(?:write|draft|compose|summarize|explain|outline|analyze|review|rewrite|translate)\b(?:\s+(?:a|an|the|this|that))?\s*/gi, '');
  output = output.replace(/\b(?:generate|create)\s+(?:a|an|the)?\s*(?:report|essay|article|email|list|summary|outline|tweet|thread|blog post)\b/gi, '');
  output = output.replace(/\b(?:answer|respond to)\s+(?:the|this)?\s*/gi, '');
  output = output.split(/\n+/).map(part => part.trim()).filter(Boolean).join(', ');
  output = output.replace(/\s{2,}/g, ' ').trim();
  output = output.replace(/^image prompt:\s*/i, '').trim();
  output = output.replace(/^[,\s]+|[,\s]+$/g, '');
  if (!output) output = 'detailed visual concept';
  if (!/\b(8k|4k|hd|resolution|photorealistic|render|cinematic|illustration|art|photo|painting|lighting|composition)\b/i.test(output)) {
    output += ', highly detailed, high quality, balanced lighting';
  }
  return `Image prompt: ${output}`;
}

function renderQueueList() {
  const container = $('queue-scrollbox');
  if (!container) return;
  if (isQueueRunning() && editingQueueId) {
    editingQueueId = null;
    editingQueueOriginalText = '';
  }
  if (!activeQueue.length) {
    editingQueueId = null;
    editingQueueOriginalText = '';
    container.innerHTML = queueEmptyStateMarkup();
    return;
  }
  container.innerHTML = activeQueue.map((item, index) => queueCardMarkup(item, index)).join('');
  if (editingQueueId) focusQueueEditor(editingQueueId);
}

function queueCardMarkup(item, index) {
  const status = item.status || 'pending';
  const queueRunning = isQueueRunning();
  const canEdit = status === 'pending' && !queueRunning;
  const canRemove = !queueRunning;
  const stateLabel = status === 'running' ? 'sending' : status;
  const safeId = escapeHtml(item.id);
  const isEditing = editingQueueId === item.id;
  const notice = queueEditNotice?.id === item.id ? queueEditNotice.message : '';
  const saved = queueSaveFlashId === item.id;
  const promptBody = isEditing ? `
        <div class="prompt-edit-wrap">
          <textarea class="prompt-edit-area" data-edit-area data-id="${safeId}" spellcheck="false">${escapeHtml(item.text || '')}</textarea>
          <div class="prompt-edit-footer">
            <span class="prompt-edit-error" data-edit-error></span>
          </div>
        </div>
      ` : `
        <div class="prompt-item-text" data-prompt-text>${escapeHtml(item.text || '')}</div>
      `;
  const editAction = isEditing ? `
          <button class="btn-edit-action save" type="button" data-action="save-edit" data-id="${safeId}" title="Save edit" aria-label="Save prompt edit">&#10003;</button>
          <button class="btn-edit-action cancel" type="button" data-action="cancel-edit" data-id="${safeId}" title="Cancel edit" aria-label="Cancel prompt edit">&#10005;</button>
        ` : `
          <button class="btn-edit-prompt" type="button" data-action="edit" data-id="${safeId}" title="${isQueueRunning() ? 'Pause the queue to edit prompts.' : 'Edit prompt'}" aria-label="Edit prompt">&#9998;</button>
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
          <button class="btn-trash" type="button" data-action="delete" data-id="${safeId}" ${canRemove ? '' : 'disabled'} title="${canRemove ? 'Remove' : 'Pause the queue to remove prompts.'}" aria-label="Remove prompt">&times;</button>
        </div>
      </div>
      ${notice ? `<div class="prompt-inline-notice">${escapeHtml(notice)}</div>` : ''}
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

function renderLibraryList() {
  const container = $('library-scrollbox');
  if (!container) return;

  if (marketplaceLoading) {
    disconnectMarketplaceObserver();
    marketplaceRenderedCount = 0;
    container.innerHTML = marketplaceSkeletonMarkup();
    return;
  }

  if (!activeLibrary.length) {
    disconnectMarketplaceObserver();
    marketplaceRenderedCount = 0;
    const hasQuery = !!marketplaceLastQuery;
    container.innerHTML = emptyStateMarkup(hasQuery ? 'No matching templates' : 'No templates found', hasQuery ? 'Try a broader search term or another category.' : 'Templates will appear as soon as the Marketplace index is ready.');
    return;
  }

  disconnectMarketplaceObserver();
  marketplaceRenderedCount = 0;
  marketplacePreviewId = null;
  container.innerHTML = '';
  renderNextMarketplaceBatch();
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

function marketplaceCardMarkup(item) {
  const catClass = (item.category || 'general').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `
    <article class="lib-card prompt-card" data-id="${escapeHtml(item.id)}" tabindex="0" aria-label="Preview ${escapeHtml(item.name || 'template')}">
      <div class="lib-card-left">
        <div class="lib-card-icon-wrap cat-${catClass}">
          ${getCategoryIcon(item.category)}
        </div>
        <h3 class="lib-card-title">${escapeHtml(item.name || 'Untitled Template')}</h3>
      </div>
      <div class="lib-card-right">
        <span class="lib-cat-label-subtle">${escapeHtml(item.category || 'General')}</span>
        <svg class="chevron-icon" viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="6 9 12 15 18 9"></polyline>
        </svg>
      </div>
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

  container.innerHTML = items.map(({ item, sourceIndex }) => {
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
  }).join('');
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
  window.clearTimeout(marketplaceSearchDebounceTimer);
  marketplaceSearchDebounceTimer = window.setTimeout(() => {
    requestMarketplaceResults();
  }, 250);
}

function handleMarketplaceCategoryChange(event) {
  marketplaceCurrentCategory = event.target.value || 'all';
  window.clearTimeout(marketplaceSearchDebounceTimer);
  requestMarketplaceResults();
}

async function requestMarketplaceResults() {
  const query = ($('inp-search-lib')?.value || marketplaceLastQuery || '').trim();
  const category = $('marketplace-category-filter')?.value || marketplaceCurrentCategory || 'all';
  marketplaceLastQuery = query;
  marketplaceCurrentCategory = category;
  marketplaceLoading = true;
  renderLibraryList();
  const requestId = ++marketplaceRequestSeq;
  const start = performance.now();

  if (canUseChrome) {
    chrome.storage.local.set({ marketplaceUiState: { query, category } }, () => void chrome.runtime.lastError);
  } else {
    memoryStore.marketplaceUiState = { query, category };
  }

  const response = await sendRuntimeMessage(query
    ? { type: 'MARKETPLACE_SEARCH', query, category }
    : { type: 'MARKETPLACE_GET', category });

  if (requestId !== marketplaceRequestSeq) return;
  if (activeTab !== 'library') return;
  perfLogPopup('Marketplace message round-trip', start);
  if (!response || response.type !== 'MARKETPLACE_RESULTS') {
    marketplaceLoading = false;
    activeLibrary = [];
    renderLibraryList();
    showToast(response?.error || 'Marketplace results could not be loaded.', 'error');
    return;
  }
  applyMarketplaceResults(response);
}

function applyMarketplaceResults(response) {
  marketplaceLoading = false;
  activeLibrary = Array.isArray(response.prompts) ? response.prompts : [];
  renderLibraryList();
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
  document.querySelectorAll('.prompt-card').forEach(card => card.classList.remove('expanded'));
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

function handleQueueClick(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const id = button.dataset.id;
  if (button.dataset.action === 'edit') beginQueueEdit(id);
  if (button.dataset.action === 'save-edit') saveQueueEdit(id);
  if (button.dataset.action === 'cancel-edit') cancelQueueEdit();
  if (button.dataset.action === 'delete') deleteQueueItem(id);
  if (button.dataset.action === 'move-up') moveQueueItem(id, 'up');
  if (button.dataset.action === 'move-down') moveQueueItem(id, 'down');
  if (button.dataset.action === 'empty-import-txt') $('inp-file-import')?.click();
  if (button.dataset.action === 'empty-browse-templates') switchTab('library');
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
  editingQueueOriginalText = item.text || '';
  clearQueueTransientFeedback();
  renderQueueList();
}

function cancelQueueEdit() {
  editingQueueId = null;
  editingQueueOriginalText = '';
  renderQueueList();
}

async function saveQueueEdit(id) {
  if (editingQueueId !== id) return;
  const card = document.querySelector(`.prompt-item-card[data-id="${cssEscape(id)}"]`);
  const textarea = card?.querySelector('[data-edit-area]');
  const itemIndex = activeQueue.findIndex(entry => entry.id === id);
  if (!textarea || itemIndex === -1) return;

  const nextText = textarea.value.trim();
  if (!nextText) {
    setQueueEditError(card, 'Prompt cannot be empty');
    autoResizeQueueEditor(textarea);
    return;
  }

  activeQueue = activeQueue.map((item, index) => index === itemIndex ? { ...item, text: nextText } : item);
  editingQueueId = null;
  editingQueueOriginalText = '';
  queueSaveFlashId = id;
  window.clearTimeout(queueSaveFlashHandle);
  queueSaveFlashHandle = window.setTimeout(() => {
    queueSaveFlashId = null;
    renderQueueList();
  }, 1500);
  await storageSet({ queue: activeQueue });
  renderQueueList();
}

function handleQueueEditInput(event) {
  const textarea = event.target.closest('[data-edit-area]');
  if (!textarea) return;
  autoResizeQueueEditor(textarea);
  const card = textarea.closest('.prompt-item-card');
  setQueueEditError(card, '');
}

function handleQueueTextKeydown(event) {
  const textarea = event.target.closest('[data-edit-area]');
  if (!textarea) return;
  if (event.key === 'Enter' && event.ctrlKey) {
    event.preventDefault();
    saveQueueEdit(textarea.dataset.id);
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    cancelQueueEdit();
  }
}

function focusQueueEditor(id) {
  window.requestAnimationFrame(() => {
    const textarea = document.querySelector(`.prompt-item-card[data-id="${cssEscape(id)}"] [data-edit-area]`);
    if (!textarea) return;
    autoResizeQueueEditor(textarea);
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  });
}

function autoResizeQueueEditor(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.max(textarea.scrollHeight, 44)}px`;
}

function setQueueEditError(card, message) {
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
  const card = event.target.closest('.lib-card');
  if (!card) return;
  if (button?.dataset.action === 'preview-marketplace') {
    await previewMarketplacePrompt(button.dataset.id || card.dataset.id);
    return;
  }
  if (button?.dataset.action === 'use-marketplace') {
    await useMarketplacePrompt(button.dataset.id || card.dataset.id, button);
    return;
  }
  await previewMarketplacePrompt(card.dataset.id);
}

function handleLibraryKeydown(event) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const card = event.target.closest('.lib-card');
  if (!card) return;
  event.preventDefault();
  previewMarketplacePrompt(card.dataset.id);
}

async function previewMarketplacePrompt(id) {
  if (!id) return;
  const response = await sendRuntimeMessage({ type: 'MARKETPLACE_GET_ONE', id });
  if (!response || response.type !== 'MARKETPLACE_DETAIL' || !response.prompt) {
    showToast('Prompt preview could not be loaded.', 'error');
    return;
  }
  marketplacePreviewId = id;
  renderMarketplacePreview(response.prompt);
}

function renderMarketplacePreview(prompt) {
  document.querySelectorAll('.marketplace-preview-panel').forEach(panel => panel.remove());
  document.querySelectorAll('.prompt-card').forEach(card => card.classList.remove('expanded'));

  const card = document.querySelector(`.lib-card[data-id="${cssEscape(prompt.id)}"]`);
  if (!card) return;

  card.classList.add('expanded');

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
      <div class="marketplace-preview-actions">
        <button class="btn btn-accent btn-block" type="button" data-action="use-marketplace" data-id="${escapeHtml(prompt.id)}">
          <span class="btn-label">Use this template</span>
        </button>
      </div>
    </div>`);

  const panel = document.querySelector(`.marketplace-preview-panel[data-preview-id="${cssEscape(prompt.id)}"]`);
  panel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  
  const closePreview = () => {
    marketplacePreviewId = null;
    panel.remove();
    card.classList.remove('expanded');
  };

  panel?.querySelector('[data-action="close-preview"]')?.addEventListener('click', closePreview, { once: true });
  panel?.querySelector('[data-action="use-marketplace"]')?.addEventListener('click', event => {
    useMarketplacePrompt(prompt.id, event.currentTarget);
  });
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

    const promptText = response.prompt.prompt;
    const placeholders = parsePlaceholders(promptText);

    if (placeholders.length > 0) {
      renderPlaceholderForm(response.prompt, placeholders, button);
    } else {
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

      activeQueue = [...activeQueue, queueItem];
      await storageSet({ queue: activeQueue });
      showToast(`${response.prompt.name || 'Prompt'} added to queue.`, 'success');
      await requestBackgroundState();
    }
  } catch (error) {
    showToast(error.message || 'Prompt could not be added.', 'error');
  } finally {
    if (label && original) label.textContent = original;
    if (button) button.disabled = false;
  }
}

async function handleHistoryClick(event) {
  const requeueBtn = event.target.closest('button[data-action="requeue-history"]');
  if (requeueBtn) {
    const item = activeHistory[parseInt(requeueBtn.dataset.index, 10)];
    if (item) requeueItem(item.text, item.imageMode);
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
      activeHistory.splice(index, 1);
      await storageSet({ history: activeHistory });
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
    startButton.disabled = isRunning;
    startButton.querySelector('.btn-label').textContent = isPaused ? 'Resume' : 'Start';
  }
  if (pauseButton && !pauseButton.classList.contains('is-loading')) pauseButton.disabled = !isRunning;
  if (stopButton && !stopButton.classList.contains('is-loading')) stopButton.disabled = !isRunning && !isPaused;
  if (clearButton && !clearButton.classList.contains('is-loading')) {
    clearButton.disabled = isRunning;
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
  if (delay) delay.value = activeSettings.defaultDelay || 30;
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
  const regex = /\{([^{}]+)\}/g;
  const matches = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    const name = match[1].trim();
    if (!matches.includes(name)) {
      matches.push(name);
    }
  }
  return matches;
}

function renderPlaceholderForm(prompt, placeholders, triggerButton) {
  document.querySelectorAll('.placeholder-form-panel').forEach(el => el.remove());

  const previewPanel = triggerButton.closest('.marketplace-preview-panel');
  const card = triggerButton.closest('.lib-card');

  const fieldsHtml = placeholders.map(name => `
    <div class="form-group">
      <label for="inp-placeholder-${escapeHtml(name)}">${escapeHtml(name)}</label>
      <input type="text" id="inp-placeholder-${escapeHtml(name)}" class="inp-placeholder" placeholder="Enter value for ${escapeHtml(name)}..." required>
    </div>
  `).join('');

  const formHtml = `
    <div class="placeholder-form-panel" data-prompt-id="${escapeHtml(prompt.id)}">
      <div class="placeholder-form-head">
        <strong>Customize Variables</strong>
        <button class="btn-edit-action cancel" type="button" data-action="close-form" aria-label="Cancel">&times;</button>
      </div>
      <form id="placeholder-customization-form">
        <div class="placeholder-fields-container">
          ${fieldsHtml}
        </div>
        <div class="placeholder-form-actions">
          <button class="btn btn-accent btn-small" type="submit">
            <span class="btn-label">Queue Prompt</span>
          </button>
          <button class="btn btn-ghost btn-small" type="button" data-action="close-form">
            <span class="btn-label">Cancel</span>
          </button>
        </div>
      </form>
    </div>
  `;

  if (previewPanel) {
    previewPanel.insertAdjacentHTML('afterend', formHtml);
    previewPanel.style.display = 'none';
  } else if (card) {
    card.insertAdjacentHTML('afterend', formHtml);
  } else {
    $('library-scrollbox')?.prepend(formHtml);
  }

  const formPanel = document.querySelector(`.placeholder-form-panel[data-prompt-id="${cssEscape(prompt.id)}"]`);
  formPanel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const closeForm = () => {
    formPanel.remove();
    if (previewPanel) {
      previewPanel.style.display = '';
    }
  };

  formPanel.querySelectorAll('[data-action="close-form"]').forEach(btn => {
    btn.addEventListener('click', closeForm);
  });

  formPanel.querySelector('#placeholder-customization-form').addEventListener('submit', async (e) => {
    e.preventDefault();

    let customizedText = prompt.prompt;
    placeholders.forEach(name => {
      const input = formPanel.querySelector(`#inp-placeholder-${cssEscape(name)}`);
      const val = input ? input.value.trim() : '';
      customizedText = customizedText.replaceAll(`{${name}}`, val);
    });

    const queueTimer = resolveQueueTimer();
    const queueItem = {
      id: `marketplace-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      text: customizedText,
      delay: queueTimer.delay,
      delayUnit: queueTimer.delayUnit,
      imageMode: prompt.category === 'Image Generation',
      status: 'pending'
    };

    activeQueue = [...activeQueue, queueItem];
    await storageSet({ queue: activeQueue });

    formPanel.remove();
    if (previewPanel) {
      previewPanel.remove();
    }
    document.querySelectorAll('.prompt-card').forEach(c => c.classList.remove('expanded'));

    showToast(`${prompt.name || 'Prompt'} added to queue.`, 'success');
    await requestBackgroundState();
    await switchTab('queue');
  });
}

async function exportBackup() {
  const data = await storageGet(['queue', 'history', 'settings', 'useDefaultTimer']);
  const backup = {
    version: '1.2.0',
    timestamp: new Date().toISOString(),
    queue: data.queue || [],
    history: data.history || [],
    settings: data.settings || {},
    useDefaultTimer: !!data.useDefaultTimer
  };

  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `qprompter_backup_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

async function importBackup(event) {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;

  try {
    const text = await file.text();
    const backup = JSON.parse(text);

    if (!backup || typeof backup !== 'object') {
      throw new Error('Invalid backup file structure.');
    }

    const updates = {};
    if (Array.isArray(backup.queue)) updates.queue = backup.queue;
    if (Array.isArray(backup.history)) updates.history = backup.history;
    if (backup.settings && typeof backup.settings === 'object') {
      updates.settings = { ...DEFAULT_SETTINGS, ...backup.settings };
    }
    if (typeof backup.useDefaultTimer === 'boolean') {
      updates.useDefaultTimer = backup.useDefaultTimer;
    }

    await storageSet(updates);
    await syncFullUI();
    showToast('Backup restored successfully.', 'success');
  } catch (err) {
    showToast('Failed to restore backup: ' + err.message, 'error');
  }
}
