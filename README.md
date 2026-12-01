# Qprompter — AI Workflow Automation Studio

> **QUEUE. AUTOMATE. AVOID HEADACHES.**

Qprompter is a power-user Chrome MV3 browser extension designed to queue multiple prompts and auto-dispatch them across generative AI chat platforms (including ChatGPT, Claude, and Gemini) sequentially. It handles prompt submission, monitors the AI response in real-time, waits for the generation to complete, and automatically triggers the next prompt in the queue after a configurable gap delay.

---

## 📖 Context

Generative AI chat models have transformed daily workflows, but running complex, multi-step prompts remains a slow, manual chore. Developers, data analysts, researchers, and creators frequently find themselves trapped in a cycle of:
1. Copy-pasting prompt 1.
2. Waiting for the response to finish.
3. Copy-pasting prompt 2.
4. Waiting again.

Qprompter turns these manual chat interfaces into automated execution pipelines. By running directly in the browser as an extension, it bridges the gap between raw API scripts (which are expensive and lack the rich web interface features of ChatGPT/Claude/Gemini) and manual input. Users can compose, reorder, import, and run prompt queues directly in their existing chat tabs.

---

## Install from source

1. Clone or download this repository. No build or dependency installation is required.
2. Open `chrome://extensions` in Chrome 116 or newer and turn on **Developer mode**.
3. Select **Load unpacked** and choose the folder containing `manifest.json`.
4. Pin Qprompter from the Extensions menu. Open a supported chat tab, then click the Qprompter toolbar icon to open its side panel.

If you edit the source, use **Reload** on the extension card before testing your changes.
Run `node --test test/package.test.mjs` to check that the files Chrome needs are present in the checkout.

---

## 🚀 Features

### 1. Interactive Queue Management
*   **Drag-and-Drop Reordering:** Easily prioritize prompts in the queue via mouse dragging or simple arrow buttons.
*   **In-Place Editing:** Double-click or click the edit icon to refine prompt text inside the queue card.
*   **Gap Customization:** Set custom delay timers (in seconds or minutes) per prompt or globally.
*   **Double-Confirm Clear:** Protection against accidental queue clears via a click-to-confirm warning indicator.

### 2. Smart Response Waiter
*   Detects when the AI platform starts and stops streaming responses (via network request interceptors and page DOM MutationObservers).
*   Holds the prompt queue until the response generation is 100% complete before firing the delay timer for the next prompt.

### 3. Creative Image Builder (Image Mode)
*   Provides inspiration presets (e.g. Product Shot, 3D Render, Anime Poster).
*   Enforces "Image Mode" syntax rewriting (stripping instructions like "generate", "create an image of", adding structural keywords like "8k resolution, balanced lighting") and automatically schedules dispatches to generative image interfaces.

### 4. Redesigned Templates Library
*   **Minimalist Scannable Layout:** A premium, space-efficient list layout in the Sidepanel and Popup featuring dynamic category-specific pastel SVG icons (Writing, Marketing, Social, Coding, Data, Business, and Image Generation).
*   **Inline Monospace Code Preview:** Clicking any template expands details inline with a beautifully-spaced monospace block and custom scrollbar for immediate prompt inspection.
*   **Dynamic Variable Customization Form:** Instantly parses placeholder tokens (e.g., `{topic}`, `{audience}`) and builds a customized variable input form dynamically.
*   **Smart Scroll Handling & Viewport Alignment:** Automatically aligns the UI dynamically via smooth scroll transitions to ensure forms are perfectly positioned without viewport clipping or scrolling overflow issues.

### 5. Persistent Running States
*   **Background Execution:** Allows users to close the extension popup, switch tabs, or minimize the browser while the automation executes reliably.
*   **Self-Healing Recovery:** A service worker wake can continue a queue in the same browser session. After a full Chrome restart, the queue is kept but pauses until you choose the intended chat and select **Resume**.

---

## 🛠️ Issues Solved by Qprompter

Building a stable automation runner within a Manifest V3 (MV3) Chrome Extension environment presents severe architectural obstacles. Qprompter successfully solves the following engineering challenges:

### 1. MV3 Service Worker 30-Second Inactivity Termination
*   **The Problem:** Manifest V3 background service workers are terminated by the browser after ~30 seconds of event inactivity. If a prompt's generation takes 45 seconds, the background script dies, freezing the queue.
*   **The Solution:** Implements a three-layer keep-alive persistence mechanism:
    1.  **Offscreen Document (Primary):** Starts an offscreen document holding a silent `AudioContext` playing a dummy oscillator at `gain = 0`. Because Chrome treats active audio playbacks as important active user work, the offscreen document is protected from garbage collection, keeping the parent Service Worker alive.
    2.  **Heartbeat Ping:** The offscreen script pings the service worker every 20 seconds (`OFFSCREEN_HEARTBEAT`), keeping the service worker event loop hot.
    3.  **chrome.alarms (Fallback):** Schedules all delayed dispatches via alarms rather than `setTimeout` to ensure the SW is revived even if it does go to sleep.

