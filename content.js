/**
 * Qprompter — Content Script v1.3.0
 *
 * Runs inside the AI chat tab.
 * Responsibilities:
 *   1. Receive SEND_PROMPT_PAYLOAD from the background SW.
 *   2. Locate the chat input and type the prompt text using framework-safe methods.
 *   3. Find and click the Send button.
 *   4. Watch for the AI to finish generating and notify the SW.
 *
 * PERFORMANCE NOTES
 * ─────────────────
 * • document.body.innerText triggers a layout reflow every time it is read.
 *   We throttle this read to once every 5 poll ticks (1.5 s) to eliminate
 *   the lag felt in the previous version.
 * • The MutationObserver handles fine-grained text-change detection between
 *   innerText snapshots, so responsiveness is not reduced.
 * • A hard absolute timeout (10 min) prevents the observer from running
 *   indefinitely if the AI never signals completion.
 */

var qprompterLog = qprompterLog || {
  log: (...args) => { if (typeof console !== 'undefined' && typeof console.log === 'function') console.log(...args); },
  warn: (...args) => { if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn(...args); },
  error: (...args) => { if (typeof console !== 'undefined' && typeof console.error === 'function') console.error(...args); }
};

window.__qprompter__ = window.__qprompter__ || {
  injected: false,
  isNetworkStreaming: false,
  observerActive: false,
  observerAbort: null,
  port: null
};

// ── Guard: prevent duplicate injection ────────────────────────────────────
if (!window.__qprompter__.injected) {
  window.__qprompter__.injected = true;
  qprompterLog.log('[Qprompter CS] Content script loaded on', window.location.hostname);

  chrome.storage.local.get(['isNetworkStreaming'], (items) => {
    if (items && typeof items.isNetworkStreaming !== 'undefined') {
      window.__qprompter__.isNetworkStreaming = !!items.isNetworkStreaming;
    }
  });

  // Storage listener — fast path for streaming state updates.
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.isNetworkStreaming) {
      window.__qprompter__.isNetworkStreaming = !!changes.isNetworkStreaming.newValue;
    }
  });

  // ── Message listener ────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.action === 'SEND_PROMPT_PAYLOAD') {
      executePromptSubmission(message)
        .then(result => sendResponse({ success: true, ...(result || {}) }))
        .catch(err => {
          qprompterLog.error('[Qprompter CS] Submission error:', err.message);
          sendResponse({ success: false, error: err.message });
        });
      return true;
    }
    if (message.action === 'UPDATE_NETWORK_STREAM_STATUS') {
      window.__qprompter__.isNetworkStreaming = !!message.isNetworkStreaming;
    }
  });

  // Clean up observer if the page is navigated away while it is running.
  window.addEventListener('pagehide', () => {
    if (window.__qprompter__.observerAbort) window.__qprompter__.observerAbort.abort();
  });

  // ── SW Keepalive port connection ─────────────────────────────────────────
  function connectKeepAlive() {
    // Guard: if the extension context is invalidated (e.g. SW killed after
    // MV3 idle), chrome.runtime.id becomes undefined.  Stop retrying silently.
    if (!chrome.runtime?.id) {
      qprompterLog.warn('[Qprompter CS] Extension context invalidated — stopping keepalive.');
      return;
    }
    try {
      window.__qprompter__.port = chrome.runtime.connect({ name: 'qprompter_keepalive' });
      window.__qprompter__.port.onDisconnect.addListener(() => {
        window.__qprompter__.port = null;
        // Only reconnect if context is still valid and the page is visible.
        if (chrome.runtime?.id && !document.hidden) {
          setTimeout(connectKeepAlive, 1000);
        }
      });
    } catch (err) {
      qprompterLog.warn('[Qprompter CS] Keepalive connection failed:', err.message);
    }
  }
  connectKeepAlive();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !window.__qprompter__.port && chrome.runtime?.id) {
      connectKeepAlive();
    }
  });
}

// ══════════════════════════════════════════════════════════════════════════
// Core prompt submission
// ══════════════════════════════════════════════════════════════════════════

