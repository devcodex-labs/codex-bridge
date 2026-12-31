import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { bindingStore, deviceIdentifier, taskIdentity, taskScope } from './task-registry.mjs';
import { platform } from './launcher/platform/index.mjs';
import { readState, replaceState, stateDirectory } from './launcher/state.mjs';

const maxBytes = 4 * 1024 * 1024;
const maxRows = 1024;
const maxRowBytes = 16 * 1024;
const maxRevision = Number.MAX_SAFE_INTEGER;
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
const revision = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const gitId = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
// Keep Unicode property checks in Zod. MCP hosts may reject these escapes
// in JSON Schema patterns, which cannot carry the JavaScript /u flag.
const label = z.string().min(1).max(180)
  .refine(s => s.trim() === s && /^[\p{L}\p{M}\p{N} .,_()，。、（）-]+$/u.test(s))
  .describe('Trimmed text with letters, marks, numbers, spaces or punctuation .,_()，。、（）-');
// The SDK formats validation errors before the tool callback. Do not echo unknown keys.
const fields = shape => z.strictObject(shape, { error: 'Invalid handoff fields' });
const model = fields({
  model: z.string().min(1).max(256).refine(s => /^[\p{L}\p{N}._/-]+$/u.test(s))
    .describe('Model identifier with letters, numbers or ._/-'),
  effort: z.string().max(64).regex(/^[a-z][a-z0-9_-]*$/)
});
const domain = { deviceId: deviceIdentifier, projectId: taskScope.projectId, cwd: taskScope.cwd };
const bindingFields = { taskKey: taskScope.taskKey, threadId: z.uuid(), bindingRevision: revision };
const exact = { ...domain, ...bindingFields };
const role = z.enum(['author', 'reviewer', 'verifier', 'host']);
const stageId = z.string().max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const stages = z.array(fields({ id: stageId, name: label, role, threadId: z.uuid().optional(),
  dependsOn: z.array(stageId).max(15), acceptance: label }))
  .min(1).max(16).refine(items => {
    const prior = new Set();
    for (const stage of items) {
      if (prior.has(stage.id) || new Set(stage.dependsOn).size !== stage.dependsOn.length ||
          !stage.dependsOn.every(id => prior.has(id))) return false;
      prior.add(stage.id);
    }
    return true;
  });
const stageRun = fields({
  stageId, role, basis: digest, deviceId: deviceIdentifier, epoch: z.uuid(), admissionGeneration: z.uuid(),
  threadId: z.uuid(), turnId: z.uuid(), acceptanceReceipt: digest,
  status: z.enum(['active', 'blocked', 'failed', 'done']),
  resultStatus: z.enum(['completed', 'failed', 'interrupted']).optional(),
  resultReceipt: digest.optional(), reviewReceipt: digest.optional()
});
const evidence = fields({
  basis: digest, role, scope: label,
  threadId: z.uuid(), turnId: z.uuid(), referenceDigest: digest,
  kind: z.enum(['received', 'inputCompared', 'understandingChecked', 'verified', 'correction', 'accepted'])
});
const content = {
  requirements: fields({ revision, digest, goal: label, limits: label, stop: label, approvedStages: stages.optional() }),
  candidate: fields({ revision, commit: gitId, tree: gitId, diffDigest: digest, untrackedDigest: digest }),
  preference: model.optional(), restore: model.optional(),
  lastOperation: fields({ referenceDigest: digest, outcome: z.enum(['pending', 'ok', 'failed', 'unknown']) }).optional(),
  hostReport: fields({
    basis: digest, status: z.enum(['pending', 'waiting', 'blocked', 'completed']), waitingFor: label.optional(),
    steps: z.array(fields({ name: label, status: z.enum(['pending', 'active', 'done', 'blocked']) })).max(16),
    todo: z.array(label).max(8), suggestions: z.array(label).max(8).optional(),
    evidence: z.array(evidence).max(16), stageRuns: z.array(stageRun).max(16).optional()
  }).nullable()
};
const attemptFields = { id: digest, planRevision: revision, candidateRevision: revision.optional(),
  bindingRevision: revision.optional(), attemptRevision: revision.optional(),
  authorityDigest: digest.optional(), retry: z.literal(true).optional() };
const finalReportState = z.discriminatedUnion('state', [
  fields({ ...attemptFields, state: z.enum(['reserved', 'unknown']) }),
  fields({ ...attemptFields, state: z.literal('delivered'), deliveryDigest: digest }),
  fields({ ...attemptFields, state: z.enum(['notSent', 'refused']), evidenceDigest: digest })
]);
const reserveFinal = fields({ action: z.literal('reserveFinalReport'), reportId: digest,
  authorityDigest: digest.optional(), retryFrom: revision.optional() });
