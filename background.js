import { ALL_PROMPTS, MARKETPLACE_VERSION } from './prompts-library.js';

/**
 * Qprompter — Background Service Worker v1.2.0
 *
 * BACKGROUND PERSISTENCE ARCHITECTURE
 * ─────────────────────────────────────
 * MV3 service workers are terminated by Chrome after ~30 s of inactivity.
 * We survive this in three complementary layers:
 *
 *   Layer 1 — chrome.alarms (primary scheduler)
 *     All delays (even 5 s) are scheduled via chrome.alarms. Alarms persist
 *     on disk and wake the SW from a dead state. No setTimeout is ever used
 *     for queue scheduling.
 *
 *   Layer 2 - periodic keepalive alarm
 *     While the queue is RUNNING a lightweight periodic alarm refreshes state.
 *     Prompt dispatch still relies on durable alarms, so the service worker
 *     can idle normally while scheduled queue work continues.
 *
 *   Layer 3 — chrome.storage.session (transient lock)
 *     The processing lock and network counters live in session storage so
 *     they survive SW sleep/wake cycles within a browser session but are
 *     automatically cleared on Chrome restart (avoiding phantom locks).
 *
 *   Recovery — chrome.runtime.onStartup
 *     If Chrome restarts, its old tab IDs are no longer valid. Recover
 *     interrupted items and pause until the user selects a chat and resumes.
 */

// ── Constants ──────────────────────────────────────────────────────────────
const ALARM_NEXT         = 'qprompter_next_prompt';
const ALARM_SAFETY       = 'qprompter_safety_timeout';
const ALARM_RETRY_TAB    = 'qprompter_retry_find_tab';
const ALARM_KEEPALIVE    = 'keepAlive';
const SESSION_LOCK       = 'qprompter_processing_lock';
const SESSION_READY      = 'qprompter_browser_session_ready';
const SESSION_REQUESTS   = 'qprompter_active_requests';
const SAFETY_TIMEOUT_MIN = 5;          // minutes before we force-advance the queue
const MIN_ALARM_DELAY_SEC = 30;        // packed MV3 extensions clamp alarms below 30s
const MAX_RETRY_ATTEMPTS = 1;
const INJECTION_BACKOFF_DELAYS_MS = [500, 1500, 3000];
const DISPATCH_TIMEOUT_MS = 15_000;
const STUCK_ITEM_MS      = 300_000;    // 5 min — how long "running" may sit before reset
const KEEPALIVE_PORT     = 'qprompter_keepalive';
const RESTART_PAUSE_MESSAGE = 'Chrome restarted. Check your last chat, then open the intended chat and select Resume.';
const DEV_MODE           = false;

const queueState = {
  prompts: [],
  currentIndex: 0,
  isRunning: false,
  isPaused: false,
  timerDelay: 5000,
  timerId: null,
  targetTabId: null,
  lastError: ''
};

let marketplacePrompts = [];
let marketplacePromptMap = new Map();
let marketplaceSearchIndex = {};
let marketplaceCategoryCounts = {};
let marketplaceReady = false;
let marketplaceInitPromise = null;
let marketplaceBadgeTimer = null;
let nextPromptTimeout = null;
let cachedTargetTabId = null;
let localIsNetworkStreaming = false;
let activeRequestCount = 0;
let startupRecovery = null;

// ── Side Panel setup ───────────────────────────────────────────────────────
//
// WHY this pattern:
//
//   ATTEMPT 1 (broken):
//     onClicked → await setOptions() → open()
//     Chrome's gesture context is consumed by the first `await`. open() fails.
//
//   ATTEMPT 2 (broken):
//     setPanelBehavior({ openPanelOnActionClick: true }) + onClicked → setOptions()
//     setPanelBehavior suppresses onClicked entirely per Chrome docs. The
//     tab-scoping setOptions() call is dead code; panel opens globally.
//
//   ATTEMPT 3 (broken):
//     onClicked → setOptions() [no await] → open()
//     setOptions() dispatches an IPC to the browser process even without await.
//     Chrome's strict gesture-context check considers this "activity before open()"
//     and rejects the open() call with the same user-gesture error.
//
//   CORRECT PATTERN:
//     • Call setOptions() at service-worker top level (runs once on SW start,
//       before any user click). The path/enabled state is committed to the
//       browser before the first click arrives.
//     • onClicked contains ONLY open({ tabId }). No prior API calls, no await.
//       The gesture context is fully intact.
//     • Tab-scoping is preserved: open({ tabId }) tells Chrome to attach the
//       panel to that specific tab only. Chrome hides it on other tabs and
//       restores it when the user returns — this IS tab-specific behavior.
//
if (chrome.sidePanel) {
  // ── Tab-scoped open via toolbar icon click ───────────────────────────────
  // We do NOT use setPanelBehavior({ openPanelOnActionClick: true }) to prevent 
  // the panel from sticking globally. Instead, we open it specifically for the 
  // current tabId, preserving the user gesture by calling open() synchronously.
  chrome.action.onClicked.addListener((tab) => {
    chrome.sidePanel.open({ tabId: tab.id })
      .catch(err => console.error('[Qprompter] sidePanel.open failed:', err));
  });
}

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command === 'open_side_panel') {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs && tabs[0]) {
          const tab = tabs[0];
          chrome.sidePanel.open({ tabId: tab.id })
            .catch(err => console.error('[Qprompter] open via command failed:', err));
        }
      });
    }
  });
}


// Sync cachedTargetTabId and localIsNetworkStreaming with local storage on startup
chrome.storage.local.get(['currentTabId', 'isNetworkStreaming'], (data) => {
  cachedTargetTabId = data.currentTabId ?? null;
  localIsNetworkStreaming = !!data.isNetworkStreaming;
});

// Update caches on storage updates
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') {
    if (changes.currentTabId) {
      cachedTargetTabId = changes.currentTabId.newValue ?? null;
    }
    if (changes.isNetworkStreaming) {
      localIsNetworkStreaming = !!changes.isNetworkStreaming.newValue;
    }
  }
});

// ── Session-state helpers ──────────────────────────────────────────────────
// All in chrome.storage.session so they survive SW sleep within a browser
// session but are wiped on Chrome restart (no phantom locks after reboot).

async function getLock()     { const s = await chrome.storage.session.get(SESSION_LOCK);     return !!s[SESSION_LOCK]; }
async function setLock(v)    { await chrome.storage.session.set({ [SESSION_LOCK]: v }); }
function getRequests() { return activeRequestCount; }
function setRequests(n) { activeRequestCount = n; }

function computeCurrentIndex(prompts) {
  const runningIndex = prompts.findIndex(item => item.status === 'running');
  if (runningIndex >= 0) return runningIndex;
  const pendingIndex = prompts.findIndex(item => (item.status || 'pending') === 'pending');
  return pendingIndex >= 0 ? pendingIndex : prompts.length;
}

function computeTimerDelay(settings = {}, prompt = {}) {
  const rawDelay = prompt.delay != null ? prompt.delay : (settings.defaultDelay || MIN_ALARM_DELAY_SEC);
  const delayUnit = prompt.delay != null ? prompt.delayUnit : settings.defaultDelayUnit;
  const seconds = delayUnit === 'minutes' ? rawDelay * 60 : rawDelay;
  return Math.max(MIN_ALARM_DELAY_SEC, seconds) * 1000;
}

