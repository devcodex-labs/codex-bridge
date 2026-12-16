import { access } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { isolatedChrome } from './visual-chrome.mjs';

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