const resolveFinal = fields({ action: z.literal('resolveFinalReport'), reportId: digest, attemptRevision: revision.optional(),
  legacyPlanRevision: revision.optional(),
  deliveryDigest: digest.optional(), nonDelivery: fields({ state: z.enum(['notSent', 'refused']), evidenceDigest: digest }).optional() });
const toolScope = { expectedDeviceId: deviceIdentifier, projectId: domain.projectId, cwd: domain.cwd };
export const handoffReadInput = fields({
  ...toolScope, request: z.union([
    fields({ action: z.literal('discover'), afterTaskKey: taskScope.taskKey.optional() }),
    fields({ action: z.literal('read'), ...bindingFields })
  ])
});
export const handoffSaveInput = fields({
  ...toolScope, ...bindingFields, expectedRevision: z.int().nonnegative(),
  request: z.union([fields(content), fields({ resetBinding: z.literal(true) }), reserveFinal, resolveFinal])
});
// Bind declarations to the original task and candidate, even when two tasks
// share a Thread and revision numbers. This is not proof of the reported work.
export function handoffBasis({ deviceId, projectId, cwd, taskKey, threadId, bindingRevision, requirements: r, candidate: c }) {
  return createHash('sha256').update(JSON.stringify([deviceId, projectId, cwd, taskKey, threadId, bindingRevision,
    r.revision, r.digest, r.goal, r.limits, r.stop, c.revision, c.commit, c.tree, c.diffDigest, c.untrackedDigest,
    ...(r.approvedStages ? [r.approvedStages] : [])])).digest('hex');
}
function currentReport(row) {
  if (!row.hostReport) return true;
  const basis = handoffBasis(row);
  return row.hostReport.basis === basis && row.hostReport.evidence.every(item => item.basis === basis) &&
    (row.hostReport.stageRuns ?? []).every(run => run.basis === basis);
}
const discover = z.strictObject({ ...domain, afterTaskKey: taskScope.taskKey.optional() });
const read = z.strictObject(exact);
const progress = fields({ ...exact, turnId: z.uuid() });
export const progressTask = fields({ ...taskIdentity, bindingRevision: revision });
const taskPlan = { ...taskIdentity, threadId: bindingFields.threadId, planRevision: revision, planDigest: digest };
export const taskProgressInput = fields({ ...taskPlan, expectedDeviceId: deviceIdentifier });
const taskProgress = fields({ ...taskPlan, deviceId: deviceIdentifier });
const save = z.union([
  z.strictObject({ ...exact, expectedRevision: z.int().nonnegative(), ...content }),
  z.strictObject({ ...exact, expectedRevision: revision, resetBinding: z.literal(true) }),
  reserveFinal.extend({ ...exact, expectedRevision: revision }),
  resolveFinal.extend({ ...exact, expectedRevision: revision })
]);
const record = z.strictObject({ ...exact, revision, ...content, operationBasis: digest.optional(),
  finalReport: finalReportState.optional(), finalReportHistory: z.array(finalReportState).optional() }).refine(currentReport);
const unresolved = op => op?.outcome === 'pending' || op?.outcome === 'unknown';
const snapshot = z.strictObject({ version: z.literal(1), records: z.array(record).max(maxRows) });
const key = row => JSON.stringify([row.projectId, row.taskKey]);
const sameDomain = (a, b) => a.deviceId === b.deviceId && a.projectId === b.projectId && a.cwd === b.cwd;
const sameTask = (a, b) => sameDomain(a, b) && a.taskKey === b.taskKey && a.threadId === b.threadId;
const blocked = Object.freeze({ state: 'blocked' });
const unavailable = Object.freeze({ state: 'unavailable' });

// Session numbers are local to one report. Never project identifiers or evidence references.
function reportProjection(row, threads) {
  const { hostReport, revision } = row;
  if (!hostReport) return { revision };
  const { status, steps, todo, suggestions, waitingFor, evidence } = hostReport;
  const sessions = new Map(), groups = [];
  for (const { role, scope, threadId, kind } of evidence) {
    if (threads && !threads.has(threadId)) continue;
    if (!sessions.has(threadId)) sessions.set(threadId, sessions.size + 1);
    const session = sessions.get(threadId);
    let group = groups.find(g => g.role === role && g.scope === scope && g.session === session);
    if (!group) groups.push(group = { role, scope, session, kinds: [] });
    if (!group.kinds.includes(kind)) group.kinds.push(kind);
  }
  const needsReconciliation = unresolved(row.lastOperation);
  return { revision, goal: row.requirements.goal, status: needsReconciliation && status === 'completed' ? 'pending' : status,
    steps, todo, ...(suggestions?.length && { suggestions }), ...(waitingFor && { waitingFor }), needsReconciliation, groups };
}

