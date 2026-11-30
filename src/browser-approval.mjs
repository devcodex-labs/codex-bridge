import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export function createBrowserApproval() {
  const key = randomBytes(24);
  return {
    pairingCode: key.toString('hex'),
    verify({ epoch, threadId, requestHandle, decision = 'accept' }, proof) {
      if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) return false;
      const message = JSON.stringify(['codex-bridge/browser-approval/v1', epoch, threadId, requestHandle, decision]);
      const expected = createHmac('sha256', key).update(message).digest();
      return timingSafeEqual(expected, Buffer.from(proof, 'hex'));
    }
  };
}
