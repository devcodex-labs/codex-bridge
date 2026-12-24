import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ElicitResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { deviceIdentifier, taskScope } from './task-registry.mjs';

export const planSessionMs = 30 * 60_000;
export const planResource = 'ui://codex-bridge/task-plan-v1.html';
const scopeKey = { planId: z.uuidv4(), digest: z.string().regex(/^[a-f0-9]{64}$/) };
const candidatePath = z.string().min(1).max(512).refine(value => value.split('/').every(part =>
  part && part !== '.' && part !== '..' && !/[<>:"\\|?*\u0000-\u001f\u007f]|[. ]$/.test(part)));
const planInput = z.strictObject({ ...taskScope, epoch: z.uuid(), deviceId: deviceIdentifier,
  bindingRevision: z.number().int().positive(), deadline: z.number().int().positive().optional(),
  displayLanguage: z.enum(['en', 'zh-CN']).optional(),
  candidatePaths: z.array(candidatePath).min(1).max(32),
  stages: z.tuple(['writer', 'reviewer', 'verifier'].map(role => z.strictObject({
    role: z.literal(role), threadId: z.uuid(), admission: z.string().min(1).max(512),
    input: z.string().min(1).max(16_384), command: z.string().min(1).max(4096)
  }))) });
const annotations = readOnly => ({ readOnlyHint: readOnly, idempotentHint: readOnly,
  destructiveHint: !readOnly, openWorldHint: !readOnly });
const active = new WeakMap();
const ending = new Set(['completed', 'declined', 'cancelled', 'expired', 'failed', 'unverified', 'scopeChanged',
  'unknown', 'candidateChanged', 'candidateUnverified', 'reviewRejected', 'reviewUnverified']);
const approved = 'Approve the exact plan';
const schema = { type: 'object', properties: { decision: { type: 'string', enum: [approved] } }, required: ['decision'] };

// Read only the explicitly approved files at stage boundaries and at dispatch.
// Metadata catches replacements and writes that restore the original bytes.
function candidateSnapshot({ cwd, candidatePaths }) {
  const windows = process.platform === 'win32';
  const statKey = (stat, device = stat.dev) => [device, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.nlink].join(':');
  const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const content = [], observations = [];
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let remaining = 4 * 1024 * 1024;
  const observe = path => {
    if (realpathSync.native(dirname(path)) !== dirname(path)) throw Error('Noncanonical candidate directory');
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1n || realpathSync.native(path) !== path)) {
      throw Error('Unverified candidate file');
    }
    return stat;
  };
  const pathKey = path => {
    const stat = observe(path);
    return stat ? statKey(stat) : null;
  };
  for (const name of [...candidatePaths].sort()) {
    const path = join(cwd, ...name.split('/'));
    const stat = observe(path);
    if (!stat) { content.push([name, null]); observations.push({ path, before: null, openedKey: null }); continue; }
    if (stat.size > BigInt(remaining)) throw Error('Candidate byte limit');
    const before = statKey(stat), hash = createHash('sha256');
    const fd = openSync(path, readFlags);
    let openedKey;
    try {
      const opened = fstatSync(fd, { bigint: true });
      openedKey = statKey(opened);
      // Windows can report different volume IDs for path and handle stats of the same file.
      // Compare their other fields here, and check both volume IDs through their own APIs below.
      if ((windows ? statKey(opened, stat.dev) : openedKey) !== before) throw Error('Candidate changed during read');
      let left = Number(stat.size);
      remaining -= left;
      while (left > 0) {
        const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, left), null);
        if (!bytes) throw Error('Incomplete candidate read');
        hash.update(buffer.subarray(0, bytes));
        left -= bytes;
      }
      if (statKey(fstatSync(fd, { bigint: true })) !== openedKey) throw Error('Candidate changed during read');
    } finally { closeSync(fd); }
    content.push([name, String(stat.mode), hash.digest('hex')]);
    observations.push({ path, before, openedKey: windows ? openedKey : null });
  }
  for (const { path, before, openedKey } of observations) {
    if (pathKey(path) !== before) throw Error('Candidate changed during read');
    if (openedKey !== null) {
      const fd = openSync(path, readFlags);
      try {
        if (statKey(fstatSync(fd, { bigint: true })) !== openedKey || pathKey(path) !== before) {
          throw Error('Candidate changed during read');
        }
      } finally { closeSync(fd); }
    }
  }
  return { digest: createHash('sha256').update(JSON.stringify(content)).digest('hex'),
    identity: JSON.stringify(observations.map(({ before, openedKey }) => [before, openedKey])) };
}

