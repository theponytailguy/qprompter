# QPrompter 1.5.0 product audit

**Release decision — ready for a small desktop Chrome pilot. A public launch still needs evidence from signed-in AI sites and first-time users.**

Regression fixes verified 1 December 2026. The downloadable build is `dist/qprompter-1.5.0.zip`. The 2 December asset update added the selected black-and-white QP logo, six icon sizes and a 1024 px master. The MIT license is included in the ZIP. Its 26 packaged files match the reviewed source byte for byte. The automated suite ran against the source files. Every runtime file in the ZIP was compared byte for byte with that source.

## What the checks established

| Area | Actions exercised | Result |
|---|---|---|
| First interaction and navigation | All five sections, toolbar action configuration, tab ownership, theme toggle, arrow keys, Home and End, names and tab-panel associations | 57 static controls received interactions in the side panel and 56 in the alternate popup. The side panel has one additional Light Theme switch. |
| Queue | Empty actions, text entry, gap and unit, saved timer, image checkbox, Add, both text-import shortcuts and file label, Start, Pause, Resume, Stop and two-step Clear | Empty and invalid input produced feedback. Early alarms respected the saved gap. Returning from another tab preserved ownership. |
| Queue cards | Edit, empty and valid saves, Ctrl+Enter, Escape, Cancel, Duplicate, Up, Down, drag and drop, Delete and Show more | Order, prompt text and stored records were checked after the actions. Rejected writes preserved the composer draft. |
| Images | All six presets, custom text, image file import, response waiter and Add | Each preset filled the editor. New image prompts retained the user's wording. Browsing Images left existing text prompts intact. |
| Library | All 100 templates, category and collection filters, ranked search, favorites, live customization, raw and customized copy, personal creation, edits, copies, deletion and backup | Tests exercised both views, protected edits against simultaneous changes, retained drafts on quota failure, and kept populated fields through favorite updates. Eighteen bundled prompts gained clearer requirements. |
| History | Search, no results, Copy, Requeue, Delete, cancel and confirm Remove All, Show more | The chosen entry reached the test clipboard or returned to its owning queue. The search retained the correct row identity. |
| Settings and recovery | Default gap, response waiter, background-tab protection, desktop alerts, auto-scroll preference, retry, clear on complete, theme, export, import, saved queue selector, restore and delete | Export/import preserved archives. Malformed files left stored work intact. Cancellation preserved the original data. Interrupted prompts required review. |
| Dispatch and background work | Source worker and content scripts together, two simultaneous queues, hidden-page watchdog, duplicate receipts, slow starts, frozen pages, navigation, worker reinitialization and tab closure | Two fixture tabs each received their two prompts once and in order. A rejected Send click produced a reviewable failure. A pre-existing chat draft was preserved. |
| Capacity and packaging | 1,000 queue entries and 1,000 history entries in each view, quota rejection, near-quota archiving, runtime imports, icon sizes and archive integrity | The initial lists rendered 50 rows each and paging reached the next 50. A simulated full store preserved the unsaved prompt. The ZIP passed its asset and module checks. |

The suite contains **114 individual tests**. It uses the actual panel HTML, JavaScript event handlers, runner and content scripts. The DOM tests substitute Chrome APIs, clipboard, file selection, notifications, layout measurements and provider responses. The connected browser could not reach the local preview, and its automation interface does not expose the installed side panel. Physical clicks in an installed extension, visual layout, native downloads and authenticated provider runs remain unverified.

## Issues corrected in this build

The 1 December regression pass added 36 tests covering the following repairs and their recovery paths.

- Automatic assignment of a new conversation requires the submitted user message to match its content-script receipt. Manual navigation invalidates that evidence, including navigation before the old page content disappears. Delayed user-message rendering is checked within the submission wait.
- Completion saves the sent item, history and next-prompt deadline together. A failed history write keeps the dispatch recoverable and preserves the configured gap after worker recovery.
- A failed attempt before clicking Send clears the extension's unchanged draft so retry can proceed. User edits, navigation, cancellation and uncertain submissions preserve the draft.
- Legacy history-only workspaces migrate once, including histories skipped by an earlier migration. Existing tab work is preserved by saving legacy work in Saved queues, and failed migration writes remain retryable.
- Restoring a backup immediately reapplies background-tab protection to running and paused in-flight queues, preserving each tab's original discard setting.

