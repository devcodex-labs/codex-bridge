import { BridgeRequestError } from './boundary.mjs';

export const userInputRequest = 'item/tool/requestUserInput';
const other = 'None of the above'; // Codex TUI's synthetic option when isOther is set.
const notePrefix = 'user_note: ';
const credentialName = /\b(?:password|passphrase|passcode|otp|verification code|one[- ]time code|credential|(?:(?:access|refresh|session|auth|bearer)[-_ ])?token|(?:api|private)[-_ ]key|cookie)s?\b|密码|口令|验证码|令牌|密钥|凭据/u;
// Match direct requests at sentence starts, where "should we" and "do not" remain part of the context.
const sentenceStart = /(?:^|[.!?。！？\n])\s*/u;
const credentialPrompt = /(?:(?:please\s+)?(?:enter|paste|provide|send|share|type|submit|give me|tell me)\s+(?:(?:your|the|a|an|actual|valid|current|existing|raw)\s+){0,4}|请?(?:输入|粘贴|提供|发送|填写|告诉我)(?:(?:你(?:的)?|当前|有效|实际|原始|API)\s*){0,3})/u;
const asksForCredential = new RegExp(sentenceStart.source + credentialPrompt.source + '(?:' + credentialName.source + ')', 'iu');
const asksForCredentialValue = new RegExp(sentenceStart.source + /(?:what is|what's)\s+(?:your|the)\s+(?:current\s+)?/u.source +
  '(?:' + credentialName.source + ')' + /(?=\s*(?:[?!.\r\n]|\b(?:for|of)\b|$))/u.source, 'iu');
const assignsCredential = new RegExp('(?:' + credentialName.source + ')' + /[ \t]*[:=][ \t]*["']?[^\s"'<>]{6,}/u.source, 'iu');
const credentialValue = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/u;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));
const text = (value, limit, sanitize, allowEmpty = false) => typeof value === 'string' &&
  (allowEmpty || !!value.trim()) && value.length <= limit && !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Cs}]/u.test(value) &&
  sanitize(value) === value && !credentialValue.test(value) && !assignsCredential.test(value) && !/https?:\/\/[^\s]*[?@#]/iu.test(value);
const line = (value, limit, sanitize) => text(value, limit, sanitize) && !/[\n\t\u2028\u2029]/u.test(value);
export const requestsCredential = value => asksForCredential.test(value) || asksForCredentialValue.test(value);
const formSecret = /^(?:\b(?:password|passphrase|passcode|otp|mfa code|verification code|one[- ]time code|api[-_ ]key|(?:access|refresh|session)[-_ ]token|payment credentials?|(?:credit |debit )?card number|cvv|cvc)\b|密码|口令|验证码|令牌|密钥|支付凭据|银行卡号)/iu;
export function requestsFormCredential(value) {
  if (typeof value !== 'string') return false;
  const prompts = /(?:\b(?:enter|paste|provide|send|share|type|submit|give me|tell me)\b|输入|粘贴|提供|发送|填写|告诉我)/giu;
  const qualifiers = /^\s*(?:(?:your|the|a|an|actual|valid|current|existing|raw|account|real)\s+|你(?:的)?|当前|实际|有效|真实){0,5}\s*/iu;
  for (const match of value.matchAll(prompts)) {
    const preceding = value.slice(0, match.index);
    if (/(?:\b(?:do not|don't|never|must not|should not|cannot|can't)(?:\s+(?:ever|please))?\s+|不要|禁止|不得|请勿)\s*$/iu.test(preceding)) continue;
    if (formSecret.test(value.slice(match.index + match[0].length).replace(qualifiers, ''))) return true;
  }
  return false;
}

// Form schema text is returned to ordinary authenticated MCP callers.
export function safeFormDisplayText(value, limit, sanitize) {
  return text(value, limit, sanitize) && !requestsFormCredential(value) &&
    !/https?:\/\/|\b(?:sk|xox[baprs])[-_][\w-]{8,}|\b(?:bearer|basic)\s+[\w+/=-]{8,}|[\w+/=-]{24,}|\p{Cs}/iu.test(value);
}

const prompt = (value, limit, sanitize, allowEmpty = false) =>
  text(value, limit, sanitize, allowEmpty) && !requestsCredential(value);

export function userQuestions(params, sanitize) {
  const { itemId, isBlocking, questions } = params;
  if (!only(params, ['threadId', 'turnId', 'itemId', 'isBlocking', 'autoResolutionMs', 'questions']) ||
      !line(itemId, 512, sanitize) || typeof isBlocking !== 'boolean' || !Array.isArray(questions) ||
      questions.length < 1 || questions.length > 3) return;
  const ids = new Set();
  for (const q of questions) {
    if (!only(q, ['id', 'header', 'question', 'isOther', 'isSecret', 'options']) ||
        !line(q.id, 128, sanitize) || ['__proto__', 'constructor', 'prototype'].includes(q.id) || ids.has(q.id) ||
        !line(q.header, 128, sanitize) || requestsCredential(q.header) || !prompt(q.question, 1024, sanitize) ||
        (Object.hasOwn(q, 'isSecret') && q.isSecret !== false) ||
        (Object.hasOwn(q, 'isOther') && typeof q.isOther !== 'boolean')) return;
    ids.add(q.id);
    if (q.options == null) continue;
    if (!Array.isArray(q.options) || q.options.length > 6) return;
    const labels = new Set(q.isOther ? [other] : []);
    for (const o of q.options) {
      if (!only(o, ['label', 'description']) || !line(o.label, 160, sanitize) || o.label.startsWith(notePrefix) ||
          requestsCredential(o.label) || labels.has(o.label) || !prompt(o.description, 512, sanitize, true)) return;
      labels.add(o.label);
    }
  }
  return questions;
}

function validAnswer(question, answer, sanitize) {
  if (!only(answer, ['answers']) || !Array.isArray(answer.answers)) return false;
  const values = answer.answers;
  const note = value => typeof value === 'string' && value.startsWith(notePrefix) &&
    text(value.slice(notePrefix.length), 512, sanitize);
  if (!question.options?.length) return values.length === 1 && note(values[0]);
  if (values.length < 1 || values.length > 2 || (values.length === 2 && !note(values[1]))) return false;
  return question.options.some(option => option.label === values[0]) || (question.isOther === true && values[0] === other);
}

export function userInputReply(questions, response, sanitize) {
  // Keys inside answers are native question IDs. Only validate the strings, not field-name redaction.
  const answers = response.result?.answers;
  if (!only(response, ['result']) || !only(response.result, ['answers']) || !record(answers) ||
      Object.keys(answers).length !== questions.length ||
      !questions.every(q => Object.hasOwn(answers, q.id) && validAnswer(q, answers[q.id], sanitize)) ||
      Buffer.byteLength(JSON.stringify(response.result)) > 6144) {
    throw new BridgeRequestError('Invalid native question answers');
  }
  return { payload: { result: response.result }, confirm: false };
}
