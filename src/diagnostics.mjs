import { approvalFiles, notificationMethods } from './protocol.mjs';
import { userInputRequest } from './user-input.mjs';

const errorMessages = {
  authenticationRequired: 'Codex CLI is not signed in or its credentials were rejected. On the Bridge machine, run `codex login --device-auth`, then try again.',
  accessDenied: 'The model provider denied access. Check that the account or API key can use the requested model.',
  rateLimitExceeded: 'The model provider is rate limiting requests. Wait before starting another turn.',
  usageLimitExceeded: 'Codex reached a usage or spending limit. Check the limits for the account or project.',
  contextWindowExceeded: 'The conversation is too large for this model. Start a new thread with less context.',
  modelNotFound: 'The requested model is unavailable. Check the configured model and the account’s model access.',
  serviceUnavailable: 'The model service is unavailable. Try again later.',
  connectionFailed: 'Codex could not complete its connection to the model service. Check network or proxy settings on the Bridge machine.',
  sandboxError: 'Codex reported a sandbox error. Check the sandbox settings and the local Codex session.'
};
const errorReasons = new Map([
  ['unauthorized', 'authenticationRequired'], ['rateLimitExceeded', 'rateLimitExceeded'],
  ['usageLimitExceeded', 'usageLimitExceeded'], ['sessionBudgetExceeded', 'usageLimitExceeded'],
  ['apiKeySpendLimitExceeded', 'usageLimitExceeded'], ['projectSpendLimitExceeded', 'usageLimitExceeded'],
  ['organizationSpendLimitExceeded', 'usageLimitExceeded'], ['contextWindowExceeded', 'contextWindowExceeded'],
  ['modelNotFound', 'modelNotFound'], ['serverOverloaded', 'serviceUnavailable'],
  ['internalServerError', 'serviceUnavailable'], ['sandboxError', 'sandboxError']
]);
const connectionErrors = ['httpConnectionFailed', 'responseStreamConnectionFailed',
  'responseStreamDisconnected', 'responseTooManyFailedAttempts'];
const statusReasons = new Map([[401, 'authenticationRequired'], [403, 'accessDenied'], [429, 'rateLimitExceeded']]);
const authMessage = /^(?:not logged in\b|not signed in\b|(?:codex(?: cli)? is |you are )not (?:logged|signed) in\b|missing bearer or basic authentication in header\b|could not parse your authentication token\b|your access token could not be refreshed\b|unexpected status 401\b)/i;

// Native messages and additionalDetails can contain URLs and credentials. Use
// them only to recognize known error signatures, never as public output.
export function nativeErrorDetails(native) {
  const info = native?.codexErrorInfo;
  const connection = info && typeof info === 'object' && connectionErrors.find(key => Object.hasOwn(info, key));
  const status = connection ? info[connection]?.httpStatusCode : undefined;
  const httpStatusCode = Number.isSafeInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  let reason = errorReasons.get(info) ?? statusReasons.get(httpStatusCode);
  if (!reason && [native?.message, native?.additionalDetails].some(value =>
    typeof value === 'string' && authMessage.test(value.trimStart()))) reason = 'authenticationRequired';
  if (!reason && connection) reason = httpStatusCode >= 500 ? 'serviceUnavailable' : 'connectionFailed';
  if (reason) return { reason, message: errorMessages[reason], ...(httpStatusCode !== undefined && { httpStatusCode }) };
}

const stages = Object.freeze({
  'invalid-native-frame': 'transport-read',
  'native-frame-too-large': 'transport-read',
  'truncated-native-frame': 'transport-read',
  'native-eof': 'transport-read',
  'native-stdout-error': 'transport-read',
  'native-stdin-error': 'transport-write',
  'native-process-error': 'process',
  'native-process-exited': 'process',
  'native-process-closed': 'process',
  'native-account-scope-changed': 'account',
  'native-initialize-failed': 'initialize',
  'native-initialization-schema-mismatch': 'initialize',
  'native-write-failed': 'transport-write',
  'native-write-guard-failed': 'transport-write',
  'native-notification-unknown': 'notification',
  'native-notification-schema-mismatch': 'notification',
  'native-notification-handler-failed': 'notification',
  'native-request-ingest-failed': 'server-request',
  'native-approval-reply-failed': 'approval-reply',
  'native-approval-expiry-reply-failed': 'approval-expiry',
  'native-user-input-reply-failed': 'user-input-reply',
  'bridge-closed': 'shutdown'
});
const schemaKeywords = new Set(['required', 'type', 'enum', 'const', 'oneOf', 'anyOf', 'allOf',
  'additionalProperties', 'minimum', 'maximum', 'minItems', 'maxItems']);
const schemaFields = new Set(['threadId', 'turnId', 'itemId', 'requestId', 'thread', 'turn', 'item',
  'id', 'type', 'status', 'items', 'error', 'completedAt', 'startedAt', 'completedAtMs', 'startedAtMs',
  'durationMs', 'itemsView', 'contentTokenCount', 'activeFlags', 'changes', 'diff', 'delta', 'tokenUsage']);
const signals = new Set(['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS',
  'SIGFPE', 'SIGKILL', 'SIGSEGV', 'SIGPIPE', 'SIGALRM', 'SIGTERM', 'SIGBREAK', 'SIGUSR1', 'SIGUSR2']);
const unsigned = value => Number.isSafeInteger(value) && value >= 0;

function exitFields(exitCode, signal) {
  return {
    ...(Number.isInteger(exitCode) && exitCode >= -0x80000000 && exitCode <= 0xffffffff && { exitCode }),
    ...(signals.has(signal) && { signal })
  };
}

export function nativeExit(exitCode, signal) {
  return Object.freeze({ at: new Date().toISOString(), ...exitFields(exitCode, signal) });
}

export function nativeFault(reason, { method, schemaKeyword, schemaField, frameBytes, frameLimitBytes, exitCode, signal } = {}) {
  if (!Object.hasOwn(stages, reason)) reason = 'bridge-closed';
  const stage = stages[reason];
  const fault = { reason, at: new Date().toISOString(), stage };
  if (stage === 'notification') fault.method = notificationMethods.has(method) ? method : 'unknown';
  if (stage === 'server-request' || stage === 'approval-reply' || stage === 'approval-expiry') {
    fault.method = Object.hasOwn(approvalFiles, method) ? method : 'unknown';
  }
  if (stage === 'user-input-reply') fault.method = method === userInputRequest ? method : 'unknown';
  if (reason === 'native-notification-schema-mismatch' && schemaKeywords.has(schemaKeyword)) {
    fault.schemaKeyword = schemaKeyword;
    if (schemaFields.has(schemaField)) fault.schemaField = schemaField;
  }
  if (stage === 'transport-read') {
    if (unsigned(frameBytes)) fault.frameBytes = frameBytes;
    if (unsigned(frameLimitBytes)) fault.frameLimitBytes = frameLimitBytes;
  }
  return Object.freeze(Object.assign(fault, exitFields(exitCode, signal)));
}