// This store belongs to one negotiated MCP session. A plan ID is a locator,
// and never conveys approval or substitutes for the authenticated connection.
export function registerTaskPlan(mcp, { bridge, registry, routing, session, html, envelope, now = Date.now }) {
  let plan, busy = false, closed = false;
  let reservations = active.get(bridge);
  if (!reservations) active.set(bridge, reservations = new Set());
  const finish = state => {
    plan.state = state;
    if (!busy) release();
  };
  const release = () => {
    if (!plan) return;
    for (const key of plan.reserved) reservations.delete(key);
    plan.reserved = [];
  };
  session.onClose = () => {
    closed = true;
    if (plan && !ending.has(plan.state)) finish('cancelled');
  };
  const identity = ({ planId, digest }) => plan && plan.planId === planId && plan.digest === digest;
  const result = () => envelope({ planId: plan.planId, digest: plan.digest, deadline: plan.input.deadline,
    state: !ending.has(plan.state) && !valid() ? 'expired' : plan.state, revision: plan.revision,
    language: plan.input.displayLanguage, index: plan.index,
    ...(plan.candidate && { candidateDigest: plan.candidate.digest }), stages: plan.stages.map(stage => ({
      role: stage.role, threadId: stage.threadId, admission: stage.admission,
      ...(stage.turnId && { turnId: stage.turnId }), ...(stage.rpcId && { rpcId: stage.rpcId }),
      ...(stage.receiptState && { receiptState: stage.receiptState })
    })), epoch: plan.input.epoch, deviceId: plan.input.deviceId });
  const error = state => ({ ...envelope({ state }), isError: true });
  const bound = fn => registry.withPlanBinding({ projectId: plan.input.projectId, taskKey: plan.input.taskKey,
    cwd: plan.input.cwd, revision: plan.input.bindingRevision, threadIds: plan.stages.map(stage => stage.threadId) }, fn);
  const scope = stage => ({ epoch: plan.input.epoch, deviceId: plan.input.deviceId, cwd: plan.input.cwd,
    threadId: stage.threadId, admission: stage.admission });
  const valid = () => !closed && !ending.has(plan.state) && now() < plan.input.deadline && now() < session.deadline;
  const checkBinding = async (execution = false) => {
    const { projectId, taskKey, cwd, deviceId, bindingRevision } = plan.input;
    const live = await registry({ action: 'lookup', projectId, taskKey, cwd });
    if (closed || live.state !== 'found' || live.binding.deviceId !== deviceId ||
        live.binding.revision !== bindingRevision || live.binding.status === 'archived' ||
        live.binding.threadId !== plan.stages[0].threadId ||
        !plan.stages.slice(1).every(stage => live.binding.relatedThreadIds.includes(stage.threadId)) ||
        (execution && !['idle', 'active'].includes(live.binding.status))) throw Error('Plan scope changed');
  };
  const candidateStatus = () => {
    try {
      const current = candidateSnapshot(plan.input);
      if (current.digest !== plan.candidate.digest || current.identity !== plan.candidate.identity) return 'candidateChanged';
    } catch { return 'candidateUnverified'; }
  };
  const initialScope = () => plan.stages.every(stage => {
    const admission = bridge.planAdmission(scope(stage));
    return !admission.active && !admission.pending && admission.version === stage.version;
  });
  const receipt = (stage, reply) => {
    if (reply.epoch !== plan.input.epoch || reply.historicalAdmission ||
        reply.admissionGeneration !== stage.admission || reply.rpcId !== stage.rpcId) return 'unknown';
    if (reply.state === 'pending') return 'acceptancePending';
    if (reply.state === 'ok' && reply.threadId === stage.threadId && typeof reply.result?.turn?.id === 'string' &&
        ['inProgress', 'completed', 'failed', 'interrupted'].includes(reply.result.turn.status)) {
      stage.turnId = reply.result.turn.id;
      return 'running';
    }
    return reply.state === 'error' && reply.error?.category !== 'unknown' &&
      !['unknownOutcome', 'writeOutcomeUnknown', 'rpcAssociationExpired'].includes(reply.error?.code) ? 'failed' : 'unknown';
  };
  const recordReceipt = (stage, state) => {
    if (stage.receiptState === 'accepted') return;
    if (state === 'acceptancePending' && stage.receiptState !== 'pending') return;
    stage.receiptState = state === 'running' ? 'accepted' : state === 'acceptancePending' ? 'pending' : state;
  };
  const reconcile = async stage => {
    try {
      const reply = await bridge.receive({ epoch: plan.input.epoch, rpcId: stage.rpcId, waitMs: 0 });
      const state = receipt(stage, reply);
      recordReceipt(stage, state);
      return state;
    } catch { recordReceipt(stage, 'unknown'); return 'unknown'; }
  };

  mcp.registerResource('codex-task-plan', planResource, { mimeType: 'text/html;profile=mcp-app' }, async () => ({
    contents: [{ uri: planResource, mimeType: 'text/html;profile=mcp-app', text: html }]
  }));
  mcp.registerTool('codex_task_plan_card', {
    description: 'Prepare a three-stage plan on already admitted, registered Threads. Include the exact stage inputs, zero-exit command gates and all candidate file paths relative to the approved directory. After implementation, Bridge binds the reviewer and verifier to that candidate. The read-only reviewer must return a structured verdict for that digest before verification can start. No work starts from this tool. Never put secrets in a plan.',
    inputSchema: planInput, annotations: annotations(false), _meta: { ui: { resourceUri: planResource } }
  }, async (args, extra) => {
    if (closed || extra.signal.aborted || !session.matches(extra.sessionId) || !mcp.server.getClientCapabilities()?.elicitation?.form) {
      return error('confirmationUnavailable');
    }
    if (plan || busy) return error('planAlreadyPrepared');
    const input = Object.freeze({ ...args, stages: Object.freeze(args.stages.map(stage => Object.freeze(stage))),
      candidatePaths: Object.freeze(args.candidatePaths),
      deadline: args.deadline ?? Math.min(session.deadline, now() + 20 * 60_000) });
    const serialized = JSON.stringify(input);
    const ids = input.stages.map(stage => stage.threadId);
    if (input.deviceId !== routing.deviceId || new Set(ids).size !== 3 ||
        new Set(input.candidatePaths.map(name => process.platform === 'win32' ? name.toLowerCase() : name)).size !== input.candidatePaths.length ||
        Buffer.byteLength(serialized, 'utf8') > 16 * 1024 ||
        input.stages.some(stage => !stage.input.trim() || !stage.command.trim() || stage.input.includes('\0') || stage.command.includes('\0')) ||
        routing.sanitize(serialized) !== serialized || input.deadline <= now() || input.deadline > session.deadline) {
      return error('scopeChanged');
    }
    const reserved = ['task:' + JSON.stringify([input.projectId, input.taskKey]), ...ids.map(id => 'thread:' + id)];
    if (reserved.some(key => reservations.has(key))) return error('planAlreadyPrepared');
    for (const key of reserved) reservations.add(key);
    plan = { input, planId: randomUUID(), digest: createHash('sha256').update(serialized).digest('hex'), reserved,
      state: 'prepared', index: 0, revision: 0, stages: input.stages.map(stage => ({ ...stage, key: randomUUID() })) };
    busy = true;
    try {
      await checkBinding(true);
      for (const stage of plan.stages) {
        const observation = bridge.planAdmission(scope(stage));
        if (observation.active || observation.pending) throw Error('Thread has pending work');
        stage.version = observation.version;
      }
      if (!valid() || extra.signal.aborted) finish('cancelled');
      const { planId, ...publicState } = result().structuredContent;
      return { ...envelope(publicState), _meta: { 'codexBridge/taskPlanId': planId } };
    } catch {
      finish('scopeChanged');
      return error('scopeChanged');
    } finally {
      busy = false;
      if (ending.has(plan.state)) release();
    }
  });
  mcp.registerTool('codex_task_plan_read', {
    description: 'Read this session’s original plan and reconcile existing native receipts, including after cancellation. This read never starts work or restores approval.',
    inputSchema: z.strictObject(scopeKey), annotations: annotations(true), _meta: { ui: { visibility: ['app'] } }
  }, async (args, extra) => {
    if (!identity(args) || closed || !session.matches(extra.sessionId)) return error('planUnavailable');
    try {
      await checkBinding();
      for (const stage of plan.stages) {
        if (stage.rpcId && ['pending', 'unknown'].includes(stage.receiptState)) await reconcile(stage);
      }
      await checkBinding();
      return result();
    } catch { return error('scopeChanged'); }
  });
  mcp.registerTool('codex_task_plan_action', {
    description: 'Request the host’s real confirmation of this exact plan, advance one already-approved stage, or stop future stages. This tool can start a native Turn. Host approval and existing native policy apply. A read, card click or tool input never grants approval.',
    inputSchema: z.strictObject({ ...scopeKey, revision: z.number().int().nonnegative(),
      operation: z.enum(['confirm', 'advance', 'cancel']) }),
    annotations: annotations(false), _meta: { ui: { visibility: ['app'] } }
  }, async (args, extra) => {
    if (!identity(args) || closed || !session.matches(extra.sessionId)) return error('planUnavailable');
    if (ending.has(plan.state)) return result();
    if (args.operation === 'cancel') { plan.revision++; finish('cancelled'); return result(); }
    if (!valid()) { finish('expired'); return result(); }
    if (extra.signal.aborted || busy || args.revision !== plan.revision) return result();
    if (args.operation === 'confirm' ? plan.state !== 'prepared'
      : !['approved', 'running', 'acceptancePending', 'pendingInteraction'].includes(plan.state)) return result();
    busy = true;
    plan.revision++;
    let waitingForConfirmation = false;
    try {
      if (args.operation === 'confirm') {
        if (!mcp.server.getClientCapabilities()?.elicitation?.form) return error('confirmationUnavailable');
        await checkBinding(true);
        if (!initialScope()) throw Error('Plan admission changed');
        if (!valid() || extra.signal.aborted) { if (!ending.has(plan.state)) finish('expired'); return result(); }
        plan.state = 'confirming';
        const content = JSON.stringify(plan.input, null, 2);
        const label = plan.input.displayLanguage === 'zh-CN'
          ? '请审阅完整计划及候选文件范围。实施后，Bridge 会将候选摘要与裁决要求附到复审输入，只有同一候选获得明确通过裁决后才会启动验证。'
          : 'Review the complete plan and candidate file scope. After implementation, Bridge adds the candidate digest and verdict requirement to the review input. Verification starts only after a pass for that same candidate.';
        waitingForConfirmation = true;
        const answer = await extra.sendRequest({ method: 'elicitation/create', params: {
          mode: 'form', message: label + '\nSHA-256: ' + plan.digest + '\n' + content, requestedSchema: schema
        } }, ElicitResultSchema, { timeout: Math.min(20_000, plan.input.deadline - now()) });
        waitingForConfirmation = false;
        if (!valid() || extra.signal.aborted) {
          if (!ending.has(plan.state)) finish('expired');
        } else if (answer.action === 'decline') finish('declined');
        else if (answer.action !== 'accept' || answer.content?.decision !== approved ||
            Object.keys(answer.content ?? {}).length !== 1) finish('cancelled');
        else {
          await checkBinding(true);
          if (!valid() || extra.signal.aborted || !initialScope()) {
            if (!ending.has(plan.state)) finish('scopeChanged');
          } else plan.state = 'approved';
        }
        return result();
      }
      await checkBinding(true);
      if (!valid() || extra.signal.aborted) return result();
      const current = plan.stages[plan.index];
      if (plan.state === 'acceptancePending') {
        const state = await reconcile(current);
        if (valid() && !extra.signal.aborted) plan.state = state;
        return result();
      }
      if (plan.state === 'running' || plan.state === 'pendingInteraction') {
        const evidence = await bridge.planStageEvidence(scope(current), current.turnId, current);
        if (!valid() || extra.signal.aborted) return result();
        if (evidence.state !== 'completed') {
          plan.state = evidence.state;
          return result();
        }
        await checkBinding(true);
        if (!valid() || extra.signal.aborted) return result();
        if (current.role === 'writer') {
          try { plan.candidate = candidateSnapshot(plan.input); }
          catch { finish('candidateUnverified'); return result(); }
        } else {
          const changed = candidateStatus();
          if (changed) { finish(changed); return result(); }
        }
        current.completedVersion = evidence.version;
        plan.index++;
        if (plan.index === plan.stages.length) { finish('completed'); return result(); }
        plan.state = 'approved';
      }
      return await bound(async () => {
        if (!valid() || extra.signal.aborted) return result();
        const stage = plan.stages[plan.index];
        const observed = bridge.planAdmission(scope(stage));
        if (observed.active || observed.pending || observed.version !== stage.version) {
          finish('scopeChanged');
          return result();
        }
        if (plan.candidate) {
          const changed = candidateStatus();
          if (changed) { finish(changed); return result(); }
          stage.candidateDigest = plan.candidate.digest;
          stage.dispatchedInput = stage.input + '\n\nBridge candidate SHA-256: ' + stage.candidateDigest +
            '\nCandidate files: ' + JSON.stringify(plan.input.candidatePaths);
          if (stage.role === 'reviewer') stage.dispatchedInput +=
            '\nReturn precisely one final decision as {"verdict":"pass","candidateDigest":"' + stage.candidateDigest +
            '"}. Use "fail" instead of "pass" for a failed or unverified review.';
        }
        plan.state = 'dispatching';
        stage.receiptState = 'pending';
        let withinBinding = true;
        let blocked;
        try {
          const reply = await bridge.startPlanStage(scope(stage), stage, stage.key, version => {
            if (!withinBinding || !valid() || extra.signal.aborted || plan.state !== 'dispatching') return false;
            if (version !== stage.version || !plan.stages.slice(0, plan.index).every(prior => {
              try {
                const observed = bridge.planAdmission(scope(prior));
                return !observed.active && !observed.pending && observed.version === prior.completedVersion;
              } catch { return false; }
            })) blocked = 'scopeChanged';
            else if (plan.candidate) blocked = candidateStatus();
            return !blocked;
          });
          if (typeof reply.rpcId === 'string') stage.rpcId = reply.rpcId;
          const state = stage.rpcId ? receipt(stage, reply) : reply.state === 'error' ? 'failed' : 'unknown';
          recordReceipt(stage, state);
          if (valid()) plan.state = blocked ?? state;
        } catch {
          recordReceipt(stage, blocked ? 'failed' : 'unknown');
          if (valid()) finish(blocked ?? 'unknown');
        } finally { withinBinding = false; }
        return result();
      });
    } catch {
      if (!ending.has(plan.state)) finish(waitingForConfirmation ? 'cancelled' : 'scopeChanged');
      return result();
    } finally {
      busy = false;
      if (ending.has(plan.state)) release();
    }
  });
}
