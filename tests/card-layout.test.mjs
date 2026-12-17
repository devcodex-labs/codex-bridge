import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { evaluate, owned } from './fixtures/visual-browser.mjs';

// Use the actual card documents in a disposable Chromium iframe. The local
// host stub supplies MCP Apps context without a server or a real host session.
function mountCard(html, context, width, height) {
  document.body.replaceChildren();
  document.body.style.margin = '0';
  const frame = document.createElement('iframe');
  Object.assign(frame.style, { display: 'block', width: `${width}px`, height: `${height}px`, border: '0' });
  const deliver = data => frame.contentWindow.dispatchEvent(new frame.contentWindow.MessageEvent('message', {
    source: window, origin: 'https://layout.invalid', data: { jsonrpc: '2.0', ...data }
  }));
  const ready = new Promise(resolve => {
    window.postMessage = data => {
      if (data.method === 'ui/initialize') queueMicrotask(() => deliver({ id: data.id, result: {
        protocolVersion: data.params.protocolVersion, hostInfo: { name: 'layout-fixture', version: '1' },
        hostCapabilities: {}, hostContext: context
      } }));
      if (data.method === 'ui/notifications/initialized') resolve(true);
      if (data.method === 'ui/notifications/size-changed') window.cardFixture.reportedHeight = data.params.height;
    };
  });
  window.cardFixture = { frame, deliver };
  frame.srcdoc = html;
  document.body.append(frame);
  return ready;
}

function measureCard() {
  const { frame, reportedHeight } = window.cardFixture;
  const doc = frame.contentDocument;
  const main = doc.querySelector('main');
  const width = doc.documentElement.clientWidth;
  const bounds = main.getBoundingClientRect();
  const mainStyle = frame.contentWindow.getComputedStyle(main);
  const bodyStyle = frame.contentWindow.getComputedStyle(doc.body);
  return {
    gutter: [bounds.left, width - bounds.right], cardWidth: bounds.width, width,
    outerPadding: [parseFloat(bodyStyle.paddingLeft), parseFloat(bodyStyle.paddingRight)],
    innerPadding: [mainStyle.paddingLeft, mainStyle.paddingRight], radius: mainStyle.borderRadius,
    overflow: doc.documentElement.scrollWidth > width || doc.body.scrollWidth > width || main.scrollWidth > main.clientWidth,
    height: Math.ceil(doc.body.getBoundingClientRect().height), reportedHeight
  };
}

async function measured(browser) {
  // Let the body's ResizeObserver deliver the intrinsic height before checking it.
  const { result, exceptionDetails } = await browser.send('Runtime.evaluate', {
    expression: `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve((${measureCard})()))))`,
    returnByValue: true, awaitPromise: true
  });
  assert.equal(exceptionDetails, undefined);
  return result.value;
}

function assertLayout(layout, gutter, inner, reportsHeight) {
  assert.deepEqual(layout.gutter, gutter);
  assert.deepEqual(layout.outerPadding, gutter);
  assert.equal(layout.cardWidth, layout.width - gutter[0] - gutter[1]);
  assert.deepEqual(layout.innerPadding, [`${inner}px`, `${inner}px`]);
  assert.equal(layout.radius, '16px');
  assert.equal(layout.overflow, false);
  if (reportsHeight) assert.equal(layout.reportedHeight, layout.height);
}

test('production card gutters in isolated Chrome', { skip: process.platform !== 'win32' }, async t => {
  const browser = await owned(t);
  const scenarios = [
    { name: 'mobile portrait', width: 390, height: 844, mobile: true, context: { platform: 'mobile' }, gutter: [16, 16], inner: 14 },
    { name: 'mobile landscape safe areas', width: 844, height: 390, mobile: true,
      context: { platform: 'mobile', safeAreaInsets: { top: 0, left: 48, right: 20, bottom: 0 } },
      insets: { left: 30, right: 36 }, gutter: [48, 36], inner: 18 },
    { name: 'desktop wide', width: 960, height: 720, context: { platform: 'web' }, gutter: [0, 0], inner: 18 },
    { name: 'desktop narrow with touch', width: 390, height: 720, touch: true,
      context: { platform: 'desktop', deviceCapabilities: { touch: true, hover: false } }, gutter: [0, 0], inner: 14 },
    { name: 'missing platform', width: 390, height: 844, mobile: true,
      context: { deviceCapabilities: { touch: true, hover: false } }, gutter: [0, 0], inner: 14 },
    { name: 'mobile narrow with oversized safe areas', width: 320, height: 590, mobile: true,
      context: { platform: 'mobile', safeAreaInsets: { top: 0, left: 900, right: 900, bottom: 0 } }, gutter: [80, 80], inner: 14 }
  ];
  for (const kind of ['progress', 'approval', 'thread-admissions']) {
    const html = await readFile(new URL(`../src/${kind}.html`, import.meta.url), 'utf8');
    for (const scenario of scenarios) await t.test(`${kind}: ${scenario.name}`, async () => {
      const { width, height, context, insets, gutter, inner, mobile = false, touch = mobile } = scenario;
      await browser.send('Emulation.setDeviceMetricsOverride', { width, height, mobile, deviceScaleFactor: 1 });
      await browser.send('Emulation.setTouchEmulationEnabled', { enabled: touch });
      await browser.send('Emulation.setSafeAreaInsetsOverride', { insets: insets ?? {} });
      const { result, exceptionDetails } = await browser.send('Runtime.evaluate', {
        expression: `(${mountCard})(${JSON.stringify(html)}, ${JSON.stringify(context)}, ${width}, ${height})`,
        awaitPromise: true, returnByValue: true
      });
      assert.equal(exceptionDetails, undefined);
      assert.equal(result.value, true);
      assertLayout(await measured(browser), gutter, inner, kind !== 'thread-admissions');
      if (insets) {
        const patch = params => evaluate(browser, `window.cardFixture.deliver({ method: 'ui/notifications/host-context-changed', params: ${JSON.stringify(params)} })`);
        await patch({ theme: 'dark' });
        assertLayout(await measured(browser), gutter, inner, kind !== 'thread-admissions');
        await patch({ safeAreaInsets: { top: 0, left: 12, right: -1, bottom: 0 } });
        assertLayout(await measured(browser), [30, 36], inner, kind !== 'thread-admissions');
        await patch({ platform: 'desktop' });
        assertLayout(await measured(browser), [0, 0], inner, kind !== 'thread-admissions');
      }
    });
  }
});
