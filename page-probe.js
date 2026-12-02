// This function is serialized by chrome.scripting. Keep all helpers inside it.
// The worker can sample a hidden page even when its own interval is throttled.
export function probeConversation(promptText, dispatchId) {
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
  const visible = element => !!element && element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== 'hidden';
  const last = selectors => {
    for (const selector of selectors) {
      const matches = [...document.querySelectorAll(selector)].filter(visible);
      if (matches.length) return { element: matches.at(-1), count: matches.length };
    }
    return { element: null, count: 0 };
  };
  const user = last([
    '[data-message-author-role="user"]', '[data-testid="user-message"]',
    'user-query .query-text', 'user-query', '[data-role="user"]'
  ]);
  const assistant = last([
    '[data-message-author-role="assistant"]', '[data-is-streaming]',
    '[data-testid="assistant-message"]', '.model-response-text', 'model-response',
    '[data-role="assistant"]'
  ]);
  let editor;
  for (const selector of ['#prompt-textarea', 'rich-textarea [contenteditable="true"]', '.ProseMirror[contenteditable="true"]', 'textarea', '[contenteditable="true"]', '[role="textbox"]']) {
    editor = [...document.querySelectorAll(selector)].find(el => visible(el) && !el.disabled && !el.readOnly &&
      el.getAttribute('aria-disabled') !== 'true' && !el.closest('[inert], [aria-hidden="true"]'));
    if (editor) break;
  }
  const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(visible);
  const stopButton = buttons.some(button => /stop|cancel generating/i.test(button.getAttribute('aria-label') || button.title || ''));
  const streaming = [...document.querySelectorAll(
    '[data-is-streaming="true"], .result-streaming, .streaming-indicator, .generating-loader, button.stop-button'
  )].some(visible);
  const images = [...(assistant.element?.querySelectorAll('img') || [])]
    .filter(image => !/avatar|profile/i.test(image.alt || ''));
  const pendingImages = images.some(image => !image.complete || image.naturalWidth === 0);
  const output = normalize(assistant.element?.textContent);
  const media = images.filter(image => image.complete && image.naturalWidth >= 96 && image.naturalHeight >= 96)
    .map(image => image.currentSrc || image.src).join('|');
  const text = `${output}|${media}`;
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  const alerts = [...document.querySelectorAll('[role="alert"], [data-testid="error-message"]')]
    .filter(visible).map(element => normalize(element.textContent)).join(' ');
  const blocked = /too many requests|you(?:'ve| have) reached.{0,40}limit|usage limit|rate limit|please (?:log|sign) in/i.test(alerts)
    ? alerts.slice(0, 240) : '';
  const state = window.__qprompter__;
  const receipt = state?.dispatchReceipts?.get(dispatchId);
  const messageId = assistant.element?.getAttribute('data-message-id') ||
    assistant.element?.closest('[data-message-id]')?.getAttribute('data-message-id') || '';
  return {
    url: location.href,
    assistantCount: assistant.count,
    fingerprint: `${assistant.count}:${messageId}:${(hash >>> 0).toString(16)}`,
    hasOutput: !!output || !!media,
    userMatchesPrompt: !!user.element && normalize(user.element.textContent) === normalize(promptText),
    busy: stopButton || streaming || pendingImages,
    ready: visible(editor) && !editor.disabled,
    hasDraft: !!editor && !!normalize(editor.value ?? editor.innerText ?? editor.textContent),
    blocked,
    assignmentMatchesDispatch: !!receipt && !receipt.navigationInvalidated &&
      !!receipt.userElement?.isConnected && !!user.element && receipt.userElement.contains(user.element) &&
      normalize(receipt.userElement.textContent) === normalize(promptText),
    assignmentPending: !!receipt && !receipt.navigationInvalidated && !receipt.userElement &&
      !!state?.attemptedDispatches?.has(dispatchId) && !state?.submittedDispatches?.has(dispatchId),
    submissionConversation: receipt?.expectedConversation || '',
    // A receipt survives worker suspension in the content-script world.
    submitted: !!state?.submittedDispatches?.has(dispatchId)
  };
}
