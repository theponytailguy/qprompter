/**
 * Qprompter — Offscreen Keep-Alive Script
 *
 * PURPOSE: Prevent Chrome from terminating the MV3 service worker during
 * active queue execution by maintaining a silent AudioContext.
 *
 * HOW IT WORKS:
 *   1. Creates an AudioContext with a silent oscillator (gain = 0).
 *      Chrome treats active audio contexts as "work in progress" and will
 *      not garbage-collect this offscreen document while it's playing.
 *   2. Pings the background service worker every 20 seconds via
 *      chrome.runtime.sendMessage. This keeps the SW event loop active
 *      even if all other event sources have gone quiet.
 *
 * LIFECYCLE:
 *   - Created by background.js startKeepAlive() when queue enters RUNNING.
 *   - Destroyed by background.js stopKeepAlive() on pause/stop/complete.
 *   - If the offscreen doc is somehow orphaned, the silent audio uses
 *     negligible CPU and the heartbeat will naturally stop when
 *     chrome.runtime.sendMessage fails (extension context invalidated).
 *
 * CHROME VERSION: Requires Chrome 109+ (chrome.offscreen API).
 */

// ── Silent Audio Context ──────────────────────────────────────────────────
// Create an inaudible oscillator. The AudioContext's "running" state prevents
// Chrome from reaping this document. Gain is set to 0 so no sound is emitted.
try {
  const audioCtx = new AudioContext();
  const oscillator = audioCtx.createOscillator();
  const gainNode = audioCtx.createGain();

  // Set gain to 0 — completely silent.
  gainNode.gain.value = 0;

  // Connect oscillator → gain (silent) → speakers (no output).
  oscillator.connect(gainNode);
  gainNode.connect(audioCtx.destination);

  // Start the oscillator. It runs silently until the document is destroyed.
  oscillator.start();

  // Explicitly call resume() in case autoplay restriction started it in suspended state.
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().then(() => {
      console.log('[Qprompter Offscreen] Audio context resumed successfully.');
    }).catch(err => {
      console.warn('[Qprompter Offscreen] Failed to resume audio context:', err.message);
    });
  } else {
    console.log('[Qprompter Offscreen] Silent audio context started.');
  }
} catch (err) {
  console.error('[Qprompter Offscreen] Failed to create audio context:', err.message);
}

// ── Heartbeat Ping ────────────────────────────────────────────────────────
// Ping the service worker every 20 seconds. This ensures the SW event loop
// stays active and can process incoming messages/alarms without delay.
const HEARTBEAT_INTERVAL_MS = 20_000;

const heartbeatTimer = setInterval(() => {
  try {
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_HEARTBEAT' }, () => {
      // If the extension context has been invalidated (e.g. extension updated),
      // stop pinging to avoid console spam.
      if (chrome.runtime.lastError) {
        console.warn('[Qprompter Offscreen] Heartbeat failed — stopping.', chrome.runtime.lastError.message);
        clearInterval(heartbeatTimer);
      }
    });
  } catch (err) {
    console.warn('[Qprompter Offscreen] Heartbeat send error — stopping.', err.message);
    clearInterval(heartbeatTimer);
  }
}, HEARTBEAT_INTERVAL_MS);

console.log('[Qprompter Offscreen] Heartbeat started (every 20s).');