function sanitizeQueueRunnerState() {
  return {
    prompts: queueState.prompts,
    currentIndex: queueState.currentIndex,
    isRunning: queueState.isRunning,
    isPaused: queueState.isPaused,
    timerDelay: queueState.timerDelay,
    timerId: null,
    targetTabId: queueState.targetTabId ?? null,
    lastError: queueState.lastError || ''
  };
}

async function refreshQueueRunnerState() {
  const data = await chrome.storage.local.get(['queue', 'settings', 'status', 'currentTabId', 'queueRunnerState']);
  const prompts = Array.isArray(data.queue) ? data.queue : [];
  const status = data.status || (data.queueRunnerState?.isPaused ? 'PAUSED' : data.queueRunnerState?.isRunning ? 'RUNNING' : 'IDLE');
  const currentPrompt = prompts[computeCurrentIndex(prompts)] || prompts[0] || {};
  queueState.prompts = prompts;
  queueState.currentIndex = computeCurrentIndex(prompts);
  queueState.isRunning = status === 'RUNNING';
  queueState.isPaused = status === 'PAUSED';
  queueState.timerDelay = computeTimerDelay(data.settings || {}, currentPrompt);
  queueState.timerId = null;
  queueState.targetTabId = data.currentTabId ?? null;
  queueState.lastError = data.queueRunnerState?.lastError || '';
  return sanitizeQueueRunnerState();
}

async function persistQueueRunnerState(extra = {}) {
  if (extra.lastError !== undefined) queueState.lastError = extra.lastError;
  if (extra.targetTabId !== undefined) queueState.targetTabId = extra.targetTabId;
  const state = sanitizeQueueRunnerState();
  await chrome.storage.local.set({ queueRunnerState: state });
  return state;
}

async function publishQueueState(extra = {}) {
  await refreshQueueRunnerState();
  const state = await persistQueueRunnerState(extra);
  broadcastRuntimeMessage({ type: 'STATE_UPDATE', state });
  return state;
}

function broadcastRuntimeMessage(message) {
  try {
    chrome.runtime.sendMessage(message, () => void chrome.runtime.lastError);
  } catch (_) {}
}

async function restoreQueueRunnerState() {
  const data = await chrome.storage.local.get(['queueRunnerState', 'queue', 'settings', 'status', 'currentTabId']);
  const saved = data.queueRunnerState || {};
  const status = data.status || (saved.isPaused ? 'PAUSED' : saved.isRunning ? 'RUNNING' : 'IDLE');
  queueState.prompts = Array.isArray(data.queue) ? data.queue : (saved.prompts || []);
  queueState.currentIndex = Number.isFinite(saved.currentIndex) ? saved.currentIndex : computeCurrentIndex(queueState.prompts);
  queueState.isRunning = status === 'RUNNING';
  queueState.isPaused = status === 'PAUSED';
  queueState.timerDelay = Number.isFinite(saved.timerDelay) ? saved.timerDelay : computeTimerDelay(data.settings || {}, queueState.prompts[queueState.currentIndex] || {});
  queueState.timerId = null;
  queueState.targetTabId = data.currentTabId ?? null;
  queueState.lastError = saved.lastError || '';
  await persistQueueRunnerState();
  if (queueState.isRunning) {
    if (data.settings?.enableBackgroundMode !== false) {
      await startKeepAlive();
    }
    chrome.alarms.create(ALARM_NEXT, { delayInMinutes: MIN_ALARM_DELAY_SEC / 60 });
  }
  updateBadge();
  return sanitizeQueueRunnerState();
}

function perfLog(label, startTime) {
  if (!DEV_MODE) return;
  console.log(`[Qprompter Perf] ${label}: ${Date.now() - startTime}ms`);
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .filter(token => token.length > 2);
}

function buildSearchIndex(prompts) {
  const index = {};
  prompts.forEach(prompt => {
    const tokens = tokenize(`${prompt.name} ${prompt.description} ${(prompt.tags || []).join(' ')} ${prompt.prompt}`);
    tokens.forEach(token => {
      if (!index[token]) index[token] = [];
      if (!index[token].includes(prompt.id)) index[token].push(prompt.id);
    });
  });
  return index;
}

function trimMarketplacePrompt(prompt) {
  return {
    id: prompt.id,
    name: prompt.name,
    description: prompt.description,
    category: prompt.category,
    tags: Array.isArray(prompt.tags) ? prompt.tags : []
  };
}

function hydrateMarketplaceMemory(index = null) {
  marketplacePrompts = ALL_PROMPTS;
  marketplacePromptMap = new Map(ALL_PROMPTS.map(prompt => [prompt.id, prompt]));
  marketplaceSearchIndex = index || buildSearchIndex(ALL_PROMPTS);
  marketplaceCategoryCounts = ALL_PROMPTS.reduce((counts, prompt) => {
    counts[prompt.category] = (counts[prompt.category] || 0) + 1;
    return counts;
  }, {});
  marketplaceReady = true;
}

async function initMarketplace(options = {}) {
  if (marketplaceInitPromise) return marketplaceInitPromise;
  marketplaceInitPromise = (async () => {
    const start = Date.now();
    const cached = await chrome.storage.local.get([
      'marketplaceIndex',
      'marketplaceSearchIndex',
      'marketplaceReady',
      'marketplaceVersion'
    ]);

    if (
      cached.marketplaceReady === true &&
      cached.marketplaceVersion === MARKETPLACE_VERSION &&
      cached.marketplaceIndex &&
      cached.marketplaceSearchIndex
    ) {
      hydrateMarketplaceMemory(cached.marketplaceSearchIndex);
      perfLog('Marketplace cache restore', start);
      return marketplaceStatusPayload();
    }

    const indexStart = Date.now();
    const nextSearchIndex = buildSearchIndex(ALL_PROMPTS);
    perfLog('Search index build', indexStart);
    hydrateMarketplaceMemory(nextSearchIndex);

    await chrome.storage.local.set({
      marketplaceIndex: ALL_PROMPTS.map(trimMarketplacePrompt),
      marketplaceSearchIndex,
      marketplaceReady: true,
      marketplaceVersion: MARKETPLACE_VERSION,
      marketplaceCategoryCounts
    });

    perfLog('Marketplace initialization', start);
    if (options.showBadge) showMarketplaceReadyBadge();
    broadcastRuntimeMessage(marketplaceStatusPayload());
    return marketplaceStatusPayload();
  })().finally(() => {
    marketplaceInitPromise = null;
  });
  return marketplaceInitPromise;
}

async function ensureMarketplaceReady() {
  if (!marketplaceReady) await initMarketplace();
}

function marketplaceStatusPayload() {
  return {
    type: 'MARKETPLACE_STATUS_RESPONSE',
    ready: marketplaceReady,
    totalPrompts: marketplacePrompts.length || ALL_PROMPTS.length,
    categoryCounts: marketplaceCategoryCounts
  };
}

function filterMarketplaceByCategory(prompts, category = 'all') {
  if (!category || category === 'all') return prompts;
  return prompts.filter(prompt => prompt.category === category);
}

