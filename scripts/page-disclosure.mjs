import { createHash } from 'node:crypto';

function requireMatch(ok) { if (!ok) throw new Error('Page unavailable'); }

// Inspect only the already-open public document entrusted by the local page owner.
// The card never supplies a URL, target, expression, selector or debugging address.
function disclosure() {
  // Operate on native controls only, never dispatch input to the focused tab.
  const nodes = [...document.querySelectorAll('*')];
  const forbidden = /password|sign[- ]?in|log[- ]?in|checkout|payment|purchase|banking|credential|account|credit card|private key|验证码|登录|密码|支付|账户|购买|密钥/i;
  if (document.readyState !== 'complete' || document.contentType !== 'text/html' ||
      nodes.length > 2000 || document.documentElement.outerHTML.length > 200000 ||
      document.querySelector('form,textarea,select,button,script,iframe,frame,embed,object,canvas,svg,video,audio,img,link,base,meta[http-equiv],a[download],[contenteditable]') ||
      nodes.some(el => el.shadowRoot || el.tagName.includes('-') || el.getAttributeNames().some(k => /^on/i.test(k)) ||
        forbidden.test(el.getAttribute('aria-label') ?? '') ||
        (el.tagName === 'INPUT' && (!['radio','checkbox'].includes(el.type) || el.form || el.hasAttribute('form')))) ||
      performance.getEntriesByType('navigation').some(n => n.redirectCount) ||
      performance.getEntriesByType('resource').some(r => r.initiatorType === 'script') ||
      forbidden.test(document.body.textContent) || forbidden.test(document.title) ||
      document.getAnimations().length || document.adoptedStyleSheets.length) throw Error();
  const ratio = devicePixelRatio, viewport = [innerWidth, innerHeight, ratio];
  const width = Math.min(innerWidth, 720), height = Math.min(innerHeight, 540);
  const controls = [...document.querySelectorAll('details > summary,input')];
  if (!controls.length || controls.length > 32) throw Error();
  const state = node => node.tagName === 'SUMMARY' ? node.parentElement.open : node.checked;
  function targets() {
    const result = [];
    for (const node of controls) {
      if (!node.isConnected || node.disabled || node.closest('a,[inert]') || node.matches(':disabled') ||
          (node.type === 'radio' && node.checked)) continue;
      const { x, y, width: w, height: h } = node.getBoundingClientRect();
      const box = [x, y, Math.min(w, width - x), h];
      if (x >= 0 && y >= 0 && box[2] >= 8 && h >= 8 && y + h <= height &&
          node.contains(document.elementFromPoint(x + box[2]/2, y + h/2))) result.push({ node, box });
    }
    return result;
  }
  function snapshot() {
    if (document.visibilityState !== 'visible' || window !== top || frames.length || document.getSelection()?.toString() ||
        innerWidth < 320 || innerHeight < 160 || devicePixelRatio !== ratio || visualViewport.scale !== 1 ||
        innerWidth !== viewport[0] || innerHeight !== viewport[1] || scrollX || scrollY || document.getAnimations().length) throw Error();
    return JSON.stringify([document.documentElement.outerHTML, controls.map(state), targets().map(t => t.box)]);
  }
  let current = snapshot(), changed = false;
  return { viewport, inspect(done, point, deadline) {
    if (done !== changed || snapshot() !== current) throw Error();
    if (point) {
      const hit = document.elementFromPoint(point.x, point.y);
      const selected = targets().filter(({ node, box: [x,y,w,h] }) => node.contains(hit) &&
        x <= point.x && point.x < x+w && y <= point.y && point.y < y+h);
      if (selected.length !== 1 || Date.now() >= deadline) throw Error();
      const node = selected[0].node, previous = state(node);
      if (node.tagName === 'SUMMARY') node.parentElement.open = !previous;
      else node.checked = !previous;
      if (state(node) === previous) throw Error();
      changed = true;
      current = snapshot();
    }
    return targets().map(t => t.box);
  } };
}

export async function bindDisclosure(browser, { loaderId, digest }) {
  requireMatch(loaderId && /^[a-f0-9]{64}$/.test(digest));
  const { send, targetId } = browser;
  async function verify() {
    const { frameTree: { frame, childFrames } } = await send('Page.getFrameTree');
    requireMatch(frame.id === targetId && frame.loaderId === loaderId && !childFrames?.length &&
      frame.url.length < 32768 && /^(https?:\/\/|data:text\/html;base64,)/.test(frame.url) &&
      createHash('sha256').update(frame.url).digest('hex') === digest);
    const pages = (await send('Target.getTargets')).targetInfos.filter(t => t.type === 'page' &&
      (!browser.context || t.browserContextId === browser.context));
    requireMatch(pages.length === 1 && pages[0].targetId === targetId);
  }
  await verify();
  await send('Network.enable');
  await send('Network.setBlockedURLs', { urls: ['*'] });
  await send('Emulation.setScriptExecutionDisabled', { value: true });
  const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: targetId, worldName: 'handoff' });
  const { result: { objectId }, exceptionDetails } = await send('Runtime.evaluate', {
    contextId: executionContextId, expression: '(' + disclosure + ')()'
  });
  // CDP also assigns object IDs to exceptions. Never inspect them as a page handle.
  if (exceptionDetails || !objectId) throw new Error('Visual handoff unavailable');
  const call = async (functionDeclaration, ...args) => {
    const result = await send('Runtime.callFunctionOn', { objectId, functionDeclaration,
      arguments: args.map(value => ({ value })), returnByValue: true });
    requireMatch(!result.exceptionDetails);
    return result.result.value;
  };
  const [vw, vh, ratio] = await call('function(){return this.viewport}');
  requireMatch(Number.isFinite(ratio) && ratio >= 0.5 && ratio <= 4);
  const w = Math.min(720, vw), h = Math.min(540, vh);
  const inspect = (done, ...args) => call('function(...a){return this.inspect(...a)}', done, ...args);
  return {
    get bounds() { return this.controls[0]; }, controls: await inspect(false), width: w, height: h,
    async validate() {
      await verify();
      await inspect(false);
    },
    async image(done, guard) {
      await verify();
      this.controls = await inspect(done);
      guard();
      const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true,
        clip: { x: 0, y: 0, width: w, height: h, scale: 1 } });
      await verify();
      await inspect(done);
      requireMatch(data.length <= 131072);
      const png = Buffer.from(data, 'base64');
      requireMatch(png.readUInt32BE(16) === Math.round(w * ratio) && png.readUInt32BE(20) === Math.round(h * ratio));
      guard();
      return data;
    },
    async select(point, deadline, consume) {
      await verify();
      consume();
      // Never dispatch a coordinate to a possibly replaced document.
      await inspect(this.changed ?? false, point, deadline);
      this.changed = true;
    }
  };
}
