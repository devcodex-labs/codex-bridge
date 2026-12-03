import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const host = '127.0.0.1';
const pagePath = '/n06-p0';
const cookieName = 'n06_p0_session';
const formType = 'application/x-www-form-urlencoded';
const maxBodyBytes = 1024;
const maxTasks = 128;
const taskLifetimeMs = 15 * 60 * 1000;
const taskMarker = 'n06-p0-synthetic-task';

const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...securityHeaders, ...headers }).end(body);
}

function json(res, status, data, headers = {}) {
  send(res, status, JSON.stringify(data), {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
  });
}

async function readForm(req) {
  if (Number(req.headers['content-length']) > maxBodyBytes) return null;
  const buffer = Buffer.alloc(maxBodyBytes);
  let length = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (chunk.length > maxBodyBytes - length) return null;
      chunk.copy(buffer, length);
      length += chunk.length;
    }
    return new URLSearchParams(buffer.toString('utf8', 0, length));
  } finally {
    buffer.fill(0);
  }
}

function hasSession(req, session) {
  if (!session) return false;
  const cookies = (req.headers.cookie ?? '').split(';').map(cookie => cookie.trim());
  const matches = cookies.filter(cookie => cookie.startsWith(cookieName + '='));
  return matches.length === 1 && matches[0] === cookieName + '=' + session;
}

export async function startPoc({ port = 0, log = console.log } = {}) {
  const [html, script] = await Promise.all([
    readFile(new URL('./public/index.html', import.meta.url), 'utf8'),
    readFile(new URL('./public/app.js', import.meta.url), 'utf8'),
  ]);
  const tasks = new Map();

  function reject(res, status, code) {
    log('error ' + code);
    json(res, status, { status: code }, { Connection: 'close' });
  }

  async function handle(req, res) {
    const authority = host + ':' + req.socket.localPort;
    const origin = 'http://' + authority;
    const originHeaders = req.headersDistinct.origin ?? [];
    if (req.headersDistinct.host?.length !== 1 || req.headers.host !== authority ||
        originHeaders.length > 1 || (originHeaders.length === 1 && originHeaders[0] !== origin) ||
        (req.method === 'POST' && originHeaders.length !== 1)) {
      return reject(res, 403, 'ORIGIN_REJECTED');
    }

    if (req.method === 'GET' && req.url === pagePath + '/') {
      const now = Date.now();
      for (const [id, task] of tasks) {
        if (task.expiresAt <= now) tasks.delete(id);
      }
      if (tasks.size >= maxTasks) return reject(res, 503, 'TASK_CAPACITY');
      const id = randomUUID();
      tasks.set(id, { expiresAt: now + taskLifetimeMs, session: null });
      return send(res, 200, html.replace('$$TASK_ID$$', id), {
        'Content-Type': 'text/html; charset=utf-8',
      });
    }
    if (req.method === 'GET' && req.url === pagePath + '/app.js') {
      return send(res, 200, script, { 'Content-Type': 'text/javascript; charset=utf-8' });
    }

    const isLogin = req.url === pagePath + '/login';
    if (!isLogin && req.url !== pagePath + '/continue') return reject(res, 404, 'NOT_FOUND');
    if (req.method !== 'POST') return reject(res, 405, 'METHOD_REJECTED');
    if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== formType) {
      return reject(res, 415, 'INVALID_FORM_TYPE');
    }
    const form = await readForm(req);
    if (!form) return reject(res, 413, 'BODY_TOO_LARGE');

    const fieldCount = form.size;
    const hasPassword = isLogin && (form.get('password')?.length ?? 0) > 0;
    form.delete('password');
    const task = tasks.get(form.get('taskId'));
    const validTask = task && task.expiresAt > Date.now();

    if (isLogin) {
      if (!validTask || fieldCount !== 3 || form.get('username') !== 'poc-user' || !hasPassword) {
        return reject(res, 400, 'INVALID_LOGIN');
      }
      task.session = randomBytes(32).toString('base64url');
      return json(res, 200, { status: 'SIGNED_IN', user: 'Synthetic user' }, {
        'Set-Cookie': cookieName + '=' + task.session + '; Path=' + pagePath + '; HttpOnly; SameSite=Strict',
      });
    }
    if (!validTask || fieldCount !== 1 || !hasSession(req, task.session)) {
      return reject(res, 401, 'LOGIN_REQUIRED');
    }
    return json(res, 200, { status: 'TASK_COMPLETE', marker: taskMarker });
  }

  const http = createServer({
    headersTimeout: 5_000,
    requestTimeout: 10_000,
    connectionsCheckingInterval: 1_000,
  }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.destroyed && !res.headersSent) reject(res, 500, 'REQUEST_FAILED');
      else log('error REQUEST_FAILED');
    });
  });
  const rejectExpectation = (_req, res) => reject(res, 417, 'EXPECTATION_REJECTED');
  http.on('checkContinue', rejectExpectation);
  http.on('checkExpectation', rejectExpectation);
  http.on('clientError', (_error, socket) => {
    log('error HTTP_PARSE_FAILED');
    if (!socket.writable) return socket.destroy();
    socket.end('HTTP/1.1 400 Bad Request\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  http.on('close', () => {
    tasks.clear();
    log('stopped');
  });

  const listening = once(http, 'listening');
  http.listen({ port, host });
  await listening;
  const url = 'http://' + host + ':' + http.address().port + pagePath + '/';
  log('listening ' + url);
  return { http, url };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { http } = await startPoc({ port: Number(process.argv[2] ?? 0) });
    const stop = () => {
      http.close();
      http.closeAllConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch {
    console.error('error START_FAILED');
    process.exitCode = 1;
  }
}
