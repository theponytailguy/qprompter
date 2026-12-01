import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));

function readPackagedFile(path) {
  const url = new URL(path, root);
  assert.ok(url.href.startsWith(root.href), path + ' is outside the extension');
  assert.ok(existsSync(url), path + ' is missing from the extension');
  return readFileSync(url);
}

test('the service worker and side panel entry points are packaged', () => {
  for (const path of [manifest.background.service_worker, manifest.side_panel.default_path]) {
    assert.ok(readPackagedFile(path).length > 0);
  }
});

test('each manifest icon is a packaged PNG of the declared size', () => {
  for (const group of [manifest.icons, manifest.action.default_icon]) {
    for (const [size, path] of Object.entries(group)) {
      const icon = readPackagedFile(path);
      assert.equal(icon.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', path);
      assert.equal(icon.toString('ascii', 12, 16), 'IHDR', path);
      assert.equal(icon.readUInt32BE(16), Number(size), path + ' width');
      assert.equal(icon.readUInt32BE(20), Number(size), path + ' height');
    }
  }
});

test('local scripts, stylesheets, and images referenced by extension pages exist', () => {
  for (const path of [manifest.side_panel.default_path, 'popup.html', 'offscreen.html']) {
    const html = readPackagedFile(path).toString('utf8');
    for (const [, asset] of html.matchAll(/<(?:script|link|img)\b[^>]*\b(?:src|href)="([^"]+)"/g)) {
      if (!/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(asset)) {
        assert.ok(readPackagedFile(asset).length > 0);
      }
    }
  }
});
