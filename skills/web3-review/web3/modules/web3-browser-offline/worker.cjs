'use strict';
const fs = require('node:fs');
function extractText() {
      const root = document.body || document.documentElement;
      let text = '', visited = 0, truncated = false;
      if (root) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (++visited > 10000 || text.length >= 16000) { truncated = true; break; }
          const p = node.parentElement;
          if (!p || ['SCRIPT','STYLE','NOSCRIPT','TEMPLATE'].includes(p.tagName)) continue;
          const s = getComputedStyle(p);
          if (s.display === 'none' || s.visibility === 'hidden' || !p.getClientRects().length) continue;
          const remaining = 16000 - text.length;
          if (node.nodeValue.length > remaining) truncated = true;
          text += node.nodeValue.slice(0, remaining);
          if (text.length < 16000) text += ' ';
          if (truncated) break;
        }
      }
      return { text: text.slice(0,16000).trim(), truncated, visited, title: document.title.slice(0,512) };
}
module.exports = { extractText };
if (require.main === module || process.env.WEB3_OFFLINE_WORKER === '1') (async () => {
  const { chromium } = require('/opt/playwright/node_modules/playwright');
  const html = fs.readFileSync(0, 'utf8');
  let browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true, timeout: 8000 });
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    await context.route('**/*', route => route.abort());
    if (typeof context.routeWebSocket !== 'function') throw new Error('Playwright routeWebSocket required');
    await context.routeWebSocket('**/*', ws => ws.close());
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 5000 });
    const cdp = await context.newCDPSession(page);
    const tree = await cdp.send('Page.getFrameTree');
    const world = await cdp.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'offline-extractor' });
    const result = await cdp.send('Runtime.evaluate', { contextId: world.executionContextId, returnByValue: true, expression: '(' + extractText.toString() + ')()' });
    if (result.exceptionDetails || !result.result.value) throw new Error('extraction failed');
    process.stdout.write(JSON.stringify(result.result.value));
    await context.close();
  } finally { if (browser) await browser.close(); }
})().catch(() => { process.stderr.write('isolated browser failed\n'); process.exitCode = 1; });