async function executePromptSubmission(payload) {
  qprompterLog.log('[Qprompter CS] Submitting prompt:', payload.text.substring(0, 60) + '…');

  if (payload.autoScroll) {
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
  }

  const host      = window.location.hostname.toLowerCase();
  const selectors = getSelectorsForPlatform(host);
  let warning = null;

  if (payload.imageMode && isChatGPTPage(host)) {
    const activated = await activateChatGPTImageMode();
    if (!activated) warning = 'image_tool_not_found';
  }

  // ── 1. Find input ─────────────────────────────────────────────────────
  let inputEl = null;
  for (const sel of selectors.inputs) {
    inputEl = document.querySelector(sel);
    if (inputEl) break;
  }
  if (!inputEl) throw new Error('Prompt input not found on this AI platform.');

  // ── 2. Set text (framework-safe) ──────────────────────────────────────
  await setInputValue(inputEl, payload.text);

  // Fire native events to help React/ProseMirror enable the Send button.
  inputEl.dispatchEvent(new Event('input',  { bubbles: true }));
  inputEl.dispatchEvent(new Event('change', { bubbles: true }));

  // ── 3. Poll for the Send button to become enabled ─────────────────────
  // ChatGPT (and others) enable the button asynchronously after React
  // detects the input change.  Polling every 100ms for up to 3s is far
  // more reliable than a static delay.
  const sendBtn = await pollForSendButton(selectors.buttons, 3000);

  if (!sendBtn) throw new Error('Input found, but Send button is disabled or not found.');

  robustClick(sendBtn);
  qprompterLog.log('[Qprompter CS] Send button clicked.');

  // ── 4. Start generation observer if we need to wait for the response ───
  if (payload.waitResponse) {
    startGenerationObserver(selectors.stops, selectors.spinner);
  }

  return warning ? { warning } : {};
}

// ══════════════════════════════════════════════════════════════════════════
// ChatGPT image mode pre-activation  (v1.3 — updated selectors)
// ══════════════════════════════════════════════════════════════════════════

function isChatGPTPage(host) {
  return host.includes('chatgpt.com') || host.includes('chat.openai.com');
}

function isChatGPTImageModeActive() {
  // ChatGPT signals active image mode via a highlighted/selected state on the
  // image tool button, OR via a visible "Image" label in the composer area.
  // We also check data-state and aria-pressed since the exact class rotates.
  const composer = document.querySelector('form, [data-testid="composer-form"]') || document.body;

  // Check 1: any button inside the composer that looks like an active image tool
  const btns = Array.from(composer.querySelectorAll('button'));
  const activeImageBtn = btns.find(btn => {
    const lbl = (btn.getAttribute('aria-label') || btn.title || '').toLowerCase();
    const isImageBtn = lbl.includes('image') || lbl.includes('dall');
    const isActive =
      btn.getAttribute('aria-pressed') === 'true' ||
      btn.getAttribute('data-state') === 'active' ||
      btn.getAttribute('aria-selected') === 'true' ||
      btn.classList.contains('active');
    return isImageBtn && isActive;
  });
  if (activeImageBtn) return true;

  // Check 2: visible pill/badge text in the composer (fallback)
  const allSpans = Array.from(composer.querySelectorAll('span, p, div'));
  return allSpans.some(el => {
    if (el.closest('[role="menu"], [role="listbox"]')) return false;
    const t = el.textContent.trim();
    return (t === 'Image' || t.includes('DALL') || t.includes('Create image')) &&
           el.offsetWidth > 0;
  });
}

async function activateChatGPTImageMode() {
  // ChatGPT handles DALL-E / image generation natively inside the chat thread.
  // No manual UI menu interaction is needed anymore.
  qprompterLog.log('[Qprompter] ChatGPT handles image generation natively in-line. Bypassing pre-activation menu.');
  return true;
}


function findVisibleButton(selectors) {
  for (const selector of selectors) {
    const matches = Array.from(document.querySelectorAll(selector));
    const button = matches.find(el => el && el.offsetWidth > 0 && el.offsetHeight > 0);
    if (button) return button;
  }
  return null;
}

/**
 * Poll every 100ms (up to `timeoutMs`) for an enabled, visible Send button.
 * Returns the button element or null if the timeout expires.
 *
 * ChatGPT enables the Send button asynchronously after React processes the
 * input event — this loop is far more reliable than a fixed `delay()`.
 */
async function pollForSendButton(buttonSelectors, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Try every known selector first.
    for (const sel of buttonSelectors) {
      const el = document.querySelector(sel);
      if (el && !el.disabled && el.offsetWidth > 0 && el.offsetHeight > 0) {
        return el;
      }
    }
    // Broad fallback: any visible, enabled send/submit button.
    const allBtns = Array.from(document.querySelectorAll('button, [role="button"]'));
    const fallback = allBtns.find(btn => {
      const lbl = (btn.getAttribute('aria-label') || btn.innerText || btn.title || '').toLowerCase();
      return (lbl.includes('send') || lbl.includes('submit') || lbl.includes('generate')) &&
             !btn.disabled && btn.offsetWidth > 0 && btn.offsetHeight > 0;
    });
    if (fallback) return fallback;

    await delay(100);
  }
  return null;
}