### 2. Chrome Memory Saver / Background Tab Discarding
*   **The Problem:** Chrome's Memory Saver aggressively suspends and "discards" background tabs. If the target AI tab gets discarded, prompt injection fails.
*   **The Solution:** The background runner monitors `tab.discarded` state inside `getStoredTargetTab()`. If the tab is discarded, Qprompter initiates an automatic revival sequence using `chrome.tabs.reload(tabId)` to wake up the tab in the background without stealing the user's active window focus.

### 3. Autoplay Policies on Silent Audio
*   **The Problem:** Chrome's Autoplay Policy suspends the `AudioContext` inside offscreen documents if initialized without a direct user gesture.
*   **The Solution:** The offscreen runner detects `suspended` states on load and programmatically invokes `.resume()`. Under `Reason.AUDIO_PLAYBACK` offscreen guidelines, this bypasses the gesture requirement and forces the context to enter a `running` state.

### 4. Obsolete Tab IDs across Browser Sessions
*   **The Problem:** Tab IDs are dynamically generated by Chrome. If the browser is restarted, any previously stored `currentTabId` references obsolete numbers, causing phantom errors.
*   **The Solution:** At browser startup, clear the stale tab binding and pause the queue. A prompt that was sending returns to Pending. Check your last chat before resuming, since that prompt may already have reached the chat.

### 5. Multi-Tab Clashing (Locked Tab-Binding)
*   **The Problem:** If a user has multiple AI platform tabs open, the automation could clash, sending prompts to the wrong active window.
*   **The Solution:** Establishes a locked **Bound Tab Model**. Once the queue starts, the active tab's ID is locked into storage. The extension visualizes this targeting with a live header banner showing the exact target (e.g. `Queue running on: Claude - Code Review`), and all runtime dispatches are isolated to that tab. If that specific tab closes, the runner pauses immediately.

### 6. Invalidated Extension Context Protection
*   **The Problem:** In MV3, background service worker recycles can cause injected content scripts to throw "Extension context invalidated" errors and crash when attempting keep-alive port communication.
*   **The Solution:** Guards keep-alive reconnect cycles using dynamic `chrome.runtime?.id` checks. If context invalidation is detected, the runner silently suspends reconnect requests to prevent browser console pollution.

### 7. Send Button Sync & Race Conditions
*   **The Problem:** Submission latency or slow UI state changes on the target platform could result in clicking the "Send" button before it becomes active/enabled.
*   **The Solution:** Implements a programmatic polling selector loop (up to 3 seconds with 100ms ticks) that monitors the target send button's visibility and enabled/active states, ensuring it is ready before submitting.

### 8. Dynamic ChatGPT Image Mode Integration
*   **The Problem:** Changing UI patterns in ChatGPT break static selector chains when the runner needs to click the image tool attachment button prior to submitting image prompts.
*   **The Solution:** Combines a multi-layered attach button selector fallback stack (supporting data-testids, ARIA labels, form scan fallbacks, and dropdown options) with short-lived dropdown presence polling to dynamically activate ChatGPT's Image Mode.

---

## 📐 Architecture Overview

```
                        ┌────────────────────────┐
                        │      popup.html/js     │  ◄─── User configures queue
                        └───────────┬────────────┘
                                    │ (runtime messages)
                                    ▼
  ┌──────────────────────────────────────────────────────────────────┐
  │                    background.js (Service Worker)                │
  │                                                                  │
  │  - Holds execution queue state & handles persistent alarms.      │
  │  - Manages tab-binding locks.                                   │
  │  - Spins up offscreen doc & handles heartbeats.                  │
  └─────────────┬───────────────────────────▲────────────────────────┘
                │                           │
   (Injects /   │                           │ (Heartbeat ping /
    dispatches) │                           │  keeps SW hot)
                ▼                           │
   ┌──────────────────────────┐    ┌────────┴─────────────────┐
   │       content.js         │    │     offscreen.html/js    │
   │                          │    │                          │
   │ Injected into target tab.│    │ Runs silent AudioContext │
   │ Handles input selection, │    │ to lock service worker   │
   │ click automation, and    │    │ in active memory state.  │
   │ completes generation.    │    └──────────────────────────┘
   └──────────────────────────┘
```

---

## 💻 Tech Stack
*   **Extension Format:** Manifest V3 (MV3)
*   **Languages:** Vanilla HTML5, Vanilla CSS3 (custom CSS variables, dark/light themes), Vanilla Javascript (ES6+)
*   **Apis Used:** `chrome.storage.local`, `chrome.storage.session`, `chrome.scripting`, `chrome.tabs`, `chrome.alarms`, `chrome.offscreen`, `chrome.notifications`, `chrome.webRequest`
*   **External Assets:** Lucide Icons (CDN)
