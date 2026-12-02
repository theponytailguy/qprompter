# Contributing to QPrompter

Contributions are welcome, including bug reports, provider compatibility fixes, template improvements, documentation, and code.

## Report a bug or suggest a feature

Search the [existing issues](https://github.com/theponytailguy/qprompter/issues), then open an issue with the workflow or problem you want to address.

For bugs, include the extension version, Chrome version, provider, steps to reproduce, and expected and actual behavior. Mention whether the tab was active or in the background. Remove private prompts, account details, and credentials from any screenshots or logs.

## Set up a development copy

1. Fork the repository on GitHub and clone your fork.
2. Create a branch for your change.
3. Use Node.js 24 or newer and install the test dependencies.

```bash
npm install --prefix tests
```

4. Open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**. Select the repository folder containing `manifest.json`.
5. Reload the extension after source changes and refresh AI chat tabs to replace their content-script contexts.

The extension runs directly from the source files. The README's [source map](README.md#development) describes the main modules.

## Make and check a change

Keep the change focused on the issue you are addressing. For bug fixes, add a regression test when it can exercise the failing behavior. Existing tests use simulated Chrome APIs and representative chat-page fixtures.

Run the full suite before submitting code changes.

```bash
npm --prefix tests test
```

Provider selector changes also benefit from a signed-in live check. Describe the provider, Chrome version, and behavior you verified. State when a live check is still pending. The [product audit](PRODUCT-AUDIT.md) tracks the evidence available for each provider, and the README includes a [manual tab-isolation check](README.md#development).

The [packaging instructions](README.md#packaging) rebuild the extension ZIP, including its license and logo assets.

## Submit a pull request

Open a pull request from your branch to `theponytailguy/qprompter`'s `main` branch. Explain the problem, what changed, how you checked it, and any remaining limitations. Link the relevant issue when there is one.

## License

QPrompter is licensed under the [MIT License](LICENSE). Contributions are submitted under the same license. Keep the copyright and license notices when redistributing the project or substantial portions of it.
