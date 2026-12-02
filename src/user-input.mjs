import { BridgeRequestError } from './boundary.mjs';

export const userInputRequest = 'item/tool/requestUserInput';
const other = 'None of the above'; // Codex TUI's synthetic option when isOther is set.
const notePrefix = 'user_note: ';
const credential = /\b(?:passwords?|passphrases?|passcodes?|otp|verification codes?|one[- ]time codes?|credentials?|(?:access|refresh|session|auth|bearer)[-_ ]tokens?|(?:api|private)[-_ ]keys?|cookies?)\b|密码|口令|验证码|访问令牌|密钥|凭据/iu;
const credentialValue = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/u;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));
const exact = (value, sanitize) => JSON.stringify(value) === JSON.stringify(sanitize(value));
const text = (value, limit, allowEmpty = false) => typeof value === 'string' &&
  (allowEmpty || !!value.trim()) && value.length <= limit && !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Cs}]/u.test(value) &&
  !credential.test(value) && !credentialValue.test(value) && !/https?:\/\/[^\s]*[?@#]/iu.test(value);
const line = (value, limit) => text(value, limit) && !/[\n\t\u2028\u2029]/u.test(value);

export function userQuestions(params, sanitize) {
  const { itemId, isBlocking, questions } = params;
  if (!only(params, ['threadId', 'turnId', 'itemId', 'isBlocking', 'autoResolutionMs', 'questions']) ||
      !line(itemId, 512) || typeof isBlocking !== 'boolean' || !Array.isArray(questions) ||
      questions.length < 1 || questions.length > 3 || !exact(questions, sanitize)) return;
  const ids = new Set();
  for (const q of questions) {
    if (!only(q, ['id', 'header', 'question', 'isOther', 'isSecret', 'options']) ||
        !line(q.id, 128) || ['__proto__', 'constructor', 'prototype'].includes(q.id) || ids.has(q.id) ||
        !line(q.header, 128) || !text(q.question, 1024) ||
        (Object.hasOwn(q, 'isSecret') && q.isSecret !== false) ||
        (Object.hasOwn(q, 'isOther') && typeof q.isOther !== 'boolean')) return;
    ids.add(q.id);
    if (q.options == null) continue;
    if (!Array.isArray(q.options) || q.options.length > 6) return;
    const labels = new Set(q.isOther ? [other] : []);
    for (const o of q.options) {
      if (!only(o, ['label', 'description']) || !line(o.label, 160) || o.label.startsWith(notePrefix) ||
          labels.has(o.label) || !text(o.description, 512, true)) return;
      labels.add(o.label);
    }
  }
  return questions;
}

function validAnswer(question, answer) {
  if (!only(answer, ['answers']) || !Array.isArray(answer.answers)) return false;
  const values = answer.answers;
  const note = value => typeof value === 'string' && value.startsWith(notePrefix) && text(value.slice(notePrefix.length), 512);
  if (!question.options?.length) return values.length === 1 && note(values[0]);
  if (values.length < 1 || values.length > 2 || (values.length === 2 && !note(values[1]))) return false;
  return question.options.some(option => option.label === values[0]) || (question.isOther === true && values[0] === other);
}

export function userInputReply(questions, response, sanitize) {
  const answers = response.result?.answers;
  if (!only(response, ['result']) || !only(response.result, ['answers']) || !record(answers) ||
      Object.keys(answers).length !== questions.length ||
      !questions.every(q => Object.hasOwn(answers, q.id) && validAnswer(q, answers[q.id])) ||
      Buffer.byteLength(JSON.stringify(response.result)) > 6144 || !exact(response.result, sanitize)) {
    throw new BridgeRequestError('Invalid native question answers');
  }
  return { payload: { result: response.result }, confirm: false };
}
