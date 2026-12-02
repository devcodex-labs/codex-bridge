import { approvalFiles, notificationMethods } from './protocol.mjs';
import { userInputRequest } from './user-input.mjs';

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
