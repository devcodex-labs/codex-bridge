const login = document.querySelector('#login');
const taskId = login.elements.taskId.value;
const status = document.querySelector('#status');
const handoff = document.querySelector('#handoff');
const user = document.querySelector('#user');
const next = document.querySelector('#continue');
const marker = document.querySelector('#marker');
const error = document.querySelector('#error');

async function post(path, body) {
  const response = await fetch(path, { method: 'POST', body, mode: 'same-origin', redirect: 'error' });
  return response.json();
}

function showError(text) {
  error.textContent = text;
  error.hidden = false;
}

login.addEventListener('submit', async event => {
  event.preventDefault();
  const button = login.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  error.hidden = true;
  const body = new URLSearchParams(new FormData(login));
  login.reset();
  try {
    const loginReply = post('/n06-p0/login', body);
    body.delete('password');
    const reply = await loginReply;
    if (reply.status !== 'SIGNED_IN') {
      showError('未能登录。请确认输入的是虚构账号和非空假密码，或重新打开测试页。');
      return;
    }
    login.remove();
    handoff.remove();
    status.textContent = 'SIGNED_IN';
    user.hidden = false;
    next.hidden = false;
  } catch {
    showError('本地测试服务未响应。');
  } finally {
    button.disabled = false;
  }
});

next.addEventListener('click', async () => {
  if (next.disabled) return;
  next.disabled = true;
  error.hidden = true;
  try {
    const reply = await post('/n06-p0/continue', new URLSearchParams({ taskId }));
    if (reply.status === 'LOGIN_REQUIRED') {
      status.textContent = 'LOGIN_REQUIRED';
      user.hidden = true;
      next.hidden = true;
      showError('本地测试会话已失效。请重新打开测试页。');
      return;
    }
    if (reply.status !== 'TASK_COMPLETE' || reply.marker !== marker.textContent) {
      showError('未能继续测试任务。');
      return;
    }
    status.textContent = 'TASK_COMPLETE';
    user.hidden = true;
    next.hidden = true;
    marker.hidden = false;
  } catch {
    showError('本地测试服务未响应。');
  } finally {
    next.disabled = false;
  }
});