function marketplaceResultsPayload(prompts, total = marketplacePrompts.length) {
  return {
    type: 'MARKETPLACE_RESULTS',
    prompts: prompts.map(trimMarketplacePrompt),
    total,
    filtered: prompts.length
  };
}

async function getMarketplaceResults(category = 'all') {
  await ensureMarketplaceReady();
  const start = Date.now();
  const prompts = filterMarketplaceByCategory(marketplacePrompts, category);
  perfLog('Marketplace get response', start);
  return marketplaceResultsPayload(prompts);
}

async function searchMarketplace(query = '', category = 'all') {
  await ensureMarketplaceReady();
  const start = Date.now();
  const tokens = tokenize(query);
  if (!tokens.length) return getMarketplaceResults(category);

  const idSets = tokens
    .map(token => marketplaceSearchIndex[token] || [])
    .filter(ids => ids.length > 0)
    .map(ids => new Set(ids));

  if (!idSets.length) {
    perfLog('Marketplace search response', start);
    return marketplaceResultsPayload([], marketplacePrompts.length);
  }

  const [firstSet, ...restSets] = idSets;
  const matchedIds = [...firstSet].filter(id => restSets.every(set => set.has(id)));
  const prompts = filterMarketplaceByCategory(
    matchedIds.map(id => marketplacePromptMap.get(id)).filter(Boolean),
    category
  );

  perfLog('Marketplace search response', start);
  return marketplaceResultsPayload(prompts, marketplacePrompts.length);
}

async function getMarketplacePrompt(id) {
  await ensureMarketplaceReady();
  return {
    type: 'MARKETPLACE_DETAIL',
    prompt: marketplacePromptMap.get(id) || null
  };
}