function forTurn(row, binding, turnId) {
  if (binding.lastTurnId !== turnId && !row.hostReport?.evidence.some(e =>
    e.threadId === binding.threadId && e.turnId === turnId)) return { revision: row.revision, detached: true };
  return row.requirements.approvedStages ? taskPlanReport(row, binding) : reportProjection(row);
}

function taskPlanReport(row, binding, observeRun) {
  const approved = row.requirements.approvedStages;
  const registered = new Set([binding.threadId, ...binding.relatedThreadIds]);
  if (!approved) {
    const report = reportProjection(row, registered);
    return report.status === 'completed' ? { ...report, status: 'pending' } : report;
  }
  const { status = 'pending', todo = [], suggestions, waitingFor } = row.hostReport ?? {};
  const runs = row.hostReport?.stageRuns ?? [];
  const runById = new Map(runs.map(run => [run.stageId, run]));
  const authorThreads = new Set([binding.threadId, ...runs.filter(run => run.role === 'author').map(run => run.threadId)]);
  const resultReceipts = runs.flatMap(run => run.resultReceipt ? [run.resultReceipt] : []);
  const uniqueRuns = runById.size === runs.length && runs.every(run => approved.some(stage => stage.id === run.stageId)) &&
    new Set(runs.map(run => run.turnId)).size === runs.length &&
    new Set(runs.map(run => run.acceptanceReceipt)).size === runs.length && new Set(resultReceipts).size === resultReceipts.length;
  const done = new Set();
  const sessions = new Map(), groups = [];
  const steps = approved.map(stage => {
    const run = runById.get(stage.id);
    const compatible = uniqueRuns && run?.role === stage.role && run.deviceId === binding.deviceId &&
      (!stage.threadId || run.threadId === stage.threadId) &&
      registered.has(run.threadId) && (stage.role !== 'reviewer' || !authorThreads.has(run.threadId));
    let state = 'pending';
    if (compatible && stage.dependsOn.every(dependency => done.has(dependency))) {
      if (run.status === 'done' && run.resultStatus === 'completed' && run.resultReceipt && run.reviewReceipt) {
        done.add(stage.id);
        state = 'done';
      } else if (run.status === 'active') state = 'active';
      else if (['blocked', 'failed'].includes(run.status)) state = 'blocked';
      if (state !== 'done' && state !== 'pending') observeRun?.(stage, run);
      if (!sessions.has(run.threadId)) sessions.set(run.threadId, sessions.size + 1);
      groups.push({ role: run.role, scope: stage.name, session: sessions.get(run.threadId),
        kinds: state === 'done' ? ['received', 'verified', 'accepted'] : ['received'] });
    } else if (compatible && ['active', 'blocked', 'failed'].includes(run.status)) {
      observeRun?.(stage, run, false);
    }
    return { id: stage.id, name: stage.name, status: state };
  });
  const complete = status === 'completed' && done.size === approved.length && !waitingFor && todo.length === 0 &&
    !['pending', 'unknown', 'failed'].includes(row.lastOperation?.outcome) && !['active', 'blocked'].includes(binding.status);
  return { revision: row.revision, goal: row.requirements.goal, status: complete ? 'completed' :
    status === 'completed' ? 'pending' : status, steps, groups, todo,
    ...(suggestions?.length && { suggestions }), ...(waitingFor && { waitingFor }),
    needsReconciliation: unresolved(row.lastOperation) };
}

function reportIdentity(row) {
  // The final candidate stays the same when the registry records a later binding revision.
  return handoffBasis({ ...row, bindingRevision: null });
}

function reportRecords(row) {
  const { finalReport, finalReportHistory = [] } = row;
  if (finalReport && (finalReport.id !== reportIdentity(row) || finalReport.planRevision !== row.requirements.revision)) {
    return { finalReportHistory: [...finalReportHistory, finalReport] };
  }
  return { ...(finalReport && { finalReport }), ...(finalReportHistory.length > 0 && { finalReportHistory }) };
}