function isButtonActive(button) {
  return button.getAttribute('aria-pressed') === 'true' ||
         button.getAttribute('aria-selected') === 'true' ||
         button.classList.contains('active') ||
         button.classList.contains('selected') ||
         button.dataset.state === 'active' ||
         button.getAttribute('data-state') === 'active';
}

// ══════════════════════════════════════════════════════════════════════════
// Framework-safe input setter
// ══════════════════════════════════════════════════════════════════════════

async function setInputValue(el, text) {
  el.focus();
  await delay(60);

  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    // React synthetic onChange requires we use the native property setter,
    // NOT el.value = ... directly, or onChange will not fire.
    const proto      = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor?.set) {
      descriptor.set.call(el, text);
    } else {
      el.value = text;
    }
    el.dispatchEvent(new Event('input',  { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));

  } else {
    // Contenteditable (ProseMirror on claude.ai, Quill on others).
    // execCommand('insertText') is the ONLY method that triggers ProseMirror's
    // internal transaction dispatch, enabling the Send button.
    el.focus();
    document.execCommand('selectAll', false, null);
    const ok = document.execCommand('insertText', false, text);

    if (!ok) {
      // Fallback for editors that block execCommand (rare).
      el.textContent = text;
      const range = document.createRange();
      const sel   = window.getSelection();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true, cancelable: true, data: text, inputType: 'insertText'
      }));
    }
  }
}

// ══════════════════════════════════════════════════════════════════════════
// AI response-complete detector
// ══════════════════════════════════════════════════════════════════════════