async function useMarketplacePrompt(id) {
  await ensureMarketplaceReady();
  const prompt = marketplacePromptMap.get(id);
  if (!prompt) {
    return { type: 'MARKETPLACE_USED', success: false, promptName: '' };
  }

  const data = await chrome.storage.local.get(['queue']);
  const queue = Array.isArray(data.queue) ? data.queue : [];
  const queueItem = {
    id: `marketplace-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    text: prompt.prompt,
    delay: MIN_ALARM_DELAY_SEC,
    delayUnit: 'seconds',
    imageMode: prompt.category === 'Image Generation',
    status: 'pending'
  };
  const nextQueue = [...queue, queueItem];
  await chrome.storage.local.set({ queue: nextQueue });
  queueState.prompts = nextQueue;
  queueState.currentIndex = computeCurrentIndex(nextQueue);
  await publishQueueState();

  return {
    type: 'MARKETPLACE_USED',
    success: true,
    promptName: prompt.name
  };
}

function showMarketplaceReadyBadge() {
  if (!chrome.action) return;
  if (marketplaceBadgeTimer) clearTimeout(marketplaceBadgeTimer);
  chrome.action.setBadgeText({ text: '✓' });
  chrome.action.setBadgeBackgroundColor({ color: '#22C55E' });
  marketplaceBadgeTimer = setTimeout(() => {
    marketplaceBadgeTimer = null;
    updateBadge();
  }, 3000);
}

// ── Storage bootstrap ──────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(() => {

  initMarketplace({ showBadge: true }).catch(err => console.warn('[Qprompter] Marketplace init failed:', err.message));
  chrome.storage.local.get(['queue','history','library','settings','status','queueRunnerState'], (result) => {
    const updates = {};
    if (!result.queue)    updates.queue   = [];
    if (!result.history)  updates.history = [];
    if (!result.library)  updates.library = getInitialLibrary();
    else {
      const existingIds = new Set(result.library.map(item => item.id));
      const missing = getInitialLibrary().filter(item => !existingIds.has(item.id));
      if (missing.length > 0) updates.library = [...result.library, ...missing];
    }
    if (!result.status)   updates.status  = 'IDLE';
    if (!result.queueRunnerState) {
      updates.queueRunnerState = sanitizeQueueRunnerState();
    }
    if (!result.settings) {
      updates.settings = {
        defaultDelay:         MIN_ALARM_DELAY_SEC,
        defaultDelayUnit:     'seconds',
        defaultRepeat:        1,
        // default false: Smart Response Waiter off by default
        waitResponse:         false,
        enableBackgroundMode: true,
        showTimer:            true,
        autoScroll:           true,
        persistQueue:         true,
        retryFailed:          false,
        pauseNoTab:           true,
        autoDetectTab:        true,
        preferActive:         true,
        showNotification:     true,
        clearOnComplete:      false,
        lightTheme:           false
      };
    } else if (result.settings.pauseNoTab === undefined) {
      updates.settings = { ...result.settings, pauseNoTab: true };
    }
    chrome.storage.local.set(updates, () => {
      restoreQueueRunnerState().catch(() => {});
    });
  });
});

// ── Startup recovery ───────────────────────────────────────────────────────
// Unlike a service worker wake, a full browser restart invalidates tab IDs.
chrome.runtime.onStartup.addListener(() => {
  ensureBrowserSession().catch(error => console.error('[Qprompter] Startup recovery failed:', error));
  initMarketplace({ showBadge: true }).catch(error => console.warn('[Qprompter] Marketplace init failed:', error.message));
});

// Session storage survives service worker sleep, but is empty after Chrome
// restarts. Validate it before processing any alarm or queue command, even
// when the worker is first activated by a message rather than onStartup.
function ensureBrowserSession() {
  startupRecovery ??= (async () => {
    const ready = await chrome.storage.session.get(SESSION_READY);
    if (ready[SESSION_READY]) return;
    await recoverAfterBrowserRestart();
    await chrome.storage.session.set({ [SESSION_READY]: true });
  })().catch(error => {
    startupRecovery = null;
    throw error;
  });
  return startupRecovery;
}

async function recoverAfterBrowserRestart() {
  const data = await chrome.storage.local.get(['status', 'queueRunnerState']);
  const status = data.status ||
    (data.queueRunnerState?.isPaused ? 'PAUSED' : data.queueRunnerState?.isRunning ? 'RUNNING' : 'IDLE');

  if (status === 'RUNNING' || status === 'PAUSED') {
    await pauseAutomation({ clearTarget: true, lastError: RESTART_PAUSE_MESSAGE });
  } else {
    await chrome.storage.local.set({ currentTabId: null, isNetworkStreaming: false });
    await restoreQueueRunnerState();
  }
}

// ── Keepalive port handler ─────────────────────────────────────────────────
// Background-mode heartbeat. Durable prompt scheduling still uses ALARM_NEXT.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== KEEPALIVE_PORT) return;
  console.log('[Qprompter] Keepalive port connected — SW will not be terminated.');
  port.onDisconnect.addListener(() => {
    console.log('[Qprompter] Keepalive port disconnected.');
  });
});

// ── Alarm dispatcher ───────────────────────────────────────────────────────
chrome.alarms.onAlarm.addListener(async (alarm) => {
  await ensureBrowserSession();
  console.log('[Qprompter] Alarm fired:', alarm.name);

  if (alarm.name === ALARM_NEXT) {
    await processNextPrompt();
    return;
  }

  if (alarm.name === ALARM_SAFETY) {
    // NOTIFY_GENERATION_COMPLETE was never received within the safety window.
    // Force-advance the queue so it never hangs forever.
    console.warn('[Qprompter] Safety timeout — forcing generation-complete.');
    await handleGenerationComplete(null, { forced: true });
    return;
  }

  if (alarm.name === ALARM_RETRY_TAB) {
    // We previously couldn't find an AI tab. Try again.
    const data = await chrome.storage.local.get(['status']);
    if (data.status === 'RUNNING') await processNextPrompt();
    return;
  }

  if (alarm.name === ALARM_KEEPALIVE) {
    await refreshQueueRunnerState();
    if (queueState.isRunning) {
      await persistQueueRunnerState();
      // Revive offscreen keepalive if it got closed or zombified
      if (!(await isOffscreenDocumentOpen())) {
        console.warn('[Qprompter] Keep-alive alarm detected missing offscreen document. Reviving.');
        await startKeepAlive();
      }
    }
    return;
  }
});

// ── Message hub ────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handle = async () => {
    await ensureBrowserSession();
    switch (message.type || message.action) {
      case 'QUEUE_START':
      case 'START_QUEUE':   await startQueue(message.tabId);       return { status: 'started', state: sanitizeQueueRunnerState() };
      case 'QUEUE_PAUSE':
      case 'PAUSE_QUEUE':   await pauseQueue();       return { status: 'paused', state: sanitizeQueueRunnerState() };
      case 'QUEUE_STOP':
      case 'STOP_QUEUE':    await stopQueue();        return { status: 'stopped', state: sanitizeQueueRunnerState() };
      case 'QUEUE_RESUME':
      case 'RESUME_QUEUE':  await resumeQueue(message.tabId);      return { status: 'resumed', state: sanitizeQueueRunnerState() };
      case 'QUEUE_UPDATE':  await updateQueueFromPopup(message.prompts || []); return { status: 'updated', state: sanitizeQueueRunnerState() };
      case 'TIMER_UPDATE':  await updateTimerFromPopup(message.delay); return { status: 'updated', state: sanitizeQueueRunnerState() };
      case 'GET_STATE':     return { status: 'ok', state: await publishQueueState() };
      case 'MARKETPLACE_STATUS': return await initMarketplace();
      case 'MARKETPLACE_GET': return await getMarketplaceResults(message.category || 'all');
      case 'MARKETPLACE_SEARCH': return await searchMarketplace(message.query || '', message.category || 'all');
      case 'MARKETPLACE_GET_ONE': return await getMarketplacePrompt(message.id);
      case 'MARKETPLACE_USE': return await useMarketplacePrompt(message.id);
      case 'NOTIFY_GENERATION_COMPLETE':
        await handleGenerationComplete(sender.tab?.id ?? null);
        return { status: 'acknowledged' };
      case 'CONTENT_SCRIPT_ERROR':
        await handlePromptFailed(message.error, sender.tab?.id ?? null);
        return { status: 'notified' };
      case 'OFFSCREEN_HEARTBEAT':
        // Offscreen document pings every 20s to keep SW event loop active.
        // Refresh state so the SW has fresh queue data if it was sleeping.
        await refreshQueueRunnerState();
        return { status: 'alive' };
      default:
        return { status: 'unknown_action' };
    }
  };
  handle().then(sendResponse).catch(err => sendResponse({ status: 'error', error: err.message }));
  return true;
});

// ── Automation controls ────────────────────────────────────────────────────
async function startQueue(tabId) {
  await refreshQueueRunnerState();
  if (queueState.isRunning) return publishQueueState();
  await startAutomation(tabId);
  return publishQueueState();
}

async function pauseQueue() {
  await pauseAutomation();
  return publishQueueState();
}

async function resumeQueue(tabId) {
  await resumeAutomation(tabId);
  return publishQueueState();
}

async function stopQueue() {
  await stopAutomation();
  return publishQueueState();
}

async function updateQueueFromPopup(prompts) {
  const nextQueue = Array.isArray(prompts) ? prompts : [];
  await chrome.storage.local.set({ queue: nextQueue });
  queueState.prompts = nextQueue;
  queueState.currentIndex = computeCurrentIndex(nextQueue);
  await publishQueueState();
}

async function updateTimerFromPopup(delay) {
  const ms = Number(delay);
  if (Number.isFinite(ms) && ms > 0) {
    queueState.timerDelay = ms;
    await persistQueueRunnerState();
    broadcastRuntimeMessage({ type: 'STATE_UPDATE', state: sanitizeQueueRunnerState() });
  }
}

async function startAutomation(tabId) {
  const data = await chrome.storage.local.get(['queue', 'settings']);
  const queue = (data.queue || []).map(item =>
    item.status === 'running' ? { ...item, status: 'pending' } : item
  );
  const hasPendingPrompt = queue.some(item => (item.status || 'pending') === 'pending');
  if (!hasPendingPrompt) {
    throw new Error('Add at least one pending prompt before starting the queue.');
  }

  let targetTab = null;
  if (tabId != null) {
    targetTab = await chrome.tabs.get(tabId).catch(() => null);
  }
  if (!targetTab) {
    targetTab = await findActiveSupportedAITab();
  }
  if (!targetTab) {
    throw new Error('Open the AI chat tab you want Qprompter to control, then start the queue from that tab.');
  }

  await clearAllAlarms();
  await setLock(false);
  await chrome.storage.local.set({
    status: 'RUNNING',
    queue,
    nextPromptTime: null,
    currentTabId: targetTab.id,
    isNetworkStreaming: false
  });
  queueState.targetTabId = targetTab.id;
  updateBadge();
  await publishQueueState({ targetTabId: targetTab.id, lastError: '' });

  // Keep state warm while running when background mode is enabled.
  if (data.settings?.enableBackgroundMode !== false) {
    await startKeepAlive();
  }

  console.log('[Qprompter] Automation started — first prompt fires immediately.');
  await processNextPrompt();
}

async function pauseAutomation(options = {}) {
  const data = await chrome.storage.local.get(['queue']);
  const queue = (data.queue || []).map(item =>
    item.status === 'running' ? { ...item, status: 'pending', runningAt: undefined } : item
  );
  await clearAllAlarms();
  await setLock(false);
  await setRequests(0);
  const updates = { status: 'PAUSED', queue, nextPromptTime: null, isNetworkStreaming: false };
  if (options.clearTarget) {
    updates.currentTabId = null;
  }
  await chrome.storage.local.set(updates);
  updateBadge();
  const extra = options.clearTarget ? { targetTabId: null } : {};
  if (options.lastError !== undefined) extra.lastError = options.lastError;
  await publishQueueState(extra);
  // Stop background wakeups on pause; the SW may now naturally idle.
  await stopKeepAlive();
  console.log('[Qprompter] Automation paused.');
}

async function stopAutomation() {
  const data = await chrome.storage.local.get(['queue']);
  const queue = (data.queue || []).map(item =>
    item.status === 'running' ? { ...item, status: 'pending' } : item
  );
  await clearAllAlarms();
  await setLock(false);
  await setRequests(0);
  await chrome.storage.local.set({
    status: 'IDLE',
    queue,
    nextPromptTime: null,
    currentTabId: null,
    isNetworkStreaming: false
  });
  updateBadge();
  await publishQueueState({ targetTabId: null, lastError: '' });
  await stopKeepAlive();
  console.log('[Qprompter] Automation stopped.');
}

async function resumeAutomation(tabId) {
  const data = await chrome.storage.local.get(['settings', 'currentTabId']);
  let targetTab = null;
  const activeTabId = tabId ?? data.currentTabId;
  if (activeTabId != null) {
    targetTab = await getStoredTargetTab(activeTabId);
    if (!targetTab) {
      await chrome.storage.local.set({ currentTabId: null, isNetworkStreaming: false });
      throw new Error('The bound AI tab is no longer available. Open the desired AI chat tab and resume from that tab.');
    }
  } else {
    targetTab = await findActiveSupportedAITab();
    if (!targetTab) {
      throw new Error('Open the AI chat tab you want Qprompter to control, then resume from that tab.');
    }
  }

  await clearAllAlarms();
  await setLock(false);
  await chrome.storage.local.set({
    status: 'RUNNING',
    nextPromptTime: null,
    currentTabId: targetTab.id,
    isNetworkStreaming: false
  });
  queueState.targetTabId = targetTab.id;
  updateBadge();
  await publishQueueState({ targetTabId: targetTab.id, lastError: '' });
  if (data.settings?.enableBackgroundMode !== false) {
    await startKeepAlive();
  }
  console.log('[Qprompter] Automation resumed.');
  await processNextPrompt();
}

// ── Generation / Failure handlers ─────────────────────────────────────────
async function handleGenerationComplete(tabId, opts = {}) {
  const data = await chrome.storage.local.get(['status', 'queue', 'settings', 'currentTabId']);
  if (data.status !== 'RUNNING') return;
  if (tabId != null && data.currentTabId != null && tabId !== data.currentTabId) return;

  const queue       = data.queue || [];
  const activeIndex = queue.findIndex(item => item.status === 'running');
  if (activeIndex === -1) return;

  chrome.alarms.clear(ALARM_SAFETY);

  const currentPrompt = queue[activeIndex];
  const sentPrompt = { ...currentPrompt, status: 'sent', error: '', retryCount: 0, runningAt: undefined };
  queue[activeIndex] = sentPrompt;

  await addToHistory(sentPrompt, 'Success');
  await chrome.storage.local.set({ queue });
  updateBadge();
  await publishQueueState();

  if (opts.forced) console.warn('[Qprompter] Item marked sent via safety timeout.');
  scheduleNext(currentPrompt, data.settings);
}

async function handlePromptFailed(error, tabId = null) {
  const data = await chrome.storage.local.get(['status', 'queue', 'settings', 'currentTabId']);
  if (!data.queue) return;
  if (tabId != null && data.currentTabId != null && tabId !== data.currentTabId) return;

  const queue       = data.queue || [];
  const activeIndex = queue.findIndex(item => item.status === 'running');
  if (activeIndex === -1) return;

  chrome.alarms.clear(ALARM_SAFETY);

  const currentPrompt  = queue[activeIndex];

  if (data.settings?.retryFailed && (currentPrompt.retryCount || 0) < MAX_RETRY_ATTEMPTS) {
    queue[activeIndex] = {
      ...currentPrompt,
      status: 'pending',
      runningAt: undefined,
      retryCount: (currentPrompt.retryCount || 0) + 1,
      error
    };
    await chrome.storage.local.set({ queue });
    updateBadge();
    await publishQueueState({ lastError: `Retrying failed prompt: ${error || 'Unknown error'}` });
    scheduleNext(currentPrompt, data.settings);
    return;
  }

  const failedPrompt = { ...currentPrompt, status: 'failed', error };
  queue[activeIndex] = failedPrompt;

  await addToHistory(failedPrompt, 'Failed: ' + error);
  await chrome.storage.local.set({ queue });
  updateBadge();
  await publishQueueState({ lastError: error || 'Prompt failed.' });
  broadcastRuntimeMessage({ type: 'QUEUE_ERROR', message: error || 'Prompt failed.' });

  if (data.settings) scheduleNext(currentPrompt, data.settings);
}

// ── Scheduler ──────────────────────────────────────────────────────────────
// FIX: Hybrid scheduling — uses setTimeout for precise sub-minute delays
// when the worker is active/kept alive, and chrome.alarms as a fail-safe backup.
function scheduleNext(currentPrompt, settings) {
  const rawDelay  = currentPrompt.delay != null ? currentPrompt.delay : (settings.defaultDelay || MIN_ALARM_DELAY_SEC);
  const delayUnit = currentPrompt.delay != null ? currentPrompt.delayUnit : settings.defaultDelayUnit;
  const delaySec  = delayUnit === 'minutes' ? rawDelay * 60 : rawDelay;
  const safeSec   = Math.max(MIN_ALARM_DELAY_SEC, delaySec);
  const delayMin  = safeSec / 60;

  console.log(`[Qprompter] Next prompt in ${safeSec}s (alarm: ${delayMin.toFixed(4)} min).`);

  if (nextPromptTimeout) {
    clearTimeout(nextPromptTimeout);
    nextPromptTimeout = null;
  }

  // Sub-minute precise scheduling fallback via setTimeout (runs if worker stays alive)
  if (safeSec < 60) {
    nextPromptTimeout = setTimeout(async () => {
      chrome.alarms.clear(ALARM_NEXT);
      const data = await chrome.storage.local.get(['status']);
      if (data.status === 'RUNNING') {
        await processNextPrompt();
      }
    }, safeSec * 1000);
  }

  chrome.alarms.clear(ALARM_NEXT, () => {
    chrome.alarms.create(ALARM_NEXT, { delayInMinutes: delayMin });
  });

  const expectedRunTime = Date.now() + safeSec * 1000;
  chrome.storage.local.set({ nextPromptTime: expectedRunTime });
  queueState.timerDelay = safeSec * 1000;
  persistQueueRunnerState().catch(() => {});
}

// ── Core prompt processor ──────────────────────────────────────────────────
async function processNextPrompt() {
  // Concurrency guard via session storage (survives SW sleep/wake).
  if (await getLock()) {
    console.log('[Qprompter] processNextPrompt skipped — lock held.');
    return;
  }
  await setLock(true);

  try {
    const data = await chrome.storage.local.get(['status', 'queue', 'settings', 'currentTabId']);
    if (data.status !== 'RUNNING') {
      console.log('[Qprompter] Not RUNNING — aborting.');
      return;
    }

    const queue = data.queue || [];

    // ── Heal stuck "running" items before looking for pending ones ──────────
    // If a "running" item has been in that state for more than STUCK_ITEM_MS it
    // means a previous SW session died mid-injection. Reset it to "pending".
    const now = Date.now();
    let healed = false;
    for (let i = 0; i < queue.length; i++) {
      if (queue[i].status === 'running') {
        const age = now - (queue[i].runningAt || 0);
        if (age > STUCK_ITEM_MS) {
          console.warn(`[Qprompter] Healing stuck item "${queue[i].text.substring(0, 40)}"`);
          queue[i] = { ...queue[i], status: 'pending', runningAt: undefined };
          healed = true;
        }
      }
    }
    if (healed) await chrome.storage.local.set({ queue });

    const nextIndex = queue.findIndex(item => item.status === 'pending');
    if (nextIndex === -1) {
      await completeQueue(data.settings);
      return;
    }

    const promptItem = queue[nextIndex];
    const targetTab  = data.currentTabId == null ? null : await getStoredTargetTab(data.currentTabId);

    if (!targetTab) {
      if (data.currentTabId == null || data.settings?.pauseNoTab) {
        await pauseAutomation({ clearTarget: true });
        await publishQueueState({ targetTabId: null, lastError: 'The bound AI chat tab is no longer available.' });
        broadcastRuntimeMessage({ type: 'QUEUE_ERROR', message: 'The bound AI chat tab is no longer available. Open the desired AI tab and resume from that tab.' });
        showSystemNotification(
          'Qprompter Paused',
          'The bound AI chat tab is no longer available. Open the desired AI tab and resume from that tab.'
        );
      } else {
        // Retry via alarm (not setTimeout) so the SW can sleep between now and retry.
        chrome.alarms.create(ALARM_RETRY_TAB, { delayInMinutes: MIN_ALARM_DELAY_SEC / 60 });
      }
      return;
    }

    // Update session state for webRequest tracking.
    await setRequests(0);
    await chrome.storage.local.set({
      currentTabId:      targetTab.id,
      isNetworkStreaming: false
    });
    queueState.targetTabId = targetTab.id;

    // Keep the SW alive during injection when background mode is enabled.
    if (data.settings?.enableBackgroundMode !== false) {
      await startKeepAlive();
    }

    // Mark item as running with a timestamp so we can detect stuck items.
    queue[nextIndex] = { ...promptItem, status: 'running', runningAt: Date.now() };
    await chrome.storage.local.set({ queue, nextPromptTime: null });
    updateBadge();
    await publishQueueState({ targetTabId: targetTab.id, lastError: '' });
    broadcastRuntimeMessage({ type: 'PROMPT_FIRED', index: nextIndex, prompt: promptItem.text || '' });

    // ── Inject content script ────────────────────────────────────────────────
    try {
      try {
        await chrome.scripting.executeScript({ target: { tabId: targetTab.id }, files: ['content.js'] });
      } catch (injErr) {
        // Content script already present — ignore duplicate injection error.
        console.log('[Qprompter] CS already present:', injErr.message);
      }

      const response = await sendPromptPayloadWithBackoff(targetTab.id, {
        action:       'SEND_PROMPT_PAYLOAD',
        text:         promptItem.text,
        waitResponse: data.settings.waitResponse,
        imageMode:    promptItem.imageMode,
        autoScroll:   data.settings.autoScroll
      });

      if (!response?.success) {
        await handlePromptFailed(response?.error ?? 'Unknown injection error');
        return;
      }

      if (response.warning === 'image_tool_not_found') {
        showSystemNotification(
          'Qprompter - Image Mode',
          'Could not activate the image tool on ChatGPT. The prompt was sent as plain text.'
        );
      }

      console.log('[Qprompter] Prompt injected successfully.');

      if (data.settings.waitResponse) {
        // Set a safety alarm — if the content script never signals completion
        // (page crash, SW death, slow model) we force-advance after the timeout.
        chrome.alarms.create(ALARM_SAFETY, { delayInMinutes: SAFETY_TIMEOUT_MIN });
        console.log(`[Qprompter] Safety alarm set for ${SAFETY_TIMEOUT_MIN} min.`);
        // Queue advancement will happen via handleGenerationComplete() or
        // the safety alarm — do NOT call scheduleNext() here.
      } else {
        // Not waiting for response — mark sent immediately and schedule next.
        const updatedQueue = queue.slice();
        updatedQueue[nextIndex] = { ...updatedQueue[nextIndex], status: 'sent', error: '', retryCount: 0, runningAt: undefined };
        await chrome.storage.local.set({ queue: updatedQueue });
        await addToHistory(promptItem, 'Success');
        await publishQueueState();
        scheduleNext(promptItem, data.settings);
      }
    } catch (err) {
      console.error('[Qprompter] Injection error:', err.message);
      await handlePromptFailed('Automation error: ' + err.message);
    }
  } finally {
    // Always release the lock so the next alarm can proceed.
    await setLock(false);
  }
}

// ── Promise-wrapped sendMessage with timeout ───────────────────────────────
async function sendPromptPayloadWithBackoff(tabId, payload) {
  let lastError = null;

  for (let index = 0; index < INJECTION_BACKOFF_DELAYS_MS.length; index++) {
    const attempt = index + 1;
    const delayMs = INJECTION_BACKOFF_DELAYS_MS[index];
    await sleep(delayMs);

    try {
      const response = await sendMessageWithTimeout(tabId, payload, DISPATCH_TIMEOUT_MS);
      if (response?.success) {
        if (attempt > 1) console.log(`[Qprompter] Prompt dispatch succeeded on attempt ${attempt}.`);
        return response;
      }
      lastError = new Error(response?.error || 'Unknown injection error');
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    console.warn(
      `[Qprompter] Prompt dispatch attempt ${attempt} failed after ${delayMs}ms backoff: ${lastError.message}`
    );
  }

  return { success: false, error: lastError?.message || 'Unknown injection error' };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function sendMessageWithTimeout(tabId, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`sendMessage to tab ${tabId} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    chrome.tabs.sendMessage(tabId, payload, (res) => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(res);
      }
    });
  });
}