function forTaskPlan(row, binding, args, observeRun) {
  if (row.requirements.revision !== args.planRevision || row.requirements.digest !== args.planDigest) return { state: 'planChanged' };
  const report = taskPlanReport(row, binding, observeRun);
  const prior = reportRecords(row).finalReport;
  const finalReport = prior ? { id: prior.id, state: prior.state } :
    report.status === 'completed' ? { id: reportIdentity(row), state: 'eligible' } : undefined;
  return { state: 'ready', bindingRevision: binding.revision, candidateRevision: row.candidate.revision, revision: row.revision,
    ...(row.lastOperation && { operation: row.lastOperation.outcome }), ...(finalReport && { finalReport }),
    ...((row.hostReport || row.requirements.approvedStages) && { report }) };
}

function unambiguousPrimaryTurn(binding, bindings, rows, turnId) {
  return turnId && !bindings.some(other => other !== binding && other.deviceId === binding.deviceId &&
    other.status !== 'archived' && (other.threadId === binding.threadId || other.relatedThreadIds.includes(binding.threadId)) &&
    (other.lastTurnId === turnId || rows.some(row => sameTask(row, other) && row.bindingRevision === other.revision &&
      (row.hostReport?.stageRuns?.some(run => run.threadId === binding.threadId && run.turnId === turnId) ||
        row.hostReport?.evidence.some(item => item.threadId === binding.threadId && item.turnId === turnId)))));
}

async function readStageExecution(runs, readExecution) {
  if (!runs.length) return [];
  const deadline = new AbortController();
  const results = [];
  let next = 0, timer;
  async function worker() {
    while (next < runs.length && !deadline.signal.aborted) {
      const i = next++;
      try {
        const run = runs[i];
        const view = await readExecution(run, deadline.signal);
        if (view && !deadline.signal.aborted) results[i] = { ...view,
          ...(run.taskPrimary ? { scope: 'task' } : { stageId: run.stageId }) };
      } catch { /* Keep verified results from other Turns. */ }
    }
  }
  try {
    await Promise.race([
      new Promise(resolve => { timer = setTimeout(() => { deadline.abort(); resolve(); }, 5500); }),
      Promise.all(Array.from({ length: Math.min(4, runs.length) }, worker))
    ]);
    return results.filter(Boolean);
  } finally { clearTimeout(timer); }
}

// Changing a basis requires an explicit reset. An old report cannot be carried
// forward by refreshing just the storage revision.
function transition(old, next) {
  if (next.expectedRevision !== (old?.revision ?? 0)) return 'conflict';
  if (!old) return;
  let changed = old.bindingRevision !== next.bindingRevision;
  for (const field of ['requirements', 'candidate']) {
    if (isDeepStrictEqual(old[field], next[field])) continue;
    if (next[field].revision <= old[field].revision) return 'conflict';
    if (field === 'requirements' && (old.requirements.approvedStages || next.requirements.approvedStages) &&
        next.requirements.digest === old.requirements.digest) return 'conflict';
    changed = true;
  }
  const prior = old.lastOperation, operation = next.lastOperation;
  if (unresolved(prior) && (operation?.referenceDigest !== prior.referenceDigest ||
      (changed && operation.outcome !== prior.outcome) ||
      (prior.outcome === 'unknown' && operation.outcome === 'pending'))) return 'reconcileRequired';
  if (changed && next.hostReport !== null) return 'resetRequired';
}

const reportUnavailable = Object.freeze({ state: 'reportUnavailable' });
const requiresDeliveryCheck = report => report?.state === 'reserved' || report?.state === 'unknown';
const confirmedNonDelivery = report => report?.state === 'notSent' || report?.state === 'refused';

function deliveryResult(attempt, { deliveryDigest, nonDelivery }) {
  if (nonDelivery) return { ...attempt, ...nonDelivery };
  return deliveryDigest ? { ...attempt, state: 'delivered', deliveryDigest } : { ...attempt, state: 'unknown' };
}

