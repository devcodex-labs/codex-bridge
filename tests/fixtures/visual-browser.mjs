import { access } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isolatedChrome, bindDisclosure } from './visual-chrome.mjs';

export async function owned(t, highDpi = false) {
  const b = await isolatedChrome(highDpi);
  t.after(async () => {
    await b.close();
    assert.equal(b.exitCode, 0);
    await assert.rejects(access(b.dir), { code: 'ENOENT' });
  });
  return b;
}
export async function evaluate(browser, expression) {
  const response = await browser.send('Runtime.evaluate', { expression, returnByValue: true });
  assert.ok(!response.exceptionDetails, 'evaluation failed');
  return response.result.value;
}

export async function disclosureFor(browser, markup = '<title>Build</title><main><h1>Build report</h1><details><summary>Review results</summary><p>Checks passed</p></details></main>') {
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 240, mobile: false, deviceScaleFactor: 1 });
  const url = 'data:text/html;base64,' + Buffer.from('<!doctype html>' + markup).toString('base64');
  const digest = createHash('sha256').update(url).digest('hex');
  const { loaderId } = browser.context
    ? (await browser.send('Page.getFrameTree')).frameTree.frame
    : await browser.send('Page.navigate', { url });
  return bindDisclosure(browser, { digest, loaderId });
}
