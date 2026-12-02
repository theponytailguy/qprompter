import { templateVariables, readTemplateLibrary, changeTemplateLibrary, libraryCatalog, findTemplates } from './template-library.js';
import { createTabRunner, NEXT_ALARM, RESPONSE_ALARM } from './tab-runner.js';
import { TAB_FIELDS, archivedTabValues, createTabStore, tabKey, serializeSharedWrite } from './tab-state.js';
import { archiveKey, readBackup } from './backup.js';

const runners = new Map();
const WATCHDOG_ALARM = 'qprompter:watchdog';
const WEB_REQUEST_URLS = chrome.runtime.getManifest().host_permissions;
const AI_HOSTS = new Set(WEB_REQUEST_URLS.map(pattern => new URL(pattern).hostname));
function isSupportedTab(tab) {
  try {
    const url = new URL(tab.url);
    return url.protocol === 'https:' && AI_HOSTS.has(url.hostname) &&
      (url.hostname !== 'www.bing.com' || /^\/(chat|copilot)(\/|$)/.test(url.pathname));
  }
  catch (_) { return false; }
}
function runnerFor(tabId) {
  tabKey(tabId, 'queue'); // Validate before creating a runner.
  if (!runners.has(tabId)) runners.set(tabId, createTabRunner(tabId, { isSupportedTab, syncKeepAlive }));
  return runners.get(tabId);
}

// A tab-specific path also binds the UI to its owner without querying whichever
// tab happens to be active when a user presses Start later.
async function configurePanel(tab) {
  if (!Number.isInteger(tab?.id)) return;
  const enabled = isSupportedTab(tab);
  await chrome.sidePanel.setOptions({
    tabId: tab.id, path: `sidepanel.html?tabId=${tab.id}`, enabled
  });
  await chrome.action.setTitle?.({ tabId: tab.id, title: enabled ? 'Open QPrompter in this tab' : 'Open an AI chat to use QPrompter' });
  if (enabled) await chrome.action.enable?.(tab.id);
  else await chrome.action.disable?.(tab.id);
}

let keepAliveChanges = Promise.resolve();
async function activeRunnerIds() {
  const ids = (await chrome.tabs.query({})).map(tab => tab.id);
  const statuses = await chrome.storage.local.get(ids.map(id => tabKey(id, 'status')));
  const paused = ids.filter(id => statuses[tabKey(id, 'status')] === 'PAUSED');
  const queues = await chrome.storage.local.get(paused.map(id => tabKey(id, 'queue')));
  return ids.filter(id => statuses[tabKey(id, 'status')] === 'RUNNING' ||
    queues[tabKey(id, 'queue')]?.some(item => item.status === 'running'));
}
async function refreshActiveProtection() {
  await Promise.all((await activeRunnerIds()).map(id => runnerFor(id).refreshProtection()));
}
function syncKeepAlive() {
  keepAliveChanges = keepAliveChanges.catch(() => {}).then(async () => {
    if ((await activeRunnerIds()).length) {
      const alarm = await chrome.alarms.get(WATCHDOG_ALARM);
      if (!alarm || alarm.periodInMinutes !== 0.5) {
        await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
      }
    } else await chrome.alarms.clear(WATCHDOG_ALARM);
  });
  return keepAliveChanges;
}

