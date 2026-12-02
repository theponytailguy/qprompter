/**
 * QPrompter chat content script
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
};

// ── Guard: prevent duplicate injection ────────────────────────────────────
if (!window.__qprompter__.injected) {
  window.__qprompter__.injected = true;
  qprompterLog.log('[Qprompter CS] Content script loaded on', window.location.hostname);

  // Network signals are delivered only to this tab, never through global storage.
  window.__qprompter__.dispatches = new Map();
  window.__qprompter__.submittedDispatches = new Set();
  window.__qprompter__.attemptedDispatches = new Set();
  window.__qprompter__.dispatchReceipts = new Map();
  window.__qprompter__.navigationEpoch = 0;
  window.__qprompter__.activeDispatchId = null;

  const invalidateConversationReceipts = () => {
    window.__qprompter__.navigationEpoch++;
    for (const receipt of window.__qprompter__.dispatchReceipts.values()) receipt.navigationInvalidated = true;
  };
  const onNavigationIntent = event => {
    if (!event.isTrusted || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (event.type === 'click' && event.button !== 0) return;
    if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return;
    if (window.__qprompter__.composerElement?.contains(event.target)) return;
    const link = event.target.closest?.('a[href]');
    if (link && (link.target.toLowerCase() === '_blank' || link.hasAttribute('download'))) return;
    invalidateConversationReceipts();
  };
  document.addEventListener('click', onNavigationIntent, true);
  document.addEventListener('keydown', onNavigationIntent, true);
  window.addEventListener('popstate', invalidateConversationReceipts);

  // ── Message listener ────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.action === 'QP_PING') {
      sendResponse({ success: true, protocol: 4 });
      return false;
    }
    if (message.action === 'SEND_PROMPT_PAYLOAD') {
      const dispatches = window.__qprompter__.dispatches;
      if (!dispatches.has(message.dispatchId)) {
        const submission = executePromptSubmission(message)
          .then(result => ({ success: true, ...(result || {}) }))
          .catch(err => {
            window.__qprompter__.dispatchReceipts.delete(message.dispatchId);
            return { success: false, error: err.message,
              submitted: window.__qprompter__.attemptedDispatches.has(message.dispatchId) };
          });
        dispatches.set(message.dispatchId, submission);
        if (dispatches.size > 100) {
          const oldest = dispatches.keys().next().value;
          dispatches.delete(oldest);
          window.__qprompter__.submittedDispatches.delete(oldest);
          window.__qprompter__.attemptedDispatches.delete(oldest);
          window.__qprompter__.dispatchReceipts.delete(oldest);
        }
      }
      dispatches.get(message.dispatchId).then(sendResponse);
      return true;
    }
    if (message.action === 'CANCEL_PROMPT') {
      window.__qprompter__.activeDispatchId = null;
      window.__qprompter__.observerAbort?.abort();
      sendResponse({ success: true });
    }
    if (message.action === 'UPDATE_NETWORK_STREAM_STATUS') {
      window.__qprompter__.isNetworkStreaming = !!message.isNetworkStreaming;
    }
  });

  // Clean up observer if the page is navigated away while it is running.
  window.addEventListener('pagehide', () => {
    if (window.__qprompter__.observerAbort) window.__qprompter__.observerAbort.abort();
  });

}

// ══════════════════════════════════════════════════════════════════════════
// Core prompt submission
// ══════════════════════════════════════════════════════════════════════════

async function executePromptSubmission(payload) {
  window.__qprompter__.activeDispatchId = payload.dispatchId;
  const navigationEpoch = window.__qprompter__.navigationEpoch;
  const isExpectedTarget = () => {
    const url = new URL(location.href);
    const identity = url.origin + (url.pathname.replace(/\/+$/, '') || '/') + (url.hash.startsWith('#/') ? url.hash : '');
    return window.__qprompter__.activeDispatchId === payload.dispatchId && identity === payload.expectedConversation;
  };
  const assertTarget = () => {
    if (payload.expiresAt && Date.now() >= payload.expiresAt) throw new Error('Submission expired. Review the chat and resume.');
    if (!isExpectedTarget()) {
      throw new Error('Submission cancelled because the tab’s conversation changed.');
    }
  };
  assertTarget();

  if (payload.autoScroll) {
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
  }

  const host      = window.location.hostname.toLowerCase();
  const selectors = getSelectorsForPlatform(host);
  // ── 1. Find input ─────────────────────────────────────────────────────
  const findInput = () => {
    for (const selector of selectors.inputs) {
      const input = [...document.querySelectorAll(selector)].find(el => usableControl(el) && !el.readOnly);
      if (input) return input;
    }
    return null;
  };
  const inputEl = findInput();
  if (!inputEl) throw new Error('Prompt input not found on this AI platform.');
  window.__qprompter__.composerElement = inputEl.closest('form, [data-testid="composer-form"]') || inputEl;

  // ── 2. Set text (framework-safe) ──────────────────────────────────────
  const ensureEmpty = () => {
    assertTarget();
    if (composerText(inputEl)) throw new Error('There is an unsent draft in the chat. Save or send it before trying again.');
  };
  await setInputValue(inputEl, payload.text, ensureEmpty);

  // Fire native events to help React/ProseMirror enable the Send button.
  inputEl.dispatchEvent(new Event('input',  { bubbles: true }));
  inputEl.dispatchEvent(new Event('change', { bubbles: true }));

  // ── 3. Poll for the Send button to become enabled ─────────────────────
  // ChatGPT (and others) enable the button asynchronously after React
  // detects the input change. Observe the composer until its control is enabled.
  const insertedText = inputEl.value ?? inputEl.innerText ?? inputEl.textContent;
  let draftEdited = false;
  const onDraftEdit = () => { draftEdited = true; };
  const ensureOwnedDraft = () => {
    if (!isExpectedTarget() || !inputEl.isConnected || draftEdited ||
        (inputEl.value ?? inputEl.innerText ?? inputEl.textContent) !== insertedText) {
      throw new Error('The chat draft changed before sending. Review it before resuming.');
    }
  };
  inputEl.addEventListener('beforeinput', onDraftEdit);
  inputEl.addEventListener('input', onDraftEdit);
  let sendBtn;
  try {
    sendBtn = await pollForSendButton(selectors.buttons, inputEl, 3000);
    if (!sendBtn) throw new Error('Input found, but Send button is disabled or not found.');
    assertTarget();
    ensureOwnedDraft();
    if (composerText(inputEl) !== normalizePrompt(payload.text)) {
      throw new Error('The chat draft changed before sending. Review it before resuming.');
    }
  } catch (error) {
    // A confirmed-unsent attempt must leave an empty composer for a retry.
    // Clear only the text this dispatch still owns in its original conversation.
    try {
      ensureOwnedDraft();
      await setInputValue(inputEl, '', ensureOwnedDraft);
    } catch (_) {}
    throw error;
  } finally {
    inputEl.removeEventListener('beforeinput', onDraftEdit);
    inputEl.removeEventListener('input', onDraftEdit);
  }
  const userSelector = '[data-message-author-role="user"], [data-testid="user-message"], user-query, [data-role="user"]';
  const priorUser = [...document.querySelectorAll(userSelector)].at(-1);
  const priorText = normalizePrompt(priorUser?.textContent);
  const receipt = {
    userElement: null,
    expectedConversation: payload.expectedConversation,
    navigationInvalidated: navigationEpoch !== window.__qprompter__.navigationEpoch
  };
  window.__qprompter__.dispatchReceipts.set(payload.dispatchId, receipt);
  window.__qprompter__.attemptedDispatches.add(payload.dispatchId);
  sendBtn.click();
  let composerCleared = false;
  const accepted = () => {
    const user = [...document.querySelectorAll(userSelector)].at(-1);
    const text = normalizePrompt(user?.textContent);
    const matches = user && (user !== priorUser || text !== priorText) && text === normalizePrompt(payload.text);
    if (matches) {
      receipt.userElement = user;
      receipt.navigationInvalidated ||= navigationEpoch !== window.__qprompter__.navigationEpoch;
      return true;
    }
    const editor = findInput();
    composerCleared ||= !!editor && !composerText(editor);
    return false;
  };
  if (!await waitForPage(accepted, 4000) && !composerCleared) {
    throw new Error('Send was clicked, but the chat did not confirm submission. Review the chat before retrying.');
  }
  window.__qprompter__.submittedDispatches.add(payload.dispatchId);

  // ── 4. Start generation observer if we need to wait for the response ───
  if (payload.waitResponse && window.__qprompter__.activeDispatchId === payload.dispatchId) {
    startGenerationObserver(selectors.stops, selectors.spinner, payload);
  }

  return {};
}

function normalizePrompt(value) { return String(value ?? '').replace(/\s+/g, ' ').trim(); }
function composerText(el) { return normalizePrompt(el.value ?? el.innerText ?? el.textContent); }
function usableControl(el) {
  return el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden' &&
    !el.disabled && el.getAttribute('aria-disabled') !== 'true' && !el.closest('[inert], [aria-hidden="true"]');
}

/**
 * Wait up to timeoutMs for an enabled, visible Send button in this composer.
 * Returns the button element or null if the timeout expires.
 *
 * ChatGPT enables the Send button asynchronously after React processes the
 * input event — this loop is far more reliable than a fixed `delay()`.
 */