function finalReportUpdate(args, old, binding) {
  if (old?.revision !== args.expectedRevision || old.bindingRevision !== binding.revision) return { state: 'conflict' };
  const { finalReport: prior, finalReportHistory = [] } = reportRecords(old);
  if (args.action === 'reserveFinalReport') {
    if (args.reportId !== reportIdentity(old) || taskPlanReport(old, binding).status !== 'completed') return reportUnavailable;
    // The digest links the host's already verified authority. It is not a credential
    // and cannot establish that the underlying authority is still valid.
    const retry = args.retryFrom !== undefined;
    if (retry ? !confirmedNonDelivery(prior) || prior.retry || prior.attemptRevision !== args.retryFrom ||
      !args.authorityDigest || prior.authorityDigest !== args.authorityDigest : prior !== undefined) return reportUnavailable;
    return {
      finalReport: { id: args.reportId, planRevision: old.requirements.revision, candidateRevision: old.candidate.revision,
        bindingRevision: binding.revision, attemptRevision: old.revision + 1, state: 'reserved',
        ...(args.authorityDigest && { authorityDigest: args.authorityDigest }), ...(retry && { retry: true }) },
      finalReportHistory: retry ? [...finalReportHistory, prior] : finalReportHistory
    };
  }
  const legacy = args.legacyPlanRevision !== undefined;
  const hasAttempt = args.attemptRevision !== undefined;
  if (legacy && (hasAttempt || (!args.deliveryDigest && !args.nonDelivery))) return reportUnavailable;
  const matches = entry => entry?.id === args.reportId && (!hasAttempt || entry.attemptRevision === args.attemptRevision);
  if ([prior, ...finalReportHistory].filter(matches).length !== 1) return reportUnavailable;
  const current = matches(prior);
  // The live revision is a CAS, not the original attempt identifier.
  // Only a unique legacy identity with observed evidence can settle without an attempt revision.
  const index = !current && (legacy || hasAttempt) ? finalReportHistory.findIndex(matches) : -1;
  const attempt = current ? prior : finalReportHistory[index];
  if (!requiresDeliveryCheck(attempt) || (attempt.state === 'unknown' && !args.deliveryDigest && !args.nonDelivery) ||
      (args.nonDelivery && args.deliveryDigest)) return reportUnavailable;
  if (!hasAttempt && (attempt.attemptRevision !== undefined || attempt.retry ||
      (legacy ? attempt.planRevision !== args.legacyPlanRevision : args.nonDelivery))) return reportUnavailable;
  const result = deliveryResult(attempt, args);
  return current ? { finalReport: result, finalReportHistory } :
    { finalReport: prior, finalReportHistory: finalReportHistory.with(index, result) };
}

const sizingDigest = '0'.repeat(64);
function deliveryFootprint(row) {
  const size = jsonBytes(row);
  const { finalReport, finalReportHistory } = row;
  let pendingAttempts = 0, pendingWrites = 0, growth = 0;
  for (const attempt of [finalReport, ...(finalReportHistory ?? [])]) {
    if (!requiresDeliveryCheck(attempt)) continue;
    pendingAttempts++;
    pendingWrites += attempt.state === 'reserved' ? 2 : 1;
    const variants = [
      deliveryResult(attempt, {}),
      deliveryResult(attempt, { deliveryDigest: sizingDigest }),
      ...['notSent', 'refused'].map(state => deliveryResult(attempt, { nonDelivery: { state, evidenceDigest: sizingDigest } }))
    ];
    growth += Math.max(...variants.map(jsonBytes)) - jsonBytes(attempt);
  }
  if (requiresDeliveryCheck(finalReport) && !finalReportHistory?.length) {
    growth += jsonBytes({ finalReportHistory: [finalReport] }) - jsonBytes({ finalReport });
  }
  const remainingRevisions = maxRevision - row.revision;
  const lastRevision = row.revision + Math.min(remainingRevisions, pendingWrites);
  const committed = size + growth + jsonBytes(lastRevision) - jsonBytes(row.revision);
  return { size, committed, pendingAttempts, revisionShortfall: pendingWrites > remainingRevisions };
}

function compactSettledHistory(row) {
  if (!row.finalReportHistory?.length) return row;
  return { ...row, finalReportHistory: row.finalReportHistory.map(entry => {
    if (requiresDeliveryCheck(entry)) return entry;
    // Preserve the original report/attempt identity and both authority and outcome
    // references. The archived record has no dispatch or retry eligibility.
    const { bindingRevision, candidateRevision, retry, ...audit } = entry;
    return audit;
  }) };
}

