<div align="center">

<img src="icons/icon512.png" width="156" height="156" alt="QPrompter QP logo">

# QPrompter

### Prompt queues for AI chat tabs

An MIT-licensed, open-source Chrome extension. Compose prompts, set the gap between them, and run a queue from Chrome's side panel.

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-238636?style=flat-square" alt="MIT License"></a>
  <a href="manifest.json"><img src="https://img.shields.io/badge/version-1.5.0-111111?style=flat-square" alt="Version 1.5.0"></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/Chrome-120%2B-111111?style=flat-square" alt="Chrome 120 or newer declared in the manifest"></a>
  <a href="manifest.json"><img src="https://img.shields.io/badge/extension-Manifest_V3-111111?style=flat-square" alt="Manifest V3 extension"></a>
  <a href="#verification"><img src="https://img.shields.io/badge/local_checks-114_passed-238636?style=flat-square" alt="114 local automated checks passed on 2 December 2026"></a>
</p>

**[Download v1.5.0 ZIP · 3.44 MB](https://github.com/theponytailguy/qprompter/raw/refs/heads/main/dist/qprompter-1.5.0.zip)**

[Quick start](#quick-start) · [Features](#features) · [How it works](#how-it-works) · [Platforms](#platform-coverage) · [FAQ](#faq) · [Development](#development) · [Contributing](CONTRIBUTING.md)

</div>

> [!NOTE]
> The current build has passed local automated checks using simulated Chrome APIs and representative chat pages. Signed-in provider runs and installed-extension interaction still need live verification. See the [product audit](PRODUCT-AUDIT.md) for coverage and remaining checks.

## Quick start

1. [Download the extension ZIP](https://github.com/theponytailguy/qprompter/raw/refs/heads/main/dist/qprompter-1.5.0.zip) and extract it.
2. Open `chrome://extensions` in desktop Chrome and enable **Developer mode**.
3. Choose **Load unpacked** and select the extracted folder containing `manifest.json`.
4. Open an AI chat site listed in [Platform coverage](#platform-coverage) and sign in.
5. Click QPrompter's toolbar icon to open the side panel for that tab.
6. Add your prompts, choose a gap, optionally enable **Smart Response Waiter**, and press **Start**.

The manifest declares Chrome 120 as its minimum version. Verification on that exact version remains pending. Keep Chrome running and the computer awake during a queue.

You can also load this repository directory directly as an unpacked extension. The source runs without a build step. Node.js is needed for the developer tests.

## Features

| | What you can do |
|---|---|
| **Prompt queues** | Add, edit, duplicate, reorder, delete, or import prompts from a text file. Set a gap in seconds or minutes. |
| **A workspace per tab** | Keep separate queues, history, progress, and controls in each supported chat tab. Run queues in multiple tabs. |
| **Response waiting** | Use page and network signals to wait for a response before starting the next gap. Completion is inferred and can require review. |
| **Template library** | Browse 100 bundled templates across 10 categories. Search, customize fields, save favorites, and create personal templates. |
| **Image prompts** | Choose a preset or write your own image prompt. QPrompter submits the text, and the provider determines the output. |
| **History and recovery** | Copy or requeue history entries, export a JSON backup, and restore saved work from closed tabs. |

The side panel has five sections — **Queue**, **Images**, **Library**, **History**, and **Settings**. Themes, templates, and preferences are shared across tabs.

## How it works

```mermaid
flowchart LR
    A[Your prompt queue] --> B[Submit in its owning tab]
    B --> C{Response waiter enabled?}
    C -->|Yes| D[Observe response completion]
    C -->|No| E[Wait the configured gap]
    D -->|Completion confirmed| E
    D -->|Timeout or provider error| P[Pause for review]
    E --> F[Next pending prompt]
    F --> B
```

The minimum gap is **30 seconds**. Chrome's scheduling can make it longer. With response waiting enabled, the gap begins after completion is detected. A response timeout pauses the queue for review.

### Tab ownership

Each panel is bound to the tab that opened it. Switching tabs or closing the panel allows the existing run to continue in its owning tab.

A conversation change pauses remaining work and requires confirmation before resuming. When a provider assigns a new chat URL after the first prompt, QPrompter checks the submitted user-message receipt before accepting that URL automatically. Missing evidence requires confirmation.

Pause retains tracking for an in-flight response. Stop cancels extension dispatch and observation, and an interrupted item requires review before requeuing. Closing a tab or restarting Chrome saves its work under **Settings → Saved queues**.

### Background scheduling

The service worker uses persisted state, per-tab alarms, and a watchdog scheduled at a 30-second cadence. Page snapshots provide a second way to check progress when hidden-page timers are throttled. Chrome can delay these checks.

**Protect Background Tabs** marks active queue tabs as non-discardable and restores their original setting when protection is released. Frozen tabs require the user to open the tab and resume. Recovery checks keep focus on the user's current tab.

## Platform coverage

The manifest enables the following sites. The evidence column describes the checks completed for this project.

| Platforms | Evidence available |
|---|---|
| ChatGPT, Claude, Gemini | Representative DOM fixtures check prompt insertion, send controls, acceptance signals, and response matching. |
| Microsoft Copilot, Bing chat, Poe, Character.AI | Named composer and send-button selectors in the content script. Complete signed-in queue runs remain pending. |
| Grok, Perplexity, DeepSeek, Mistral | Host routing and generic composer/button fallbacks. Live delivery and response-wait verification remain pending. |

Website changes can break selectors or completion detection. Bing eligibility is limited to its chat routes. DeepSeek and Mistral use `chat.deepseek.com` and `chat.mistral.ai`. The manifest also retains the legacy ChatGPT and Bard hosts.

See [Provider coverage in the product audit](PRODUCT-AUDIT.md#provider-coverage) before choosing a provider for a live run.

## Template library

Open **Library** to search by task, topic, or tag and filter by category. Search supports prefixes and aliases such as “CV” and “reels”.

- Open a template to read or copy the complete prompt.
- Use **Customize template** to fill reusable fields such as `{topic}` or `{notes}`. Multiline fields and a live preview help you review the final text before adding it to the queue.
- Star a template to keep it in **Favorites**.
- Choose **New template** to save a personal template, or **Save a copy** to edit a bundled template as your own.

Personal templates and favorites stay in local storage and are included in backups. If an imported personal template has the same ID but different content, restore keeps both versions.

## Data and permissions

| Data or access | How QPrompter uses it |
|---|---|
| Prompts, history, settings, templates | Stored in Chrome's local extension storage. |
| Queued prompt text | Inserted into the selected provider's chat page and submitted through its composer. The provider processes it under its own service terms. |
| JSON backups | Downloaded through the extension UI. They include the current tab's work, shared preferences, templates, and saved queues. |
| Host permissions and scripting | Inspect chat state and inject the content script on the sites listed in the manifest. |
| Network observation | Use request lifecycle signals to help detect generation activity in the owning tab. |
| Alarms and notifications | Schedule queue work and show enabled desktop alerts. |
| Offscreen permission | Retained for retiring legacy offscreen documents during extension updates. |

The reviewed runtime contains no QPrompter backend requests or telemetry uploads. Backups contain prompt text and history, so review them before sharing. Local storage retains up to **30 saved archives** and **1,000 history entries per tab**. Chrome's storage quota also limits capacity.

## Verification

The full local suite passed **114 tests on 2 December 2026**. These checks use the actual panel HTML, event handlers, runner, and content scripts with simulated Chrome APIs and chat-page fixtures.

The suite covers queue controls, two-tab isolation, stale messages, navigation, worker recovery, backup validation, template editing, rejected storage writes, and lists containing 1,000 queue and history records. The packaged files were checked against the source byte for byte.

Signed-in provider runs, physical interaction with the installed side panel, native downloads, and visual layout in Chrome remain unverified. The declared minimum Chrome version also needs a live check.

[Read the control inventory and audit](PRODUCT-AUDIT.md)

## FAQ

<details>
<summary><strong>Can I close the side panel or switch tabs during a run?</strong></summary>

Yes. Queue execution belongs to its chat tab. Chrome must remain running and the computer awake. Frozen or discarded pages can interrupt execution.

</details>

<details>
<summary><strong>What happens if I switch conversations?</strong></summary>

The queue pauses and asks for confirmation before sending remaining prompts into the new conversation. An interrupted in-flight item is marked failed for review.

</details>

<details>
<summary><strong>Does response waiting guarantee the AI has finished?</strong></summary>

It infers completion from page content, visible generation controls, and network signals. Providers can change these signals. Timeouts pause for review, and uncertain submissions require checking the chat before retrying.

</details>

<details>
<summary><strong>What does Images mode do?</strong></summary>

It formats newly added image prompts and queues their text. The selected provider and its available tools determine whether it generates an image. Opening Images leaves existing queued text intact.

</details>

<details>
<summary><strong>Can I restore a queue after closing its tab?</strong></summary>

Open **Settings → Saved queues** in another supported tab. Choose saved work and restore it. Restoring can replace that tab's queue and history, and the UI asks before replacement. An imported in-flight item becomes failed so you can review it before requeuing.

</details>

<details>
<summary><strong>How do I update an unpacked installation?</strong></summary>

Extract the new ZIP into the installation folder or update your source checkout. Reload QPrompter at `chrome://extensions`, then refresh open AI tabs to replace their old content-script contexts.

</details>

<details>
<summary><strong>Why is the ZIP about 3.44 MB?</strong></summary>

It includes six icon sizes and a lossless 1024-pixel QP logo master. The master uses uncompressed PNG and ZIP storage to meet the requested 3–4 MB package size.

</details>

## Development

Use Node.js **24 or newer** for the test suite. jsdom is a test-only dependency.

```bash
npm install --prefix tests
npm --prefix tests test
```

After changing source files, reload the extension and refresh the AI chat tabs.

<details>
<summary><strong>Source map</strong></summary>

| File | Responsibility |
|---|---|
| `manifest.json` | Manifest V3 configuration, permissions, side panel, shortcut |
| `background.js` | Panel configuration, message routing, template operations, shared watchdog |
| `tab-runner.js` | One runner per tab, queue controls, dispatch IDs, scheduling, recovery |
| `tab-state.js` | Scoped storage keys, archive writes, conversation identity |
| `backup.js` | Validate current and legacy exports, recover interrupted items, merge saved queues |
| `page-probe.js` | Worker-injected response snapshots |
| `content.js` | Composer insertion, submission, response observation, tab-local network signals |
| `sidepanel.html/css/js` | Main interface and shared controller |
| `popup.html/css/js` | Alternate interface using the shared controller |
| `studio.css` | Shared theme and responsive styling |
| `prompts-library.js` | Bundled template catalog |
| `template-library.js` | Search, variables, favorites, personal templates, restore validation |
| `offscreen.html/js` | Legacy entry points retained for updates |
| `icons/` | Selected QP logo, 16–512 px icons, 1024 px master |

The panel URL carries its owning tab ID. Queue and history storage keys use `qprompter:tab:<id>:<field>`. Each runner has its own mutation chain, dispatch guard, alarms, and request tracking. Prompt and dispatch IDs reject stale completion messages.

Legacy global queue data migrates once to its original bound tab when available, or to the first initialized panel otherwise. The original data remains stored as a backup.

</details>

<details>
<summary><strong>Manual tab-isolation check</strong></summary>

1. Open ChatGPT in tab A and Claude or a second ChatGPT conversation in tab B.
2. Open QPrompter in A, add two distinct prompts, and enable Smart Response Waiter.
3. Switch to B. Open QPrompter there and check that its queue is separate.
4. Start both queues and check their progress while switching tabs.
5. Pause A and check that B continues.
6. Navigate A to another conversation with pending work. Check that Resume requires confirmation.
7. Close a tab with queued work and restore it from Saved queues in another tab.
8. Repeat with worker DevTools closed so inspection does not mask worker suspension.

</details>

## Packaging

Run these commands from the project root to build the audited version.

```bash
python3 - <<'PYTHON'
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

runtime = """LICENSE manifest.json background.js tab-runner.js tab-state.js backup.js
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

Chrome’s shortcut assignment is visible at `chrome://extensions/shortcuts`.


## Contributing and support

[Report a bug](https://github.com/theponytailguy/qprompter/issues/new) with the extension version, Chrome version, provider, and steps to reproduce it. Remove private prompt text and account details from logs or screenshots you share.

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, checks, and pull request instructions. For a feature request, describe the workflow you want to complete.

[Browse issues](https://github.com/theponytailguy/qprompter/issues) · [Review pull requests](https://github.com/theponytailguy/qprompter/pulls) · [Product audit](PRODUCT-AUDIT.md)

## Related repositories

| Repository | Purpose |
|---|---|
| [qprompter](https://github.com/theponytailguy/qprompter) | Extension source, packaged ZIP, tests, and product audit. |
| [qprompter-site](https://github.com/theponytailguy/qprompter-site) | Promotional site with an interactive, simulated queue preview. |
| [qprompter-page](https://github.com/theponytailguy/qprompter-page) | Separate static landing page with privacy and terms pages. |

Install the extension from this repository. The website repositories contain presentation code rather than the extension runtime.

## License

QPrompter is open source under the [MIT License](LICENSE). You can use, modify, and redistribute it, including commercially, while retaining the copyright and license notices.

