/**
 * Q3. Sealed Closed-Boundary Shadow DOM Pathfinding & Accessibility Tree Piercing
 *
 * Demonstrates two resilient strategies that ignore regenerated obfuscated class names:
 *  Strategy A: Pre-load `Element.prototype.attachShadow` capture via WeakMap +
 *              recursive semantic DFS across open & closed shadow roots.
 *  Strategy B: Zero-injection Chrome DevTools Protocol (CDP) piercing via
 *              `DOM.getDocument({ pierce: true })` and `Accessibility.getFullAXTree()`.
 *
 * Verifies both across two consecutive page reloads where the obfuscated class changes.
 */

const { chromium } = require('playwright-core');
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');

const HTML = fs.readFileSync(path.join(__dirname, 'shadow_lab.html'), 'utf8');

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HTML);
    });
    server.listen(4103, '127.0.0.1', () => resolve(server));
  });
}

// Injected before any page script executes so closed ShadowRoots are captured safely
const SHADOW_CAPTURE_INIT_SCRIPT = () => {
  const closedRootMap = new WeakMap();
  const originalAttachShadow = Element.prototype.attachShadow;

  Object.defineProperty(Element.prototype, 'attachShadow', {
    configurable: true,
    value: function patchedAttachShadow(init) {
      const root = originalAttachShadow.call(this, init);
      if (init && init.mode === 'closed') {
        closedRootMap.set(this, root);
      }
      return root;
    },
  });

  /**
   * Recursive DFS across light DOM, open shadow roots, and captured closed shadow roots.
   * Never depends on volatile class names or absolute structural XPaths.
   */
  window.__pierceShadowFind = function pierceShadowFind(predicate, startNode = document) {
    const visited = new Set();

    function walk(node) {
      if (!node || visited.has(node)) return null;
      visited.add(node);

      if (node.nodeType === Node.ELEMENT_NODE && predicate(node)) {
        return node;
      }

      // 1. Open shadow root
      if (node.shadowRoot) {
        const hit = walk(node.shadowRoot);
        if (hit) return hit;
      }

      // 2. Captured closed shadow root (sealed against naive element.shadowRoot access)
      if (node instanceof Element && closedRootMap.has(node)) {
        const hit = walk(closedRootMap.get(node));
        if (hit) return hit;
      }

      // 3. Regular children / slotted light DOM children
      const children = node.children || node.childNodes || [];
      for (const child of children) {
        const hit = walk(child);
        if (hit) return hit;
      }

      return null;
    }

    return walk(startNode);
  };
};

// Recursive CDP flattened DOM walker (requires NO JS injection into the target page)
function findInCdpDomTree(node, matchFn) {
  if (!node) return null;
  if (matchFn(node)) return node;

  if (Array.isArray(node.shadowRoots)) {
    for (const sr of node.shadowRoots) {
      const hit = findInCdpDomTree(sr, matchFn);
      if (hit) return hit;
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = findInCdpDomTree(child, matchFn);
      if (hit) return hit;
    }
  }
  if (node.contentDocument) {
    const hit = findInCdpDomTree(node.contentDocument, matchFn);
    if (hit) return hit;
  }
  return null;
}

function getAttr(node, name) {
  if (!Array.isArray(node.attributes)) return null;
  for (let i = 0; i < node.attributes.length; i += 2) {
    if (node.attributes[i] === name) return node.attributes[i + 1];
  }
  return null;
}

async function main() {
  const server = await startStaticServer();
  let browser;
  const seenClasses = [];

  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });

    // --- Run 1: Strategy A (WeakMap attachShadow hook + semantic predicate) ---
    const contextA = await browser.newContext();
    await contextA.addInitScript(SHADOW_CAPTURE_INIT_SCRIPT);
    const pageA = await contextA.newPage();
    await pageA.goto('http://127.0.0.1:4103', { waitUntil: 'domcontentloaded' });

    const classA = await pageA.evaluate(() => window.__CURRENT_OBFUSCATED_CLASS__);
    seenClasses.push(classA);

    const strategyARes = await pageA.evaluate(() => {
      // Confirm standard DOM query fails completely across closed boundary
      const naiveHit = document.querySelector('[data-qa-state="unlocked-token"]');
      const target = window.__pierceShadowFind(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('data-qa-state') === 'unlocked-token'
      );
      if (!target) return { ok: false, naiveHit: Boolean(naiveHit) };
      target.click();
      return {
        ok: true,
        naiveHit: Boolean(naiveHit),
        authorized: Boolean(window.__LEDGER_AUTHORIZED__),
        role: target.getAttribute('role'),
        liveStatus: document.getElementById('live-status').textContent,
      };
    });

    console.log('\n=== Strategy A (WeakMap attachShadow hook) ===');
    console.log(`Obfuscated Host Class (Load 1): ${classA}`);
    console.log('Result:', JSON.stringify(strategyARes));
    assert.strictEqual(strategyARes.naiveHit, false, 'Standard querySelector must NOT see closed shadow button');
    assert.strictEqual(strategyARes.ok, true);
    assert.strictEqual(strategyARes.authorized, true);
    await contextA.close();

    // --- Run 2: Strategy B (Zero-Injection CDP DOM Piercing + Accessibility Tree) ---
    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    await pageB.goto('http://127.0.0.1:4103', { waitUntil: 'domcontentloaded' });

    const classB = await pageB.evaluate(() => window.__CURRENT_OBFUSCATED_CLASS__);
    seenClasses.push(classB);
    assert.notStrictEqual(classA, classB, 'Class string should regenerate on reload');

    const cdp = await contextB.newCDPSession(pageB);
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const buttonNode = findInCdpDomTree(
      root,
      (n) => n.localName === 'button' && getAttr(n, 'data-qa-state') === 'unlocked-token'
    );
    assert.ok(buttonNode, 'CDP DOM.getDocument(pierce:true) must locate button inside closed ShadowRoot');

    const { nodes: axNodes } = await cdp.send('Accessibility.getFullAXTree');
    const axButton = axNodes.find((n) => n.role?.value === 'button' && !n.ignored);
    const axLiveRegion = axNodes.find(
      (n) => Array.isArray(n.properties) && n.properties.some((p) => p.name === 'live' && p.value?.value === 'assertive')
    );

    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: buttonNode.backendNodeId });
    const cx = (model.content[0] + model.content[2]) / 2;
    const cy = (model.content[1] + model.content[5]) / 2;
    await pageB.mouse.click(cx, cy);
    const authorizedB = await pageB.evaluate(() => Boolean(window.__LEDGER_AUTHORIZED__));

    console.log('\n=== Strategy B (Zero-Injection CDP DOM + Accessibility Tree) ===');
    console.log(`Obfuscated Host Class (Load 2): ${classB}`);
    console.log('AX Button Node Role/Props:', JSON.stringify({ role: axButton?.role?.value, focusable: axButton?.properties?.find((p) => p.name === 'focusable')?.value?.value }));
    console.log('AX Live Region Found:', Boolean(axLiveRegion));
    console.log('Authorized via CDP click:', authorizedB);
    assert.strictEqual(authorizedB, true);
    assert.ok(axButton, 'Accessibility tree must expose button role node');
    assert.ok(axLiveRegion, 'Accessibility tree must expose aria-live assertive status node');

    await contextB.close();
    console.log('\n[PASS] Both Q3 closed Shadow DOM strategies succeeded across mutated host classes!');
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