- Opening Images or checking Image prompt previously rewrote pending prompts. Image formatting now applies when the user adds an image prompt.
- A visible Send button could be counted as delivery before the provider accepted the text. The content script now checks for a cleared composer or a new matching user turn. A click with an uncertain outcome pauses for review. The submission path also checks for user drafts and excludes hidden, disabled and unrelated controls.
- A delayed connection could submit after Stop. The worker now rechecks the active dispatch and uses a deadline. A second early alarm also respects the stored time of the next prompt.
- Old UI state could overwrite newer queue or history entries. Writes now check the version read by the panel, and simultaneous preference changes merge across tabs. The views share one controller.
- Backup import previously ignored archived queues. Restores now validate the entire file, merge archives and handle interrupted runs. Saved archives can be individually deleted. History-only work survives closing a tab after Clear on Complete.
- Large lists rebuilt all their cards together. Queue and history now render in batches. An open template form and an unsaved queue edit survive unrelated state refreshes.
- Keyboard users can traverse the tab bar and see focus on file and settings controls. The primary dark-theme button's color pair improved from 2.81 to 6.19 in contrast ratio. This calculation covers that color pair only.
- Host matching now uses the manifest's exact sites. The build uses the DeepSeek and Mistral chat subdomains, includes Perplexity’s www host and limits Bing eligibility to its chat routes. Broad tabs and temporary active-tab permissions were removed. [Chrome tab permissions](https://developer.chrome.com/docs/extensions/reference/api/tabs#permissions) · [DeepSeek](https://www.deepseek.com/) · [Mistral chat](https://chat.mistral.ai/) · [Perplexity](https://www.perplexity.ai/)

## Provider coverage

| Providers | Evidence available | Evidence still needed |
|---|---|---|
| ChatGPT, Claude, Gemini | Representative DOM fixtures exercise editor insertion, the chosen Send button, acceptance signals and response matching. | Current signed-in pages, new and existing chats, slow output, generated images, rate limits and hidden-tab completion. |
| Microsoft Copilot, Bing chat, Poe, Character.AI | Named input and button selectors in the content script. | A complete live queue on each advertised surface, including reliable response detection. |
| Grok, Perplexity, DeepSeek, Mistral | Host configuration and generic editor/button fallbacks. The corrected chat hosts passed routing checks. | Live composer, conversation identity, delivery and response-wait checks before advertising these integrations. |

The extension runs per installation. A large audience does not share one queue server. The size of a local queue, browser suspension, web-page changes and provider limits determine a user's experience. One thousand local records in a simulated DOM cannot establish throughput for thousands of people. Continuous work requires an awake computer and a running browser.

## Public launch gates

| Priority | What to establish | Suggested acceptance evidence |
|---|---|---|
| 1. Reliable delivery | Start with the provider you plan to advertise first. Use clean profiles on current Chrome and verify the declared minimum version separately. Test two conversations on the same site, a background tab, panel closure, navigation, connectivity loss and browser restart. | Every prompt can be accounted for in the intended conversation. Zero wrong-tab submissions, duplicates or lost drafts across the pilot. |
| 2. Installation and usability | Observe first-time users installing, pinning, opening the extension, adding two prompts and understanding a pause. Check the shortcut, permission prompts, native file import/export, clipboard and desktop alerts on the target OSes. | A suggested first gate is 9 of 10 testers completing their first two-prompt queue unaided. Record the exact step where anyone gets stuck. |
| 3. Readability and accessibility | Inspect both themes in a narrow side panel, at 200% zoom, with keyboard only, reduced motion and a screen reader. Measure scrolling and typing latency on a lower-powered computer and in long chats. | All actions stay reachable, focus remains visible, status is understandable and a draft survives a background update. |
| 4. Store and privacy | Publish a policy describing the data flow below, complete the dashboard disclosures, explain each host and permission, and review the chosen providers' terms for the intended distribution. Use a private tester release before opening the listing widely. | The public policy, store listing, requested permissions and actual build agree. The developer can reproduce the pilot from the submitted ZIP. [Chrome Web Store policies](https://developer.chrome.com/docs/webstore/program-policies/policies) · [Private tester distribution](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution) |

These thresholds are proposed pilot criteria. No installation, retention, conversion or real-user success rate has been measured in this audit.

## Data flow for the store disclosure

Prompts are submitted through the chat page the user selected. The extension inspects the composer, visible replies, generation controls and matching request events to track progress. Its local storage contains prompt text, history, settings, personal templates, favorite IDs, template search state, tab and conversation information, error messages and response fingerprints. JSON exports include readable prompt history, archived work, personal templates and favorites. The current retention rules allow 30 saved archives and 1,000 history entries per tab. Legacy migration also retains an original local backup. Clearing the active queue, deleting an archive and deleting a backup file are separate actions. This inventory is available for the publisher's privacy disclosure.

## Reproduce the checks

Run the following commands from the repository root using Node.js 24 or later.

```bash
npm install --prefix tests
npm --prefix tests test
```

For a manual installation, extract the ZIP, enable **Developer mode** at `chrome://extensions`, choose **Load unpacked**, and select the extracted folder containing `manifest.json`. After an upgrade, reload the extension and refresh the AI chat tab. The [README](README.md) includes packaging steps and the two-tab acceptance test.
