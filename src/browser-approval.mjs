import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Keep this encoder in sync with approval.html. Arrays retain their original order.
export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function createBrowserApproval() {
  const key = randomBytes(24);
  return {
    pairingCode: key.toString('hex'),
    verify({ action, epoch, threadId, requestHandle, previewDigest, decision, content }, proof) {
      if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) return false;
      const scope = ['codex-bridge/browser-approval/v3', action, epoch, threadId, requestHandle];
      if (action === 'submit') scope.push(previewDigest, decision, content);
      else if (action !== 'detail') return false;
      const message = canonicalJson(scope);
      const expected = createHmac('sha256', key).update(message).digest();
      return timingSafeEqual(expected, Buffer.from(proof, 'hex'));
    }
  };
}
