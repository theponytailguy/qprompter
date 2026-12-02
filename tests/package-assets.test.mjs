import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { createRequire } from 'node:module';

const root = new URL('../', import.meta.url);
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const manifest = JSON.parse(await readFile(new URL('manifest.json',root)));

test('release manifest, entry points, local modules, stylesheets and icon sizes', async () => {
  assert.equal(manifest.manifest_version,3);
  assert.equal(manifest.background.type,'module');
  assert.equal(manifest.side_panel.default_path,'sidepanel.html');
  const visited = new Set();
  async function check(file) {
    if (visited.has(file.href)) return;
    visited.add(file.href);
    const text = await readFile(file,'utf8');
    if (file.pathname.endsWith('.html')) {
      const dom = new JSDOM(text);
      for (const node of dom.window.document.querySelectorAll('link[href],script[src],img[src]')) {
        const resource = new URL(node.getAttribute('href') || node.getAttribute('src'),file);
        assert.ok(resource.href.startsWith(root.href));
        if (resource.pathname.endsWith('.js')) await check(resource);
        else await access(resource);
      }
      dom.window.close();
    } else {
      for (const match of text.matchAll(/^import\s+(?:.*?from\s+)?['"](.+?)['"]/gm)) await check(new URL(match[1],file));
    }
  }
  for (const file of [manifest.background.service_worker,manifest.side_panel.default_path,'popup.html','content.js','offscreen.html']) {
    await check(new URL(file,root));
  }
  for (const [size,path] of Object.entries(manifest.icons)) {
    const bytes = await readFile(new URL(path,root));
    assert.equal(bytes.readUInt32BE(16),Number(size));
    assert.equal(bytes.readUInt32BE(20),Number(size));
  }
});

for (const view of ['sidepanel','popup']) test(view + ' controls have names, unique IDs and valid tab relationships', async () => {
  const dom = new JSDOM(await readFile(new URL(view+'.html',root),'utf8'));
  const doc = dom.window.document;
  const ids = [...doc.querySelectorAll('[id]')].map(el=>el.id);
  assert.equal(new Set(ids).size,ids.length);
  for (const node of doc.querySelectorAll('button, input, select, textarea')) {
    const labels = [...(node.labels || [])].map(label=>label.textContent.trim()).join(' ');
    const name = node.getAttribute('aria-label') || labels || (node.tagName === 'BUTTON' && node.textContent.trim());
    assert.ok(name,'accessible name for '+node.outerHTML.slice(0,100));
  }
  for (const tab of doc.querySelectorAll('[role="tab"]')) {
    const pane = doc.getElementById(tab.getAttribute('aria-controls'));
    assert.equal(pane.getAttribute('role'),'tabpanel');
    assert.equal(pane.getAttribute('aria-labelledby'),tab.id);
  }
  assert.equal(doc.querySelectorAll('[role="tab"][tabindex="0"]').length,1);
  dom.window.close();
});