// Session storage survives worker suspension but resets on browser restart.
// Archive old tab IDs before any UI/message can attach to a newly reused ID.
let bootstrapPromise;
function bootstrap() {
  if (!bootstrapPromise) bootstrapPromise = (async () => {
    // Panel setup is independent of queue recovery: a UI API failure must not
    // prevent background alarms or completion messages from being processed.
    try {
      await chrome.sidePanel.setOptions({ enabled: false });
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    } catch (error) { console.error('[Qprompter] Panel setup failed:', error.message); }
    const session = await chrome.storage.session.get(['qprompterTabSession']);
    await chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
    if (!session.qprompterTabSession) {
      const data = await chrome.storage.local.get(null);
      const tabIds = [...new Set(Object.keys(data).flatMap(key => {
        const match = /^qprompter:tab:(\d+):/.exec(key);
        return match ? [Number(match[1])] : [];
      }))];
      const saved = data.savedTabQueues || [];
      const released = {};
      for (const tabId of tabIds) {
        Object.assign(released, archivedTabValues(tabId));
        const queue = data[tabKey(tabId, 'queue')];
        const history = data[tabKey(tabId, 'history')] || [];
        if (queue?.length || history.length) saved.unshift({
          tabId, queue: queue || [], history,
          savedAt: new Date().toISOString()
        });
      }
      if (tabIds.length) {
        await chrome.storage.local.set({ ...released, savedTabQueues: saved.slice(0, 30) });
        const obsolete = Object.keys(data).filter(key => key.startsWith('qprompter:tab:'));
        await chrome.storage.local.remove([...new Set([...obsolete, ...Object.keys(released)])]);
        const alarms = await chrome.alarms.getAll();
        await Promise.all(alarms.filter(alarm => alarm.name.startsWith('qprompter:')).map(alarm => chrome.alarms.clear(alarm.name)));
      }
      await chrome.storage.session.set({ qprompterTabSession: true });
    }
    const shared = await chrome.storage.local.get(['settings', 'library']);
    const updates = {};
    if (!shared.settings) updates.settings = { defaultDelay: 30, defaultDelayUnit: 'seconds', waitResponse: false, enableBackgroundMode: true, autoScroll: true, showNotification: true };
    if (!shared.library) updates.library = getInitialLibrary();
    if (Object.keys(updates).length) await chrome.storage.local.set(updates);
    await retireLegacyKeepAlive();
    const tabs = await chrome.tabs.query({});
    await Promise.all(tabs.map(tab => configurePanel(tab).catch(() => {})));
    const all = await chrome.storage.local.get(tabs.map(tab => tabKey(tab.id, 'status')));
    for (const tab of tabs) {
      if (all[tabKey(tab.id, 'status')] === 'RUNNING') await runnerFor(tab.id).recover();
    }
    await syncKeepAlive();
  })().catch(error => { bootstrapPromise = null; throw error; });
  return bootstrapPromise;
}

bootstrap().catch(error => console.error('[Qprompter] Initialization failed:', error));
chrome.runtime.onInstalled.addListener(() => { bootstrap().then(() => initMarketplace()).catch(console.error); });
chrome.runtime.onStartup.addListener(() => { bootstrap().catch(console.error); });
chrome.tabs.onCreated.addListener(tab => { bootstrap().then(() => configurePanel(tab)).catch(() => {}); });
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!info.url && info.status !== 'complete') return;
  bootstrap().then(async () => {
    await configurePanel(tab);
    if (info.url || (runners.has(tabId) && !isSupportedTab(tab))) await runnerFor(tabId).onNavigation(info.url || '');
  }).catch(console.error);
});
chrome.tabs.onRemoved.addListener(tabId => {
  bootstrap().then(async () => {
    await runnerFor(tabId).dispose();
    runners.delete(tabId);
    await chrome.storage.local.remove([...TAB_FIELDS].map(field => tabKey(tabId, field)));
    await syncKeepAlive();
  }).catch(console.error);
});
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'open_side_panel') return;
  if (Number.isInteger(tab?.id)) {
    if (isSupportedTab(tab)) chrome.sidePanel.open({ tabId: tab.id }).catch(console.error);
  }
  else chrome.tabs.query({ active: true, currentWindow: true }).then(([active]) => {
    if (active && isSupportedTab(active)) return chrome.sidePanel.open({ tabId: active.id });
  }).catch(console.error);
});