function startGenerationObserver(stopSelectors, spinnerSelectors) {
  if (window.__qprompter__.observerActive) {
    qprompterLog.warn('[Qprompter Observer] Already active — skipping duplicate start.');
    return;
  }
  window.__qprompter__.observerActive = true;

  // Create an AbortController so pagehide can cancel us.
  window.__qprompter__.observerAbort = new AbortController();
  const { signal } = window.__qprompter__.observerAbort;

  // ── State ───────────────────────────────────────────────────────────────
  let isGeneratingDetected  = false;
  let textStreamActive      = false;
  let domMutationCount      = 0;
  let lastMutationTime      = Date.now();
  let lastTextChangeTime    = Date.now();
  let lastNetworkActiveTime = 0;
  let pollCount             = 0;

  // FIX: Cache textContent to avoid reading innerText (which triggers layout reflow).
  // Read it at most once per 1.5 s.
  let cachedBodyText    = document.body.textContent || '';
  let lastBodyTextRead  = Date.now();
  const BODY_TEXT_INTERVAL = 1_500; // ms between full textContent reads

  // Timeouts (in poll ticks at 300 ms each):
  // — Initial start detection: wait up to 18 s (60 ticks) before giving up.
  // — Hard maximum: 10 minutes absolute wall time.
  const MAX_IDLE_TICKS    = 60;   // 60 × 300ms = 18 s to detect generation start
  const HARD_MAX_MS       = 600_000; // 10 minutes absolute maximum
  const observerStartTime = Date.now();
  let idleTickCount       = 0;

  qprompterLog.log('[Qprompter Observer] Starting — max idle 18s, hard limit 10min.');

  // ── Cleanup ─────────────────────────────────────────────────────────────
  function cleanup(reason) {
    clearInterval(pollInterval);
    observer.disconnect();
    window.__qprompter__.observerActive = false;
    window.__qprompter__.observerAbort  = null;
    console.log('[Qprompter Observer] Cleaned up. Reason:', reason);
  }

  function signalComplete(reason) {
    cleanup(reason);
    chrome.runtime.sendMessage({ action: 'NOTIFY_GENERATION_COMPLETE' }, () => void chrome.runtime.lastError);
  }

  // ── MutationObserver: track meaningful text changes ─────────────────────
  // We observe text-level mutations to detect streaming tokens being appended.
  // We IGNORE non-text nodes (SVG, buttons, scripts) to avoid false positives
  // from UI state changes (copy buttons appearing, etc.).
  const IGNORED_TAGS = new Set(['svg','path','circle','rect','g','button','style','script','img','iframe','noscript']);

  const observer = new MutationObserver((mutations) => {
    // Ignore mutations during the first 1000ms to filter out prompt insertion / UI clearing
    if (Date.now() - observerStartTime < 1000) {
      return;
    }
    for (const m of mutations) {
      let changed = false;

      if (m.type === 'characterData') {
        changed = (m.target.textContent || '').trim().length > 0;
      } else if (m.type === 'childList') {
        for (const node of m.addedNodes) {
          if (node.nodeType === Node.TEXT_NODE && (node.textContent || '').trim()) {
            changed = true; break;
          }
          if (node.nodeType === Node.ELEMENT_NODE &&
              !IGNORED_TAGS.has(node.tagName.toLowerCase()) &&
              (node.textContent || '').trim()) {
            changed = true; break;
          }
        }
      }

      if (changed) {
        domMutationCount++;
        lastMutationTime = Date.now();
        // After 3 meaningful mutations we're confident generation is in progress.
        if (domMutationCount >= 3 && !textStreamActive) {
          textStreamActive     = true;
          isGeneratingDetected = true;
          console.log('[Qprompter Observer] Text stream detected (mutations).');
        }
        break; // Don't process remaining mutations in this batch — we already noted activity.
      }
    }
  });

  observer.observe(document.body, { childList: true, subtree: true, characterData: true });

  // ── Poll interval ────────────────────────────────────────────────────────
  const pollInterval = setInterval(() => {
    // Abort if page is navigating away.
    if (signal.aborted) { cleanup('page-hidden'); return; }

    // Absolute hard limit — prevents observer from living forever.
    if (Date.now() - observerStartTime > HARD_MAX_MS) {
      console.warn('[Qprompter Observer] Hard limit (10 min) reached — forcing complete.');
      signalComplete('hard-limit');
      return;
    }

    pollCount++;

    // ── Signal 1: UI stop/spinner indicators ─────────────────────────────
    const hasStopBtn = (stopSelectors || []).some(sel => {
      const el = document.querySelector(sel);
      return el && el.offsetWidth > 0 && el.offsetHeight > 0;
    });
    const hasSpinner = (spinnerSelectors || []).some(sel => {
      const el = document.querySelector(sel);
      return el && el.offsetWidth > 0 && el.offsetHeight > 0;
    });
    // Generic fallback: any visible "stop" / "cancel" button.
    const hasFallbackStop = !hasStopBtn && Array.from(
      document.querySelectorAll('button, [role="button"]')
    ).some(btn => {
      const lbl = (btn.getAttribute('aria-label') || btn.innerText || btn.title || '').toLowerCase();
      return (lbl.includes('stop') || lbl.includes('cancel generating')) &&
             btn.offsetWidth > 0 && btn.offsetHeight > 0;
    });
    const isUiGenerating = hasStopBtn || hasSpinner || hasFallbackStop;

    // ── Signal 2: Body text length changes (throttled) ────────────────────
    // FIX: Only read textContent every BODY_TEXT_INTERVAL ms to prevent layout
    // reflow on every tick. textContent is extremely lightweight.
    if (Date.now() - lastBodyTextRead >= BODY_TEXT_INTERVAL) {
      const newText = document.body.textContent || '';
      if (newText.length !== cachedBodyText.length) {
        lastTextChangeTime = Date.now();
        if (isGeneratingDetected && !textStreamActive) textStreamActive = true;
      }
      cachedBodyText   = newText;
      lastBodyTextRead = Date.now();
    }

    // ── Signal 3: Network stream state ────────────────────────────────────
    if (window.__qprompter__.isNetworkStreaming) {
      lastNetworkActiveTime = Date.now();
    }
    const isNetworkRecentlyActive =
      window.__qprompter__.isNetworkStreaming ||
      (lastNetworkActiveTime > 0 && Date.now() - lastNetworkActiveTime < 3_000);

    // ── Composite "is generating" decision ───────────────────────────────
    const isGenerating =
      isUiGenerating ||
      (textStreamActive && Date.now() - lastTextChangeTime < 2_000) ||
      isNetworkRecentlyActive;

    if (isGenerating) {
      if (!isGeneratingDetected) {
        qprompterLog.log('[Qprompter Observer] Generation start detected (poll).');
        isGeneratingDetected = true;
      }
      idleTickCount = 0;
    } else {
      if (isGeneratingDetected) {
        // ── Was generating — wait for the output to stabilise ──────────────
        // Require all three signals to have been quiet for ≥ 2 s.
        const mDelta = Date.now() - lastMutationTime;
        const tDelta = Date.now() - lastTextChangeTime;
        if (mDelta >= 2_000 && tDelta >= 2_000 && !isNetworkRecentlyActive) {
          qprompterLog.log('[Qprompter Observer] Output stable — signalling complete.');
          signalComplete('stable');
        }
        // else: still stabilising, keep polling
      } else {
        // ── Not yet generating — count idle ticks ─────────────────────────
        idleTickCount++;
        if (idleTickCount >= MAX_IDLE_TICKS) {
          qprompterLog.log('[Qprompter Observer] No generation detected after 18 s — proceeding.');
          signalComplete('idle-timeout');
        }
      }
    }
  }, 300);
}