function sendTabMessageNoop(tabId, payload) {
  try {
    chrome.tabs.sendMessage(tabId, payload, () => void chrome.runtime.lastError);
  } catch (_) {}
}

// ── Tab finder ────────────────────────────────────────────────────────────
const AI_HOSTS = [
  'chatgpt.com', 'chat.openai.com', 'claude.ai',
  'gemini.google.com', 'bard.google.com',
  'copilot.microsoft.com', 'www.bing.com', 'poe.com', 'character.ai',
  'grok.com', 'perplexity.ai', 'deepseek.com', 'mistral.ai'
];

function hostnameMatches(hostname, allowedHosts) {
  const normalized = String(hostname || '').toLowerCase();
  return allowedHosts.some(host => normalized === host || normalized.endsWith(`.${host}`));
}

function tabUrlMatchesSupportedHost(url) {
  try {
    return hostnameMatches(new URL(url).hostname, AI_HOSTS);
  } catch (_) {
    return false;
  }
}

function isSupportedAITab(tab) {
  return !!(tab && tab.id != null && tab.url && tabUrlMatchesSupportedHost(tab.url));
}

async function findActiveSupportedAITab() {
  const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const activeTab = activeTabs.find(isSupportedAITab);
  if (activeTab) return activeTab;

  const currentWindowTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return currentWindowTabs.find(isSupportedAITab) || null;
}