let legacyClaim = Promise.resolve();
function migrateLegacyQueue(tabId) {
  legacyClaim = legacyClaim.catch(() => {}).then(async () => {
    const data = await chrome.storage.local.get(['legacyQueueMigrated', 'legacyHistoryMigrated', 'queue', 'history', 'currentTabId']);
    // Older builds marked an empty queue migrated while leaving its history behind.
    const skippedHistory = !data.legacyHistoryMigrated && !data.queue?.length && data.history?.length;
    if (data.legacyQueueMigrated && !skippedHistory) return;
    // A legacy bound queue belongs to its original tab, never an arbitrary panel.
    if (data.currentTabId != null && data.currentTabId !== tabId) {
      const oldTab = await chrome.tabs.get(data.currentTabId).catch(() => null);
      if (oldTab) return;
    }
    const store = createTabStore(tabId);
    const current = await store.get(['queue', 'history']);
    const queue = (data.queue || []).map(item => item.status === 'running'
      ? { ...item, status: 'failed', error: 'Interrupted legacy run; review the chat before retrying.' } : item);
    const history = data.history || [];
    await serializeSharedWrite(async () => {
      const values = { legacyQueueMigrated: true, legacyHistoryMigrated: true };
      if (queue.length || history.length) {
        if (!current.queue?.length && !current.history?.length) {
          Object.assign(values, { queue, history, status: queue.length ? 'PAUSED' : 'IDLE',
            lastError: queue.length ? 'Previous queue restored. Review it before resuming.' : '' });
        } else {
          const { savedTabQueues = [] } = await chrome.storage.local.get(['savedTabQueues']);
          values.savedTabQueues = [{ tabId, queue, history, savedAt: new Date().toISOString() }, ...savedTabQueues].slice(0, 30);
        }
      }
      // Commit the recovered work and its marker together so a failed write can be retried.
      await store.set(values);
    });
    // Keep the original data as a migration backup; new runners never read it.
    for (const name of ['qprompter_next_prompt', 'qprompter_safety_timeout', 'qprompter_retry_find_tab', 'keepAlive']) await chrome.alarms.clear(name);
  });
  return legacyClaim;
}