function pollForSendButton(buttonSelectors, input, timeoutMs = 3000) {
  const scope = input.closest('form, [data-testid="composer-form"]') || document;
  const label = el => [el.getAttribute('aria-label'), el.title, el.textContent, el.getAttribute('data-testid')].filter(Boolean).join(' ');
  const canSend = el => usableControl(el) && !/stop|regenerate|feedback|share|voice|dictat/i.test(label(el));
  return waitForPage(() => {
    // Try every known selector first.
    for (const sel of buttonSelectors) {
      if (scope === document && sel === 'button[type="submit"]') continue;
      const el = [...scope.querySelectorAll(sel)].find(canSend);
      if (el) return el;
    }
    // Broad fallback: any visible, enabled send/submit button.
    const allBtns = Array.from(scope.querySelectorAll('button, [role="button"]'));
    const fallback = allBtns.find(btn => canSend(btn) && /^(send|submit|generate)(\s+(message|prompt|now))?$/i.test(
      (btn.getAttribute('aria-label') || btn.title || btn.textContent || '').trim()
    ));
    return fallback;
  }, timeoutMs);
}

// Most chats enable Send and clear their composer via DOM changes. React to
// those changes even when Chrome throttles timers in the background.
function waitForPage(read, timeoutMs) {
  const immediate = read();
  if (immediate) return Promise.resolve(immediate);
  return new Promise(resolve => {
    const check = () => { const result = read(); if (result) finish(result); };
    const observer = new MutationObserver(check);
    const fallback = setInterval(check, 250);
    const timeout = setTimeout(() => finish(null), timeoutMs);
    function finish(result) {
      observer.disconnect();
      document.removeEventListener('input', check, true);
      clearInterval(fallback);
      clearTimeout(timeout);
      resolve(result);
    }
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['class', 'style', 'disabled', 'hidden', 'aria-label', 'aria-disabled', 'data-testid'] });
    document.addEventListener('input', check, true);
  });
}