async function getStoredTargetTab(boundTabId = null) {
  const targetTabId = boundTabId ?? (await chrome.storage.local.get(['currentTabId'])).currentTabId;
  if (targetTabId == null) return null;

  try {
    let tab = await chrome.tabs.get(targetTabId);
    if (!tab) return null;

    // Detect and wake up discarded tabs (Chrome Memory Saver)
    if (tab.discarded) {
      console.warn(`[Qprompter] Target AI tab ${targetTabId} is discarded. Waking it up.`);
      await chrome.tabs.reload(targetTabId);
      
      // Wait for the tab to reload and complete loading
      let loaded = false;
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        tab = await chrome.tabs.get(targetTabId);
        if (!tab.discarded && tab.status === 'complete') {
          loaded = true;
          break;
        }
      }
      if (!loaded) {
        console.error(`[Qprompter] Failed to revive discarded tab ${targetTabId}`);
        return null;
      }
      console.log(`[Qprompter] Discarded tab ${targetTabId} successfully revived.`);
    }

    return isSupportedAITab(tab) ? tab : null;
  } catch (_) {
    return null;
  }
}

// ── History ────────────────────────────────────────────────────────────────
async function addToHistory(promptItem, statusLabel) {
  const data    = await chrome.storage.local.get(['history']);
  const history = data.history || [];
  const isSuccess = statusLabel.startsWith('Success');
  let errorMsg = promptItem.error || '';
  if (!isSuccess && !errorMsg && statusLabel.startsWith('Failed:')) {
    errorMsg = statusLabel.replace(/^Failed:\s*/, '');
  }
  history.unshift({
    id:        Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    text:      promptItem.text,
    timestamp: new Date().toISOString(),
    status:    isSuccess ? 'sent' : 'failed',
    error:     errorMsg,
    delay:     promptItem.delay,
    delayUnit: promptItem.delayUnit,
    imageMode: promptItem.imageMode || false
  });
  await chrome.storage.local.set({ history: history.slice(0, 1000) });
}