export function createTaskHandoffs({ dataRoot, deviceId, isCurrentDirectory, sanitize }) {
  const store = bindingStore({ dataRoot, sanitize });
  const file = path.join(store.root, 'handoffs.json');
  const authorized = args => args.deviceId === deviceId && isCurrentDirectory(args.cwd) === true;
  const unsafe = value => store.containsSecret(value) ||
    /\b(?:sk-|tunnel_|bearer |password\b|api[_ -]?key\b|cookie\b|authorization\b|(?:token|secret) )|\ufffd/iu.test(JSON.stringify(value));

  async function load() {
    const data = await readState(file, { optional: true, limit: maxBytes });
    if (data === null) return [];
    const { records } = snapshot.parse(data);
    if (new Set(records.map(key)).size !== records.length || records.some(row => jsonBytes(row) > maxRowBytes || unsafe(row))) {
      throw new Error('Invalid handoff storage');
    }
    return records;
  }

  function summaries(args, rows, bindings) {
    const tasks = new Map(bindings.filter(b => sameDomain(b, args) && b.status !== 'archived')
      .map(b => [b.taskKey, b]));
    const items = [];
    for (const row of rows.toSorted((a, b) => a.taskKey < b.taskKey ? -1 : a.taskKey > b.taskKey ? 1 : 0)) {
      if (args.afterTaskKey && row.taskKey <= args.afterTaskKey) continue;
      const binding = tasks.get(row.taskKey);
      if (!binding || !sameTask(row, binding) || row.bindingRevision !== binding.revision) continue;
      const status = row.requirements.approvedStages ? taskPlanReport(row, binding).status : row.hostReport?.status ?? 'pending';
      const needsReconciliation = unresolved(row.lastOperation);
      const { finalReport, finalReportHistory } = reportRecords(row);
      const deliveryState = requiresDeliveryCheck(finalReport) || confirmedNonDelivery(finalReport) ? finalReport.state : undefined;
      const historicalDeliveryNeedsReconciliation = finalReportHistory?.some(requiresDeliveryCheck);
      if (status === 'completed' && !needsReconciliation && !deliveryState && !historicalDeliveryNeedsReconciliation) continue;
      if (items.length === 16) return { state: 'ok', items, truncated: true, nextAfterTaskKey: items.at(-1).taskKey };
      items.push({ taskKey: row.taskKey, goal: row.requirements.goal, status: status === 'completed' && needsReconciliation ? 'pending' : status,
        ...(deliveryState && { deliveryState }), ...(historicalDeliveryNeedsReconciliation && { historicalDeliveryNeedsReconciliation }),
        ...(needsReconciliation && { needsReconciliation }) });
    }
    return { state: 'ok', items, truncated: false };
  }

  async function access(schema, input, readExecution, recheck, readGoal) {
    let release, publishing = false;
    try {
      const parsed = schema.safeParse(input);
      if (!parsed.success || unsafe(parsed.data)) return { state: 'invalid' };
      let args = parsed.data;
      if (schema === taskProgress ? args.deviceId !== deviceId : !authorized(args)) return blocked;
      if (!await stateDirectory(dataRoot, dataRoot)) return unavailable;
      if (!await stateDirectory(store.root, dataRoot)) return schema === discover ? summaries(args, [], []) : blocked;
      if (schema === save) {
        release = await platform.lock(store.lock, 5000);
        if (!await stateDirectory(store.root, dataRoot)) return unavailable;
      }
      // Lock-free readers check the binding after the report. Writers share the
      // V1 lock through publication and never invoke a second registry action.
      const rows = await load();
      const bindings = await store.read();
      if (schema === taskProgress) {
        const binding = bindings.find(b => b.deviceId === args.deviceId && b.projectId === args.projectId && b.taskKey === args.taskKey);
        if (!binding || binding.status === 'archived' || binding.threadId !== args.threadId || !authorized(binding)) return blocked;
        const row = rows.find(candidate => sameTask(candidate, binding));
        if (!row || row.bindingRevision !== binding.revision) return { state: 'waitingForReport' };
        if (!readExecution && !readGoal) {
          const plan = forTaskPlan(row, binding, args);
          if (plan.state === 'ready') recheck?.(binding, bindings, rows);
          return plan;
        }
        const runs = [];
        const taskCandidates = [];
        let incomplete = false;
        const cleanReport = row.hostReport?.status === 'pending' && !row.hostReport.waitingFor &&
          (!row.lastOperation || row.lastOperation.outcome === 'ok');
        const plan = forTaskPlan(row, binding, args, (stage, run, dependenciesAccepted = true) => {
          const associated = (run.threadId === binding.threadId && run.turnId === binding.lastTurnId) ||
            row.hostReport.evidence.some(e => e.threadId === run.threadId && e.turnId === run.turnId);
          const requireStartWitness = !associated && cleanReport && run.threadId === binding.threadId &&
            !binding.lastTurnId && unambiguousPrimaryTurn(binding, bindings, rows, run.turnId);
          if (dependenciesAccepted && (associated || requireStartWitness)) {
            runs.push({ ...run, stageId: stage.id, cwd: binding.cwd, requireStartWitness });
          } else if (cleanReport && binding.status === 'active' && run.threadId === binding.threadId &&
              unambiguousPrimaryTurn(binding, bindings, rows, run.turnId)) {
            // An explicitly registered primary Turn can be shown independently
            // of stage dependencies and acceptance, with its exact native start witness.
            taskCandidates.push({ taskPrimary: true, deviceId: binding.deviceId, cwd: binding.cwd,
              threadId: binding.threadId, turnId: run.turnId, epoch: run.epoch, admissionGeneration: run.admissionGeneration });
          } else incomplete = true;
        });
        if (plan.state !== 'ready' || plan.report?.status === 'completed') return plan;
        if (taskCandidates.length === 1) runs.push(taskCandidates[0]);
        else if (taskCandidates.length > 1) incomplete = true;
        if (row.requirements.approvedStages && binding.status === 'active' &&
            cleanReport && !row.hostReport.stageRuns?.length) {
          // The registry is authoritative for which Turn to observe. The
          // current native admission must still attest its exact start.
          if (unambiguousPrimaryTurn(binding, bindings, rows, binding.lastTurnId)) runs.push({ taskPrimary: true, deviceId: binding.deviceId,
            cwd: binding.cwd, threadId: binding.threadId, turnId: binding.lastTurnId });
          else incomplete = true;
        }
        const goalEligible = readGoal && row.requirements.approvedStages && plan.report && !plan.report.needsReconciliation &&
          ['active', 'idle'].includes(binding.status) && unambiguousPrimaryTurn(binding, bindings, rows, binding.lastTurnId);
        if (!runs.length && !incomplete && !goalEligible) return plan;
        let [groups, goalControl] = await Promise.all([
          readExecution ? readStageExecution(runs, readExecution) : [],
          goalEligible ? readGoal(binding) : undefined
        ]);
        if (runs.length || goalControl) {
          // A read that straddles a binding or handoff update cannot publish
          // execution from the old association.
          const current = await access(taskProgress, input, undefined, (latest, latestBindings, latestRows) => {
            const latestRow = latestRows.find(candidate => sameTask(candidate, latest));
            if (goalControl && (!isDeepStrictEqual(binding, latest) || !isDeepStrictEqual(row, latestRow) ||
                !unambiguousPrimaryTurn(latest, latestBindings, latestRows, binding.lastTurnId))) goalControl = undefined;
            const rejected = runs.filter(run => (run.taskPrimary || run.requireStartWitness) &&
              (!isDeepStrictEqual(binding, latest) || !isDeepStrictEqual(row, latestRow) ||
                !unambiguousPrimaryTurn(latest, latestBindings, latestRows, run.turnId)));
            groups = groups.filter(group => !rejected.some(run => group.stageId === run.stageId));
          });
          if (!isDeepStrictEqual(current, plan)) return current;
        }
        const primary = taskCandidates.length === 1 && groups.find(group => group.scope === 'task');
        // Older mounted cards can still read their original stage groups.
        return { ...plan, ...(goalControl && { goalControl }), ...(readExecution && (runs.length > 0 || incomplete) && {
          execution: { groups: primary ? groups.filter(group => group !== primary) : groups,
            ...(primary && { primary }), incomplete: incomplete || groups.length < runs.length }
        }) };
      }
      if (!authorized(args)) return blocked;
      if (schema === discover) return summaries(args, rows, bindings);
      const binding = bindings.find(b => sameTask(b, args));
      if (!binding || binding.status === 'archived' || binding.revision !== args.bindingRevision) return blocked;
      const index = rows.findIndex(row => key(row) === key(args));
      const old = rows[index];
      if (old && (!sameTask(old, args) || old.bindingRevision > binding.revision)) return blocked;
      if (schema === read || schema === progress) {
        if (!old) return { state: 'notFound' };
        if (old.bindingRevision !== binding.revision) return { state: 'stale', revision: old.revision };
        if (schema === progress) return { overall: forTurn(old, binding, args.turnId) };
        const { finalReport, finalReportHistory, ...body } = old;
        return { state: 'found', record: { ...body, ...reportRecords(old) },
          basis: handoffBasis(old), needsReconciliation: unresolved(old.lastOperation) };
      }

      if (old?.revision === maxRevision && args.expectedRevision === maxRevision) return { state: 'full' };
      let delivery = {}, reserved = false, settling = false;
      if (args.action) {
        delivery = finalReportUpdate(args, old, binding);
        if (delivery.state) return delivery;
        reserved = args.action === 'reserveFinalReport';
        settling = !reserved && Boolean(args.deliveryDigest || args.nonDelivery);
        const { revision, operationBasis, finalReport, finalReportHistory, ...prior } = old;
        args = { ...prior, expectedRevision: args.expectedRevision };
      } else if (old) delivery = reportRecords(old);
      // A stale read hides the operation reference. Carry it under the same
      // lock without accepting replacement content or settling it here.
      if (args.resetBinding) {
        if (!old || old.bindingRevision === binding.revision) return blocked;
        const { revision, operationBasis, finalReport, finalReportHistory, ...prior } = old;
        args = { ...prior, bindingRevision: binding.revision, expectedRevision: args.expectedRevision, hostReport: null };
      }
      const problem = transition(old, args);
      if (problem) return { state: problem };
      if (!currentReport(args)) return { state: 'invalid' };
      const { expectedRevision, ...body } = args;
      let next = { ...body, revision: expectedRevision + 1, ...reportRecords({ ...body, ...delivery }) };
      if (old?.lastOperation && old.lastOperation.referenceDigest === next.lastOperation?.referenceDigest) {
        const origin = old.operationBasis ?? handoffBasis(old);
        if (origin !== handoffBasis(next)) next.operationBasis = origin;
      }
      if (!Number.isSafeInteger(next.revision) || (!old && rows.length === maxRows)) return { state: 'full' };
      const prior = old ? deliveryFootprint(old) : { committed: 0 };
      // Include the snapshot header, separation commas and the newline written by replaceState.
      let otherSize = jsonBytes({ version: 1, records: [] }) + 1 + Math.max(0, rows.length + Number(!old) - 1);
      let otherCommitted = otherSize;
      const archived = new Map(bindings.filter(binding => binding.status === 'archived').map(binding => [key(binding), binding]));
      for (const row of rows) {
        if (row === old) continue;
        const archive = archived.get(key(row));
        // A revision at the ceiling cannot be advanced. A permanent archive
        // also releases future space for its exact authorized binding.
        if (row.revision === maxRevision ||
            (archive && archive.revision > row.bindingRevision && sameTask(archive, row) && authorized(archive))) {
          const size = jsonBytes(row);
          otherSize += size;
          otherCommitted += size;
          continue;
        }
        const footprint = deliveryFootprint(row);
        otherSize += footprint.size;
        otherCommitted += footprint.committed;
      }
      function fits(row) {
        const { size, committed, pendingAttempts, revisionShortfall } = deliveryFootprint(row);
        if (size > maxRowBytes || otherSize + size > maxBytes) return false;
        // Pre-existing promises can outlive the revision space. Spend what
        // remains only to record a verified outcome that reduces that backlog.
        if (revisionShortfall && !(settling && pendingAttempts < prior.pendingAttempts)) return false;
        // Legacy promises can exceed the projected budget. A write may preserve
        // or improve their coverage without issuing a new promise.
        if (!reserved && committed <= prior.committed) return true;
        return committed <= maxRowBytes && otherCommitted + committed <= maxBytes;
      }
      if (!fits(next)) {
        next = compactSettledHistory(next);
        if (!fits(next)) return { state: 'full' };
      }
      const records = rows.slice();
      records[old ? index : records.length] = next;
      const data = { version: 1, records };
      publishing = true;
      try {
        await replaceState(file, data);
      } catch {
        // Publication may precede a sync failure. Only a proven unchanged
        // snapshot establishes failure. Never repeat the write here.
        return { state: isDeepStrictEqual(await load(), rows) ? 'failed' : 'unknown' };
      }
      return { state: 'saved', revision: next.revision, basis: handoffBasis(next), needsReconciliation: unresolved(next.lastOperation),
        ...(reserved && { reservedFinalReport: next.finalReport.id, reservedFinalReportAttempt: next.finalReport.attemptRevision }) };
    } catch {
      return publishing ? { state: 'unknown' } : unavailable;
    } finally {
      if (release) {
        try { await release(); } catch { return publishing ? { state: 'unknown' } : unavailable; }
      }
    }
  }
  return { discover: args => access(discover, args), read: args => access(read, args), save: args => access(save, args),
    progress: async args => (await access(progress, args)).overall,
    taskProgress: (args, readExecution, readGoal) => access(taskProgress, args, readExecution, undefined, readGoal) };
}