function owningTabId(message, sender) {
  const path = new URL(sender.url || chrome.runtime.getURL('sidepanel.html'));
  const raw = path.searchParams.get('tabId');
  const id = raw !== null ? Number(raw) : message.tabId;
  if (!Number.isInteger(id) || id < 0) throw new Error('This panel has no owning tab. Reopen Qprompter from the AI tab.');
  if (message.tabId != null && message.tabId !== id) throw new Error('Panel tab does not match the requested queue.');
  return id;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  // Broadcasts are for panels, not commands back to this router.
  const type = message.type || message.action;
  if (['STATE_UPDATE', 'PROMPT_FIRED', 'QUEUE_COMPLETE', 'QUEUE_ERROR', 'MARKETPLACE_STATUS_RESPONSE'].includes(type)) return false;
  const handle = async () => {
    await bootstrap();
    if (type === 'OFFSCREEN_HEARTBEAT') return { status: 'retired' };
    const fromChat = ['NOTIFY_GENERATION_COMPLETE', 'CHECK_PROGRESS', 'CONTENT_SCRIPT_ERROR'].includes(type);
    const page = (sender.url || '').split(/[?#]/)[0];
    if (fromChat && !Number.isInteger(sender.tab?.id)) throw new Error('This message requires an owning chat tab.');
    if (!fromChat && !['sidepanel.html', 'popup.html'].some(path => page === chrome.runtime.getURL(path))) {
      throw new Error('Open the extension panel to change your workspace.');
    }
    if (type === 'MARKETPLACE_STATUS') return initMarketplace();
    if (type === 'MARKETPLACE_GET') return getMarketplaceResults(message.category || 'all', message.scope || 'all');
    if (type === 'MARKETPLACE_SEARCH') return searchMarketplace(message.query || '', message.category || 'all', message.scope || 'all');
    if (type === 'MARKETPLACE_CHANGE') return changeMarketplace(message.change);
    if (type === 'MARKETPLACE_GET_ONE') return getMarketplacePrompt(message.id);
    const tabId = fromChat ? sender.tab.id : owningTabId(message, sender);
    const runner = runnerFor(tabId);
    switch (type) {
      case 'TAB_INITIALIZE':
        await migrateLegacyQueue(tabId);
        return { status: 'ok', state: await runner.initialize() };
      case 'GET_STATE': return { status: 'ok', state: await runner.state() };
      case 'TAB_DATA_SET': return { status: 'updated', state: await runner.setData(message.values || {}, message.expected) };
      case 'RESTORE_BACKUP': {
        const state = await runner.restoreBackup(message.backup, message.expected);
        if (message.backup.settings && 'enableBackgroundMode' in message.backup.settings) await refreshActiveProtection();
        return { status: 'updated', state };
      }
      case 'DELETE_SAVED_QUEUE': {
        await serializeSharedWrite(async () => {
          const { savedTabQueues = [] } = await chrome.storage.local.get(['savedTabQueues']);
          const kept = savedTabQueues.filter(saved => archiveKey(saved) !== message.key);
          if (kept.length === savedTabQueues.length) throw new Error('That saved queue is no longer available.');
          await chrome.storage.local.set({ savedTabQueues: kept });
        });
        return { status: 'updated' };
      }
      case 'PREFERENCES_UPDATE': {
        const patch = readBackup({ settings: message.settings }).settings;
        await serializeSharedWrite(async () => {
          const { settings } = await chrome.storage.local.get(['settings']);
          const values = { settings: { ...settings, ...patch } };
          if ('useDefaultTimer' in patch) values.useDefaultTimer = patch.useDefaultTimer;
          await chrome.storage.local.set(values);
        });
        if ('enableBackgroundMode' in patch) await refreshActiveProtection();
        return { status: 'updated' };
      }
      case 'QUEUE_UPDATE': return { status: 'updated', state: await runner.setData({ queue: message.prompts || [] }) };
      case 'TIMER_UPDATE': return { status: 'updated' }; // Settings are shared; existing item timers retain their value.
      case 'QUEUE_START': case 'START_QUEUE': case 'QUEUE_RESUME': case 'RESUME_QUEUE':
        return { status: 'started', state: await runner.start(message) };
      case 'QUEUE_PAUSE': case 'PAUSE_QUEUE': return { status: 'paused', state: await runner.pause() };
      case 'QUEUE_STOP': case 'STOP_QUEUE': return { status: 'stopped', state: await runner.stop() };
      case 'NOTIFY_GENERATION_COMPLETE':
        if (!sender.tab) throw new Error('Completion must come from the owning chat tab.');
        await runner.complete(message.promptId, message.dispatchId);
        return { status: 'acknowledged' };
      case 'CHECK_PROGRESS':
        if (!sender.tab) throw new Error('Progress checks must come from the owning chat tab.');
        await runner.watchdog();
        return { status: 'acknowledged' };
      case 'CONTENT_SCRIPT_ERROR':
        if (!sender.tab) throw new Error('Errors must come from the owning chat tab.');
        await runner.fail(message.promptId, message.dispatchId, message.error);
        return { status: 'notified' };
      case 'MARKETPLACE_USE': {
        const { prompt } = await getMarketplacePrompt(message.id);
        if (!prompt) return { success: false };
        const store = createTabStore(tabId);
        const { queue = [], queueRevision } = await store.get(['queue', 'queueRevision']);
        await runner.setData({ queue: [...queue, { id: crypto.randomUUID(), text: prompt.prompt, delay: 30, delayUnit: 'seconds', status: 'pending', imageMode: prompt.category === 'Image Generation' }] }, { queueRevision: queueRevision ?? null });
        return { type: 'MARKETPLACE_USED', success: true, promptName: prompt.name };
      }
      default: return { status: 'unknown_action' };
    }
  };
  handle().then(respond).catch(error => respond({ status: 'error', error: error.message }));
  return true;
});

chrome.alarms.onAlarm.addListener(alarm => {
  bootstrap().then(async () => {
    if (alarm.name === WATCHDOG_ALARM) {
      const results = await Promise.allSettled((await activeRunnerIds()).map(tabId => runnerFor(tabId).watchdog()));
      for (const result of results) if (result.status === 'rejected') console.error('[Qprompter] Background check failed:', result.reason);
      await syncKeepAlive();
      return;
    }
    const prefix = [NEXT_ALARM, RESPONSE_ALARM].find(value => alarm.name.startsWith(value));
    if (prefix) await runnerFor(Number(alarm.name.slice(prefix.length))).onAlarm(alarm.name);
  }).catch(console.error);
});

const STREAM_PATTERNS = ['conversation', 'completion', 'stream', 'batchexecute', 'backend-api', 'v1/chat', 'trpc'];
function networkEvent(active) {
  return details => {
    if (details.tabId < 0 || !STREAM_PATTERNS.some(pattern => details.url.toLowerCase().includes(pattern))) return;
    bootstrap().then(() => runnerFor(details.tabId).network(details, active)).catch(() => {});
  };
}
if (chrome.webRequest) {
  chrome.webRequest.onBeforeRequest.addListener(networkEvent(true), { urls: WEB_REQUEST_URLS });
  chrome.webRequest.onCompleted.addListener(networkEvent(false), { urls: WEB_REQUEST_URLS });
  chrome.webRequest.onErrorOccurred.addListener(networkEvent(false), { urls: WEB_REQUEST_URLS });
}

async function loadTemplateCatalog() {
  const { templateLibrary } = await chrome.storage.local.get(['templateLibrary']);
  return libraryCatalog(readTemplateLibrary(templateLibrary));
}

function trimMarketplacePrompt(prompt) {
  return { id: prompt.id, name: prompt.name, description: prompt.description,
    category: prompt.category, tags: prompt.tags || [], variables: templateVariables(prompt.prompt),
    favorite: prompt.favorite, custom: prompt.custom };
}

async function marketplaceStatusPayload() {
  const prompts = await loadTemplateCatalog();
  const categoryCounts = prompts.reduce((counts, prompt) => {
    counts[prompt.category] = (counts[prompt.category] || 0) + 1;
    return counts;
  }, {});
  return { type: 'MARKETPLACE_STATUS_RESPONSE', ready: true, totalPrompts: prompts.length, categoryCounts };
}

async function initMarketplace() { return marketplaceStatusPayload(); }

async function getMarketplaceResults(category = 'all', scope = 'all') {
  return searchMarketplace('', category, scope);
}

async function searchMarketplace(query = '', category = 'all', scope = 'all') {
  const prompts = await loadTemplateCatalog();
  const filtered = findTemplates(prompts, { query, category, scope });
  return { type: 'MARKETPLACE_RESULTS', prompts: filtered.map(trimMarketplacePrompt), total: prompts.length,
    filtered: filtered.length, categoryCounts: prompts.reduce((counts, prompt) => {
      counts[prompt.category] = (counts[prompt.category] || 0) + 1; return counts;
    }, {}) };
}

async function getMarketplacePrompt(id) {
  return { type: 'MARKETPLACE_DETAIL', prompt: (await loadTemplateCatalog()).find(prompt => prompt.id === id) || null };
}

function changeMarketplace(change) {
  return serializeSharedWrite(async () => {
    const { templateLibrary } = await chrome.storage.local.get(['templateLibrary']);
    const next = changeTemplateLibrary(templateLibrary, change);
    await chrome.storage.local.set({ templateLibrary: next });
    return { status: 'updated', id: change?.operation === 'save' ? change.id || next.customTemplates[0].id : change.id };
  });
}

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

// Retire old heartbeat documents after an update; scheduling no longer
// depends on audio playback, autoplay permission, or a permanently awake worker.
async function retireLegacyKeepAlive() {
  await chrome.alarms.clear('qprompter:keepalive');
  await chrome.alarms.clear('keepAlive');
  try {
    if (await chrome.offscreen?.hasDocument()) await chrome.offscreen.closeDocument();
  } catch (error) {
    console.warn('[Qprompter] Could not close legacy offscreen document:', error.message);
  }
}