// ── Queue completion ───────────────────────────────────────────────────────
async function completeQueue(settings) {
  await clearAllAlarms();
  await setLock(false);
  await setRequests(0);
  await chrome.storage.local.set({
    status: 'COMPLETE',
    nextPromptTime: null,
    currentTabId: null,
    isNetworkStreaming: false
  });
  updateBadge();
  await publishQueueState({ targetTabId: null });
  broadcastRuntimeMessage({ type: 'QUEUE_COMPLETE' });
  console.log('[Qprompter] All prompts complete.');

  // Stop background wakeups; the SW may now naturally idle.
  await stopKeepAlive();

  if (settings?.showNotification) {
    showSystemNotification('Qprompter — Queue Finished!', 'All prompts have been processed.');
  }
  if (settings?.clearOnComplete) {
    await chrome.storage.local.set({ queue: [] });
  }
}

// ── Alarms helper ─────────────────────────────────────────────────────────
function clearAllAlarms() {
  if (nextPromptTimeout) {
    clearTimeout(nextPromptTimeout);
    nextPromptTimeout = null;
  }
  return new Promise(resolve => {
    chrome.alarms.clearAll(() => resolve());
  });
}

// ── Badge ──────────────────────────────────────────────────────────────────
async function updateBadge() {
  const data   = await chrome.storage.local.get(['status']);
  const status = data.status || 'IDLE';

  if (status === 'RUNNING') {
    chrome.action.setBadgeText({ text: '▶' });
    chrome.action.setBadgeBackgroundColor({ color: '#4CAF82' });
  } else if (status === 'PAUSED') {
    chrome.action.setBadgeText({ text: '⏸' });
    chrome.action.setBadgeBackgroundColor({ color: '#D9A94A' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

// ── Notifications ──────────────────────────────────────────────────────────
function showSystemNotification(title, message) {
  chrome.notifications.create({
    type: 'basic', iconUrl: 'icons/icon128.png', title, message, priority: 2
  });
}

// ── Initial library ────────────────────────────────────────────────────────
function getInitialLibrary() {
  return [
    { id:'lib1', title:'Blog Post Outline',       category:'Marketing',   text:'Create a detailed blog post outline about {topic} with sub-headings, key takeaways, and SEO keyword targets.' },
    { id:'lib2', title:'Ad Copy Generator',       category:'Marketing',   text:'Write 3 different versions of high-converting ad copy for {product} targeting {audience}.' },
    { id:'lib3', title:'Code Bug Analyzer',        category:'Coding',      text:'Look at the following code and identify bugs, logic errors, and performance bottlenecks:\n\n{code}' },
    { id:'lib4', title:'SQL Query Writer',         category:'Coding',      text:'Write a SQL query to {action} from the table {table} where {condition}.' },
    { id:'lib5', title:'Instagram Carousel',       category:'Social Media',text:'Draft a 5-slide Instagram carousel layout with text and visual direction for: {concept}' },
    { id:'lib6', title:'Twitter Thread',           category:'Social Media',text:'Create a 5-tweet thread summarizing the key points of: {content}' },
    { id:'lib7', title:'Dynamic Email Pitch',      category:'Business',    text:'Write a short B2B outreach email pitching our product {solution} targeting the pain-point: {pain_point}' },
    { id:'lib8', title:'Meeting Summary',          category:'Business',    text:'Summarize the following meeting notes into action items and key decisions:\n\n{notes}' },
    { id:'lib9', title:'Cinematic Product',        category:'Creative',    text:'Product photography of {product}, dramatic side lighting, sharp details, 8k resolution, cinematic lighting.' },
    { id:'lib10', title:'Logo Concept',            category:'Creative',    text:'Symmetrical geometric vector logo for {brand}, flat tech aesthetic, minimalist line work, vector style.' },
    { id:'lib11', title:'Portrait Photography',    category:'Image',       text:'Editorial portrait photography of {subject}, soft diffused lighting, shallow depth of field, 85mm lens, ultra-detailed skin texture, neutral backdrop, photorealistic, 8k resolution.' },
    { id:'lib12', title:'Cinematic Scene',         category:'Image',       text:'Cinematic still of {scene}, dramatic lighting, wide aspect ratio, film grain, moody color grading, anamorphic lens flare, hyper-detailed, unreal engine render.' },
    { id:'lib13', title:'Product Visualization',   category:'Image',       text:'High-end product visualization of {product}, clean studio background, soft reflections, dramatic rim lighting, sharp focus, commercial advertising photography, 8k resolution.' },
    { id:'lib14', title:'Abstract Art Composition', category:'Image',      text:'Abstract art composition exploring {concept}, bold color palette, flowing organic shapes, dynamic contrast, high detail, gallery quality, digital painting.' },
    { id:'lib15', title:'Architectural Render',    category:'Image',       text:'Photorealistic architectural render of {building}, modern minimalist design, golden hour lighting, landscaped surroundings, ultra-detailed materials, 8k resolution.' },
    { id:'lib16', title:'Anime Illustration',      category:'Image',       text:'Anime style illustration of {character}, vibrant colors, detailed line art, dynamic pose, Studio Ghibli inspired backdrop, high resolution digital art.' },
    { id:'lib17', title:'Seamless Texture Pattern', category:'Image',      text:'Seamless tileable texture pattern of {material}, high resolution, even lighting, top-down view, photorealistic surface detail, for use as a repeating background.' },
    { id:'lib18', title:'Fantasy Landscape',       category:'Image',       text:'Epic fantasy landscape featuring {location}, dramatic sky, volumetric lighting, intricate detail, matte painting style, ultra-wide composition, 8k resolution.' },
    { id:'lib19', title:'Macro Food Photography',  category:'Image',       text:'Macro food photography of {dish}, vibrant natural colors, shallow depth of field, soft natural lighting, glistening texture detail, commercial food styling, 8k resolution.' }
  ];
}

// ══════════════════════════════════════════════════════════════════════════
// Offscreen Document Lifecycle
// ══════════════════════════════════════════════════════════════════════════
// The offscreen document holds a silent AudioContext that prevents Chrome
// from terminating it, which in turn keeps the service worker alive.
// Additionally, the offscreen script pings us every 20 s (OFFSCREEN_HEARTBEAT)
// so the SW event loop stays active between alarm firings.
//
// We also keep the periodic ALARM_KEEPALIVE (1 min) as a belt-and-suspenders
// fallback — if the offscreen doc somehow dies, the alarm still wakes us.
//
// chrome.offscreen requires Chrome 109+; our manifest already sets minimum 116.

const OFFSCREEN_URL = 'offscreen.html';

async function isOffscreenDocumentOpen() {
  // chrome.offscreen.hasDocument() — available Chrome 116+ (our minimum).
  try {
    return await chrome.offscreen.hasDocument();
  } catch (err) {
    // Fallback for older Chrome builds that lack hasDocument():
    // query runtime contexts for our offscreen URL.
    try {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
      });
      return contexts.length > 0;
    } catch (_) {
      return false;
    }
  }
}

async function startKeepAlive() {
  // 1. Start the periodic alarm fallback.
  try {
    chrome.alarms.create(ALARM_KEEPALIVE, { periodInMinutes: 1 });
  } catch (err) {
    console.error('[Qprompter] Failed to create keepalive alarm:', err.message);
  }

  // 2. Create the offscreen document if not already open.
  try {
    if (await isOffscreenDocumentOpen()) {
      console.log('[Qprompter] Offscreen document already active — skipping creation.');
      return;
    }
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.AUDIO_PLAYBACK],
      justification: 'Keep service worker alive during active queue execution via silent audio context.'
    });
    console.log('[Qprompter] Offscreen document created — SW will stay alive.');
  } catch (err) {
    // "Only a single offscreen document may be created" — already open, safe to ignore.
    if (err.message && err.message.includes('single offscreen')) {
      console.log('[Qprompter] Offscreen document already exists (race).');
    } else {
      console.error('[Qprompter] Failed to create offscreen document:', err.message);
    }
  }
}

