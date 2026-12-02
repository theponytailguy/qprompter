# Qprompter — AI Workflow Automation Studio

<img src="icons/icon128.png" width="96" height="96" alt="QPrompter black-and-white QP logo">

Queue prompts and run them sequentially in an AI chat tab using a Chrome Manifest V3 extension.

## Tab ownership

- Each supported AI tab has its own side panel, queue, history, progress, and alarms.
- Opening Qprompter in tab A does not open its panel in tab B. Return to tab A to see its panel again.
- Tabs can run independent queues concurrently. Switching tabs or closing the panel does not pause automation.
- Templates, preferences, and theme are shared across tabs.
- A conversation change pauses the queue. Resume asks the user to confirm the new conversation before sending remaining prompts. An interrupted in-flight item is marked failed for review rather than automatically resent.
- Initial ChatGPT, Claude, Gemini, and Grok draft-to-conversation URL assignment continues automatically when the submitted user message can be verified. Missing evidence or navigation by the user requires confirmation before remaining prompts can run.
- Closing a tab or restarting the browser saves its queue. Use **Settings → Saved queues** to restore or delete archived work. Archives also retain history from queues cleared on completion. Old browser tab IDs are never silently rebound.

## Install QPrompter 1.5.0

[Download the extension ZIP](https://github.com/sachinsplanet/qprompter/raw/refs/heads/main/dist/qprompter-1.5.0.zip), extract it, and open `chrome://extensions` in desktop Chrome. Enable **Developer mode**, choose **Load unpacked**, and select the extracted folder containing `manifest.json`.

## Development setup

The extension runs directly from these files. Node.js and npm are needed only for the developer test suite.

1. Use desktop Chrome 120 or newer.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Select **Load unpacked** and choose this repository directory.
4. Pin Qprompter, then open a supported AI chat website and sign in.
5. Click the toolbar icon to open Qprompter for that tab.
6. Add prompts, choose the gap and response-wait setting, then press **Start**.

After changing the source, reload Qprompter on the Extensions page and refresh AI tabs to replace old content-script contexts.

### Manual tab-isolation check

1. Open ChatGPT in tab A and Claude or a second ChatGPT conversation in tab B.
2. Open Qprompter in A, add two distinct prompts, and enable Smart Response Waiter.
3. Switch to B: A's panel should disappear. Open Qprompter in B: its queue should be separate.
4. Start both queues; switch between A and B. Each should keep its own progress and target.
5. Pause A: B should continue.
6. While A has remaining prompts, navigate A to another conversation. A should pause and ask for confirmation on Resume.
7. Close a tab with queued work. Restore it from Saved queues in another tab.
8. Repeat with worker DevTools closed so inspection does not mask worker suspension.

## Files and execution

| File | Responsibility |
|---|---|
| `manifest.json` | Manifest V3 configuration, permissions, side panel, shortcut |
| `background.js` | Tab-specific panel configuration, message routing, marketplace, shared watchdog |
| `tab-runner.js` | One isolated runner per tab, queue controls, dispatch IDs, scheduling, recovery |
| `tab-state.js` | Scoped storage keys, shared archive writes, conversation identity |
| `backup.js` | Validate current and legacy exports, recover interrupted items, merge saved queues |
| `page-probe.js` | Worker-injected response snapshots, independent of page intervals |
| `studio.css` | Shared charcoal theme and responsive interface styling |
| `sidepanel.html/css/js` | Main side-panel interface |
| `popup.html/css/js` | Alternate interface, loading the same controller as the side panel |
| `content.js` | Input insertion, submission, response observer, tab-local network signals |
| `prompts-library.js` | 100 bundled templates in 10 categories |
| `template-library.js` | Search, variables, favorites, personal templates and restore validation |
| `offscreen.html/js` | Inactive legacy entry points retained for updates |
| `icons/` | Black-and-white QP logo, 16–512 px icon exports, and 1024 px brand master |

The panel URL includes its owning tab ID. The interface never retargets a queue by querying the newly active tab when Start is pressed. Worker routing checks that message tab IDs agree with the panel URL; content-script messages use the browser-provided sender tab.

Queue and history keys have the form `qprompter:tab:<id>:<field>`. Each runner has its own mutation chain, submission guard, next-prompt alarm, response-timeout alarm, and request tracking. Completion messages include both prompt and dispatch IDs so stale events cannot advance another run. Pausing retains the current in-flight response rather than resetting it to pending.

Legacy global queue data is migrated once into its original bound tab when available, or the first initialized panel otherwise. Original legacy data remains stored as a backup.

### Background execution

The worker schedules a 30-second watchdog alarm while queues run or a paused queue still awaits an in-flight response. It reads persisted state to recover lost dispatch alarms and inspects response progress in the original tab. Stable response snapshots let it advance even when hidden-page intervals fail to send a completion message. Existing alarms keep their deadlines instead of being reset on every worker wake.

While **Protect Background Tabs** is enabled, running tabs are marked non-discardable. Their original setting is restored after work stops. Neither progress checking nor recovery activates a tab or steals focus. Frozen tabs pause with a message asking the user to open the tab and resume.

No silent audio or permanently awake worker is required. Updating an extension can invalidate old content listeners; a versioned connection check replaces those listeners before the next dispatch. Slow generation starts are allowed rather than failing after 18 seconds.

## Template library

Open **Library** to browse 100 templates, filter by category, or search by a task, topic or tag. Search accepts prefixes and familiar terms such as “CV” or “reels”. Cards show the purpose and the number of fields to customize.

- Use the star to keep a template in **Favorites**.
- Open a card to read or copy its complete prompt. **Customize template** accepts multiline source material and shows the resulting prompt as you type. You can copy the filled prompt or add it to the owning tab’s queue.
- Choose **New template** to save your own prompt with a name, category, description and tags. Reusable fields use braces, such as `{topic}` or `{notes}`.
- **Save a copy** opens a bundled template for personal editing. Your copies are available under **My templates**, with Edit and Delete controls.
- Favorites and personal templates are stored locally and shared across your extension views. Backups include them. Restore merges personal templates and retains both versions when the same ID has different content.

## Checks

From the repository root, use Node.js 24 or newer to run all product checks. jsdom is a test-only dependency. The Chrome API and AI pages are simulated.

```bash
npm install --prefix tests
npm --prefix tests test
```

The control inventory, provider coverage and remaining live checks are in the [product audit](PRODUCT-AUDIT.md).

## Packaging

Run these commands from the project root to build the audited version.

```bash
python3 - <<'PYTHON'
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

runtime = """manifest.json background.js tab-runner.js tab-state.js backup.js
page-probe.js content.js prompts-library.js template-library.js studio.css
sidepanel.html sidepanel.css sidepanel.js popup.html popup.css popup.js
offscreen.html offscreen.js""".split()
files = [Path(name) for name in runtime] + sorted(Path('icons').glob('*.png'))
Path('dist').mkdir(exist_ok=True)
with ZipFile('dist/qprompter-1.5.0.zip', 'w') as archive:
    for path in files:
        compression = ZIP_STORED if path.name == 'logo-master.png' else ZIP_DEFLATED
        archive.write(path, path.as_posix(), compress_type=compression)
PYTHON
```

The package includes the lossless 1024 px logo master and six icon sizes. The master uses uncompressed PNG and ZIP storage to keep the package within the requested 3–4 MB size.

Extract the ZIP into its own folder. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select the folder containing `manifest.json`. The toolbar action opens the side panel on an enabled chat site. Chrome’s shortcut assignment is visible at `chrome://extensions/shortcuts`.

## Operating limits

- The browser must remain running and the computer awake for continuous execution.
- The minimum configured gap is 30 seconds. Browser scheduling can delay execution further.
- Response completion is inferred from page and network signals. Timeouts pause for review; they do not count as successful responses. The retry setting retries confirmed-unsent failures once; uncertain submissions require review.
- AI website interfaces and selectors can change. Test every platform before advertising compatibility; some currently use generic selector fallbacks.
- Images formats new prompts you explicitly add as images. Your provider decides whether to generate an image. A chat with an existing draft pauses before insertion.
- Worker watchdog checks run at a minimum 30-second cadence and can be delayed by Chrome. Background completion confirmation may take longer than the foreground observer.
- Saved queues are retained locally, with up to 30 archives and 1,000 history entries per tab. Export includes the current tab’s work, shared settings and archives. Import validates the file and asks before replacing work. Imported archives merge with existing ones and retain the newest 30. A prior in-flight prompt becomes a failed item for review.
