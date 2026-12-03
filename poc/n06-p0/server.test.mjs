import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { text as readText } from 'node:stream/consumers';
import test from 'node:test';
import { startPoc } from './server.mjs';

async function fixture(t) {
  const logs = [];
  const { http, url } = await startPoc({ log: line => logs.push(line) });
  const close = () => new Promise((resolve, reject) => {
    http.close(error => error ? reject(error) : resolve());
    http.closeAllConnections();
  });
  t.after(close);
  const origin = new URL(url).origin;
  const endpoint = path => new URL(path, url);
  const password = 'fake-' + randomBytes(16).toString('hex');
  async function inspect(response) {
    const text = await response.text();
    assert.equal(text.includes(password), false, 'response body leaked synthetic password');
    assert.equal([...response.headers.values()].some(value => value.includes(password)), false,
      'response headers leaked synthetic password');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.has('access-control-allow-origin'), false);
    return { response, text };
  }
  async function getTask() {
    const { response, text } = await inspect(await fetch(url));
    assert.equal(response.status, 200);
    const taskId = /name="taskId" value="([0-9a-f-]{36})"/.exec(text)?.[1];
    assert.ok(taskId, 'page lacks its task identifier');
    return { taskId, text, response };
  }
  async function post(path, fields, headers = {}) {
    return inspect(await fetch(endpoint(path), {
      method: 'POST',
      headers: { Origin: origin, ...headers },
      body: new URLSearchParams(fields),
    }));
  }
  t.after(() => {
    assert.equal(logs.some(line => line.includes(password)), false, 'logs leaked synthetic password');
    assert.ok(logs.every(line => line === 'listening ' + url || line === 'stopped' ||
      /^error [A-Z_]+$/.test(line)), 'unexpected log entry');
    assert.equal(http.listening, false);
    assert.equal(logs.at(-1), 'stopped');
  });
  return { http, url, endpoint, origin, post, getTask, inspect, password };
}

test('loopback listener and initial handoff page use only local resources', async t => {
  const { http, getTask, endpoint, inspect } = await fixture(t);
  assert.equal(http.address().address, '127.0.0.1');
  assert.equal(http.address().family, 'IPv4');
  const { text, response } = await getTask();
  assert.match(text, /LOGIN_REQUIRED/);
  assert.match(text, /请本人接管/);
  assert.match(text, /<script src="\/n06-p0\/app.js" defer>/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  const app = await inspect(await fetch(endpoint('app.js')));
  assert.equal(app.response.status, 200);
  assert.equal(/localStorage|sessionStorage|document\.cookie/.test(app.text), false);
});

test('Continue requires a valid session', async t => {
  const { getTask, post } = await fixture(t);
  const { taskId } = await getTask();
  for (const headers of [{}, { Cookie: 'n06_p0_session=invalid' }]) {
    const { response, text } = await post('continue', { taskId }, headers);
    assert.equal(response.status, 401);
    assert.equal(JSON.parse(text).status, 'LOGIN_REQUIRED');
  }
});

test('login keeps the password private and only the original task can continue', async t => {
  const { getTask, post, password } = await fixture(t);
  const { taskId } = await getTask();
  const other = await getTask();
  assert.notEqual(taskId, other.taskId);

  const login = await post('login', { taskId, username: 'poc-user', password });
  assert.equal(login.response.status, 200);
  assert.equal(login.text, '{"status":"SIGNED_IN","user":"Synthetic user"}');
  const cookies = login.response.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  const [cookie, ...attributes] = cookies[0].split('; ');
  assert.ok(/^n06_p0_session=[A-Za-z0-9_-]{43}$/.test(cookie), 'invalid opaque session format');
  assert.ok(attributes.includes('HttpOnly'));
  assert.ok(attributes.includes('SameSite=Strict'));
  assert.ok(attributes.includes('Path=/n06-p0'));
  assert.equal(attributes.some(attribute => /^(?:Domain|Expires|Max-Age)=/i.test(attribute)), false);
  assert.equal(login.text.includes(cookie), false);

  const wrong = await post('continue', { taskId: other.taskId }, { Cookie: cookie });
  assert.equal(wrong.response.status, 401);
  const done = await post('continue', { taskId }, { Cookie: cookie });
  assert.equal(done.response.status, 200);
  assert.equal(done.text, '{"status":"TASK_COMPLETE","marker":"n06-p0-synthetic-task"}');
  assert.equal(done.response.headers.has('set-cookie'), false);
});

test('invalid and oversized forms are rejected without echoing inputs', async t => {
  const { getTask, post, password, endpoint, origin, inspect } = await fixture(t);
  const { taskId } = await getTask();
  const valid = { taskId, username: 'poc-user', password };
  for (const fields of [
    { ...valid, password: '' },
    { ...valid, username: 'another-user' },
    { ...valid, taskId: 'unknown-task' },
    [...Object.entries(valid), ['password', password]],
  ]) {
    const { response, text } = await post('login', fields);
    assert.equal(response.status, 400);
    assert.equal(text, '{"status":"INVALID_LOGIN"}');
    assert.equal(response.headers.has('set-cookie'), false);
  }
  const overlong = { ...valid, password: password.repeat(100) };
  assert.equal((await post('login', overlong)).response.status, 413);

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(new URLSearchParams(overlong).toString()));
      controller.close();
    },
  });
  const chunked = await inspect(await fetch(endpoint('login'), {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: stream, duplex: 'half',
  }));
  assert.equal(chunked.response.status, 413);
});