async function stopKeepAlive() {
  // 1. Clear the alarm fallback.
  try {
    chrome.alarms.clear(ALARM_KEEPALIVE);
  } catch (err) {
    console.error('[Qprompter] Failed to clear keepalive alarm:', err.message);
  }

  // 2. Close the offscreen document.
  try {
    if (await isOffscreenDocumentOpen()) {
      await chrome.offscreen.closeDocument();
      console.log('[Qprompter] Offscreen document closed — SW may now idle normally.');
    }
  } catch (err) {
    console.error('[Qprompter] Failed to close offscreen document:', err.message);
  }
}

// ══════════════════════════════════════════════════════════════════════════
// WebRequest Interceptors — streaming state for content-script observer
// ══════════════════════════════════════════════════════════════════════════

const STREAM_PATTERNS = ['conversation','completion','stream','batchexecute','backend-api','v1/chat','trpc'];
const STREAM_HOSTS    = AI_HOSTS;
const WEB_REQUEST_URLS = [
  'https://chatgpt.com/*',
  'https://chat.openai.com/*',
  'https://claude.ai/*',
  'https://gemini.google.com/*',
  'https://bard.google.com/*',
  'https://copilot.microsoft.com/*',
  'https://www.bing.com/*',
  'https://poe.com/*',
  'https://character.ai/*',
  'https://grok.com/*',
  'https://perplexity.ai/*',
  'https://deepseek.com/*',
  'https://mistral.ai/*'
];

function isAIStreamUrl(url) {
  try {
    const obj   = new URL(url);
    const lower = url.toLowerCase();
    return hostnameMatches(obj.hostname, STREAM_HOSTS) &&
           STREAM_PATTERNS.some(p => lower.includes(p));
  } catch (_) { return false; }
}

// targetTabId is read fresh from session/local storage on each webRequest
// event rather than cached in a module-level variable, which can be stale
// after a SW restart.
async function getCurrentTargetTabId() {
  return cachedTargetTabId;
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const data = await chrome.storage.local.get(['status', 'currentTabId']);
  if (data.status === 'RUNNING' && data.currentTabId === tabId) {
    await pauseAutomation({ clearTarget: true });
    const message = 'The bound AI tab was closed. Open the desired AI tab and resume from that tab.';
    await publishQueueState({ targetTabId: null, lastError: message });
    broadcastRuntimeMessage({ type: 'QUEUE_ERROR', message });
    showSystemNotification('Qprompter Paused', message);
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  const data = await chrome.storage.local.get(['status', 'currentTabId']);
  if (data.status === 'RUNNING' && data.currentTabId === tabId && !tabUrlMatchesSupportedHost(changeInfo.url)) {
    await pauseAutomation({ clearTarget: true });
    const message = 'The bound AI tab navigated away from a supported AI platform. Open the desired AI tab and resume from that tab.';
    await publishQueueState({ targetTabId: null, lastError: message });
    broadcastRuntimeMessage({ type: 'QUEUE_ERROR', message });
    showSystemNotification('Qprompter Paused', message);
  }
});

if (chrome.webRequest) {
  chrome.webRequest.onBeforeRequest.addListener(async (details) => {
    try {
      const tabId = await getCurrentTargetTabId();
      if (!tabId || details.tabId !== tabId) return;
      if (!isAIStreamUrl(details.url)) return;

      const count = getRequests() + 1;
      setRequests(count);
      if (!localIsNetworkStreaming) {
        await chrome.storage.local.set({ isNetworkStreaming: true });
      }
      sendTabMessageNoop(tabId, { action: 'UPDATE_NETWORK_STREAM_STATUS', isNetworkStreaming: true });
    } catch (_) {}
  }, { urls: WEB_REQUEST_URLS });

  const onStreamEnd = async (details) => {
    try {
      const tabId = await getCurrentTargetTabId();
      if (!tabId || details.tabId !== tabId) return;
      if (!isAIStreamUrl(details.url)) return;

      let count = getRequests();
      if (count > 0) count--;
      setRequests(count);
      const streaming = count > 0;
      if (localIsNetworkStreaming !== streaming) {
        await chrome.storage.local.set({ isNetworkStreaming: streaming });
      }
      sendTabMessageNoop(tabId, { action: 'UPDATE_NETWORK_STREAM_STATUS', isNetworkStreaming: streaming });
    } catch (_) {}
  };

  chrome.webRequest.onCompleted.addListener(onStreamEnd, { urls: WEB_REQUEST_URLS });
  chrome.webRequest.onErrorOccurred.addListener(onStreamEnd, { urls: WEB_REQUEST_URLS });
}
