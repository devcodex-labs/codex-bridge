import { z } from 'zod';
import { deviceIdentifier, taskIdentity } from './task-registry.mjs';

const cwd = z.string().min(1).max(4096).regex(/^[^\u0000-\u001f\u007f]+$/u);
const task = z.strictObject(taskIdentity);
const observedTask = z.strictObject({ ...taskIdentity, binding: z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('notFound') }),
  z.strictObject({ state: z.literal('unknown') }),
  z.strictObject({ state: z.literal('foreign'), deviceId: deviceIdentifier }),
  z.strictObject({ state: z.literal('boundUnavailable'), deviceId: deviceIdentifier }),
  z.strictObject({ state: z.literal('bound'), threadId: z.uuid(), cwd,
    archived: z.boolean() })
]) });
const candidate = z.strictObject({ deviceId: deviceIdentifier.optional(), epoch: z.string().min(1).max(512).optional(),
  ready: z.boolean(), cwd: cwd.nullable().optional(), projectMatch: z.boolean().optional(), task: observedTask.optional() })
  .refine(value => !value.ready || Boolean(value.deviceId && value.epoch), 'Ready devices require an identity and epoch');

export const deviceProbeInput = z.strictObject({ cwd: cwd.optional(), task: task.optional() });
export const deviceSelectInput = z.strictObject({ candidates: z.array(candidate).min(1).max(16),
  task: task.optional(), chosenDeviceId: deviceIdentifier.optional(), boundDeviceId: deviceIdentifier.optional(),
  boundThreadId: z.uuid().optional(), newTask: z.literal(true).optional() })
  .refine(value => !value.boundDeviceId || Boolean(value.task), 'A bound device requires a task identity')
  .refine(value => !value.boundThreadId || Boolean(value.boundDeviceId), 'A bound Thread requires its device');

export async function probeDevice(args, context) {
  const { deviceId, readStatus, directory, defaultCwd, taskRegistry, sanitize } = context;
  const status = await readStatus();
  let observed;
  let projectCwd;
  if (args.task) {
    let binding = { state: 'unknown' };
    try {
      const record = await taskRegistry({ action: 'lookup', ...args.task });
      if (record.state === 'notFound') {
        binding = { state: 'notFound' };
        projectCwd = record.projectCwd;
      }
      if (record.state === 'conflict' && record.reason === 'device-mismatch') {
        binding = { state: 'foreign', deviceId: record.deviceId };
      }
      if (record.state === 'conflict' && record.reason === 'cwd-not-authorized') {
        // A lookup without cwd checks directory authorization only after finding the local binding.
        binding = { state: 'boundUnavailable', deviceId };
      }
      if (record.state === 'found') {
        const { threadId, cwd, status } = record.binding;
        binding = { state: 'bound', threadId, cwd, archived: status === 'archived' };
      }
    } catch { /* An unavailable registry cannot prove the absence of a binding. */ }
    observed = { ...args.task, binding };
  }
  let cwd = null;
  try {
    const canonical = await directory(args.cwd ?? projectCwd ?? defaultCwd);
    if (sanitize(canonical) === canonical) cwd = canonical;
  } catch { /* This candidate cannot accept the requested directory. */ }
  return { deviceId, ...(status.epoch && { epoch: status.epoch }),
    ready: status.result?.ready === true && Boolean(status.epoch), cwd,
    ...(projectCwd && cwd === projectCwd && { projectMatch: true }), ...(observed && { task: observed }) };
}

const blocked = reason => ({ state: 'blocked', reason });
function selected(device, binding) {
  return { state: 'selected', deviceId: device.deviceId, epoch: device.epoch, cwd: binding?.cwd ?? device.cwd,
    ...(binding && { threadId: binding.threadId }) };
}

export function selectDevice({ candidates, task, chosenDeviceId, boundDeviceId, boundThreadId, newTask }) {
  const identities = candidates.map(device => device.deviceId).filter(Boolean);
  if (new Set(identities).size !== identities.length) return blocked('duplicate-device');
  const observed = candidates.map(device => ({ device, binding: task && device.task?.projectId === task.projectId &&
    device.task?.taskKey === task.taskKey ? device.task.binding : undefined }));
  if (newTask && (!task || !chosenDeviceId || boundDeviceId || boundThreadId)) {
    return blocked('invalid-new-task-routing');
  }
  // An owner without an identity cannot be resumed, but a reported binding still blocks creation.
  if (newTask) {
    const anonymousBinding = observed.find(({ device, binding }) => !device.deviceId && binding?.state === 'bound');
    if (anonymousBinding) return blocked(anonymousBinding.binding.archived ? 'task-archived' : 'task-already-bound');
  }
  const owners = new Set(observed.flatMap(({ device, binding }) => {
    if (binding?.state === 'bound') return device.deviceId ? [device.deviceId] : [];
    return binding?.state === 'foreign' || binding?.state === 'boundUnavailable' ? [binding.deviceId] : [];
  }));

  if (boundDeviceId || owners.size) {
    if (!boundDeviceId && owners.size > 1) {
      if (newTask) return blocked('conflicting-task-bindings');
      const choices = observed.flatMap(({ device, binding }) => device.deviceId && binding?.state === 'bound' && !binding.archived
        ? [{ deviceId: device.deviceId, cwd: binding.cwd, ready: device.ready }] : []);
      return choices.length > 1 ? { state: 'needsSelection', reason: 'confirm-original-task-device', choices }
        : blocked('conflicting-task-bindings');
    }
    const owner = boundDeviceId ?? owners.values().next().value;
    if (chosenDeviceId && chosenDeviceId !== owner) return blocked('task-bound-to-another-device');
    const match = observed.find(({ device }) => device.deviceId === owner);
    if (!match?.device.ready || match.binding?.state !== 'bound') return blocked('bound-device-unavailable');
    if (match.binding.archived) return blocked('task-archived');
    if (boundThreadId && match.binding.threadId !== boundThreadId) return blocked('task-thread-mismatch');
    return newTask ? blocked('task-already-bound') : selected(match.device, match.binding);
  }

  if (newTask) {
    const target = observed.find(({ device }) => device.deviceId === chosenDeviceId);
    if (!target?.device.ready || !target.device.cwd) return blocked('chosen-device-unavailable');
    if (target.binding?.state !== 'notFound') return blocked('task-ownership-unknown');
    // Unknown observations on other devices do not establish a binding or block a genuinely new task.
    return selected(target.device);
  }

  if (task && observed.some(({ binding }) => binding?.state !== 'notFound')) return blocked('task-ownership-unknown');
  const available = candidates.filter(device => device.ready && device.cwd);
  if (chosenDeviceId) {
    const match = available.find(device => device.deviceId === chosenDeviceId);
    return match ? selected(match) : blocked('chosen-device-unavailable');
  }
  if (!available.length) return blocked('no-compatible-device');
  if (available.length === 1) return selected(available[0]);
  const projectMatches = task ? available.filter(device => device.projectMatch) : [];
  if (projectMatches.length === 1) return selected(projectMatches[0]);
  return { state: 'needsSelection', choices: available.map(({ deviceId, cwd }) => ({ deviceId, cwd })) };
}