// ══════════════════════════════════════════════════════════════════════════
// Framework-safe input setter
// ══════════════════════════════════════════════════════════════════════════

async function setInputValue(el, text, ensureEmpty) {
  el.focus();
  ensureEmpty();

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
    if (!text) {
      const range = document.createRange();
      range.selectNodeContents(el);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    }
    const ok = document.execCommand?.(text ? 'insertText' : 'delete', false, text);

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

function startGenerationObserver(stopSelectors, spinnerSelectors, payload) {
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
  // — Slow generation starts are allowed; the worker also checks the page.
  // — Hard maximum: 10 minutes absolute wall time.
  const HARD_MAX_MS       = 600_000; // 10 minutes absolute maximum
  const observerStartTime = Date.now();
  let idleTickCount       = 0;

  qprompterLog.log('[Qprompter Observer] Starting — hard limit 10min, with worker fallback.');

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
    const timedOut = reason === 'hard-limit' || reason === 'idle-timeout';
    chrome.runtime.sendMessage({
      action: timedOut ? 'CHECK_PROGRESS' : 'NOTIFY_GENERATION_COMPLETE',
      promptId: payload.promptId, dispatchId: payload.dispatchId,
      error: timedOut ? 'Response completion could not be confirmed. Review the chat before retrying.' : undefined
    }, () => void chrome.runtime.lastError);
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
    if (signal.aborted || window.__qprompter__.activeDispatchId !== payload.dispatchId) { cleanup('cancelled'); return; }

    // Absolute hard limit — prevents observer from living forever.
    if (Date.now() - observerStartTime > HARD_MAX_MS) {
      console.warn('[Qprompter Observer] Hard limit (10 min) reached — reporting an unconfirmed response.');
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
        // Do not fail after a few page timer ticks. In hidden tabs these
        // timers are throttled; the worker's durable watchdog also observes output.
      }
    }
  }, 300);
  signal.addEventListener('abort', () => cleanup('cancelled'), { once: true });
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