// ══════════════════════════════════════════════════════════════════════════
// Platform selector maps
// ══════════════════════════════════════════════════════════════════════════

function getSelectorsForPlatform(host) {
  const r = { inputs: [], buttons: [], stops: [], spinner: [] };

  if (host.includes('chatgpt.com') || host.includes('openai.com')) {
    r.inputs  = ['#prompt-textarea', 'textarea[data-id="root"]', 'textarea', 'div[contenteditable="true"]'];
    r.buttons = ['#composer-submit-button', '[data-testid="send-button"]', 'button[aria-label*="Send"]', 'button[type="submit"]'];
    r.stops   = ['[data-testid="stop-button"]', 'button[aria-label*="Stop"]'];
    r.spinner = ['.result-streaming', '.loading'];

  } else if (host.includes('claude.ai')) {
    r.inputs  = ['div[contenteditable="true"][data-placeholder]', 'div[contenteditable="true"]', 'textarea'];
    r.buttons = ['button[aria-label*="Send"]', 'button[type="submit"]', '[data-testid="send-button"]'];
    r.stops   = ['button[aria-label*="Stop"]', 'button[aria-label="Stop Generating"]'];
    r.spinner = ['.loading-indicator', '.streaming-indicator'];

  } else if (host.includes('gemini.google.com') || host.includes('bard.google.com')) {
    r.inputs  = ['rich-textarea div[contenteditable="true"]', 'div[contenteditable="true"]', 'textarea'];
    r.buttons = ['button.send-button', 'button[aria-label*="Send"]', '[aria-label="Send message"]', 'button[data-mat-icon-name="send"]'];
    r.stops   = ['button[aria-label*="Stop"]', '.stop-button', '[aria-label*="Stop"]'];
    r.spinner = ['.thinking-icon', '.generating-loader', '.loading-bar'];

  } else if (host.includes('copilot.microsoft.com') || host.includes('bing.com')) {
    r.inputs  = ['textarea', '#searchbox', 'div[contenteditable="true"]'];
    r.buttons = ['button[aria-label*="Submit"]', 'button[aria-label*="Send"]', '.submit-button'];
    r.stops   = ['button[id*="stop"]', 'button[aria-label*="Stop"]'];
    r.spinner = ['.loading-dots'];

  } else if (host.includes('poe.com')) {
    r.inputs  = ['textarea[placeholder*="message"]', 'textarea', 'div[contenteditable="true"]'];
    r.buttons = ['button[class*="SendMessageButton"]', 'button[aria-label*="Send"]'];
    r.stops   = ['button[class*="StopMessageButton"]', 'button[aria-label*="Stop"]'];
    r.spinner = ['.loading-indicator'];

  } else if (host.includes('character.ai')) {
    r.inputs  = ['textarea', 'div[contenteditable="true"]', 'p[data-placeholder]'];
    r.buttons = ['button[aria-label*="Send"]', 'button[type="submit"]', 'button[class*="send"]'];
    r.stops   = ['button[aria-label*="Stop"]', 'button[class*="stop"]'];
    r.spinner = ['.typing-indicator'];

  } else {
    r.inputs  = ['textarea', 'div[contenteditable="true"]', '[role="textbox"]'];
    r.buttons = ['button[type="submit"]', 'button[aria-label*="Send"]', '.send-button', '[data-testid="send-button"]'];
    r.stops   = ['button[aria-label*="Stop"]', '.stop-button'];
  }

  return r;
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function robustClick(element) {
  if (!element) return;
  try { element.focus(); } catch (_) {}
  try { element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window })); } catch (_) {}
  try { element.click(); } catch (_) {}
  try { element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window })); } catch (_) {}
}