test('foreign and missing POST Origin are rejected while same-origin POST succeeds', async t => {
  const { getTask, post, password, endpoint, url, inspect } = await fixture(t);
  const { taskId } = await getTask();
  const fields = { taskId, username: 'poc-user', password };
  for (const headers of [
    { Origin: 'https://example.invalid' },
    { Origin: 'null' },
    { Origin: 'http://127.0.0.1:1' },
  ]) {
    const { response, text } = await post('login', fields, headers);
    assert.equal(response.status, 403);
    assert.equal(text, '{"status":"ORIGIN_REJECTED"}');
    assert.equal(response.headers.has('set-cookie'), false);
  }
  const noOrigin = await inspect(await fetch(endpoint('login'), {
    method: 'POST', body: new URLSearchParams(fields),
  }));
  assert.equal(noOrigin.response.status, 403);
  assert.equal(noOrigin.response.headers.has('set-cookie'), false);
  const sameOrigin = await post('login', fields);
  assert.equal(sameOrigin.response.status, 200);
  assert.equal(sameOrigin.text, '{"status":"SIGNED_IN","user":"Synthetic user"}');
  const foreignGet = await inspect(await fetch(url, { headers: { Origin: 'https://example.invalid' } }));
  assert.equal(foreignGet.response.status, 403);
  const query = await inspect(await fetch(endpoint('app.js?' + password)));
  assert.equal(query.response.status, 404);
});

test('rejects a forged Host attached to a local socket', async t => {
  const { url, inspect } = await fixture(t);
  // Node fetch rewrites Host. The built-in HTTP client preserves the wire header here.
  const result = await new Promise((resolve, reject) => {
    const req = request(url, { headers: { Host: 'example.invalid' } }, async response => {
      try {
        resolve(new Response(await readText(response), {
          status: response.statusCode,
          headers: response.headers,
        }));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end();
  });
  const { response, text } = await inspect(result);
  assert.equal(response.status, 403);
  assert.equal(text, '{"status":"ORIGIN_REJECTED"}');
});

test('synthetic handoff pauses the agent and resumes the original task after a status-only signal', async t => {
  const { getTask, post, password } = await fixture(t);
  const page = await getTask();
  assert.match(page.text, /<h1[^>]*>LOGIN_REQUIRED<\/h1>/);
  const signal = Promise.withResolvers();
  const states = [];
  let continueCalls = 0;
  let sessionCookie;

  // The fixture transport owns the cookie. Only the operator callback uses the fake password.
  async function operatorLogin(taskId) {
    const { response, text } = await post('login', { taskId, username: 'poc-user', password });
    assert.equal(response.status, 200);
    assert.equal(text === '{"status":"SIGNED_IN","user":"Synthetic user"}', true);
    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 1);
    sessionCookie = cookies[0].split(';', 1)[0];
    return JSON.parse(text).status;
  }

  async function continueTask(taskId) {
    assert.equal(taskId, page.taskId);
    continueCalls += 1;
    const { response, text } = await post('continue', { taskId }, { Cookie: sessionCookie });
    assert.equal(response.status, 200);
    assert.equal(text === '{"status":"TASK_COMPLETE","marker":"n06-p0-synthetic-task"}', true);
    return JSON.parse(text);
  }

  async function runAgent(taskId, state, operatorSignal, resumeTask) {
    assert.equal(state, 'LOGIN_REQUIRED');
    states.push(state);
    assert.equal(await operatorSignal, 'SIGNED_IN');
    states.push('SIGNED_IN');
    const result = await resumeTask(taskId);
    states.push(result.status);
    return result.marker;
  }

  const agent = runAgent(page.taskId, 'LOGIN_REQUIRED', signal.promise, continueTask);
  assert.deepEqual(states, ['LOGIN_REQUIRED']);
  assert.equal(continueCalls, 0);
  const operatorStatus = await operatorLogin(page.taskId);
  assert.deepEqual(states, ['LOGIN_REQUIRED']);
  assert.equal(continueCalls, 0, 'login alone must not resume the agent before the signal');
  signal.resolve(operatorStatus);
  assert.equal(await agent, 'n06-p0-synthetic-task');
  assert.deepEqual(states, ['LOGIN_REQUIRED', 'SIGNED_IN', 'TASK_COMPLETE']);
  assert.equal(continueCalls, 1);
  t.diagnostic('continue calls before login: 0; after login before signal: 0; after signal: 1 on original task');
});
