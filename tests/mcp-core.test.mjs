import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, webcrypto } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { TextContentSchema } from '@modelcontextprotocol/sdk/types.js';
import { buildMcp, startMcp } from '../src/mcp.mjs';
import { packageFiles, readDeployment } from '../src/deployment.mjs';
import { progressContinuations, progressEventPageBytes, progressFacts, readProgress, reportOffers, reportTaskNumber, stepSnapshot } from '../src/progress.mjs';
import { handoffSaveInput } from '../src/task-handoff.mjs';
import { loadProtocol } from '../src/protocol.mjs';
import { canonicalJson } from '../src/browser-approval.mjs';
import Ajv from 'ajv';
import pkg from '../package.json' with { type: 'json' };

test('progress and approval cards fill their iframe and wrap long content at narrow widths', async () => {
  for (const name of ['progress', 'approval']) {
    const html = await readFile(new URL('../src/' + name + '.html', import.meta.url), 'utf8');
    const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
    assert.match(css, /\*\s*\{\s*box-sizing:\s*border-box/);
    const root = css.match(/html, body, main\s*\{([^}]+)\}/)?.[1];
    assert.ok(root);
    for (const declaration of [/\bwidth:\s*100%;/, /max-width:\s*100%;/, /min-width:\s*0;/,
      /box-sizing:\s*border-box;/, /margin-inline:\s*0;/]) assert.match(root, declaration);
    assert.match(css, /body\s*\{[^}]*margin:\s*0;[^}]*padding:\s*0;[^}]*overflow-wrap:\s*anywhere/);
    assert.doesNotMatch(css, /\b100vw\b/);
    assert.match(css, /\.status\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*baseline/);
    assert.match(css, /\.status::before\s*\{[^}]*width:\s*8px;[^}]*flex:\s*none/);
    assert.match(css, /\.refresh\s*\{[^}]*display:\s*grid;[^}]*place-items:\s*center/);
    if (name === 'progress') {
      assert.match(css, /\.metrics dt\s*\{[^}]*display:\s*inline-flex;[^}]*min-width:\s*0/);
      assert.match(css, /\.metrics dt \.icon\s*\{[^}]*flex:\s*none/);
      assert.match(html, /<ol id="plan"><\/ol>/);
    }
    for (const [, limit] of css.matchAll(/max-width:\s*([^;{}()]+)\s*;/g)) assert.equal(limit.trim(), '100%');
    assert.doesNotMatch(css, /main\s*\{[^}]*margin(?:-inline)?:[^;}]*\bauto\b/);
    for (const [, block] of css.matchAll(/\bmain\s*\{([^}]+)\}/g)) {
      for (const [, width] of block.matchAll(/(?:^|;)\s*width:\s*([^;]+)/g)) assert.equal(width.trim(), '100%');
    }
    assert.match(css, /\.card-header[^{}]*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%/);
    assert.match(css, /@media\s*\(max-width:\s*420px\)\s*\{\s*main\s*\{\s*padding:\s*14px;[^}]*\}\s*\.card-header\s*\{\s*flex-wrap:\s*wrap/);
  }
});

// Real SDK, fixture Bridge: verifies transport/tool metadata, not native Codex execution.
function assertCollaborationGuidance(instructions) {
  // Exercise short previews separately from the full initialization response.
  const short = instructions.slice(0, 256);
  assert.match(short, /^Host (?:alone )?judges need\/owner\/specs\/(?:architecture|design)\/acceptance\./);
  assert.match(short, /Codex runs\. Bridge checks scope\./);
  assert.match(short, /Read-only refresh\. Authorized writes only\. No unknown (?:write )?replay\./);
  assert.match(short, /One writer\./);
  assert.match(short, /Every verified turn\/start success is async\. Do not wait\./);
  const preview = instructions.slice(0, 512);
  assert.match(preview, /^[ -~]{512}$/);
  assert.match(preview, /User sets flow\/order\/#?reviews\/(?:serial\/)?parallel\/stops\./);
  assert.match(preview, /(?:Match spec|Check) version\/candidate/);
  assert.match(preview, /input\/(?:code\/)?diff\./);
  assert.match(preview, /roles\/scope\/exclusions\/counterexamples\./i);
  assert.match(preview, /Readback != acceptance\./);
  assert.match(preview, /On change pause\/recheck\/reject stale\./);
  assert.match(preview, /Contracts first\./);
  assert.match(preview, /First collaboration\/rule changes?\/uncertain context\? codex_query bridge\/collaboration_rules\./);
  assert.match(instructions, /host independently analyzes requirements and architecture and judges acceptance/);
  assert.match(instructions, /Readback cannot prove acceptance\./);
  assert.match(instructions, /Read the full rules before first collaboration, after rule changes, or when context is uncertain\./);
  assert.match(instructions, /Reuse verified context for ordinary reads and single steps.*older builds report missing support/);
  assert.match(instructions, /neither authority nor compliance\.\n\nBefore ending each reply,.*\n\nBefore proposing a solution/);
  assert.match(instructions, /root cause.*who decides.*severity, ownership, blocking impact and authority separately.*external P1/);
  assert.match(instructions, /omit stages and documents by risk.*permissions change.*contracts before dependent design and implementation/);
  assert.match(instructions, /Preserve all implemented features, including pending candidates.*Never hide or disable/);
  assert.match(instructions, /both ways.*full relevant contracts.*revision and digest conditions to each contract.*Independent readers must not edit or delegate/);
  assert.match(instructions, /in-flight requests, actual changes and pending approvals against the latest effective requirements/);
  assert.match(instructions, /narrower authority immediately.*Never resume cancelled work without new authorization.*pause affected dispatch.*Update dependent documents/);
  assert.match(instructions, /stale handoff cannot establish absence.*does not enforce project contract versions or body matching/);
  assert.match(instructions, /minimal runnable client and verification evidence.*needed service and start\/stop instructions.*Errors alone cannot prove zero sends/);
  assert.match(instructions, /new host execution opportunity.*Card refresh cannot prove automatic continuation/);
  assert.match(instructions, /requirements or code change, pause affected work, reject stale results and recheck\./);
  assert.match(instructions, /Send each Thread the same versioned text, its role, scope, candidate, exclusions and acceptance counterexample\./);
  assert.match(instructions, /Threads do not automatically share context.*full authorized requirements/);
  assert.match(instructions, /unchanged authorization only in an active, capable host session.*Never promise unattended follow-up/);
  assert.match(instructions, /requirements revision and text digest, commit, tree and working changes\. Keep registry revision separate/);
  assert.match(instructions, /Ordinary reads need no project tracking/);
  assert.match(instructions, /A single step by itself requires neither Plan mode nor project registration/);
  assert.match(instructions, /Apply async tracking to new Turns on existing Threads and to brief, read-only, single-step or untracked work/);
  assert.doesNotMatch(instructions, /extra tracking is required for single steps|single steps need no extra tracking/);
  assert.match(instructions, /Link each role to its original Thread and Turn/);
  assert.match(instructions, /compare each actual input verbatim.*Check understanding separately/);
  assert.match(instructions, /Readers return evidence only.*Send changes to affected participants and verify again/);
}

function assertRuleReadPreview(preview) {
  assert.match(preview, /^[ -~]{512}$/);
  assert.match(preview, /^Host checks intent, need, owner(?:ship)?, authori(?:ty|zation), actual input and evidence\./);
  assert.match(preview, /Contracts first\. Scale to risk\. Codex (?:runs|executes)\. Bridge checks scope\./);
  assert.match(preview, /Read full rules via codex_query bridge\/collaboration_rules[^.]*before first collaboration[^.]*(?:on|after) rule changes?[^.]*(?:if unsure|when context is uncertain)\./);
  assert.match(preview, /Reuse verified context for ordinary reads (?:and|or) single steps\./);
}

function assertAsyncDispatch(description, progressEnabled = false) {
  const preview = description.slice(0, 512);
  assertRuleReadPreview(preview);
  assert.match(preview, /Every verified turn\/start success is async\. Do not wait\./);
  if (progressEnabled) {
    assert.match(preview, /Check acceptance, activity and pending requests\./);
    assert.match(preview, /End after one eligible card\. Request autoReport if allowed\. Show report results in final text\./);
  } else {
    assert.doesNotMatch(description, /codex_progress_card|Request autoReport/);
  }
  assert.match(description, /Avoid redundant confirmation.*neither Plan mode nor project registration/);
}

function assertTurnDisplay(guidance) {
  assert.equal(guidance.match(/Every verified turn\/start success is async\. Do not wait\./g)?.length, 1);
  assert.match(guidance, /Apply async tracking to new Turns on existing Threads and to brief, read-only, single-step or untracked work/);
  assert.match(guidance, /Use only the native state, pending-request and scoped progress checks needed to report the current state/);
  assert.match(guidance, /Handle blocking native requests first\. Report a verified terminal result immediately in text\. Otherwise report the verified state and end the initial reply without polling for completion/);
  assert.match(guidance, /Use text or a table for ordinary queries, Thread creation or resume without a new Turn, and native history reads\. These paths, progress refresh, turn\/steer and turn\/interrupt do not trigger automatic progress cards/);
  assert.match(guidance, /A blocking question, approval or form takes priority/);
}

function assertNoSyncWait(guidance) {
  assert.doesNotMatch(guidance, /5 seconds is a suggested budget|\bsync (?:wait|budget)\b|\bsynchronous (?:completion|results?|Turn)\b|unknown-duration|"Report later"/i);
}

function assertProgressReportGuidance(guidance) {
  assert.equal(guidance.match(/Before ending each reply,/g)?.length, 1);
  assert.match(guidance, /check for decisions and blockers that need user action.*Offer controls as soon as that need arises.*failures needing user action.*safe check or recovery.*outcome is unknown.*only read-only checks/);
  assert.match(guidance, /verified ongoing Turn needing async tracking.*read-only refresh for that Turn even without a pending decision.*Respect user preferences/);
  assert.match(guidance, /Reuse an accessible progress card without duplicate controls.*open one only under the existing card rules.*Only if no usable card is available.*scoped host refresh button.*unsupported or unverified.*explain the limit.*short text option/);
  assert.match(guidance, /successful open, app shell or report\.ref cannot prove the card is usable.*missing, unusable or unverified, or notice delivery is unknown.*task-specific read-only fallback in the visible reply from the start.*Check this Turn only.*Name the task when tracking several.*Never promise an automatic reply/);
  assert.match(guidance, /For concurrent tasks, give each task its own named text request for a read-only check of its original Turn, even when a card is visible\. Verify rendering and conversation delivery for each task independently of tool receipts\./);
  assert.match(guidance, /top refresh button updates only the card.*Answer refreshProgress with text or a table only for the original scope/);
  assert.match(guidance, /Never dispatch, rebind, open a card, resume or delegate on refresh.*blocking native requests retain priority in their own flows/);
  assert.match(guidance, /progress, interim and final reports concise.*current language.*Chinese in Chinese conversations/);
  assert.match(guidance, /Separate verified native status from engineering acceptance/);
  assert.match(guidance, /completed, current and remaining work.*evidence.*unknowns.*blockers.*risks.*next steps.*user action as applicable/);
  assert.match(guidance, /Never paste raw tool arguments or results, JSON, logs, diffs, code, internal markers, unrelated IDs, diagnostics or intermediate material into ordinary replies or card labels/);
  assert.match(guidance, /Only for explicitly requested diagnostics.*necessary, bounded, authorized and redacted evidence.*Never disclose secrets/);
}

test('official MCP HTTP discovery, auth, four tools and reconnect', async t => {
  const history = [];
  const bridge = { sanitize: v => v };
  for (const method of ['query', 'call', 'receive', 'respond']) bridge[method] = async args => {
    history.push({ method, args }); return { epoch: 'fixture', state: 'ok' };
  };
  const token = randomBytes(32).toString('base64url');
  const http = await startMcp({ bridge, token, port: 0 });
  const endpoint = new URL('http://127.0.0.1:' + http.address().port + '/mcp');
  const clients = [];
  t.after(async () => { await Promise.all(clients.map(c => c.close())); await new Promise(resolve => http.close(resolve)); });
  const unauthorized = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(unauthorized.status, 401);
  const headers = { 'x-codex-bridge-token': token };
  assert.equal((await fetch(endpoint, { headers: { ...headers, origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await fetch(endpoint, { headers })).status, 405);
  assert.equal((await fetch(endpoint, { method: 'POST', headers })).status, 415);
  async function connect() {
    const client = new Client({ name: 'bridge-integration', version: '0.0.0' }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } })); return client;
  }
  const a = await connect(); const b = await connect();
  assert.equal(a.getServerVersion().version, pkg.version);
  const advisory = a.getInstructions();
  assertCollaborationGuidance(advisory);
  assert.match(advisory, /host independently analyzes requirements and architecture/);
  assert.match(advisory, /Codex performs native local execution, tests and verification/);
  assert.match(advisory, /Use authorized requirements, source, diffs and test evidence directly when available/);
  assert.match(advisory, /Ask Codex for scoped original evidence when needed/);
  assert.match(advisory, /Delegation, summaries, review votes and native completion cannot establish an independent host judgment/);
  assert.match(advisory, /State material evidence gaps and choose extra verification according to risk/);
  assert.match(advisory, /assist analysis, challenge assumptions and implement changes/);
  assert.match(advisory, /Simple tasks can run directly in Default/);
  assert.match(advisory, /methods advertised by bridge\/status/);
  assert.match(advisory, /does not expose Goal mutations or native Review dispatch/);
  assert.match(advisory, /Reconcile unknown or expired writes read-only in the original scope/);
  assert.match(advisory, /interactionForwarded card message reports a native reply forwarded for the original request/);
  assert.match(advisory, /Never dispatch, resume, steer, or repeat a reply from this message/);
  assert.match(advisory, /authorized browser work on the target device.*native Codex selects an available tool for the authorized profile/);
  assert.match(advisory, /Prefer chrome_dedicated when available and no browser has been selected/);
  assert.match(advisory, /chrome_headless for explicitly requested isolated work without human interaction.*same availability and authorization checks/);
  assert.match(advisory, /Honor the selected browser and profile.*get authorization before switching/);
  assert.equal(b.getInstructions(), advisory);
  const { tools } = await a.listTools();
  assert.deepEqual(tools.map(x => x.name).sort(), ['codex_call', 'codex_query', 'codex_receive', 'codex_respond']);
  const description = name => tools.find(tool => tool.name === name).description;
  assertAsyncDispatch(description('codex_call'));
  for (const text of [advisory, description('codex_call'), description('codex_receive')]) assertTurnDisplay(text);
  for (const text of [advisory, ...tools.map(tool => tool.description)]) assertNoSyncWait(text);
  for (const text of [advisory, description('codex_query'), description('codex_call')]) {
    assert.match(text, /ready bridge\/status confirms a read.*host permits codex_call.*read-only command/);
    assert.match(text, /local sandbox and approvals intact.*actual output, exit code and terminal state on the same Turn/);
  }
  for (const text of [advisory, description('codex_call')]) {
    assert.match(text, /cloud browser.*embedded browser.*device CLI.*Chrome extension needs separate authorization/);
    assert.ok(/browser location.*configuration.*running instance.*verified page action.*site restrictions/.test(text));
  }
  const queryPreview = description('codex_query').slice(0, 512);
  assertRuleReadPreview(queryPreview);
  assert.match(queryPreview, /bridge\/status.*localMethods.*current expectedEpoch.*if available, expectedDeviceId.*Omit params or pass \{\}/);
  assert.match(description('codex_query'), /If unlisted report the limit and use existing guidance/);
  assert.match(description('codex_query'), /Plan or Default check required by the user’s workflow.*collaborationMode\/list with empty params if advertised/);
  assert.match(description('codex_query'), /When the task requires Goal metadata.*thread\/goal\/get if advertised.*admitted threadId and the current epoch/);
  assert.match(description('codex_call'), /authorized workflow calls for Plan.*collaborationMode\/list is available.*set turn\/start collaborationMode/);
  for (const text of [advisory, description('codex_call')]) {
    assert.match(text, /host selects the device.*supported native model and effort parameters.*routing instructions out of the executor task/);
    assert.match(text, /role, scope and stopping point.*already on the target machine.*permitted local tools directly.*Unless explicitly authorized.*dispatch through Bridge, start another Thread or delegate to agents/);
    assert.match(text, /Independent readers never delegate.*authorized multi-Thread coordination by the host.*actual input, execution location, model, mode, tool actions and authority/);
    assert.match(text, /Before ending any reply, including the first reply, follow-ups and result reports.*pending action, decision or blocker that needs user input.*awaiting only confirmation, acceptance of a recommendation or a request to continue qualifies even when presented as advice/);
    assert.match(text, /Bind the submitted intent.*project and task or proposal.*confirmed version.*exact action, authorized scope and stop.*bare continue, defer or cancel/);
    assert.match(text, /original device, epoch, admission, Thread, Turn, receipt.*Never create tasks or invent IDs.*proposal-only decision grants no implementation rights/);
    assert.match(text, /resolve the original object first.*current intent, version, state and authorization.*Reject cancelled, superseded, expired or ambiguous choices.*Never apply an old choice to new work/);
    assert.match(text, /Continue authorized work without another prompt.*agreed limit/);
    assert.match(text, /When input is needed, give the facts first, then offer one set of working host controls at the end of that reply, before any required final progress card calls/);
    assert.match(text, /specific button.*single choice for alternatives.*multi-select only for independent compatible actions.*adjustment, deferral or cancellation/);
    assert.match(text, /Require explicit submission for single and multiple choices.*only on selected options.*Clicking a single action button submits that action/);
    assert.match(text, /Only a separate host action may pair a read with a named, already authorized step on the same task.*stopping point.*Recheck scope, authority, state and receipts first.*Never infer continuation from refreshProgress/);
    assert.match(text, /controls are unavailable or unverified, explain the limit and offer equivalent short text choices.*Omit decision controls for explanations or completed deliveries with no pending action.*Only the explicit submitted selection.*defaults, dismissal, cancellation and unsubmitted choices grant nothing.*Never auto-submit/);
    assert.match(text, /original task, device, epoch, Thread, Turn, version, candidate, authority and receipt.*stale or repeated actions read-only.*Refresh only reads the original scope/);
  }
  for (const text of [advisory, ...['codex_query', 'codex_call', 'codex_receive'].map(description)]) {
    assertProgressReportGuidance(text);
  }
  for (const text of [advisory, description('codex_query')]) {
    assert.match(text, /bounded reads in the authorized scope.*thread\/turns\/list startedAt and completedAt in Unix seconds.*thread\/items\/list startedAtMs, completedAtMs and command durationMs in milliseconds/);
    assert.match(text, /normalize units before subtraction.*missing, conflicting, truncated or out-of-scope evidence unknown/);
    assert.match(text, /stage wall time from summed execution.*overlapping Turns or commands.*Gaps cannot identify user, network or host delays/);
    assert.match(text, /send\/receive times only if observed.*authorized CI.*verified review rounds.*only complete readable input or verified full history.*UTF-8 bytes or characters/);
  }
  for (const text of [advisory, description('codex_call')]) {
    assert.match(text, /user’s workflow, complexity, model, order, review count.*project checklist first.*two reviews for a small edit/);
    assert.match(text, /Scope work and review by impact and risk.*authorized, fix simple bugs directly.*targeted tests.*Batch related fixes and tests.*Do not add review rounds by default/);
    assert.match(text, /Fix confirmed blockers.*optional suggestions separately.*scope or budget overruns/);
    assert.match(text, /full authorized requirements.*first use.*new participant or Thread.*requirements change.*context is lost or uncertain.*versioned text.*exclusions and acceptance counterexample/);
    assert.match(text, /Rebind affected evidence on scope, baseline or diff changes even at the same HEAD.*only demonstrably unaffected conclusions/);
    assert.match(text, /Only in the same verified Thread with intact context and unchanged revision and text digest.*original Thread, Turn, revision and digest.*exact delta, current candidate and acceptance criteria/);
    assert.match(text, /Verify the actual delta verbatim and recheck understanding.*handoffs cannot replace the initial text, authorization or acceptance/);
    assert.match(text, /user’s roles and effort.*current conversation.*without asking the user to distinguish Chat and Work/);
    assert.match(text, /ChatGPT reasoning alone leaves the device model, effort, Plan or Default mode and task binding unchanged.*Never resend/);
    assert.match(text, /material open decision.*direct handling, plan and review, implement and verify, or custom/);
    assert.match(text, /Selection alone authorizes no writes, including commits\. Ordinary queries start no work/);
    assert.match(text, /review-only requests, do not implement.*review passed and implementation is authorized.*original Thread is idle.*mode "default"/);
    assert.match(text, /actual candidate diff, tests, fixes and reruns of original failures.*does not expose review\/start/);
    assert.match(text, /designated writer.*Serialize dependent steps and shared writes.*actual input and original evidence.*same commit and working tree changes/);
    assert.match(text, /at least two distinct Threads and evidence of overlapping execution.*missing evidence pending.*Never silently substitute serial work/);
    assert.match(text, /Respect refusals and cancellations.*timeout.*original scope.*old card cannot control a later Turn/);
    assert.match(text, /latest explicit instruction.*confirmed stage settings.*existing Thread values.*new Thread device defaults.*unspecified new Thread model to Codex/);
    assert.match(text, /Never switch by inferred complexity.*unresolved choice.*deep review.*implementation confirmation.*device and catalog defaults.*selection, scope, confirm and cancel/);
    assert.match(text, /Recommend a supported option when needed and wait for confirmation/);
    assert.match(text, /Never change model or effort automatically for simplicity, quota or time.*model then supported effort.*by text.*Clear incompatible effort/);
    assert.match(text, /preselection are not confirmation.*Do not prompt again.*next Codex stage.*no implementation permission.*neither ChatGPT nor device configuration/);
    assert.match(text, /Cancellation, no submission, timeout or expiry means no dispatch.*recheck device, epoch, Thread scope and current catalog pair per Thread.*Pause only affected new dispatches/);
    assert.match(text, /selection, request, timestamped thread\/read values.*unknown.*actual outcome.*record prior values.*restore explicitly on the next authorized turn\/start unless superseded/);
    assert.match(text, /Never send an empty Turn.*turn\/steer nor progress reads change settings/);
  }
  for (const text of [advisory, description('codex_query'), description('codex_call')]) {
    assert.match(text, /When selecting or validating a native model or reasoning effort.*defaultModel and defaultReasoningEffort.*every model\/list page on the target device and current epoch.*nextCursor as cursor.*native catalog default/);
    assert.match(text, /supportedReasoningEfforts\[\]\.reasoningEffort without a fixed list.*hight suggest high without autocorrecting/);
    assert.match(text, /full plan\.text or complete proposal message.*thread\/items\/list.*nextCursor.*original position.*Stop on missing/);
    assert.match(text, /Progress steps and native completion cannot replace.*requirements, necessity, scope, compatibility, failure recovery and acceptance criteria/);
  }
  for (const guidance of [advisory, description('codex_call'), description('codex_receive')]) {
    const forwarding = guidance.match(/An interactionForwarded card message.*original request.*Never dispatch, resume, steer, or repeat a reply from this message\. Do not execute follow-up work automatically\./)?.[0];
    assert.ok(forwarding);
    assert.match(forwarding, /Match the handle to the original card and its verified forwarded receipt.*original Connector, device, epoch, Thread, Turn and admission generation/);
    assert.match(forwarding, /Verify that the original blocker cleared\. If a blocking request remains, defer opening and use its native flow/);
    assert.match(forwarding, /same authorized Turn is still running and unblocked, reuse its existing progress card/);
    assert.match(forwarding, /If that blocker prevented its first card, recheck eligibility under the existing opening rules/);
    assert.match(forwarding, /Ordinary result queries return text only, and historical checks cannot trigger an automatic open/);
  }
  for (const tool of tools) assert.equal(tool.annotations.readOnlyHint, ['codex_query', 'codex_receive'].includes(tool.name));
  assert.equal(history.length, 0);
  const q = await a.callTool({ name: 'codex_query', arguments: { method: 'bridge/status' } });
  assert.equal(q.isError ?? false, false); assert.equal(q.structuredContent.epoch, 'fixture');
  await a.close();
  const r = await b.callTool({ name: 'codex_receive', arguments: { epoch: 'fixture', threadId: 't', waitMs: 0 } });
  assert.equal(r.isError ?? false, false); assert.deepEqual(history.map(x => x.method), ['query', 'receive']);
  const c = await connect();
  await c.callTool({ name: 'codex_call', arguments: { expectedEpoch: 'fixture', requestKey: 'k', method: 'thread/start', params: { cwd: 'fixture' } } });
  await c.callTool({ name: 'codex_respond', arguments: { epoch: 'fixture', threadId: 't', requestHandle: 'h', result: { decision: 'decline' } } });
  assert.deepEqual(history.map(x => x.method), ['query', 'receive', 'call', 'respond']);
});

test('MCP Apps card resource and UI-only submit tool are available in browser mode', async t => {
  const seen = [];
  const scope = { epoch: 'fixture', threadId: 'test-thread', requestHandle: 'test-handle' };
  const bridge = {
    sanitize: value => value,
    browserApprovals: true,
    browserApprovalCard: async args => ({ ...args, state: 'ready', kind: 'elicitation', mode: 'form' }),
    browserRespond: async args => { seen.push(args); return { state: 'error' }; }
  };
  const token = randomBytes(32).toString('base64url');
  const approvalHtml = await readFile(new URL('../src/approval.html', import.meta.url), 'utf8');
  const progressHtml = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
  const http = await startMcp({ bridge, token, port: 0, approvalHtml, progressHtml });
  const client = new Client({ name: 'browser-approval-integration', version: '1.0.0' });
  t.after(async () => { await client.close(); await new Promise(resolve => http.close(resolve)); });
  const endpoint = new URL('http://127.0.0.1:' + http.address().port + '/mcp');
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { 'x-codex-bridge-token': token } } }));
  const { tools } = await client.listTools();
  const card = tools.find(tool => tool.name === 'codex_approval_card');
  const detail = tools.find(tool => tool.name === 'codex_approval_read');
  const submit = tools.find(tool => tool.name === 'codex_approval_submit');
  assert.equal(card.annotations.readOnlyHint, true);
  assert.equal(submit.annotations.readOnlyHint, false);
  assert.equal(card._meta.ui.resourceUri, 'ui://codex-bridge/approval-v7.html');
  assert.deepEqual(detail._meta.ui, { visibility: ['app'] });
  assert.equal(detail.annotations.readOnlyHint, true);
  assert.deepEqual(submit._meta.ui.visibility, ['app']);
  assert.equal(submit.annotations.idempotentHint, false);
  const oldApprovalUris = ['ui://codex-bridge/approval-v4.html', 'ui://codex-bridge/approval-v5.html', 'ui://codex-bridge/approval-v6.html'];
  const approvalUris = [card._meta.ui.resourceUri, ...oldApprovalUris];
  const { resources } = await client.listResources();
  for (const uri of approvalUris) assert.ok(resources.some(item => item.uri === uri));
  assert.equal((await client.readResource({ uri: 'ui://codex-bridge/progress.html' })).contents[0].text, progressHtml);
  const resource = await client.readResource({ uri: card._meta.ui.resourceUri });
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  for (const uri of oldApprovalUris) {
    assert.deepEqual((await client.readResource({ uri })).contents, [{ ...resource.contents[0], uri }]);
  }
  const html = resource.contents[0].text;
  assert.equal(html, approvalHtml);
  assert.match(html, /annotations: \{ audience: \['assistant'\] \}/);
  assert.doesNotMatch(html, /A native interaction reply was forwarded to Codex\. Verify the original Connector/);
  for (const pattern of [/codex_approval_submit/, /codex_approval_read/, /event\.isTrusted/, /formContent/,
    /id="decline"/, /id="cancel"/, /previewDigest/, /waitingLocal/]) assert.match(html, pattern);
  assert.doesNotMatch(html, /innerHTML|window\.open|indexedDB|localStorage|manual-pairing|approval-code|pair-confirm|codex_approval_pair/);
  assert.deepEqual(await client.callTool({ name: detail.name, arguments: scope }),
    await client.callTool({ name: card.name, arguments: scope }));
  // Compile the advertised input schema, then exercise the SDK server's input validator too.
  const schema = { ...submit.inputSchema };
  delete schema.$schema; // These keywords are also compatible with Ajv's default draft.
  const validate = new Ajv({ strict: false }).compile(schema);
  const args = { ...scope, decision: 'accept', previewDigest: '1'.repeat(64) };
  for (const rejected of [scope, { ...args, decision: undefined }, { ...args, decision: 'acceptForSession' },
    { ...args, previewDigest: undefined }, { ...args, content: [] }, { ...args, content: true },
    { ...args, key: 'unexpected' }, { ...args, permissions: {} }]) {
    assert.equal(validate(rejected), false);
    assert.equal((await client.callTool({ name: submit.name, arguments: rejected })).isError, true);
  }
  assert.deepEqual(seen, []);
  const accepted = [args, { ...args, content: {} }, { ...args, decision: 'cancel', content: null }];
  for (const input of accepted) {
    assert.equal(validate(input), true);
    await client.callTool({ name: submit.name, arguments: input });
  }
  assert.deepEqual(seen, accepted);
  bridge.browserApprovals = false;
  const disabledResources = (await client.listResources()).resources;
  for (const uri of approvalUris) {
    assert.ok(!disabledResources.some(item => item.uri === uri));
    await assert.rejects(client.readResource({ uri }), /not found/i);
  }
});

test('Thread resources card and host fallback require the exact Connector identity', async t => {
  const seen = [];
  const bridge = {
    query: async args => { seen.push(args); return { state: 'ok', result: { items: [], total: 0, canRelease: false } }; },
    releaseResource: async args => { seen.push(args); return { stopped: true }; }
  };
  const deviceId = 'a'.repeat(64), token = randomBytes(32).toString('base64url');
  const admissionsHtml = await readFile(new URL('../src/thread-admissions.html', import.meta.url), 'utf8');
  assert.doesNotThrow(() => new Function(admissionsHtml.match(/<script>([\s\S]+)<\/script>/)[1]));
  const http = await startMcp({ bridge, token, port: 0, admissionsHtml, deviceRouting: { deviceId } });
  const client = new Client({ name: 'thread-resource-fixture', version: '1' });
  t.after(async () => { await client.close(); await new Promise(resolve => http.close(resolve)); });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.address().port}/mcp`), {
    requestInit: { headers: { 'x-codex-bridge-token': token } }
  }));
  const tool = (name, arguments_) => client.callTool({ name, arguments: arguments_ });
  const card = 'codex_thread_admissions_card', scope = { epoch: 'fixture', expectedDeviceId: deviceId };
  assert.equal((await tool(card, { ...scope, expectedDeviceId: 'b'.repeat(64) })).isError, true);
  assert.equal((await tool('codex_query', { method: 'bridge/thread_admissions', expectedEpoch: 'fixture' })).isError, true);
  assert.deepEqual(seen, []);
  assert.equal((await tool(card, scope)).structuredContent.deviceId, deviceId);
  assert.equal((await tool('codex_thread_resources', { ...scope, request: { action: 'list' } })).structuredContent.canRelease, false);
  const currentUri = 'ui://codex-bridge/thread-admissions-v4.html';
  const legacyUris = ['ui://codex-bridge/thread-admissions-v3.html', 'ui://codex-bridge/thread-admissions-v2.html',
    'ui://codex-bridge/thread-admissions.html'];
  assert.equal((await client.listTools()).tools.find(tool => tool.name === card)._meta.ui.resourceUri, currentUri);
  assert.deepEqual((await client.listResources()).resources.map(resource => resource.uri).sort(), [currentUri, ...legacyUris].sort());
  for (const uri of [currentUri, ...legacyUris]) {
    assert.equal((await client.readResource({ uri })).contents[0].text, admissionsHtml);
  }
});

test('MCP progress resource opens and refreshes only through read-only tools', async t => {
  const token = randomBytes(32).toString('base64url');
  const seen = [];
  const plan = [{ step: '{"tool":"MACHINE_SAMPLE"}', status: 'inProgress' }];
  const bridge = { progress: async args => {
    seen.push(args);
    const view = await readProgress(progressScope, args.cursor, { ...progressIntentFixture({ plan }), seal: () => fixtureContinuation });
    return { ...view, ...progressBinding,
      ...(args.expectedAdmissionGeneration === progressBinding.admissionGeneration && { activeTurnVerified: true }) };
  } };
  const progressHtml = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
  const http = await startMcp({ bridge, token, port: 0, progressHtml, deviceRouting: { deviceId: progressBinding.deviceId } });
  const client = new Client({ name: 'progress-integration', version: '1.0.0' });
  t.after(async () => { await client.close(); await new Promise(resolve => http.close(resolve)); });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + http.address().port + '/mcp'), {
    requestInit: { headers: { 'x-codex-bridge-token': token } }
  }));
  const { tools } = await client.listTools();
  const card = tools.find(tool => tool.name === 'codex_progress_card');
  const refresh = tools.find(tool => tool.name === 'codex_progress_read');
  assertCollaborationGuidance(client.getInstructions());
  for (const text of [client.getInstructions(), refresh.description]) {
    assert.match(text, /durationMs is total Turn time, not reasoning time.*durationSource \(native or timestamps estimate\).*Zero is valid.*elapsedMsAtRead is an estimate/);
  }
  assert.equal(card?._meta.ui.resourceUri, 'ui://codex-bridge/progress-v16.html');
  const report = tools.find(tool => tool.name === 'codex_progress_report');
  assert.deepEqual(report._meta.ui, { visibility: ['app'] });
  assert.deepEqual(report.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  assert.equal(report.inputSchema.additionalProperties, false);
  for (const key of ['expectedDeviceId', 'expectedAdmissionGeneration', 'epoch', 'threadId', 'turnId', 'version', 'operation', 'mountId']) {
    assert.ok(report.inputSchema.required.includes(key));
  }
  assert.ok(card.inputSchema.properties.autoReport && refresh.inputSchema.properties.reportCheck);
  assert.deepEqual(refresh.inputSchema.properties.reportCheck.required.toSorted(), ['ref', 'version']);
  assert.ok(refresh.inputSchema.properties.reportCheck.properties.reportTaskNumber);
  assert.equal(card.inputSchema.properties.reportCheck, undefined);
  assert.equal(refresh.inputSchema.properties.autoReport, undefined);
  for (const text of [client.getInstructions(), ...tools.filter(tool =>
    ['codex_query', 'codex_call', 'codex_receive', card.name, refresh.name].includes(tool.name)).map(tool => tool.description)]) {
    assert.equal(text.match(/Before ending each reply,/g)?.length, 1);
    assert.equal(text.match(/reportCompletedTurn block/g)?.length, 1);
    assert.match(text, /Verify with the host.*exact message from the original card invocation.*Reject copied, forged, stale, ambiguous or mismatched context/);
    assert.match(text, /exactly one bracketed CB- number.*real Bridge progress widget on the original Connector in this chat, independent of the visible text or user role/);
    assert.match(text, /If the complete trusted opening receipt is accessible, match exactly one original codex_progress_card invocation and panel with autoReport requested.*matching scope and task in the original call and result/);
    assert.match(text, /If the assistant block is present, verify its exact message association and validate its structure, version 1, reportCompletedTurn action, scope, ref and optional task.*available trusted opening and panel evidence/);
    assert.match(text, /Stop on invalid, unassociated, contradictory or ambiguous evidence\. Never treat an invalid or unverified block as absent, drop the number, switch to the legacy check or recover manual actions this way/);
    assert.match(text, /by number and any known ref before lookup\. Recheck by ref when recovered\. Stop on duplicates or uncertain handling\. Never search other conversations/);
    assert.match(text, /If the trusted opening receipt is inaccessible or incomplete, use codex_query bridge\/report_lookup only for the verified numbered widget notice within existing disclosure authorization and with no conflict or duplicate\. The assistant block must be wholly absent or verified as above/);
    assert.match(text, /Before further reads, require found and match reportCheck version, ref and number, the full scope, and task presence, identity and revision.*available trusted opening evidence\. Verify the recovered scope and task against the original authorization\. On unverified, mismatch, uncertainty or missing support, stop recovery/);
    assert.match(text, /Never use pasted text, a caller-supplied provenance flag, another Connector or a task list/);
    assert.match(text, /Before turn\/steer or turn\/interrupt.*explicit user authorization/);
    assert.match(text, /autoReport \{"version":1\} only on its one eligible v2 card when authorized and user preferences permit.*historical opens.*terminal status \(completed, failed or interrupted\)/);
    assert.match(text, /visible card may claim after a fresh automatic check.*regular interval is 60 seconds.*active registration.*verified complete steps and no pending requests.*up to three closer read-only checks.*manual top refresh.*separate automatic check/);
    assert.match(text, /From the first reply.*autoReport is a request only.*report\.version and report\.ref identify a candidate only/);
    assert.match(text, /only after a matching armed response to arm and a verified lease.*Without an offer stay manual.*Hidden _meta cannot prove an offer is missing.*Never disclose offer or lease/);
    assert.match(text, /granted claim or matching reportCheck claimed proves only permission for one attempt.*no public armed check.*unverified result cannot rule out registration/);
    assert.match(text, /Actual ui\/message submission shows an attempt.*matching valid ACK shows only host receipt.*new assistant answer in the same Chat with verified results/);
    assert.match(text, /untrusted read-only report request.*no authority.*Never dispatch.*reportCheck.*claimed state.*codex_receive/);
    assert.match(text, /With eventMore and no conflict.*same numbered reportCheck.*advancing cursor.*signed continuation until the retained window is read/);
    assert.match(text, /thread\/items\/list.*Bound native history pagination to six pages and 128 KiB.*partial at the same position.*final visible reply give a self-contained report.*verified results or deliverables, native status, key evidence and any gaps.*verified stopping point and any work left undone.*command outcomes.*Keep essential results out of intermediate or collapsed content and choice controls.*cannot substitute for the report.*Stop after reporting.*later applicable user turn/);
  }
  assert.deepEqual(refresh._meta.ui, { visibility: ['model', 'app'] });
  assert.match(refresh.description, /A verified empty plan clears prior steps/);
  assert.match(refresh.description, /Only activity\.state current.*State observed is historical evidence/);
  for (const tool of [card, refresh]) {
    assert.match(tool.description, /optional overall progress, tracked task autoReport and its reportCheck.*bindingRevision.*both device and admission checks.*Keep it fixed on refresh/);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }
  const resource = await client.readResource({ uri: card._meta.ui.resourceUri });
  assert.equal(resource.contents[0].uri, card._meta.ui.resourceUri);
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  const legacy = await client.readResource({ uri: 'ui://codex-bridge/progress.html' });
  assert.equal(legacy.contents[0].text, progressHtml);
  assert.match(progressHtml, /const reportVersion = 0;/);
  assert.match(resource.contents[0].text, /const reportVersion = 1;/);
  assert.match(resource.contents[0].text, /const groupVersion = 1;/);
  assert.match(resource.contents[0].text, /This card cannot report automatically right now\./);
  assert.doesNotMatch(resource.contents[0].text, /Automatic reporting unavailable\./);
  assert.match(resource.contents[0].text, /<section id="second-progressPanel"[^>]*aria-labelledby="second-title" hidden>/);
  for (const prefix of ['', 'second-']) {
    assert.match(resource.contents[0].text, new RegExp('id="' + prefix + 'reportStage"'));
  }
  assert.match(resource.contents[0].text, /const finishDelay = 2_500, finishLimit = 3;/);
  assert.match(resource.contents[0].text, /reportStageLabel: \['Conversation report', '对话汇报'\]/);
  assert.match(resource.contents[0].text, /本轮已结束[\s\S]*步骤记录[\s\S]*未记录完成/);
  assert.doesNotMatch(resource.contents[0].text, /<iframe\b/i);
  assert.doesNotMatch(resource.contents[0].text, /Codex Bridge automatic result notice v1|Report in this chat using only read-only queries/);
  const oldProgressUris = ['progress-v2', 'progress-v3', 'progress-v4', 'progress-v5', 'progress-v6', 'progress-v7', 'progress-v8', 'progress-v9', 'progress-v10']
    .map(name => 'ui://codex-bridge/' + name + '.html');
  for (const uri of oldProgressUris) {
    assert.deepEqual((await client.readResource({ uri })).contents, [{ ...resource.contents[0], uri,
      text: progressHtml.replace('const reportVersion = 0;', 'const reportVersion = 1;') }]);
  }
  const previousGroupedUris = ['ui://codex-bridge/progress-v11.html', 'ui://codex-bridge/progress-v12.html',
    'ui://codex-bridge/progress-v13.html', 'ui://codex-bridge/progress-v14.html', 'ui://codex-bridge/progress-v15.html'];
  for (const uri of previousGroupedUris) {
    assert.deepEqual((await client.readResource({ uri })).contents, [{ ...resource.contents[0], uri }]);
  }
  const { resources } = await client.listResources();
  assert.deepEqual(resources.map(item => item.uri).sort(),
    ['ui://codex-bridge/progress.html', ...oldProgressUris, ...previousGroupedUris, card._meta.ui.resourceUri].sort());
  assert.match(resource.contents[0].text, /<button id="refresh"[^>]*type="button"[^>]*aria-label="Refresh Progress"[^>]*>[\s\S]*?<span id="refreshLabel">Refresh Progress<\/span>/);
  const call = tools.find(tool => tool.name === 'codex_call');
  assert.ok(call.description.includes('thread/start params {"cwd":"/workspace/project"}'));
  assert.ok(call.description.includes('turn/start params {"threadId":"T","input":[{"type":"text","text":"Check the project"}]}'));
  assert.match(call.description, /expectedEpoch.*expectedDeviceId.*requestKey.*expectedAdmissionGeneration.*thread\/start or thread\/resume/);
  assert.match(call.description, /ephemeral.*false.*text_elements.*model and effort.*reasoning_effort.*developer_instructions/);
  for (const guidance of [client.getInstructions(), call.description, refresh.description]) {
    assert.match(guidance, /interrupted Turn.*commands.*running.*results.*file changes.*side effects.*authorization.*original Thread.*idle/i);
  }
  for (const guidance of [client.getInstructions(), refresh.description]) {
    assert.match(guidance, /true terminalUnconfirmed flag counts even if the status is unknown/);
    assert.match(guidance, /three event pages.*eventMore.*unread.*bounded.*read-only.*Connector.*device.*epoch.*Thread.*Turn.*admission/i);
    assert.match(guidance, /cursor and signed continuation.*same response.*gap.*truncation.*native history/i);
    assert.match(guidance, /expired.*terminal.*conflict.*once.*scope mismatch.*unknown.*redispatch/i);
    assert.match(guidance, /Turn completion.*exit code.*acceptance/i);
  }
  for (const guidance of [client.getInstructions(), call.description]) {
    assert.match(guidance, /initial turn\/start input.*update_plan at the start, on changes and at the end/);
    assert.match(guidance, /When stage status changes, immediately update the full checklist before starting the next operation/);
    assert.match(guidance, /Give a final truthful checklist before the final reply when finishing or stopping early, including at a blocker, if sending is possible/);
    assert.match(guidance, /Plain prose does not replace an update\. Repeat unchanged lists only for the initial or final check/);
    assert.match(guidance, /send the complete checklist in a separate commentary message at each update\. Begin with CB_STEPS_V1 alone on line one.*\[x\].*\[>\].*\[ \]/);
    assert.match(guidance, /In that fallback only, one stage may use \[!\] Stage name \| Safe reason.*at most 80 UTF-16 units/);
    assert.match(guidance, /Put any explanation in a different message\. Keep prose, blank lines, secrets and code fences out of the checklist message\./);
    const example = guidance.match(/\n(CB_STEPS_V1\n\[x\] Check scope\n\[>\] Run tests\n\[ \] Review results)\n/)?.[1];
    assert.deepEqual(stepSnapshot({ method: 'item/completed', params: {
      item: { type: 'agentMessage', phase: 'commentary', text: example }
    } })?.reportedSteps, [{ step: 'Check scope', status: 'completed' }, { step: 'Run tests', status: 'inProgress' },
      { step: 'Review results', status: 'pending' }]);
  }
  for (const guidance of [client.getInstructions(), call.description, card.description, refresh.description]) {
    assert.match(guidance, /reportedSteps as an executor report for display only.*empty, stale or partial takes precedence/);
    assert.match(guidance, /historicalReportedSteps.*display only.*no action or automatic notice/);
  }
  const receive = tools.find(tool => tool.name === 'codex_receive');
  assertAsyncDispatch(call.description, true);
  assert.match(card.description.slice(0, 256), /explicit historical viewing.*tracked task autoReport and its reportCheck/);
  assert.match(card.description.slice(0, 384), /both device and admission checks.*Keep it fixed on refresh/);
  assert.match(card.description.slice(0, 512), /Check acceptance, activity and pending requests\. End after one eligible card\. Request autoReport if allowed\./);
  assert.match(card.description, /No card request needed\./);
  assert.match(receive.description, /pass nextCursor unchanged as cursor on the same Connector, epoch, Thread and admission.*RPC reads take no cursor/);
  assert.match(receive.description, /Never construct cursors or mix event cursors, progress cursor\/continuation pairs and native history positions/);
  assert.match(receive.description, /On rejection recheck scope.*Stop if changed or uncertain.*Recover read-only.*trusted original cursor.*omit cursor.*retained window.*gap and windowGap.*scoped native history.*Never redispatch/);
  const replyCheck = client.getInstructions().split('\n\n')[1];
  assert.ok(replyCheck.startsWith('Before ending each reply,'));
  assert.match(replyCheck, /Ask result-dependent questions only after reporting the verified result/);
  for (const tool of [tools.find(tool => tool.name === 'codex_query'), call, receive, card, refresh]) {
    assert.match(tool.description.slice(0, 512), /^[ -~]{512}$/, tool.name);
    assert.equal(tool.description.split(replyCheck).length, 2, tool.name);
    assertProgressReportGuidance(tool.description);
  }
  for (const guidance of [client.getInstructions(), call.description, receive.description]) {
    assert.match(guidance, /Only an ok turn\/start receipt with a verified Turn ID tied to the original Connector, epoch and Thread/);
    assert.match(guidance, /validated truncated success can confirm acceptance/);
    assert.match(guidance, /For pending, read the original rpcId and epoch.*waitMs: 0/);
    assert.match(guidance, /Report error or unknown as returned, without claiming acceptance or dispatching again/);
    assert.match(guidance, /read one bounded codex_receive Thread event window.*separately from the RPC receipt/);
    assert.match(guidance, /several live requests are actionable and the user has not specified one.*select the exact request using host choices or text/);
    assert.match(guidance, /Proceed directly for one actionable request or a verified explicit selection/);
    assert.match(guidance, /Recheck the original Connector, epoch, Thread, Turn, requestHandle and actionability/);
    assert.match(guidance, /Never request or disclose credentials in native questions or text fallback/);
  }
  for (const guidance of [client.getInstructions(), call.description, receive.description]) {
    assertTurnDisplay(guidance);
  }
  for (const guidance of [client.getInstructions(), call.description]) {
    assert.match(guidance, /repeated delivery or click, retain the original confirmation and requestKey or operation receipt/);
    assert.match(guidance, /expired receipt or unknown outcome, check the original receipt and scoped history read-only/);
    assert.match(guidance, /Never allocate a fresh key or replay the same intent/);
    assert.match(guidance, /record the limitation and use the existing explicit authorization and read-only reconciliation flow/);
  }
  for (const guidance of [client.getInstructions(), ...tools.map(tool => tool.description)]) assertNoSyncWait(guidance);
  for (const guidance of [client.getInstructions(), call.description, card.description]) {
    assert.match(guidance, /brief user-visible text.*verified acceptance\/state.*read-only fallback.*progress card calls last\. Cover each Turn at most once\. Once the card calls finish, end the reply immediately\. Do not poll, ask another question or report a separate result in that reply/);
    assert.match(guidance, /host controls inline placement\. Verify rendering\. Do not force placement/);
    assert.doesNotMatch(guidance, /as the final content of that reply|rendering, placement or reuse/);
    assert.match(guidance, /Reuse a working card for the exact Turn.*copyable text request.*Check only the progress of this Turn.*Do not continue/);
    assert.match(guidance, /zero automatic cards for a verified terminal result.*explicit historical card viewing/);
    assert.match(guidance, /Consider an automatic open only on initial handling of a verified successful turn\/start or after verified resolution of a native blocker that prevented the first card for that same authorized Turn/);
    assert.match(guidance, /require a still-running Turn, user permission and host support for cards, no blocking native interaction and no prior progress card for that scope.*Deduplicate by device, epoch, Thread, Turn, admission generation and card kind, adding requestHandle for native interactions/);
    assert.match(guidance, /one bounded codex_progress_read on the original Connector/);
    assert.match(guidance, /Require activeTurnVerified: true with ready inProgress status and an exact scope, device and admission match/);
    assert.match(guidance, /Use scoped text if the field is missing or the evidence is uncertain/);
    assert.match(guidance, /A version, historical hint or response from another Connector cannot supply that evidence/);
    assert.match(guidance, /use one codex_progress_card call.*advertises additionalTurns.*progress-v16\.html.*v11 through v15 predecessors.*exactly one additionalTurns entry.*Name the tasks in panel order.*without issuing replacement card calls/);
  }
  assert.match(refresh.description, /verify activeTurnVerified: true on the exact original Connector/);
  for (const guidance of [client.getInstructions(), call.description]) {
    assert.match(guidance, /Handle native blockers first\. Independent decisions may precede a final card call\. Defer decisions that depend on the result until after the verified report/);
    assert.match(guidance, /After an automatic report, offer a still-needed unsubmitted choice once on a later applicable user turn, with its original scope and a text option.*verified submission first.*Never repeat a verified submission or infer, submit or act on a draft.*Reconcile uncertain submissions read-only/);
  }
  for (const guidance of [client.getInstructions(), refresh.description]) {
    assert.match(guidance, /manual refresh of a verified terminal card without an active report notice may also recheck once in scope without the expired pair if there is no status or duration conflict.*Verify the original task binding when applicable.*This read grants no send permission/);
  }
  for (const guidance of [client.getInstructions(), call.description, receive.description, card.description, refresh.description]) {
    assert.match(guidance, /For a progress refresh, read only the original scope\. The bottom refresh message requests the original Turn’s verified state or wait in text or a table/);
    assert.match(guidance, /manual result button also sends refreshProgress.*original card, both blocks of the same message and its current scope.*standard localized visible request to distinguish progress from a result request.*require a verified native terminal Turn.*final result and command outcomes/);
    assert.match(guidance, /Do not call codex_progress_card, open another card, launch a Turn, or write anything for either request/);
    assert.match(guidance, /If a choice overlaps the notice, check the original conversation for an actual submission and keep any follow-up choice separate from the report/);
    assert.match(guidance, /A refresh does not authorize further work/);
  }
  assertProgressReportGuidance(client.getInstructions());
  assert.match(client.getInstructions(), /After browser close or upstream reconnect, use list_pages and fresh page\/element IDs/);
  assert.match(client.getInstructions(), /each encoded stdio message at 8 MiB/);
  assert.match(client.getInstructions(), /Only link to genuinely accessible files/);
  assert.match(card.description, /explicit historical viewing/);
  assert.match(card.description, /stage \(current native plan step or observed execution activity, including verified terminal command evidence when no usable plan is available\)/);
  assert.doesNotMatch(card.description, /immediately after.*acceptance/);
  assert.doesNotMatch(resource.contents[0].text, /\bfetch\s*\(|\b(?:WebSocket|XMLHttpRequest|innerHTML|localStorage|indexedDB|codex_approval_submit)\b/);
  const scope = { epoch: 'fixture', threadId: 'thread', turnId: 'turn' };
  for (const args of [{ epoch: scope.epoch, threadId: scope.threadId }, { ...scope, cursor: 'unexpected' },
    { ...scope, method: 'turn/start' }, { ...scope, components: [] }, { ...scope, components: ['plan', 'plan'] },
    { ...scope, components: Array(9).fill('status') }, { ...scope, components: ['<script>'] },
    { ...scope, components: [{ id: 'status', status: 'completed' }] }, { ...scope, components: ['https://fixture.invalid'] },
    { ...scope, components: ['verification'], action: 'accept' }, { ...scope, status: 'completed' }]) {
    assert.equal((await client.callTool({ name: card.name, arguments: args })).isError, true);
  }
  const opening = await client.callTool({ name: card.name, arguments: scope });
  const baseline = opening.structuredContent;
  assert.deepEqual(JSON.parse(opening.content[0].text), baseline);
  assert.deepEqual(baseline.plan, plan);
  assert.deepEqual(baseline.scope, scope);
  const textOnly = await client.callTool({ name: refresh.name,
    arguments: { ...scope, cursor: baseline.cursor, continuation: fixtureContinuation } });
  assert.deepEqual(textOnly.structuredContent, baseline);
  assert.deepEqual(JSON.parse(textOnly.content[0].text), baseline);
  assert.equal(baseline.status, 'inProgress');
  const host = await mountProgress(t, { content: textOnly.content });
  const check = host.sent[2].message;
  assert.equal(check.params.name, refresh.name);
  assert.equal(check.params.arguments.expectedDeviceId, progressBinding.deviceId);
  assert.equal(host.nodes.get('waitHint').hidden, true);
  host.receive({ id: check.id, result: await client.callTool(check.params) });
  await uiTick();
  assert.equal(host.nodes.get('status').textContent, '等待用户回答');
  assert.match(host.nodes.get('plan').textContent, /已省略技术内容/);
  assertNoMachineText(host);
  assert.equal(host.nodes.get('refreshLabel').textContent, '刷新进度');
  assert.equal(host.nodes.get('refresh').disabled, false);
  const reading = host.click('refresh');
  const message = host.sent.at(-1).message;
  host.receive({ id: message.id, result: await client.callTool(message.params) });
  await reading;
  assert.equal(host.nodes.get('status').textContent, '等待用户回答');
  assertNoMachineText(host);
  assert.equal(baseline.waiting, 'userInput');
  assert.deepEqual(baseline.verification, { exitCode: 0 });
  assert.equal(baseline.events, undefined);
  assert.doesNotMatch(JSON.stringify(textOnly), /internal-summary|fixture-log|fixture-command/);
  for (const components of progressIntentLayouts) {
    const call = await client.callTool({ name: card.name, arguments: { ...scope, components } });
    assert.deepEqual(call.structuredContent, { ...baseline, components });
  }
  for (const args of [{ ...scope, rpcId: 'unsolicited' }, { ...scope, continuation: 'x'.repeat(16385) },
    { ...scope, components: ['stage'] }]) {
    assert.equal((await client.callTool({ name: refresh.name, arguments: args })).isError, true);
  }
  const checkpoint = { ...scope, cursor: baseline.cursor, continuation: fixtureContinuation };
  const bound = { ...checkpoint, expectedAdmissionGeneration: progressBinding.admissionGeneration };
  assert.deepEqual(seen, [scope, checkpoint, bound, bound,
    ...progressIntentLayouts.map(() => scope)]);
  assert.equal(tools.some(t => t.name === 'codex_approval_card'), false);
});

test('English and Chinese setup guides distinguish discovery, dispatch and same-Turn verification', async () => {
  for (const file of ['README.md', 'README.zh-CN.md', 'docs/en/windows-workspace.md', 'docs/windows-workspace.md']) {
    const guide = await readFile(new URL('../' + file, import.meta.url), 'utf8');
    for (const key of ['npm ci', 'npm run start', 'npm run stop', 'npm run restart',
      'settings/organization/tunnels', 'settings/organization/api-keys', 'Tunnels Read + Use',
      'CODEX_BRIDGE_TOKEN', 'X-Codex-Bridge-Token', 'codex_query', 'bridge/status', 'ready: true']) {
      assert.ok(guide.includes(key), file + ' missing ' + key);
    }
    const check = guide.split('\n').find(line => line.includes('BRIDGE-HELLO'));
    assert.match(check, /codex_call.*Write-Output 'BRIDGE-HELLO'.*BRIDGE-HELLO.*(?:exit code|退出码) 0.*completed/, file);
    assert.match(guide, /60 (?:seconds|秒)/, file);
  }
});

test('English architecture preserves asynchronous dispatch and first-card eligibility after a blocker', async () => {
  const doc = await readFile(new URL('../docs/architecture.md', import.meta.url), 'utf8');
  assert.doesNotMatch(doc, /short sync work|five seconds is an initial suggestion|choose synchronous or asynchronous|synchronous results|, synchronous work\b/i);
  assert.match(doc, /Every verified successful `turn\/start` is asynchronous.*brief, read-only, single-step or untracked work.*Do not wait or poll for completion.*zero new automatic progress cards/);
  assert.match(doc, /^3\. Follow the \[progress contract\].*for every verified successful `turn\/start`.*Report a verified terminal result directly.*end the reply without waiting for completion/m);
  assert.match(doc, /blocking native interaction that prevented the first card has verifiably cleared for the same authorized Turn.*If a blocking request remains, use its native interaction flow.*If a card already covers the Turn, reuse it/);
});

test('Chinese architecture preserves asynchronous dispatch and first-card eligibility after a blocker', async () => {
  const doc = await readFile(new URL('../docs/architecture.zh-CN.md', import.meta.url), 'utf8');
  assert.doesNotMatch(doc, /同步耗时|5 秒是初始建议|选择同步或异步|同步任务|同步结果/);
  assert.match(doc, /每个已核实成功的 `turn\/start` 都按异步处理.*短任务、只读任务、单步和未绑定任务.*不等待或轮询至完成.*自动新开进度卡为零/);
  assert.match(doc, /^3\. 对每个已核实成功的 `turn\/start` 遵循\[进度展示契约\].*已核实终态直接报告.*结束本轮而不等待完成/m);
  assert.match(doc, /同一获授权 Turn 先前因原生交互阻塞而未开首卡，在核实该阻塞已解除后重新评估.*如仍有阻塞请求，使用其原生交互流程.*已有卡覆盖该 Turn 时复用/);
});

test('bilingual architecture preserves the closing checks, recorded steps and final visible report', async () => {
  const [en, zh] = await Promise.all(['architecture.md', 'architecture.zh-CN.md'].map(file =>
    readFile(new URL('../docs/' + file, import.meta.url), 'utf8')));
  assert.match(en, /reportPending: false.*2\.5-second intervals, up to three times per mount.*returns to its regular cadence.*existing claim path immediately/);
  assert.match(zh, /reportPending: false.*2\.5 秒间隔.*每次挂载最多三次.*恢复常规节奏.*立即走现有领取许可流程/);
  assert.match(en, /“Turn ended”.*“Completion not recorded”.*stale, partial or conflicting checklist provides no count/);
  assert.match(zh, /「本轮已结束」。.*「未记录完成」.*过期、不完整或冲突的清单不提供计数/);
  assert.match(en, /A present but invalid or unverified block cannot qualify as absent.*inaccessible or incomplete.*wholly absent and verified associated block cases.*no conflict or duplicate/);
  assert.match(zh, /禁止把无效或未核实的块按缺失处理.*不可访问或不完整.*专用块整体缺失或存在且已核实关联.*无冲突或重复/);
  assert.match(en, /self-contained report in the final visible reply.*deliverables.*verified stopping point and work left undone.*out of intermediate or collapsed content.*cannot substitute for the report.*later applicable user turn/);
  assert.match(zh, /最终可见答复中独立给出核实结果或产物.*核实的停止点及未做事项.*不能藏在中间过程、折叠内容或选择控件中.*不能用对先前选项的提示替代结果.*之后适用的用户发起轮次/);
});

test('package inventory and deployment fingerprint include the shared collaboration rules', async t => {
  const path = 'src/collaboration-rules.mjs';
  assert.ok(pkg.files.includes(path));
  assert.ok(packageFiles.includes(path));
  const dir = await mkdtemp(join(tmpdir(), 'codex-rules-deployment-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, path), 'first rules');
  const first = await readDeployment(dir);
  await writeFile(join(dir, path), 'changed rules');
  assert.notEqual((await readDeployment(dir)).build.sha256, first.build.sha256);
});

test('deployment fingerprint includes the progress resource and its runtime code', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-progress-deployment-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'src'));
  const resource = join(dir, 'src', 'progress.html'), runtime = join(dir, 'src', 'progress.mjs');
  await writeFile(resource, '<title>First snapshot</title>');
  await writeFile(runtime, 'export const fixture = 1;');
  const first = await readDeployment(dir);
  await writeFile(resource, '<title>Next snapshot</title>');
  const second = await readDeployment(dir);
  assert.notEqual(first.build.sha256, second.build.sha256);
  assert.equal(first.progressHtml, '<title>First snapshot</title>');
  assert.equal(second.progressHtml, '<title>Next snapshot</title>');
  await writeFile(runtime, 'export const fixture = 2;');
  assert.notEqual((await readDeployment(dir)).build.sha256, second.build.sha256);
});

async function approvalHost(t, origin, { language = 'zh-CN', resource = 'approval', rejectPost, v2 = false, resourceHtml } = {}) {
  const source = resourceHtml ?? await readFile(new URL('../src/' + resource + '.html', import.meta.url), 'utf8');
  const html = v2 ? source.replace('const reportVersion = 0;', 'const reportVersion = 1;') : source;
  const script = html.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/)[1];
  const sent = [];
  const outgoing = new EventEmitter();
  const parent = { postMessage(message, target) {
    if (rejectPost?.(message)) throw new Error('Fixture could not post message');
    sent.push({ message, target });
    outgoing.emit('message', sent.at(-1));
  } };
  const node = (tag, markup = '') => ({
    tag, children: [], attributes: new Map(), handlers: new Map(),
    hidden: markup.includes(' hidden'), disabled: markup.includes(' disabled'),
    dataset: { i18n: markup.match(/\bdata-i18n="([^"]+)"/)?.[1], i18nAria: markup.match(/\bdata-i18n-aria="([^"]+)"/)?.[1], oldest: markup.match(/\bdata-oldest="([^"]+)"/)?.[1] },
    get textContent() { return this.children.length ? this.children.map(child => child.textContent).join('') : this.text ?? ''; },
    set textContent(text) { this.text = text; this.children = []; },
    append(...children) {
      for (const entry of children) {
        const child = typeof entry === 'string' ? { textContent: entry } : entry;
        if (child.parentNode) child.parentNode.children = child.parentNode.children.filter(node => node !== child);
        this.children.push(child);
        child.parentNode = this;
      }
    },
    replaceChildren(...children) { this.text = ''; this.children = [...children]; },
    setAttribute(name, value) {
      this.attributes.set(name, value);
      if (name === 'data-tone' && this === nodes.get('status')) outgoing.emit('status');
    },
    getAttribute(name) { return this.attributes.get(name) ?? null; },
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === 'href' || tag === 'progress' && (name === 'value' || name === 'max')) delete this[name];
    },
    focus() { document.activeElement = this; },
    addEventListener(type, handler) { this.handlers.set(type, handler); }
  });
  const markupNodes = [...html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*>/g)].map(([markup, tag]) => [markup, node(tag, markup)]);
  const nodes = new Map(markupNodes.flatMap(([markup, item]) => {
    const id = markup.match(/\bid="([^"]+)"/)?.[1];
    return id ? [[id, item]] : [];
  }));
  const styleProperties = new Map();
  const document = { documentElement: node('html'), getElementById: id => nodes.get(id), createElement: tag => node(tag),
    createElementNS: (_, tag) => node(tag),
    querySelectorAll: selector => markupNodes.map(([, item]) => item).filter(item =>
      selector === '[data-i18n]' ? item.dataset.i18n : selector === '[data-oldest]' ? item.dataset.oldest : item.dataset.i18nAria) };
  document.documentElement.style = {
    setProperty: (key, value) => styleProperties.set(key, value),
    removeProperty: key => styleProperties.delete(key)
  };
  const listeners = new Map();
  const documentListeners = new Map();
  document.visibilityState = 'visible';
  document.addEventListener = (type, handler) => documentListeners.set(type, handler);
  document.removeEventListener = type => documentListeners.delete(type);
  let fixtureNow = Date.now();
  let monotonicNow = 0;
  class FixtureDate extends Date { static now() { return fixtureNow; } }
  const window = { parent, crypto: webcrypto, addEventListener(type, handler) {
    listeners.set(type, handler);
  }, removeEventListener(type, handler) {
    if (listeners.get(type) === handler) listeners.delete(type);
  } };
  const timers = new Map();
  const navigator = { language, onLine: true };
  t.after(() => { for (const timer of timers.keys()) clearTimeout(timer); });
  runInNewContext(script, {
    window, crypto: webcrypto, TextEncoder, URL, document, Date: FixtureDate, performance: { now: () => monotonicNow }, navigator,
    setTimeout(handler, ms) {
      const timer = setTimeout(() => { timers.delete(timer); handler(); }, ms);
      timers.set(timer, { handler, ms });
      return timer;
    },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); }
  });
  return {
    sent, nodes, document, html, styleProperties, next: async () => (await once(outgoing, 'message'))[0],
    nextStatus: async () => { await once(outgoing, 'status'); },
    get waiterCount() { return timers.size; },
    hide(persisted = false) { listeners.get('pagehide')?.({ persisted }); },
    restore() { listeners.get('pageshow')?.({ persisted: true }); },
    setVisibility(value) { document.visibilityState = value; documentListeners.get('visibilitychange')?.(); },
    setFocus(focused) {
      const type = focused ? 'focus' : 'blur';
      listeners.get(type)?.({ type });
    },
    setOnline(value, notify = true) {
      navigator.onLine = value;
      if (notify) listeners.get(value ? 'online' : 'offline')?.();
    },
    advanceTime(ms) { fixtureNow += ms; monotonicNow += ms; },
    now() { return fixtureNow; },
    adjustWallTime(ms) { fixtureNow += ms; },
    adjustMonotonicTime(ms) { monotonicNow += ms; },
    timerCount(ms) { return [...timers.values()].filter(pending => pending.ms === ms).length; },
    expireTimer(ms, count = 1) {
      const matching = [...timers].filter(([, pending]) => pending.ms === ms);
      assert.equal(matching.length, count, `expected ${count} timer(s) for ${ms} ms`);
      for (const [timer, { handler }] of matching) {
        clearTimeout(timer);
        timers.delete(timer);
        handler();
      }
    },
    receive(data, { source = parent, from = origin } = {}) {
      listeners.get('message')?.({ source, origin: from, data: { jsonrpc: '2.0', ...data } });
    },
    selectLanguage(locale) {
      const picker = nodes.get('language');
      picker.value = locale;
      picker.handlers.get('change')({ isTrusted: true });
    },
    click(id, isTrusted = true) {
      const element = nodes.get(id);
      return element.handlers.get('click')({ isTrusted, currentTarget: element, preventDefault() {} });
    }
  };
}

const uiScope = { epoch: 'fixture', threadId: 'thread', requestHandle: 'request' };
const uiInit = { protocolVersion: '2026-01-26', hostInfo: { name: 'fixture-host', version: '1' }, hostCapabilities: {}, hostContext: {} };
const uiSummary = { method: 'ui/notifications/tool-result', params: { structuredContent: { ...uiScope, state: 'ready' } } };
const uiTick = () => new Promise(resolve => setImmediate(resolve));
const hostContextChange = params => ({ method: 'ui/notifications/host-context-changed', params });

const progressScope = { epoch: 'fixture', threadId: 'thread', turnId: 'turn' };
const progressBinding = { deviceId: 'b'.repeat(64), admissionGeneration: 'fixture-generation' };
const boundProgressScope = { ...progressScope, expectedDeviceId: progressBinding.deviceId,
  expectedAdmissionGeneration: progressBinding.admissionGeneration };
const fixtureContinuation = 'fixture.' + 'x'.repeat(43);
// Bridge adds binding and active-Turn evidence after reading the native projection.
const boundProgressFacts = view => ({ ...progressBinding, ...progressFacts(view),
  ...(view.status === 'inProgress' && !view.nativeError && { activeTurnVerified: true }) });
const progressResult = (overrides = {}) => ({ structuredContent: { state: 'ready', scope: progressScope, status: 'inProgress',
  pendingApprovals: 1, cursor: 'first-cursor', continuation: fixtureContinuation, events: [], notices: [], ...progressBinding,
  ...(['completed', 'failed', 'interrupted'].includes(overrides.status) && { resultRequest: 'available' }),
  ...((overrides.status ?? 'inProgress') === 'inProgress' && !overrides.nativeError && { activeTurnVerified: true }), ...overrides } });
const progressNotification = result => ({ method: 'ui/notifications/tool-result', params: result });
const successfulTime = host => host.nodes.get('lastRead').textContent.split(' · ')[1];
const progressIntentLayouts = [
  ['status', 'stage', 'completed', 'next', 'updated'],
  ['waiting', 'status'],
  ['verification', 'updated'],
  ['next', 'verification', 'plan', 'stage']
];
const progressIntentPlan = [
  { step: 'Confirm supported data fields', status: 'completed' },
  { step: 'Reconcile inventory records', status: 'inProgress' },
  { step: 'Review reconciliation evidence', status: 'pending' }
];
function progressIntentFixture({ gap = false, plan = progressIntentPlan } = {}) {
  const completed = (type, extra, scope = progressScope) => ({ method: 'item/completed',
    params: { ...scope, item: { type, status: 'completed', ...extra } } });
  const messages = [
    { method: 'turn/plan/updated', params: { ...progressScope, plan } },
    completed('agentMessage', { phase: 'final_answer', text: 'internal-summary' }),
    completed('commandExecution', { exitCode: 0, aggregatedOutput: 'fixture-log', command: 'fixture-command' }),
    completed('commandExecution', { exitCode: 37, status: 'failed' }, { ...progressScope, turnId: 'other-turn' }),
    completed('commandExecution', { exitCode: '99' })
  ];
  return {
    receive: () => ({ gap, messages: messages.map((message, index) => ({ message, sequence: index + 1 })),
      nextCursor: 'first-cursor', pendingRequests: [] }),
    pending: () => [{ method: 'item/tool/requestUserInput', params: { ...progressScope, isBlocking: true } }],
    active: () => true,
    supports: () => false,
    query: () => assert.fail('verified current Turn does not need a history retry')
  };
}

async function mountProgress(t, initial, hostCapabilities = {}, hidden = false, origin = 'https://fixture.invalid', v2 = false, clockOffset = 0) {
  const host = await approvalHost(t, origin, { language: 'en', resource: 'progress', v2 });
  host.adjustWallTime(clockOffset);
  const init = host.sent[0].message;
  assert.equal(init.method, 'ui/initialize');
  host.receive(progressNotification(progressResult()));
  assert.equal(host.nodes.get('refresh').disabled, true);
  host.receive({ id: init.id, result: uiInit }, { source: {} });
  assert.equal(host.sent.length, 1);
  host.receive({ id: init.id, result: { ...uiInit, hostCapabilities, hostContext: { locale: 'zh-CN' } } });
  await uiTick();
  assert.equal(host.sent[1].message.method, 'ui/notifications/initialized');
  assert.equal(host.document.documentElement.lang, 'zh-CN');
  host.receive({ method: 'ui/notifications/tool-input', params: { arguments: progressScope } });
  host.receive(progressNotification(progressResult()), { from: 'https://other.invalid' });
  assert.equal(host.nodes.get('refresh').disabled, true);
  if (hidden) host.setVisibility('hidden');
  host.receive(progressNotification(initial));
  assert.equal(host.sent.length, hidden ? 2 : 3);
  assert.equal(host.nodes.get('lastRead').textContent, host.nodes.get('lastRead').hidden ? '' : '尚无已核实的查询结果。');
  return host;
}

const noticeRef = 'f34764cf-69c0-4c53-892a-19d7c1af7614';
const noticeLease = 'L'.repeat(43);
const noticeOffer = '1800000000000.' + 'O'.repeat(43);
const legacyMessageCapabilities = { message: { text: {} } };
const chatCapabilities = { ...legacyMessageCapabilities, experimental: { 'openai/message': {} } };
const noticeFacts = overrides => progressResult({ pendingApprovals: 0, ...overrides });
function noticeOpening() {
  const report = { version: 1, ref: noticeRef };
  return { ...noticeFacts({ report }), _meta: { 'codexBridge/reportOffer': { ...report, offer: noticeOffer } } };
}
const latestRequest = host => host.sent.at(-1).message;
const noticeCalls = host => host.sent.map(({ message }) => message).filter(m => m.params?.name === 'codex_progress_report' &&
  m.params.arguments.operation !== 'manual');
const manualCalls = host => host.sent.map(({ message }) => message).filter(m => m.params?.name === 'codex_progress_report' &&
  m.params.arguments.operation === 'manual');
const messagesSent = host => host.sent.filter(({ message }) => message.method === 'ui/message');
const noticeText = host => host.nodes.get('noticeStatus').textContent;

test('first visible progress read can arm an original offer after completion', async t => {
  const task = { projectId: 'fixture', taskKey: 'late', bindingRevision: 1 };
  const opening = noticeOpening();
  opening.structuredContent.task = task;
  const number = opening.structuredContent.reportTaskNumber = reportTaskNumber(noticeRef);
  const host = await mountProgress(t, opening, chatCapabilities, true, undefined, true);
  host.advanceTime(180_000);
  host.setVisibility('visible');
  await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'end' }));
  const arm = noticeCalls(host).at(-1)?.params.arguments;
  assert.equal(arm?.operation, 'arm');
  assert.equal(arm.cursor, 'end');
  assert.equal(host.nodes.get('viewResult').hidden, true);
  await host.click('refresh');
  await host.click('viewResult');
  const { version, ref, mountId } = arm;
  const armed = { version, ref, mountId, state: 'armed' };
  await respondToCard(host, controlReply(armed, { 'codexBridge/reportLease': { ...armed, lease: noticeLease } }));
  assert.equal(noticeCalls(host).length, 1);
  host.advanceTime(250);
  host.expireTimer(250);
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'fresh' }));
  const claim = noticeCalls(host).at(-1).params.arguments;
  assert.equal(claim.operation, 'claim');
  assert.equal(claim.cursor, 'fresh');
  assert.equal(claim.mountId, mountId);
  assert.equal(messagesSent(host).length, 0);
  await respondToCard(host, controlReply({ version, ref, mountId, attemptId: claim.attemptId, state: 'granted', terminal: 'completed' }));
  assertChatMessage(latestRequest(host), '请汇报这项任务的执行结果。 [' + number + ']',
    { version, action: 'reportCompletedTurn', ref, scope: boundProgressScope, task }, '任务关联');
  await respondToCard(host, {});
  await host.click('viewResult');
  assert.equal(messagesSent(host).length, 1);
  assert.equal(host.nodes.get('noticeStatus').textContent, '宿主已确认收到请求，请在原对话查看是否有答复。');
});

test('manual terminal refresh leaves the original offer for an independent automatic read', async t => {
  const host = await mountProgress(t, noticeOpening(), chatCapabilities, false, undefined, true);
  await respondToCard(host, noticeFacts({ state: 'unavailable' }));
  const manual = host.click('refresh');
  await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'manual' }));
  await manual;
  assert.equal(noticeCalls(host).length, 0);
  host.advanceTime(250);
  host.expireTimer(250);
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'automatic' }));
  assert.equal(noticeCalls(host).length, 1);
  assert.equal(noticeCalls(host)[0].params.arguments.cursor, 'automatic');
  assert.equal(messagesSent(host).length, 0);
});

test('progress keeps the original offer until an unread suffix drains across multiple reads', async t => {
  const host = await mountProgress(t, noticeOpening(), chatCapabilities, false, undefined, true);
  const unread = { state: 'unverified', status: 'unknown', notices: ['eventMore'] };
  await respondToCard(host, noticeFacts({ ...unread, cursor: 'partial-1' }));
  await noticeCycle(host, { ...unread, cursor: 'partial-2' }, 250, 250);
  assert.equal(host.timerCount(250), 0);
  const manual = host.click('refresh');
  assert.equal(latestRequest(host).params.arguments.cursor, 'partial-2');
  await respondToCard(host, noticeFacts({ ...progressFacts({ state: 'ready', status: 'completed', terminalUnconfirmed: true,
    notices: ['eventMore'] }), cursor: 'manual-partial' }));
  await manual;
  assert.equal(host.timerCount(60_000), 1);
  await noticeCycle(host, { ...unread, cursor: 'partial-3' });
  assert.deepEqual(JSON.parse(JSON.stringify(latestRequest(host).params.arguments)),
    { ...boundProgressScope, cursor: 'manual-partial', continuation: fixtureContinuation });
  assert.equal(host.timerCount(250), 0);
  assert.equal(noticeCalls(host).length, 0);
  assert.equal(messagesSent(host).length, 0);
  await noticeCycle(host, { status: 'completed', cursor: 'drained' });
  const { version, ref, mountId, operation, cursor } = noticeCalls(host).at(-1)?.params.arguments ?? {};
  assert.equal(operation, 'arm');
  assert.equal(cursor, 'drained');
  const armed = { version, ref, mountId, state: 'armed' };
  await respondToCard(host, controlReply(armed, { 'codexBridge/reportLease': { ...armed, lease: noticeLease } }));
  assert.equal(noticeCalls(host).length, 1);
  await noticeCycle(host, { status: 'completed', cursor: 'owner-terminal' }, 250, 250);
  const claim = noticeCalls(host).at(-1).params.arguments;
  assert.equal(claim.operation, 'claim');
  assert.equal(claim.cursor, 'owner-terminal');
  assert.equal(messagesSent(host).length, 0);
  await respondToCard(host, controlReply({ version, ref, mountId, attemptId: claim.attemptId, state: 'granted', terminal: 'completed' }));
  assertChatMessage(latestRequest(host), '请汇报这项任务的执行结果。',
    { version, action: 'reportCompletedTurn', scope: boundProgressScope, ref }, '任务关联');
  await respondToCard(host, {});
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'claim']);
  assert.equal(messagesSent(host).length, 1);
});

test('progress keeps the armed lease across unread pages and a reported remount stays read-only', async t => {
  const host = await registeredCard(t);
  const waitingView = await mountProgress(t, noticeOpening(), chatCapabilities, false, undefined, true);
  await respondToCard(waitingView, noticeFacts({ waiting: 'userInput' }));
  assert.equal(waitingView.nodes.get('viewResult').hidden, true);
  assert.deepEqual(noticeCalls(waitingView), []);
  waitingView.receive({ id: 'close', method: 'ui/resource-teardown' });
  await uiTick();
  const stillUnread = { ...progressFacts({ state: 'ready', status: 'completed', terminalUnconfirmed: true,
    notices: ['gap', 'eventTruncated', 'eventMore'] }), cursor: 'lease-partial' };
  assert.equal(stillUnread.status, 'unknown');
  assert.equal(stillUnread.provisionalTerminal, 'completed');
  await noticeCycle(host, stillUnread);
  assert.equal(host.timerCount(250), 0);
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm']);
  assert.equal(messagesSent(host).length, 0);
  await noticeCycle(host, { status: 'completed', cursor: 'lease-drained' });
  const { version, ref, mountId, attemptId, operation, cursor } = latestRequest(host).params.arguments;
  assert.equal(operation, 'claim');
  assert.equal(cursor, 'lease-drained');
  await respondToCard(host, controlReply({ version, ref, mountId, attemptId, state: 'granted', terminal: 'completed' }));
  assertChatMessage(latestRequest(host), '请汇报这项任务的执行结果。',
    { version, action: 'reportCompletedTurn', scope: boundProgressScope, ref }, '任务关联');
  await respondToCard(host, {});
  assert.equal(messagesSent(host).length, 1);

  const reopened = await mountProgress(t, noticeOpening(), chatCapabilities, false, undefined, true);
  await respondToCard(reopened, noticeFacts({ status: 'completed', reportClaimed: true }));
  await reopened.click('viewResult');
  assert.equal(noticeCalls(reopened).length, 0);
  assert.equal(messagesSent(reopened).length, 0);
});

test('progress unread pages honor paused transport, original scope and offer validity', async t => {
  const task = { projectId: 'fixture', taskKey: 'drain', bindingRevision: 1 };
  const unread = { state: 'unverified', status: 'unknown', notices: ['eventMore'], cursor: 'partial' };
  const blocked = {
    successor: { scope: { ...progressScope, turnId: 'successor' } },
    'changed binding': { task: { ...task, bindingRevision: 2 } },
    conflict: { notices: ['eventMore', 'conflictingStatus'] },
    'unverified gap': { notices: ['eventMore', 'gap', 'eventTruncated'] },
    'unsigned position': { cursor: undefined, continuation: undefined },
    'native input': { state: 'ready', status: 'inProgress', waiting: 'userInput' }
  };
  for (const mode of ['hidden', 'offline', 'timeout', 'expired', 'history', ...Object.keys(blocked)]) await t.test(mode, async t => {
    const opening = mode === 'history' ? noticeFacts({ task }) : noticeOpening();
    opening.structuredContent.task = task;
    if (mode === 'expired') opening._meta['codexBridge/reportOffer'].offer = String(Date.now() + 90_000) + '.' + 'O'.repeat(43);
    const host = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
    await respondToCard(host, noticeFacts(unread));
    const firstDelay = mode === 'history' ? 60_000 : 250;
    await noticeCycle(host, unread, firstDelay, firstDelay);
    if (mode === 'hidden' || mode === 'offline' || mode === 'timeout') {
      if (mode === 'hidden') host.setVisibility('hidden');
      if (mode === 'offline') host.setOnline(false);
      if (mode === 'timeout') {
        host.advanceTime(60_000);
        host.expireTimer(60_000);
        host.expireTimer(25_000);
        await uiTick();
      }
      const sent = host.sent.length;
      host.advanceTime(180_000);
      assert.equal(host.sent.length, sent);
      assert.equal(host.timerCount(60_000) + host.timerCount(250), 0);
    } else {
      host.advanceTime(60_000);
      host.expireTimer(60_000);
      const page = noticeFacts({ ...unread, ...blocked[mode] });
      await respondToCard(host, JSON.parse(JSON.stringify(page)));
      if (mode !== 'successor') await noticeCycle(host, { status: 'completed', cursor: 'drained' });
    }
    assert.equal(noticeCalls(host).length, 0);
    assert.equal(messagesSent(host).length, 0);
  });
});

test('progress retains a live original offer on first checkpoint expiry only without an unresolved prefix', async t => {
  for (const gap of [false, true]) {
    const opening = noticeOpening();
    if (gap) Object.assign(opening.structuredContent, { notices: ['gap'], reportPrefixVerified: true });
    const host = await mountProgress(t, opening, chatCapabilities, true, undefined, true);
    host.advanceTime(1_800_001);
    host.setVisibility('visible');
    assert.equal(latestRequest(host).params.arguments.continuation, fixtureContinuation);
    const expired = { ...controlReply({ state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' } }), isError: true };
    await respondToCard(host, expired);
    assert.deepEqual(JSON.parse(JSON.stringify(latestRequest(host).params.arguments)), boundProgressScope);
    await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'fresh' }));
    assert.equal(noticeCalls(host).length, Number(!gap));
    assert.equal(messagesSent(host).length, 0);
  }
});

test('mobile terminal progress exposes one manual result entry and retires it after receipt', async t => {
  const host = await openProgress(t, undefined, noticeFacts({ status: 'completed' }), chatCapabilities);
  const nodes = host.nodes;
  assert.equal(nodes.get('messageRefreshArea').hidden, true);
  assert.equal(nodes.get('viewResult').hidden, false);
  const sending = host.click('viewResult');
  assert.equal(nodes.get('viewResult').disabled, true);
  await confirmManualResultRead(host);
  assertChatMessage(latestRequest(host), '请汇报这项任务的结果。',
    { version: 1, action: 'refreshProgress', scope: boundProgressScope });
  assert.equal(nodes.get('viewResult').hidden, true);
  await respondToCard(host, {});
  await sending;
  await host.click('viewResult');
  await host.click('messageRefresh');
  assert.equal(messagesSent(host).length, 1);
  assert.equal(nodes.get('noticeStatus').textContent, '宿主已确认收到请求，请在原对话查看是否有答复。');
  assert.equal(nodes.get('refresh').disabled, false);
});

test('mobile terminal progress remount restores only a bound claim and keeps the card read-only', async t => {
  const result = noticeFacts({ status: 'completed', reportClaimed: true });
  const host = await openProgress(t, undefined, result, chatCapabilities);
  assert.equal(host.nodes.get('viewResult').hidden, true);
  assert.equal(host.nodes.get('messageRefreshArea').hidden, true);
  assert.equal(host.nodes.get('refresh').disabled, false);
  assert.equal(host.nodes.get('noticeStatus').textContent, '已领取发送许可，请在原对话核对结果。');
  await host.click('viewResult');
  assert.equal(messagesSent(host).length, 0);
});
function assertChatMessage(message, visible, intent, contextTitle) {
  assert.equal(message.method, 'ui/message');
  for (const block of message.params.content) assert.equal(TextContentSchema.safeParse(block).success, true);
  const params = JSON.parse(JSON.stringify(message.params));
  params.content[1].text = JSON.parse(params.content[1].text);
  if (['refreshProgress', 'inspect', 'inspectFailure', 'handlePending', 'interactionForwarded'].includes(intent.action)) {
    contextTitle = /\p{Script=Han}/u.test(visible) ? '任务关联' : 'Task context';
  }
  assert.deepEqual(params, { role: 'user', content: [
    { type: 'text', text: visible },
    { type: 'text', text: intent, annotations: { audience: ['assistant'] },
      ...(contextTitle && { _meta: { 'openai/title': contextTitle } }) }
  ] });
}
async function respondToCard(host, result) {
  host.receive({ id: latestRequest(host).id, result });
  await uiTick();
}
async function confirmManualResultRead(host, status = 'completed', fields = {}) {
  const read = latestRequest(host);
  assert.equal(read.params.name, 'codex_progress_read');
  await respondToCard(host, noticeFacts({ status, ...fields }));
  const next = latestRequest(host);
  if (next.id !== read.id) {
    assert.equal(next.params.name, 'codex_progress_report');
    assert.equal(next.params.arguments.operation, 'manual');
    assert.equal(next.params.arguments.terminal, status);
    await respondToCard(host, resultGrant(next.params.arguments));
  }
}
function controlReply(structuredContent, _meta) {
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent, _meta };
}
const resultRetryToken = 'R'.repeat(43);
function resultGrant({ ref, mountId, attemptId, terminal }) {
  return controlReply({ version: 1, mountId, attemptId, state: 'granted', terminal, ...(ref && { ref }) },
    { 'codexBridge/resultRetry': { version: 1, mountId, attemptId, token: resultRetryToken } });
}

test('one combined progress app independently reads, refreshes and reports two Turns through one host channel', async t => {
  const html = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
  const server = buildMcp({}, undefined, undefined, html);
  const client = new Client({ name: 'combined-progress-fixture', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); });
  const { tools } = await client.listTools();
  const uri = tools.find(tool => tool.name === 'codex_progress_card')._meta.ui.resourceUri;
  assert.equal(uri, 'ui://codex-bridge/progress-v16.html');
  const resourceHtml = (await client.readResource({ uri })).contents[0].text;
  const origin = 'https://fixture.invalid';
  const otherScope = { ...progressScope, threadId: 'second-thread', turnId: 'second-turn' };
  const otherGeneration = 'second-admission';
  const otherRef = 'a4361c93-fcec-4457-b11b-3cc7d257c2ac';
  const numbers = [noticeRef, otherRef].map(reportTaskNumber);
  const otherOffer = '1800000000000.' + 'P'.repeat(43);
  const otherLease = 'M'.repeat(43);
  const tasks = ['primary', 'secondary'].map(taskKey => ({ projectId: 'fixture', taskKey, bindingRevision: 1 }));
  const otherBoundScope = { ...otherScope, expectedDeviceId: progressBinding.deviceId, expectedAdmissionGeneration: otherGeneration };
  const scopes = [{ ...boundProgressScope, task: tasks[0] }, { ...otherBoundScope, task: tasks[1] }];
  const fresh = (index, status = 'inProgress', extra = {}) => noticeFacts({ status, task: tasks[index],
    ...(index && { scope: otherScope, admissionGeneration: otherGeneration, continuation: 'second.' + 'y'.repeat(43) }),
    cursor: `cursor-${index + 1}-${status}`, elapsedMsAtRead: (index + 1) * 1000, stepSequence: 1,
    plan: [{ step: index ? 'Verify secondary' : 'Inspect primary', status: status === 'completed' ? 'completed' : 'inProgress' }], ...extra });
  const initial = eligible => {
    const opening = noticeOpening();
    const secondReport = { version: 1, ref: otherRef };
    const first = fresh(0, 'inProgress', { report: opening.structuredContent.report, reportTaskNumber: numbers[0] }).structuredContent;
    const second = fresh(1, 'inProgress', eligible ? { report: secondReport, reportTaskNumber: numbers[1] }
      : { autoReportRequested: true }).structuredContent;
    return controlReply({ ...first, additionalTurns: [second] }, { ...opening._meta,
      ...(eligible && { 'codexBridge/additionalReportOffer': { ...secondReport, offer: otherOffer } }) });
  };
  const mount = async (t, result, options = {}) => {
    const host = await approvalHost(t, origin, { language: 'en', resourceHtml: options.html ?? resourceHtml });
    const init = latestRequest(host);
    host.receive({ id: init.id, result: { ...uiInit, hostCapabilities: options.capabilities ?? chatCapabilities } });
    await uiTick();
    host.receive({ method: 'ui/notifications/tool-input', params: { arguments: { ...scopes[0], autoReport: { version: 1 },
      additionalTurns: [{ ...scopes[1], ...(options.manualInput !== true && { autoReport: { version: 1 } }) }] } } });
    host.receive(progressNotification(result), { from: 'https://wrong.invalid' });
    assert.equal(host.sent.length, 2);
    host.receive(progressNotification(result));
    host.receive(progressNotification(result));
    assert.equal(host.sent.filter(({ message }) => message.method === 'ui/initialize').length, 1);
    return host;
  };
  const calls = (host, name) => host.sent.map(({ message }) => message).filter(message => message.params?.name === name);
  const reads = host => calls(host, 'codex_progress_read');
  const match = (requests, index) => requests.filter(query => query.params.arguments.threadId === scopes[index].threadId).at(-1);
  const answer = async (host, request, result) => { host.receive({ id: request.id, result }); await uiTick(); };
  const armReply = (query, lease) => {
    const { mountId, ref } = query.params.arguments;
    const owner = { version: 1, ref, mountId, state: 'armed' };
    return controlReply(owner, { 'codexBridge/reportLease': { ...owner, lease } });
  };
  const grantReply = query => {
    const { mountId, ref, attemptId } = query.params.arguments;
    return controlReply({ version: 1, ref, mountId, attemptId, state: 'granted', terminal: 'completed' });
  };
  const verifyDelivery = (host, index) => {
    const message = latestRequest(host);
    const { additionalTurns, ...first } = initial(true).structuredContent;
    const panels = [first, ...additionalTurns];
    const receipt = panels[index];
    const { task, ...expectedScope } = scopes[index];
    // A complete Web delivery must keep the original context. An Android-style
    // first-block projection must keep only enough to match the trusted panel.
    assertChatMessage(message, `Task ${index + 1} · Please report how this task ended. [${numbers[index]}]`,
      { version: 1, action: 'reportCompletedTurn', scope: expectedScope, task, ref: receipt.report.ref }, 'Task context');
    const android = message.params.content.slice(0, 1);
    const number = android[0].text.match(/\[(CB-[A-Za-z0-9_-]{16})\]$/)?.[1];
    assert.deepEqual(panels.filter(panel => panel.reportTaskNumber === number), [receipt]);
    assert.ok(!android[0].text.includes(receipt.report.ref));
  };

  for (const mode of ['both', 'manual secondary', 'wrong owner', 'closed secondary', 'without messaging']) {
    await t.test(mode, async t => {
      const host = await mount(t, initial(mode !== 'manual secondary'),
        mode === 'without messaging' ? { capabilities: legacyMessageCapabilities } : {});
      const secondCanArm = !['manual secondary', 'without messaging'].includes(mode);
      const n = key => host.nodes.get(key);
      assert.equal(n('second-progressPanel').hidden, false);
      assert.equal(n('title').textContent, 'Task 1');
      assert.equal(n('second-title').textContent, 'Task 2');
      const firstReads = reads(host);
      assert.equal(firstReads.length, 2);
      assert.notEqual(firstReads[0].id, firstReads[1].id);
      for (const index of [1, 0]) {
        const request = match(firstReads, index);
        assert.deepEqual(JSON.parse(JSON.stringify(request.params.arguments)), { ...scopes[index], verifyTaskBinding: true,
          cursor: `cursor-${index + 1}-inProgress`, continuation: fresh(index).structuredContent.continuation });
        await answer(host, request, fresh(index, 'inProgress', { ...(mode === 'closed secondary' && index === 1 && { waiting: 'approval', pendingApprovals: 1 }) }));
      }
      assert.match(n('plan').textContent, /Inspect primary/);
      assert.doesNotMatch(n('plan').textContent, /Verify secondary/);
      assert.match(n('second-plan').textContent, /Verify secondary/);
      assert.equal(n('elapsedRow').hidden, false);
      assert.equal(n('second-elapsedRow').hidden, false);
      assert.equal(n('supplement').hidden, true);
      assert.equal(n('second-interrupt').hidden, true);
      const arms = noticeCalls(host);
      const mainArm = match(arms, 0), secondArm = match(arms, 1);
      if (mode === 'without messaging') {
        assert.equal(arms.length, 0);
        assert.equal(n('messageRefresh').disabled, true);
        assert.match(n('second-messageRefreshStatus').textContent, /ask in this chat about the original task/);
        assert.equal(messagesSent(host).length, 0);
        return;
      }
      assert.equal(arms.length, secondCanArm && mode !== 'closed secondary' ? 2 : 1);
      if (secondArm) await answer(host, secondArm, armReply(secondArm, otherLease));
      await answer(host, mainArm, armReply(mainArm, noticeLease));
      if (mode === 'closed secondary') {
        assert.match(n('second-status').textContent, /Waiting for approval/);
        await host.click('second-closePanel');
        assert.equal(n('second-progressPanel').hidden, true);
        assert.equal(n('progressPanel').hidden, false);
      }

      host.advanceTime(60_000);
      host.expireTimer(60_000, mode === 'closed secondary' ? 1 : 2);
      const current = reads(host).slice(2);
      const firstRead = match(current, 0), secondRead = match(current, 1);
      if (secondRead) {
        await answer(host, secondRead, fresh(1, 'completed', { stepSequence: 2 }));
        assert.equal(n('second-status').textContent, 'Completed');
        assert.notEqual(n('status').textContent, 'Completed');
        assert.equal(messagesSent(host).length, 0);
        const claim = match(noticeCalls(host), 1);
        if (secondCanArm) {
          assert.equal(claim.params.arguments.operation, 'claim');
          assert.equal(claim.params.arguments.lease, otherLease);
          assert.equal(claim.params.arguments.cursor, 'cursor-2-completed');
          const grant = grantReply(claim);
          if (mode === 'wrong owner') {
            const wrong = { ...grant.structuredContent, mountId: mainArm.params.arguments.mountId, ref: noticeRef };
            await answer(host, claim, controlReply(wrong));
            await answer(host, claim, grant);
            assert.equal(messagesSent(host).length, 0);
          } else {
            await answer(host, claim, grant);
            verifyDelivery(host, 1);
            await respondToCard(host, {});
            await answer(host, claim, grant);
            assert.equal(messagesSent(host).length, 1);
          }
        } else {
          assert.equal(claim, undefined);
          assert.equal(n('second-viewResult').hidden, false);
          const checking = host.click('second-viewResult');
          assert.equal(latestRequest(host).params.arguments.threadId, scopes[1].threadId);
          assert.equal(latestRequest(host).params.arguments.verifyTaskBinding, true);
          await confirmManualResultRead(host, 'completed', fresh(1, 'completed', { reportClaimed: true }).structuredContent);
          await checking;
          assert.equal(n('second-viewResult').hidden, true);
          assert.equal(messagesSent(host).length, 0);
        }
      }
      // A top refresh on the first panel only reads its original scope.
      await answer(host, firstRead, fresh(0));
      void host.click('refresh');
      const manual = latestRequest(host);
      assert.equal(manual.params.arguments.threadId, scopes[0].threadId);
      await answer(host, manual, fresh(0));
      host.advanceTime(60_000);
      host.expireTimer(60_000);
      await respondToCard(host, fresh(0, 'completed', { stepSequence: 2 }));
      const claim = match(noticeCalls(host), 0);
      assert.equal(claim.params.arguments.lease, noticeLease);
      await answer(host, claim, grantReply(claim));
      verifyDelivery(host, 0);
      await respondToCard(host, {});
      await answer(host, claim, grantReply(claim));
      assert.equal(messagesSent(host).length, mode === 'both' ? 2 : 1);
      host.receive(progressNotification(initial(true)));
      assert.equal(messagesSent(host).length, mode === 'both' ? 2 : 1);
      host.receive({ id: 'fixture-close', method: 'ui/resource-teardown' });
      assert.equal(Object.keys(latestRequest(host).result).length, 0);
      assert.equal(host.waiterCount, 0);
    });
  }
  await t.test('short read belongs only to the panel with finished steps', async t => {
    const host = await mount(t, initial(true));
    await answer(host, match(reads(host), 0), fresh(0, 'inProgress', { reportPending: false,
      plan: [{ step: 'Inspect primary', status: 'completed' }] }));
    await answer(host, match(reads(host), 1), fresh(1, 'inProgress', { reportPending: false }));
    const arms = noticeCalls(host);
    await answer(host, match(arms, 0), armReply(match(arms, 0), noticeLease));
    await answer(host, match(arms, 1), armReply(match(arms, 1), otherLease));
    assert.equal(host.timerCount(2_500), 1);
    assert.equal(host.timerCount(60_000), 1);
    host.advanceTime(2_500);
    host.expireTimer(2_500);
    assert.equal(reads(host).length, 3);
    const shortRead = latestRequest(host);
    assert.equal(shortRead.params.arguments.threadId, progressScope.threadId);
    await answer(host, shortRead, fresh(0, 'completed', { stepSequence: 2,
      plan: [{ step: 'Inspect primary', status: 'completed' }, { step: 'Next check', status: 'pending' }] }));
    const claim = latestRequest(host);
    assert.equal(claim.params.arguments.lease, noticeLease);
    assert.equal(claim.params.arguments.threadId, progressScope.threadId);
    await answer(host, claim, grantReply(claim));
    verifyDelivery(host, 0);
    await respondToCard(host, {});
    assert.equal(messagesSent(host).length, 1);
    assert.equal(host.nodes.get('status').textContent, 'Turn ended · Recorded steps 1/2');
    assert.equal(host.nodes.get('second-status').textContent, 'In progress');
    assert.equal(host.timerCount(60_000), 1);
  });
  await t.test('R5-03A a takeover read leaves the other panel on its regular interval', async t => {
    const opening = initial(true);
    opening._meta['codexBridge/reportRecovery'] = true;
    const host = await mount(t, opening);
    await answer(host, match(reads(host), 0), fresh(0, 'completed', { resultRequest: 'available' }));
    await answer(host, match(reads(host), 1), fresh(1));
    const firstArm = match(noticeCalls(host), 0), otherArm = match(noticeCalls(host), 1);
    const otherReady = armReply(otherArm, otherLease);
    otherReady._meta['codexBridge/reportLease'].holdUntil = host.now() + 150_000;
    await answer(host, otherArm, otherReady);
    await answer(host, firstArm, controlReply({ version: 1, state: 'suppressed', reason: 'ownerBusy' },
      { 'codexBridge/reportRetryAfterMs': 10_000 }));
    assert.equal(host.timerCount(11_000), 1);
    assert.equal(host.timerCount(60_000), 1);
    host.advanceTime(11_000);
    host.expireTimer(11_000);
    assert.equal(reads(host).length, 3);
    assert.deepEqual(JSON.parse(JSON.stringify(latestRequest(host).params.arguments)), { ...scopes[0], verifyTaskBinding: true,
      cursor: 'cursor-1-completed', continuation: fresh(0).structuredContent.continuation });
    await respondToCard(host, fresh(0, 'completed', { resultRequest: 'occupied' }));
    assert.equal(noticeCalls(host).length, 2);
    host.advanceTime(49_000);
    host.expireTimer(60_000);
    assert.equal(reads(host).length, 4);
    assert.equal(latestRequest(host).params.arguments.threadId, scopes[1].threadId);
    assert.equal(messagesSent(host).length, 0);
  });
  for (const mode of ['wrong task', 'old resource', 'missing member', 'repeated number']) {
    const opening = initial(true);
    if (mode === 'wrong task') opening.structuredContent.additionalTurns[0].task = tasks[0];
    if (mode === 'missing member') opening.structuredContent.additionalTurns = [];
    if (mode === 'repeated number') opening.structuredContent.additionalTurns[0].reportTaskNumber = numbers[0];
    opening.content[0].text = JSON.stringify(opening.structuredContent);
    const host = await mount(t, opening, mode === 'old resource' ? { html: html.replace('const reportVersion = 0;', 'const reportVersion = 1;') } : {});
    assert.equal(reads(host).length, 0, mode);
    assert.equal(messagesSent(host).length, 0, mode);
    assert.equal(host.nodes.get('status').attributes.get('data-mount-stage'), 'invalid-result', mode);
  }
  const unauthorizedOffer = await mount(t, initial(true), { manualInput: true });
  assert.equal(reads(unauthorizedOffer).length, 0);
  assert.equal(messagesSent(unauthorizedOffer).length, 0);
  const remounted = await mount(t, initial(true));
  const remountReads = reads(remounted);
  await answer(remounted, match(remountReads, 1), fresh(1, 'completed', { reportClaimed: true }));
  await answer(remounted, match(remountReads, 0), fresh(0, 'completed', { reportClaimed: true }));
  assert.equal(remounted.nodes.get('status').textContent, 'Completed');
  assert.equal(remounted.nodes.get('second-status').textContent, 'Completed');
  assert.equal(remounted.nodes.get('viewResult').hidden, true);
  assert.equal(remounted.nodes.get('second-viewResult').hidden, true);
  assert.deepEqual(noticeCalls(remounted), []);
  assert.deepEqual(messagesSent(remounted), []);

  await t.test('R3 one failed first read leaves the other panel independent', async t => {
    const host = await mount(t, controlReply({ ...fresh(0).structuredContent, additionalTurns: [fresh(1).structuredContent] }));
    const first = reads(host);
    await answer(host, match(first, 1), fresh(1));
    host.expireTimer(25_000);
    await uiTick();
    assert.equal(host.nodes.get('status').textContent, 'Refresh timed out. Progress unverified.');
    assert.equal(host.nodes.get('second-status').textContent, 'In progress');
    assert.equal(host.nodes.get('messageRefresh').disabled, false);
    assert.equal(host.nodes.get('second-messageRefresh').disabled, false);
    const primary = host.click('messageRefresh');
    const note = latestRequest(host);
    const secondary = host.click('second-messageRefresh');
    assertChatMessage(note, 'Task 1 · Please check this task’s history.',
      { version: 1, action: 'inspect', scope: boundProgressScope, task: tasks[0] });
    assertChatMessage(latestRequest(host), 'Task 2 · Please report progress on this task.',
      { version: 1, action: 'refreshProgress', scope: otherBoundScope, task: tasks[1] });
    await answer(host, latestRequest(host), {});
    await answer(host, note, {});
    await Promise.all([primary, secondary]);
    assert.equal(host.nodes.get('messageRefresh').disabled, true);
    assert.equal(reads(host).length, 2);
    assert.deepEqual(noticeCalls(host), []);
    assert.deepEqual(manualCalls(host), []);
  });

  await t.test('R4-02 last executor report remains local to its bound panel', async t => {
    const opening = initial(false).structuredContent;
    delete opening.report;
    delete opening.reportTaskNumber;
    delete opening.plan;
    const host = await mount(t, controlReply(opening));
    const requests = reads(host);
    const lastExecutorReport = [{ step: 'Primary executor report', status: 'completed' }];
    const primary = fresh(0, 'completed', { plan: undefined, planStale: true, notices: ['gap'],
      lastExecutorReport, resultRequest: 'unavailable' });
    await answer(host, match(requests, 1), fresh(1, 'completed', { lastExecutorReport, reportClaimed: true }));
    await answer(host, match(requests, 0), JSON.parse(JSON.stringify(primary)));
    assert.equal(host.nodes.get('planLabel').textContent, 'Last executor report (history)');
    assert.equal(host.nodes.get('planCount').textContent, '1 / 1');
    assert.equal(host.nodes.get('status').textContent, 'Turn ended');
    assert.match(host.nodes.get('second-plan').textContent, /Verify secondary/);
    assert.doesNotMatch(host.nodes.get('second-plan').textContent, /Primary executor report/);
    assert.equal(host.nodes.get('second-status').textContent, 'Completed');
    assert.deepEqual(noticeCalls(host), []);
    assert.deepEqual(messagesSent(host), []);
  });

  const blockerOpening = initial(true);
  delete blockerOpening.structuredContent.plan;
  blockerOpening.content[0].text = JSON.stringify(blockerOpening.structuredContent);
  const blockerPair = await mount(t, blockerOpening);
  const blockerReads = reads(blockerPair);
  const { plan: ignoredPlan, ...blockedPanel } = fresh(0, 'completed', { reportClaimed: true,
    reportedSteps: [{ step: 'Verify primary', status: 'inProgress', blocked: true, blockerReason: 'Local check pending' }] }).structuredContent;
  await answer(blockerPair, match(blockerReads, 0), controlReply(blockedPanel));
  await answer(blockerPair, match(blockerReads, 1), fresh(1, 'completed', { reportClaimed: true }));
  assert.equal(blockerPair.nodes.get('status').textContent, 'Turn ended · Blocked (executor report) · Recorded steps 0/1');
  assert.match(blockerPair.nodes.get('plan').textContent, /Local check pending/);
  assert.equal(blockerPair.nodes.get('second-status').textContent, 'Completed');
  assert.doesNotMatch(blockerPair.nodes.get('second-plan').textContent, /Blocked|Local check pending/);
  assert.deepEqual(messagesSent(blockerPair), []);

  await t.test('R3 concurrent recovery keeps each panel bound through failure and close', async t => {
    const opening = initial(false).structuredContent;
    delete opening.report;
    delete opening.reportTaskNumber;
    const host = await mount(t, controlReply(opening));
    const first = reads(host);
    await answer(host, match(first, 0), fresh(0));
    host.setOnline(false);
    await answer(host, match(first, 1), fresh(1));
    assert.match(host.nodes.get('second-lastRead').textContent, /No verified check/);
    host.setVisibility('hidden');
    host.hide(true);
    host.setFocus(true);
    assert.equal(reads(host).length, 2);
    host.restore();
    host.setVisibility('visible');
    host.setFocus(true);
    const resumed = reads(host).slice(2);
    assert.equal(resumed.length, 2);
    for (const index of [0, 1]) {
      const { cursor, continuation, ...args } = JSON.parse(JSON.stringify(match(resumed, index).params.arguments));
      assert.deepEqual(args, { ...scopes[index], verifyTaskBinding: true });
      assert.equal(cursor, index ? opening.additionalTurns[0].cursor : opening.cursor);
      assert.equal(continuation, index ? opening.additionalTurns[0].continuation : opening.continuation);
    }
    await answer(host, match(resumed, 0), fresh(0));
    host.expireTimer(25_000);
    await uiTick();
    assert.equal(host.timerCount(60_000), 1);
    assert.equal(host.nodes.get('status').textContent, 'In progress');
    assert.equal(host.nodes.get('second-refresh').disabled, false);
    host.setFocus(false);
    host.setFocus(true);
    assert.equal(reads(host).length, 4);
    const retry = host.click('second-refresh');
    const pending = match(reads(host), 1);
    await host.click('second-closePanel');
    await retry;
    await answer(host, pending, fresh(1, 'completed'));
    assert.equal(host.nodes.get('second-progressPanel').hidden, true);
    host.advanceTime(60_000);
    host.expireTimer(60_000);
    assert.equal(reads(host).length, 6);
    assert.equal(reads(host).at(-1).params.arguments.threadId, progressScope.threadId);
    await answer(host, reads(host).at(-1), fresh(0, 'completed'));
    assert.equal(host.timerCount(60_000), 0);
    assert.deepEqual(noticeCalls(host), []);
    assert.deepEqual(messagesSent(host), []);
  });

  const closing = await mount(t, initial(true));
  const pendingReads = reads(closing);
  await closing.click('second-closePanel');
  await answer(closing, match(pendingReads, 1), fresh(1));
  await answer(closing, match(pendingReads, 0), fresh(0));
  assert.deepEqual(noticeCalls(closing).map(request => request.params.arguments.threadId), [progressScope.threadId]);
  assert.equal(closing.nodes.get('second-progressPanel').hidden, true);
  assert.equal(messagesSent(closing).length, 0);

  const recovery = initial(true);
  recovery._meta['codexBridge/reportRecovery'] = true;
  const returning = await mount(t, recovery);
  const recoveringReads = reads(returning);
  await answer(returning, match(recoveringReads, 0), fresh(0, 'completed', { reportClaimed: true }));
  await answer(returning, match(recoveringReads, 1), fresh(1, 'completed'));
  const extraArm = latestRequest(returning);
  assert.equal(extraArm.params.arguments.ref, otherRef);
  assert.equal(extraArm.params.arguments.offer, otherOffer);
  assert.equal(extraArm.params.arguments.recover, true);
  const armed = armReply(extraArm, otherLease);
  armed._meta['codexBridge/reportLease'].holdUntil = returning.now() + 150_000;
  await answer(returning, extraArm, armed);
  returning.advanceTime(250);
  returning.expireTimer(250);
  assert.equal(latestRequest(returning).params.arguments.threadId, otherScope.threadId);
  await respondToCard(returning, fresh(1, 'completed'));
  const extraClaim = latestRequest(returning);
  assert.equal(extraClaim.params.arguments.lease, otherLease);
  await answer(returning, extraClaim, grantReply(extraClaim));
  verifyDelivery(returning, 1);
  await respondToCard(returning, {});
  assert.equal(messagesSent(returning).length, 1);
});

async function registeredCard(t, { task } = {}) {
  const initial = noticeOpening();
  const taskFields = task ? { task } : {};
  Object.assign(initial.structuredContent, taskFields);
  const host = await mountProgress(t, initial, chatCapabilities, false, undefined, true);
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  assert.equal(noticeCalls(host).length, 0);
  await respondToCard(host, noticeFacts(taskFields));
  const arm = latestRequest(host).params;
  assert.equal(noticeText(host), '正在准备汇报请求…');
  assert.equal(arm.name, 'codex_progress_report');
  const owner = { version: 1, ref: noticeRef, mountId: arm.arguments.mountId };
  assert.deepEqual(JSON.parse(JSON.stringify(arm.arguments)), { ...boundProgressScope, ...taskFields, ...owner,
    operation: 'arm', offer: noticeOffer, cursor: 'first-cursor', continuation: fixtureContinuation });
  const armed = { ...owner, state: 'armed' };
  await respondToCard(host, controlReply(armed, { 'codexBridge/reportLease': { ...armed, lease: noticeLease } }));
  assert.equal(noticeText(host), '自动结果请求等待本轮结束。');
  return host;
}
async function noticeCycle(host, overrides, elapsed = 60_000, due = 60_000) {
  host.advanceTime(elapsed);
  host.expireTimer(due);
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  await respondToCard(host, noticeFacts(overrides));
}
async function requestGrant(t, options) {
  const host = await registeredCard(t, options);
  const taskFields = options?.task ? { task: options.task } : {};
  await noticeCycle(host, { status: 'completed', cursor: 'end', verification: { exitCode: 1 }, ...taskFields });
  const { id, params } = latestRequest(host);
  assert.equal(params.name, 'codex_progress_report');
  assert.equal(host.nodes.get('noticeStatus').textContent, '正在准备汇报请求…');
  const { attemptId, mountId } = params.arguments;
  assert.notEqual(attemptId, mountId);
  assert.equal(mountId, noticeCalls(host)[0].params.arguments.mountId);
  const owner = { version: 1, ref: noticeRef, mountId, attemptId };
  assert.deepEqual(JSON.parse(JSON.stringify(params.arguments)), { ...boundProgressScope, ...taskFields, ...owner, operation: 'claim',
    lease: noticeLease, cursor: 'end', continuation: fixtureContinuation });
  return { host, id, grant: resultGrant({ ...owner, terminal: 'completed' }) };
}

function recoveryOpening() {
  const opening = noticeOpening();
  opening._meta['codexBridge/reportRecovery'] = true;
  return opening;
}
function recoveryArmed(host, request = latestRequest(host)) {
  const { version, ref, mountId, operation, recover } = request.params.arguments;
  assert.equal(operation, 'arm');
  assert.equal(recover, true);
  const armed = { version, ref, mountId, state: 'armed' };
  return controlReply(armed, { 'codexBridge/reportLease': { ...armed, lease: noticeLease, holdUntil: host.now() + 150_000 } });
}

const completedSteps = { reportedSteps: [
  { step: 'Implement', status: 'completed' }, { step: 'Verify', status: 'completed' }
], stepSequence: 3, reportPending: false };

async function finishingCard(t, snapshot = completedSteps, opening = recoveryOpening()) {
  const host = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
  await respondToCard(host, noticeFacts(snapshot));
  if (latestRequest(host).params.name === 'codex_progress_report') await respondToCard(host, recoveryArmed(host));
  return host;
}

test('an armed progress panel checks final steps promptly and reports the verified terminal result once', async t => {
  const host = await finishingCard(t);
  const node = name => host.nodes.get(name);
  assert.equal(node('reportStage').hidden, false);
  assert.equal(node('reportStageLabel').textContent, '对话汇报');
  assert.equal(noticeText(host), '正在核对本轮是否结束…');
  assert.equal(node('planCount').textContent, '已完成 2 / 2');
  assert.equal(node('plan').children.length, 2);
  assert.equal(host.timerCount(2_500), 1);
  assert.equal(host.timerCount(60_000), 0);
  await noticeCycle(host, { status: 'completed', cursor: 'terminal', stepSequence: 4,
    reportedSteps: [completedSteps.reportedSteps[0], { step: 'Verify', status: 'pending' }] }, 2_500, 2_500);
  assert.equal(node('status').textContent, '本轮已结束 · 步骤记录 1/2');
  const { operation, ...claim } = latestRequest(host).params.arguments;
  assert.equal(operation, 'claim');
  assert.equal(claim.cursor, 'terminal');
  assert.equal(claim.mountId, noticeCalls(host)[0].params.arguments.mountId);
  assert.equal(messagesSent(host).length, 0);
  assert.equal(noticeText(host), '正在准备汇报请求…');
  await respondToCard(host, resultGrant({ ...claim, terminal: 'completed' }));
  assertChatMessage(latestRequest(host), '请汇报这项任务的执行结果。',
    { version: 1, action: 'reportCompletedTurn', ref: noticeRef, scope: boundProgressScope }, '任务关联');
  assert.equal(noticeText(host), '正在请求汇报…');
  await respondToCard(host, {});
  assert.match(noticeText(host), /^宿主已确认收到请求.*是否有答复/);
  assert.doesNotMatch(noticeText(host), /已汇报|已生成答复/);
  assert.equal(node('viewResult').hidden, true);
  await refreshProgressCard(host, { status: 'completed', reportClaimed: true, resultRequest: 'occupied' });
  assert.equal(messagesSent(host).length, 1);
  assert.equal(host.timerCount(2_500), 0);
  assert.equal(host.timerCount(60_000), 0);
});

test('short completion checks have one three-read budget even across newer steps and a regular read', async t => {
  const host = await finishingCard(t);
  for (let index = 0; index < 3; index++) {
    assert.equal(host.timerCount(2_500), 1);
    await noticeCycle(host, { ...completedSteps, stepSequence: 4 + index }, 2_500, 2_500);
  }
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm']);
  assert.equal(messagesSent(host).length, 0);
  assert.equal(host.timerCount(2_500), 0);
  assert.equal(host.timerCount(60_000), 1);
  await noticeCycle(host, { ...completedSteps, stepSequence: 7 });
  await respondToCard(host, recoveryArmed(host));
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'arm']);
  assert.equal(host.timerCount(2_500), 0);
  assert.equal(host.timerCount(60_000), 1);
});

test('completion checks require a visible armed panel and fresh complete steps without pending requests', async t => {
  for (const [reason, fields, opening] of [
    ['manual', {}, noticeFacts()],
    ['historical', { status: 'completed', activeTurnVerified: false }, noticeFacts()],
    ['no pending proof', { reportPending: undefined }],
    ['unprojected pending request', { reportPending: true }],
    ['responding', { waiting: 'form', waitingResponding: true, pendingApprovals: 1 }],
    ['approval', { waiting: 'approval', pendingApprovals: 1 }],
    ['missing steps', { reportedSteps: undefined }],
    ['incomplete', { plan: [{ step: 'Verify', status: 'inProgress' }] }],
    ['stale', { planStale: true }],
    ['partial', { planPartial: true }],
    ['unknown', { status: 'unknown', terminalUnconfirmed: true }],
    ['wrong scope', { admissionGeneration: 'other-admission' }],
    ['native error', { nativeError: true }]
  ]) {
    const host = await finishingCard(t, { ...completedSteps, ...fields }, opening);
    assert.equal(host.timerCount(2_500), 0, reason);
    assert.equal(messagesSent(host).length, 0, reason);
  }
  for (const reason of ['hidden', 'blurred', 'offline', 'teardown']) {
    const host = await finishingCard(t);
    assert.equal(host.timerCount(2_500), 1);
    if (reason === 'hidden') host.setVisibility('hidden');
    if (reason === 'blurred') host.setFocus(false);
    if (reason === 'offline') host.setOnline(false);
    if (reason === 'teardown') host.receive({ method: 'ui/resource-teardown', id: 'closing' });
    const count = host.sent.length;
    host.advanceTime(2_500);
    assert.equal(host.timerCount(2_500), 0, reason);
    assert.equal(host.sent.length, count, reason);
  }
});

test('a short completion read interrupted by focus loss cannot claim or send', async t => {
  const host = await finishingCard(t);
  host.advanceTime(2_500);
  host.expireTimer(2_500);
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  host.setFocus(false);
  host.setFocus(true);
  await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'terminal' }));
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm']);
  assert.equal(messagesSent(host).length, 0);
  assert.equal(host.timerCount(2_500), 0);
});

test('an interrupted short-check grant waits for focus and revalidates only its first send', async t => {
  const host = await finishingCard(t);
  await noticeCycle(host, { status: 'completed' }, 2_500, 2_500);
  const claim = latestRequest(host).params.arguments;
  assert.equal(claim.operation, 'claim');
  host.setFocus(false);
  const grant = resultGrant({ ...claim, terminal: 'completed' });
  await respondToCard(host, grant);
  assert.equal(messagesSent(host).length, 0);
  assert.equal(host.timerCount(250), 0);
  host.advanceTime(1_000);
  host.setFocus(true);
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  assert.deepEqual(JSON.parse(JSON.stringify(latestRequest(host).params.arguments.reportCheck)), { version: 1, ref: noticeRef });
  await respondToCard(host, noticeFacts({ status: 'completed', resultRequest: 'occupied' }));
  const verify = latestRequest(host).params.arguments;
  assert.equal(verify.operation, 'verifyGrant');
  assert.equal(verify.attemptId, claim.attemptId);
  await respondToCard(host, controlReply({ ...grant.structuredContent, state: 'verified' }));
  assert.equal(messagesSent(host).length, 1);
  await respondToCard(host, {});
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'claim', 'verifyGrant']);
});

test('AR01-R4 automatic report uses relative hold timing across clock skew, renewal and delayed responses', async t => {
  for (const [mode, skew] of [['ahead', 240_000], ['behind', -240_000], ['aligned', 0], ['delayed', 0],
    ['near expiry', 240_000], ['expired', -240_000]]) await t.test(mode, async t => {
    const opening = recoveryOpening();
    const serverStart = Date.now();
    const offerMs = mode === 'near expiry' || mode === 'expired' ? 5_000 : 86_400_000;
    const deadline = serverStart + offerMs;
    const offer = opening._meta['codexBridge/reportOffer'];
    offer.offer = String(deadline) + '.' + 'O'.repeat(43);
    opening._meta['codexBridge/reportRelativeHold'] = true;
    const host = await mountProgress(t, opening, chatCapabilities, true, undefined, true, skew);
    const armReply = (elapsed = 0) => {
      const reply = recoveryArmed(host);
      const remaining = offerMs - elapsed;
      reply._meta['codexBridge/reportLease'].holdUntil = serverStart + elapsed + Math.min(remaining, 150_000);
      reply._meta['codexBridge/reportTiming'] = { holdMs: Math.min(remaining, 150_000), offerMs: remaining };
      return reply;
    };
    if (mode === 'expired') host.advanceTime(5_001);
    host.setVisibility('visible');
    const terminalAtRegistration = ['near expiry', 'expired'].includes(mode);
    await respondToCard(host, noticeFacts(terminalAtRegistration ? { status: 'completed' } : {}));
    assert.equal(latestRequest(host).params.arguments.operation, 'arm');
    if (mode === 'expired') {
      await respondToCard(host, controlReply({ version: 1, state: 'suppressed', reason: 'expired' }));
      assert.equal(noticeCalls(host).length, 1);
      assert.equal(host.timerCount(250), 0);
      assert.equal(messagesSent(host).length, 0);
      return;
    }
    const transport = mode === 'delayed' ? 20_000 : 0;
    host.advanceTime(transport);
    await respondToCard(host, armReply(transport));
    if (mode === 'near expiry') {
      await noticeCycle(host, { status: 'completed' }, 250, 250);
    } else if (mode === 'aligned' || mode === 'ahead') {
      await noticeCycle(host, {});
      const firstRenewal = latestRequest(host).params.arguments;
      assert.equal(firstRenewal.operation, 'arm');
      assert.equal(firstRenewal.lease, noticeLease);
      await respondToCard(host, armReply(60_000));
      await noticeCycle(host, { status: 'completed' });
    } else {
      await noticeCycle(host, { status: 'completed' }, 140_000 - transport, 60_000);
      const renewal = latestRequest(host).params.arguments;
      assert.equal(renewal.operation, 'arm');
      assert.equal(renewal.lease, noticeLease);
      await respondToCard(host, armReply(140_000));
      await noticeCycle(host, { status: 'completed' }, 250, 250);
    }
    const claim = latestRequest(host).params.arguments;
    assert.equal(claim.operation, 'claim');
    assert.equal(claim.lease, noticeLease);
    if (mode === 'near expiry') host.advanceTime(5_000);
    await respondToCard(host, resultGrant({ ...claim, terminal: 'completed' }));
    assert.equal(messagesSent(host).length, mode === 'near expiry' ? 0 : 1);
  });
});

test('AR01 automatic report keeps an arm across visibility, offline and persisted pagehide', async t => {
  for (const mode of ['hidden', 'offline', 'persisted']) await t.test(mode, async t => {
    const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
    await respondToCard(host, noticeFacts());
    const arm = latestRequest(host);
    if (mode === 'hidden') host.setVisibility('hidden');
    if (mode === 'offline') host.setOnline(false);
    if (mode === 'persisted') host.hide(true);
    await respondToCard(host, recoveryArmed(host, arm));
    assert.equal(latestRequest(host).id, arm.id);
    assert.equal(host.timerCount(60_000), 0);
    assert.equal(messagesSent(host).length, 0);
    host.advanceTime(23_000);
    if (mode === 'hidden') host.setVisibility('visible');
    if (mode === 'offline') host.setOnline(true);
    if (mode === 'persisted') host.restore();
    assert.equal(latestRequest(host).params.name, 'codex_progress_read');
    await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'resumed' }));
    const claim = latestRequest(host).params.arguments;
    assert.equal(claim.operation, 'claim');
    assert.equal(claim.mountId, arm.params.arguments.mountId);
    assert.equal(claim.lease, noticeLease);
    assert.equal(claim.cursor, 'resumed');
    await respondToCard(host, resultGrant({ ...claim, terminal: 'completed' }));
    assertChatMessage(latestRequest(host), '请汇报这项任务的执行结果。',
      { version: 1, action: 'reportCompletedTurn', scope: boundProgressScope, ref: noticeRef }, '任务关联');
    await respondToCard(host, {});
    assert.equal(messagesSent(host).length, 1);
  });
});

test('AR01 automatic report re-arms after a lost response and ignores the late reply', async t => {
  const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
  await respondToCard(host, noticeFacts());
  const first = latestRequest(host);
  const late = recoveryArmed(host, first);
  host.advanceTime(25_000);
  host.expireTimer(25_000);
  await uiTick();
  assert.equal(noticeCalls(host).length, 1);
  assert.equal(messagesSent(host).length, 0);
  host.advanceTime(1_000);
  // The local display clock and the one retry have the same interval here.
  host.expireTimer(1_000, 2);
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'retry-position' }));
  const second = latestRequest(host);
  assert.notEqual(second.id, first.id);
  assert.deepEqual({ ...second.params.arguments }, { ...first.params.arguments, cursor: 'retry-position' });
  host.receive({ id: first.id, result: late });
  await uiTick();
  assert.equal(latestRequest(host).id, second.id);
  await respondToCard(host, recoveryArmed(host, second));
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'arm']);
  await noticeCycle(host, { status: 'completed' }, 250, 250);
  assert.equal(latestRequest(host).params.arguments.operation, 'claim');
  assert.equal(messagesSent(host).length, 0);
});

test('AR01 original progress remount waits for the holder, drains pending input and claims only after a new read', async t => {
  const opening = recoveryOpening();
  const old = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
  await respondToCard(old, noticeFacts());
  const oldArm = latestRequest(old);
  await respondToCard(old, recoveryArmed(old));
  old.advanceTime(23_000);
  old.hide();
  assert.equal(old.waiterCount, 0);

  const remount = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
  remount.advanceTime(23_000);
  await respondToCard(remount, noticeFacts({ status: 'inProgress', waiting: 'approval', pendingApprovals: 1 }));
  assert.deepEqual(noticeCalls(remount), []);
  await noticeCycle(remount, { status: 'completed' });
  const lateArm = latestRequest(remount);
  assert.notEqual(lateArm.params.arguments.mountId, oldArm.params.arguments.mountId);
  assert.equal(lateArm.params.arguments.offer, oldArm.params.arguments.offer);
  await respondToCard(remount, controlReply({ version: 1, state: 'suppressed', reason: 'ownerBusy' }));
  assert.deepEqual(noticeCalls(remount).map(call => call.params.arguments.operation), ['arm']);
  await noticeCycle(remount, { status: 'completed', cursor: 'terminal-after-hold' }, 70_000, 60_000);
  await respondToCard(remount, recoveryArmed(remount));
  const manual = remount.click('refresh');
  await respondToCard(remount, noticeFacts({ status: 'completed', cursor: 'manual' }));
  await manual;
  assert.deepEqual(noticeCalls(remount).map(call => call.params.arguments.operation), ['arm', 'arm']);
  await noticeCycle(remount, { status: 'completed', cursor: 'fresh' }, 250, 250);
  const claim = latestRequest(remount).params.arguments;
  assert.equal(claim.operation, 'claim');
  assert.equal(claim.cursor, 'fresh');
  await respondToCard(remount, resultGrant({ ...claim, terminal: 'completed' }));
  await respondToCard(remount, {});
  assert.equal(messagesSent(remount).length, 1);
  assert.equal(messagesSent(old).length, 0);
  const historical = await mountProgress(t, noticeFacts({ status: 'completed', reportClaimed: true }),
    chatCapabilities, false, undefined, true);
  await respondToCard(historical, noticeFacts({ status: 'completed', reportClaimed: true, resultRequest: 'occupied' }));
  assert.deepEqual(noticeCalls(historical), []);
  assert.equal(historical.nodes.get('viewResult').hidden, true);
});

test('R5-03A a terminal remount rechecks just after the old hold instead of waiting for the regular poll', async t => {
  const opening = recoveryOpening();
  const old = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
  await respondToCard(old, noticeFacts());
  const armed = recoveryArmed(old);
  const oldHold = armed._meta['codexBridge/reportLease'].holdUntil;
  const oldOwner = latestRequest(old).params.arguments.mountId;
  await respondToCard(old, armed);
  old.hide();
  assert.equal(old.waiterCount, 0);

  // All clocks and host replies here are fixture evidence. At old arm +120s,
  // both remounts have a 30s hold remaining and a regular check due in 60s.
  const end = { status: 'completed', resultRequest: 'available' };
  const busy = { version: 1, state: 'suppressed', reason: 'ownerBusy' };
  const elapsed = 120_000;
  const regular = await mountProgress(t, opening, chatCapabilities, false, undefined, true, elapsed);
  const remaining = oldHold - old.now() - elapsed;
  assert.equal(remaining, 30_000);
  await respondToCard(regular, noticeFacts(end));
  await respondToCard(regular, controlReply(busy));
  const regularArm = latestRequest(regular);
  const regularWaiters = regular.waiterCount;
  regular.advanceTime(remaining);
  assert.equal(regular.timerCount(60_000), 1);
  assert.equal(latestRequest(regular).id, regularArm.id);
  await noticeCycle(regular, end, 60_000 - remaining, 60_000);
  assert.deepEqual(noticeCalls(regular).map(call => call.params.arguments.operation), ['arm', 'arm']);

  const early = await mountProgress(t, opening, chatCapabilities, false, undefined, true, elapsed);
  await respondToCard(early, noticeFacts(end));
  const earlyArm = latestRequest(early);
  assert.notEqual(earlyArm.params.arguments.mountId, oldOwner);
  assert.equal(earlyArm.params.arguments.offer, noticeOffer);
  await respondToCard(early, controlReply(busy, { 'codexBridge/reportRetryAfterMs': remaining }));
  assert.equal(early.timerCount(31_000), 1);
  assert.equal(early.timerCount(60_000), 0);
  assert.equal(early.waiterCount, regularWaiters);
  early.adjustWallTime(-20_000);
  // A timer woken just before the hold boundary cannot start another arm or claim.
  early.advanceTime(remaining - 1);
  early.expireTimer(31_000);
  assert.equal(latestRequest(early).id, earlyArm.id);
  assert.equal(early.timerCount(1_001), 1);
  await noticeCycle(early, { ...end, cursor: 'after-hold' }, 1_001, 1_001);
  assert.equal(latestRequest(early).params.arguments.cursor, 'after-hold');
  assert.deepEqual(noticeCalls(early).map(call => call.params.arguments.operation), ['arm', 'arm']);
  await respondToCard(early, recoveryArmed(early));
  await noticeCycle(early, { ...end, cursor: 'registered-terminal' }, 250, 250);
  const claim = latestRequest(early).params.arguments;
  assert.equal(claim.operation, 'claim');
  assert.equal(claim.cursor, 'registered-terminal');
  await respondToCard(early, resultGrant({ ...claim, terminal: 'completed' }));
  await respondToCard(early, {});
  assert.equal(messagesSent(early).length, 1);
  assert.equal(early.timerCount(60_000), 0);
  assert.equal(messagesSent(old).length, 0);
});

test('R5-03A shortened reads remain bounded and respect terminal and lifecycle gates', async t => {
  const end = { status: 'completed', resultRequest: 'available' };
  const busy = { version: 1, state: 'suppressed', reason: 'ownerBusy' };
  const hint = ms => controlReply(busy, { 'codexBridge/reportRetryAfterMs': ms });
  for (const ms of [0, -1, '1', 1.5, Infinity, 59_000, 150_000]) {
    const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
    await respondToCard(host, noticeFacts(end));
    await respondToCard(host, hint(ms));
    assert.equal(host.timerCount(60_000), 1, String(ms));
    host.hide();
  }
  for (const mode of ['running', 'renewed', 'pending', 'checking', 'occupied', 'conflict',
    'hidden', 'offline', 'closed', 'stale reply', 'manual']) await t.test(mode, async t => {
    const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
    await respondToCard(host, noticeFacts(mode === 'running' ? {} : end));
    const arm = latestRequest(host);
    if (mode === 'stale reply') host.setVisibility('hidden');
    await respondToCard(host, hint(1));
    if (mode === 'running') {
      assert.equal(host.timerCount(60_000), 1);
      assert.equal(host.timerCount(1_001), 0);
    } else if (mode === 'stale reply') {
      assert.equal(host.timerCount(1_001), 0);
      assert.equal(latestRequest(host).id, arm.id);
      host.setVisibility('visible');
      assert.equal(latestRequest(host).params.name, 'codex_progress_read');
    } else {
      assert.equal(host.timerCount(1_001), 1);
      if (['hidden', 'offline', 'closed', 'manual'].includes(mode)) {
        if (mode === 'hidden') host.setVisibility('hidden');
        if (mode === 'offline') host.setOnline(false);
        if (mode === 'closed') host.hide();
        if (mode === 'manual') {
          const manual = host.click('refresh');
          assert.equal(latestRequest(host).params.name, 'codex_progress_read');
          await respondToCard(host, noticeFacts(end));
          await manual;
          assert.equal(host.timerCount(250), 1);
        } else {
          assert.equal(latestRequest(host).id, arm.id);
        }
        assert.equal(host.timerCount(1_001), 0);
        if (mode === 'hidden') host.setVisibility('visible');
        if (mode === 'offline') host.setOnline(true);
        if (mode === 'hidden' || mode === 'offline') {
          assert.equal(latestRequest(host).params.name, 'codex_progress_read');
          assert.notEqual(latestRequest(host).id, arm.id);
        }
      } else {
        const next = { ...end, ...(mode === 'pending' && { waiting: 'approval', pendingApprovals: 1 }),
          ...(['checking', 'occupied'].includes(mode) && { resultRequest: mode }),
          ...(mode === 'conflict' && { notices: ['conflictingStatus'] }) };
        await noticeCycle(host, next, 1_001, 1_001);
        if (mode === 'renewed') {
          assert.equal(latestRequest(host).params.arguments.operation, 'arm');
          await respondToCard(host, hint(10_000));
        }
        assert.equal(host.timerCount(11_000), 0);
        assert.equal(host.timerCount(60_000), ['occupied', 'conflict'].includes(mode) ? 0 : 1);
      }
    }
    assert.equal(noticeCalls(host).length, mode === 'renewed' ? 2 : 1);
    assert.equal(messagesSent(host).length, 0);
  });
});

test('AR01 interrupted automatic grant can send once with fresh verification and never replays uncertainty', async t => {
  for (const mode of ['verified', 'pending', 'scope changed', 'expired', 'verification interrupted', 'claim lost', 'ACK lost']) {
    await t.test(mode, async t => {
      const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
      await respondToCard(host, noticeFacts());
      await respondToCard(host, recoveryArmed(host));
      await noticeCycle(host, { status: 'completed' });
      const claim = latestRequest(host);
      assert.equal(claim.params.arguments.operation, 'claim');
      const grant = resultGrant({ ...claim.params.arguments, terminal: 'completed' });
      host.setVisibility('hidden');
      if (mode === 'claim lost') {
        host.advanceTime(25_000);
        host.expireTimer(25_000);
        await uiTick();
        host.receive({ id: claim.id, result: grant });
        host.setVisibility('visible');
        assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'claim']);
        assert.equal(messagesSent(host).length, 0);
        assert.equal(host.nodes.get('viewResult').hidden, true);
        return;
      }
      await respondToCard(host, grant);
      assert.equal(messagesSent(host).length, 0);
      if (mode === 'expired') host.advanceTime(60_000);
      host.setVisibility('visible');
      assert.equal(latestRequest(host).params.name, 'codex_progress_read');
      await respondToCard(host, noticeFacts({ status: 'completed', reportClaimed: true, resultRequest: 'occupied',
        cursor: 'revalidated', ...(mode === 'pending' && { pendingApprovals: 1 }),
        ...(mode === 'scope changed' && { admissionGeneration: 'successor' }) }));
      const verifies = !['pending', 'scope changed', 'expired'].includes(mode);
      assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation),
        verifies ? ['arm', 'claim', 'verifyGrant'] : ['arm', 'claim']);
      if (verifies) {
        const request = latestRequest(host);
        assert.deepEqual({ ...request.params.arguments }, { ...claim.params.arguments, operation: 'verifyGrant', cursor: 'revalidated' });
        if (mode === 'verification interrupted') host.hide(true);
        await respondToCard(host, controlReply({ ...grant.structuredContent, state: 'verified' }));
        if (mode === 'verification interrupted') host.restore();
      }
      const sent = mode === 'verified' || mode === 'ACK lost';
      assert.equal(messagesSent(host).length, Number(sent));
      if (mode === 'verified') await respondToCard(host, {});
      if (mode === 'ACK lost') {
        host.advanceTime(25_000);
        host.expireTimer(25_000);
        await uiTick();
        assert.match(noticeText(host), /送达状态未知/);
      }
      if (!sent) assert.match(noticeText(host), /无法重新核实首次发送条件/);
      host.setOnline(false);
      host.setOnline(true);
      host.receive({ id: claim.id, result: grant });
      assert.equal(messagesSent(host).length, Number(sent));
      assert.equal(host.nodes.get('viewResult').hidden, true);
    });
  }
});

test('AR01 automatic first read and reconnect use bounded backoff and stop on refusal', async t => {
  for (const mode of ['reconnect', 'exhausted', 'refused']) await t.test(mode, async t => {
    const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
    const initial = latestRequest(host);
    host.advanceTime(25_000);
    host.expireTimer(25_000);
    await uiTick();
    assert.equal(host.nodes.get('status').attributes.get('data-mount-stage'), 'first-read-failed');
    host.setOnline(false);
    host.setVisibility('hidden');
    host.advanceTime(20_000);
    assert.equal(latestRequest(host).id, initial.id);
    assert.equal(host.timerCount(1_000), 0);
    host.setOnline(true);
    assert.equal(latestRequest(host).id, initial.id);
    host.setVisibility('visible');
    assert.equal(latestRequest(host).params.name, 'codex_progress_read');
    if (mode === 'reconnect') {
      await respondToCard(host, noticeFacts());
      await respondToCard(host, recoveryArmed(host));
      await noticeCycle(host, {});
      assert.equal(latestRequest(host).params.arguments.lease, noticeLease);
      await respondToCard(host, recoveryArmed(host));
      assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'arm']);
    } else if (mode === 'refused') {
      host.receive({ id: latestRequest(host).id, error: { code: -32602 } });
      await uiTick();
      assert.equal(host.timerCount(3_000), 0);
      assert.equal(host.timerCount(60_000), 0);
    } else {
      for (const ms of [3_000, 10_000]) {
        host.advanceTime(25_000);
        host.expireTimer(25_000);
        await uiTick();
        host.advanceTime(ms);
        host.expireTimer(ms);
      }
      host.advanceTime(25_000);
      host.expireTimer(25_000);
      await uiTick();
      const last = latestRequest(host);
      host.setOnline(false);
      host.setOnline(true);
      host.setVisibility('hidden');
      host.setVisibility('visible');
      assert.equal(latestRequest(host).id, last.id);
      assert.equal(host.waiterCount, 0);
    }
    assert.equal(messagesSent(host).length, 0);
  });
});

test('AR01-R2 automatic progress first mounted offline preserves reporting across either wake order', async t => {
  for (const order of ['visible first', 'online first']) await t.test(order, async t => {
    const host = await approvalHost(t, 'https://fixture.invalid', { resource: 'progress', v2: true });
    host.setOnline(false);
    host.setVisibility('hidden');
    await respondToCard(host, { ...uiInit, hostCapabilities: chatCapabilities });
    host.receive(progressNotification(recoveryOpening()));
    const before = host.sent.length;
    if (order === 'visible first') host.setVisibility('visible');
    else host.setOnline(true);
    assert.equal(host.sent.length, before + (order === 'visible first' ? 1 : 0));
    if (order === 'visible first') host.setOnline(true);
    else host.setVisibility('visible');
    assert.equal(host.sent.length, before + 1);
    assert.equal(latestRequest(host).params.name, 'codex_progress_read');
    host.setOnline(true);
    host.setVisibility('visible');
    host.setOnline(true);
    assert.equal(host.sent.length, before + 1);
    await respondToCard(host, noticeFacts());
    if (order === 'visible first') {
      assert.deepEqual(noticeCalls(host), []);
      assert.equal(latestRequest(host).params.name, 'codex_progress_read');
      await respondToCard(host, noticeFacts());
    }
    assert.equal(noticeCalls(host).length, 1);
    await respondToCard(host, recoveryArmed(host));
    assert.equal(host.timerCount(60_000), 1);
    assert.equal(messagesSent(host).length, 0);
  });
});

test('AR01-R2 automatic progress waits out another mount checking and never retries its own expired claim', async t => {
  const page = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
  await respondToCard(page, noticeFacts({ status: 'completed', resultRequest: 'checking' }));
  assert.equal(noticeCalls(page).length, 0);
  assert.equal(page.nodes.get('viewResult').hidden, true);
  await noticeCycle(page, { status: 'completed', resultRequest: 'available' });
  assert.deepEqual(noticeCalls(page).map(call => call.params.arguments.operation), ['arm']);
  await respondToCard(page, controlReply({ version: 1, state: 'suppressed', reason: 'ownerBusy' }));
  await noticeCycle(page, { status: 'completed', resultRequest: 'available' });
  await respondToCard(page, recoveryArmed(page));
  await noticeCycle(page, { status: 'completed', resultRequest: 'available' }, 250, 250);
  const claim = latestRequest(page);
  assert.equal(claim.params.arguments.operation, 'claim');
  await respondToCard(page, controlReply({ version: 1, state: 'suppressed', reason: 'expired' }));
  page.setVisibility('hidden');
  page.setVisibility('visible');
  page.setOnline(false);
  page.setOnline(true);
  page.receive({ id: claim.id, result: resultGrant({ ...claim.params.arguments, terminal: 'completed' }) });
  await uiTick();
  assert.deepEqual(noticeCalls(page).map(call => call.params.arguments.operation), ['arm', 'arm', 'claim']);
  assert.equal(messagesSent(page).length, 0);
});

test('AR01-R2 automatic continuation expiry uses a fresh position and requires independent prefix proof', async t => {
  for (const mode of ['eviction proved', 'loss unverified', 'hidden during expiry', 'recovery read timed out']) await t.test(mode, async t => {
    const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
    const old = latestRequest(host);
    assert.equal(old.params.arguments.continuation, fixtureContinuation);
    const expired = controlReply({ state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' } });
    if (mode === 'hidden during expiry') host.setVisibility('hidden');
    await respondToCard(host, { ...expired, isError: true });
    if (mode === 'hidden during expiry') {
      assert.equal(latestRequest(host).id, old.id);
      host.setVisibility('visible');
    }
    const recoveryRead = () => JSON.parse(JSON.stringify(latestRequest(host).params.arguments));
    const expected = { ...boundProgressScope, reportCheck: { version: 1, ref: noticeRef } };
    assert.deepEqual(recoveryRead(), expected);
    if (mode === 'recovery read timed out') {
      host.advanceTime(25_000);
      host.expireTimer(25_000);
      await uiTick();
      host.advanceTime(1_000);
      host.expireTimer(1_000);
      assert.deepEqual(recoveryRead(), expected);
    }
    const proven = mode !== 'loss unverified';
    const position = { cursor: 'fresh', continuation: 'fresh.' + 'a'.repeat(43) };
    await respondToCard(host, noticeFacts({ ...position, notices: ['gap'], ...(proven && { reportPrefixVerified: true }) }));
    if (proven) {
      const arm = latestRequest(host).params.arguments;
      assert.equal(arm.operation, 'arm');
      assert.equal(arm.cursor, position.cursor);
      assert.equal(arm.continuation, position.continuation);
      await respondToCard(host, recoveryArmed(host));
    } else {
      assert.equal(noticeCalls(host).length, 0);
      assert.equal(host.timerCount(250), 0);
    }
    assert.equal(host.sent.filter(({ message }) => message.params?.arguments?.continuation === fixtureContinuation).length, 1);
    assert.equal(messagesSent(host).length, 0);
  });
});

test('AR01-R2 automatic terminal arm pending has bounded fresh reads and discards late replies', async t => {
  for (const mode of ['ready', 'exhausted', 'refused']) await t.test(mode, async t => {
    const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
    await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'terminal-0' }));
    const first = latestRequest(host);
    const late = recoveryArmed(host, first);
    const pending = controlReply({ version: 1, state: 'suppressed', reason: 'verificationPending' });
    if (mode === 'refused') {
      await respondToCard(host, controlReply({ version: 1, state: 'suppressed', reason: 'unverifiedTerminal' }));
      assert.equal(host.timerCount(1_000), 1); // Display clock only.
      assert.equal(host.timerCount(60_000), 0);
      assert.equal(noticeCalls(host).length, 1);
      return;
    }
    await respondToCard(host, pending);
    host.receive({ id: first.id, result: late });
    await uiTick();
    assert.equal(latestRequest(host).id, first.id);
    host.setVisibility('hidden');
    assert.equal(host.timerCount(1_000), 0);
    host.setVisibility('visible');
    assert.equal(latestRequest(host).id, first.id);
    const delays = mode === 'ready' ? [1_000] : [1_000, 3_000, 10_000];
    for (const [index, delay] of delays.entries()) {
      host.advanceTime(delay);
      host.expireTimer(delay, delay === 1_000 ? 2 : 1); // The display clock also runs at 1 second.
      assert.equal(latestRequest(host).params.name, 'codex_progress_read');
      await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'terminal-' + (index + 1) }));
      const arm = latestRequest(host).params.arguments;
      assert.equal(arm.operation, 'arm');
      assert.equal(arm.mountId, first.params.arguments.mountId);
      assert.equal(arm.offer, first.params.arguments.offer);
      assert.equal(arm.cursor, 'terminal-' + (index + 1));
      await respondToCard(host, mode === 'ready' ? recoveryArmed(host) : pending);
    }
    assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), Array(delays.length + 1).fill('arm'));
    assert.equal(host.timerCount(250), mode === 'ready' ? 1 : 0);
    assert.equal(host.timerCount(60_000), 0);
    assert.equal(messagesSent(host).length, 0);
  });
});

test('AR06 automatic claim resumes only after an explicit preflight-pending receipt', async t => {
  for (const mode of ['verified', 'exhausted', 'timeout']) await t.test(mode, async t => {
    const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
    await respondToCard(host, noticeFacts());
    await respondToCard(host, recoveryArmed(host));
    await noticeCycle(host, { status: 'completed', cursor: 'terminal-0' });
    const first = latestRequest(host);
    assert.equal(first.params.arguments.operation, 'claim');
    const grant = request => resultGrant({ ...request.params.arguments, terminal: 'completed' });
    const pending = controlReply({ version: 1, state: 'suppressed', reason: 'verificationPending' });
    if (mode === 'timeout') {
      host.expireTimer(25_000);
      host.receive({ id: first.id, result: grant(first) });
      await uiTick();
      assert.equal(noticeCalls(host).length, 2);
      assert.equal(host.timerCount(60_000), 0);
      assert.equal(messagesSent(host).length, 0);
      return;
    }
    await respondToCard(host, pending);
    host.receive({ id: first.id, result: grant(first) });
    const delays = mode === 'verified' ? [1_000] : [1_000, 3_000, 10_000];
    for (const [index, delay] of delays.entries()) {
      const cursor = 'terminal-' + (index + 1);
      host.advanceTime(delay);
      host.expireTimer(delay, delay === 1_000 ? 2 : 1);
      assert.equal(latestRequest(host).params.name, 'codex_progress_read');
      await respondToCard(host, noticeFacts({ status: 'completed', cursor }));
      const next = latestRequest(host);
      const { operation, cursor: checked, mountId, ref, lease, attemptId } = next.params.arguments;
      const original = first.params.arguments;
      assert.deepEqual({ operation, checked, mountId, ref, lease }, {
        operation: 'claim', checked: cursor, mountId: original.mountId, ref: original.ref, lease: original.lease
      });
      assert.notEqual(attemptId, original.attemptId);
      assert.equal(messagesSent(host).length, 0);
      await respondToCard(host, mode === 'verified' ? grant(next) : pending);
    }
    if (mode === 'verified') await respondToCard(host, {});
    assert.equal(noticeCalls(host).length, delays.length + 2);
    assert.equal(host.timerCount(60_000), 0);
    assert.equal(messagesSent(host).length, Number(mode === 'verified'));
  });
});

test('AR01-R4 automatic report drains a gap and unread suffix after continuation expiry', async t => {
  for (const mode of ['verified', 'unproved', 'repeated cursor', 'read limit']) await t.test(mode, async t => {
    const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
    const expired = controlReply({ state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' } });
    await respondToCard(host, { ...expired, isError: true });
    const first = { cursor: 'gap-page', continuation: 'gap.' + 'a'.repeat(43) };
    await respondToCard(host, noticeFacts({ ...first, notices: ['gap', 'eventMore'] }));
    assert.equal(noticeCalls(host).length, 0);
    assert.equal(host.timerCount(250), 1);
    host.setVisibility('hidden');
    host.setOnline(false);
    const before = host.sent.length;
    host.advanceTime(5_000);
    host.setOnline(true);
    assert.equal(host.sent.length, before);
    host.setVisibility('visible');
    const read = latestRequest(host);
    assert.equal(read.params.name, 'codex_progress_read');
    assert.deepEqual(JSON.parse(JSON.stringify(read.params.arguments)),
      { ...boundProgressScope, ...first, reportCheck: { version: 1, ref: noticeRef } });
    const second = { cursor: 'suffix-page', continuation: 'suffix.' + 'b'.repeat(43) };
    await respondToCard(host, noticeFacts({ ...(mode === 'repeated cursor' ? first : second), notices: ['eventMore'] }));
    assert.equal(noticeCalls(host).length, 0);
    assert.equal(host.timerCount(250), 0);
    if (mode === 'read limit') {
      for (let index = 3; index <= 9; index++) {
        await noticeCycle(host, { cursor: 'page-' + index, continuation: 'suffix.' + 'b'.repeat(43),
          notices: ['eventMore'] });
        assert.equal(noticeCalls(host).length, 0);
      }
    }
    const final = { cursor: 'suffix-end', continuation: 'end.' + 'c'.repeat(43) };
    await noticeCycle(host, { ...final, status: 'completed',
      ...(mode !== 'unproved' && { reportPrefixVerified: true }) });
    if (mode === 'verified') {
      const arm = latestRequest(host).params.arguments;
      assert.equal(arm.operation, 'arm');
      assert.equal(arm.cursor, final.cursor);
      assert.equal(arm.continuation, final.continuation);
      await respondToCard(host, recoveryArmed(host));
    }
    assert.equal(noticeCalls(host).length, Number(mode === 'verified'));
    assert.equal(messagesSent(host).length, 0);
  });
});

test('AR02 a first-open unread offer waits for a fresh drained position before arm and terminal claim', async t => {
  for (const mode of ['verified', 'paused transport', 'manual refresh', 'missing proof', 'conflict', 'repeated', 'pending',
    'provisional', 'expired', 'read limit', 'historical opening']) await t.test(mode, async t => {
    const opening = recoveryOpening();
    Object.assign(opening.structuredContent, { notices: ['gap', 'eventMore'],
      ...(mode === 'historical opening' && { status: 'completed', activeTurnVerified: false }) });
    if (mode === 'expired') opening._meta['codexBridge/reportOffer'].offer = String(Date.now() + 10_000) + '.' + 'O'.repeat(43);
    const host = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
    assert.equal(latestRequest(host).params.arguments.continuation, fixtureContinuation);
    const check = { version: 1, ref: noticeRef };
    if (mode !== 'historical opening') assert.deepEqual({ ...latestRequest(host).params.arguments.reportCheck }, check);
    await respondToCard(host, noticeFacts({ notices: ['eventMore'], cursor: 'first-page' }));
    assert.equal(noticeCalls(host).length, 0);
    if (mode === 'historical opening') {
      assert.equal(host.timerCount(250), 0);
      return;
    }

    if (mode === 'paused transport') {
      host.setVisibility('hidden');
      host.setOnline(false);
      const sent = host.sent.length;
      host.advanceTime(1_000);
      host.setOnline(true);
      assert.equal(host.sent.length, sent);
      host.setVisibility('visible');
      assert.equal(latestRequest(host).params.arguments.cursor, 'first-page');
      await respondToCard(host, noticeFacts({ notices: ['eventMore'], cursor: 'second-page' }));
    }
    if (mode === 'expired') host.advanceTime(10_100);
    if (mode === 'read limit') {
      for (let i = 2; i <= 9; i++) {
        await noticeCycle(host, { cursor: 'page-' + i, notices: ['eventMore'] }, 250, 250);
      }
      assert.equal(host.timerCount(250), 0);
      assert.equal(noticeCalls(host).length, 0);
      return;
    }
    const final = { status: 'completed', cursor: 'latest-terminal', reportPrefixVerified: true };
    if (mode === 'manual refresh') {
      const refreshing = host.click('refresh');
      await respondToCard(host, noticeFacts(final));
      await refreshing;
      assert.equal(noticeCalls(host).length, 0);
    }
    const outcomes = {
      'missing proof': { reportPrefixVerified: undefined },
      conflict: { notices: ['conflictingDuration'] },
      repeated: { status: 'inProgress', cursor: 'first-page', notices: ['eventMore'] },
      pending: { status: 'inProgress', waiting: 'approval', pendingApprovals: 1 },
      provisional: { status: 'unknown', terminalUnconfirmed: true, provisionalTerminal: 'completed' }
    };
    await noticeCycle(host, { ...final, ...outcomes[mode] }, 250, 250);
    const allowed = ['verified', 'paused transport', 'manual refresh'].includes(mode);
    assert.equal(noticeCalls(host).length, Number(allowed));
    assert.equal(messagesSent(host).length, 0);
    if (!allowed) return;
    const arm = latestRequest(host).params.arguments;
    assert.equal(arm.operation, 'arm');
    assert.equal(arm.cursor, final.cursor);
    await respondToCard(host, recoveryArmed(host));
    await noticeCycle(host, final, 250, 250);
    const claim = latestRequest(host).params.arguments;
    assert.equal(claim.operation, 'claim');
    assert.equal(claim.mountId, arm.mountId);
    await respondToCard(host, resultGrant({ ...claim, terminal: 'completed' }));
    await respondToCard(host, {});
    await host.click('viewResult');
    assert.equal(messagesSent(host).length, 1);
    assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'claim']);
  });
});

test('AR01-R4 a known unsent grant can verify display clipping without claiming again', async t => {
  for (const mode of ['proved clipping', 'loss unproved']) await t.test(mode, async t => {
    const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
    await respondToCard(host, noticeFacts());
    await respondToCard(host, recoveryArmed(host));
    await noticeCycle(host, { status: 'completed' });
    const claim = latestRequest(host).params.arguments;
    assert.equal(claim.operation, 'claim');
    const grant = resultGrant({ ...claim, terminal: 'completed' });
    host.setVisibility('hidden');
    await respondToCard(host, grant);
    assert.equal(messagesSent(host).length, 0);
    host.setVisibility('visible');
    const read = latestRequest(host);
    assert.equal(read.params.name, 'codex_progress_read');
    const proved = mode === 'proved clipping';
    assert.deepEqual({ ...read.params.arguments.reportCheck }, { version: 1, ref: noticeRef });
    await respondToCard(host, noticeFacts({ status: 'completed', resultRequest: 'occupied',
      reportCheck: { version: 1, ref: noticeRef, state: 'claimed' }, notices: ['gap', 'eventTruncated'],
      cursor: 'clipped-display', ...(proved && { reportPrefixVerified: true }) }));
    assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation),
      proved ? ['arm', 'claim', 'verifyGrant'] : ['arm', 'claim']);
    if (proved) {
      assert.deepEqual({ ...latestRequest(host).params.arguments }, { ...claim, cursor: 'clipped-display', operation: 'verifyGrant' });
      await respondToCard(host, controlReply({ ...grant.structuredContent, state: 'verified' }));
      assertChatMessage(latestRequest(host), '请汇报这项任务的执行结果。',
        { version: 1, action: 'reportCompletedTurn', scope: boundProgressScope, ref: noticeRef }, '任务关联');
      await respondToCard(host, {});
    }
    assert.equal(messagesSent(host).length, Number(proved));
  });
});

test('first progress prefix miss rechecks the original position once before arm and one terminal notice', async t => {
  const opening = noticeOpening();
  Object.assign(opening.structuredContent, { notices: ['gap'], reportPrefixVerified: true });
  const host = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
  const first = latestRequest(host);
  await respondToCard(host, noticeFacts({ notices: ['gap'], cursor: 'later', stepSequence: 9,
    plan: [{ step: 'Latest stage', status: 'inProgress' }] }));
  assert.equal(noticeCalls(host).length, 0);
  assert.equal(host.timerCount(250), 1);
  host.expireTimer(250);
  await uiTick();
  const replay = latestRequest(host);
  assert.notEqual(replay.id, first.id);
  assert.deepEqual(replay.params, first.params);
  await respondToCard(host, noticeFacts({ notices: ['gap'], reportPrefixVerified: true, cursor: 'older', stepSequence: 8,
    plan: [{ step: 'Older stage', status: 'inProgress' }] }));
  const arm = latestRequest(host).params;
  assert.equal(arm.arguments.operation, 'arm');
  assert.match(host.nodes.get('plan').textContent, /Latest stage/);
  assert.doesNotMatch(host.nodes.get('plan').textContent, /Older stage/);
  const armed = { version: 1, ref: noticeRef, mountId: arm.arguments.mountId, state: 'armed' };
  await respondToCard(host, controlReply(armed, { 'codexBridge/reportLease': { ...armed, lease: noticeLease } }));
  const beforeCycle = host.sent.length;
  await noticeCycle(host, { status: 'completed', cursor: 'end' });
  assert.equal(host.sent[beforeCycle].message.params.arguments.cursor, 'later');
  const claim = latestRequest(host).params.arguments;
  assert.equal(claim.operation, 'claim');
  await respondToCard(host, controlReply({ ...armed, state: 'granted', attemptId: claim.attemptId, terminal: 'completed' }));
  assertChatMessage(latestRequest(host), '请汇报这项任务的执行结果。',
    { version: 1, action: 'reportCompletedTurn', scope: boundProgressScope, ref: noticeRef }, '任务关联');
  await respondToCard(host, {});
  await host.click('viewResult');
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'claim']);
  assert.equal(messagesSent(host).length, 1);
  assert.equal(host.nodes.get('viewResult').hidden, true);
});

test('progress rechecks a gap first seen after an eligible clean opening', async t => {
  const host = await mountProgress(t, noticeOpening(), chatCapabilities, false, undefined, true);
  await respondToCard(host, noticeFacts({ notices: ['gap'] }));
  host.expireTimer(250);
  await uiTick();
  await respondToCard(host, noticeFacts({ notices: ['gap'], reportPrefixVerified: true }));
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm']);
  assert.equal(messagesSent(host).length, 0);
});

test('R5-01B ordinary foreground timeouts can renew an expired hold before a long Turn finishes', async t => {
  for (const [duration, penultimateDelay, lastDelay] of [[583_000, 0, 5_000], [616_559, 19_000, 19_559]]) {
    await t.test(String(duration), async t => {
      const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
      const started = host.now();
      const steps = Array.from({ length: 5 }, (_, i) => ({ step: 'Step ' + (i + 1), status: 'completed' }));
      const finished = { plan: steps, stepSequence: 5, reportPending: false };
      await respondToCard(host, noticeFacts());
      const owner = latestRequest(host).params.arguments.mountId;
      await respondToCard(host, recoveryArmed(host));
      const operations = () => noticeCalls(host).map(call => call.params.arguments.operation);
      let delay = 60_000;
      for (const backoff of [1_000, 3_000, 10_000]) {
        host.advanceTime(delay);
        host.expireTimer(delay, delay === 1_000 ? 2 : 1);
        assert.equal(latestRequest(host).params.name, 'codex_progress_read');
        host.advanceTime(25_000);
        host.expireTimer(25_000);
        await uiTick();
        assert.match(host.nodes.get('status').textContent, /刷新超时，进度待核实/);
        assert.deepEqual(operations(), ['arm']);
        assert.equal(messagesSent(host).length, 0);
        delay = backoff;
      }
      host.advanceTime(delay);
      host.expireTimer(delay);
      host.advanceTime(1_500);
      assert.equal(host.now() - started, 150_500);
      await respondToCard(host, noticeFacts());
      const renewal = latestRequest(host).params.arguments;
      assert.equal(renewal.operation, 'arm');
      assert.equal(renewal.mountId, owner);
      assert.equal(renewal.lease, noticeLease);
      await respondToCard(host, recoveryArmed(host));

      for (let poll = 0; poll < 7; poll++) {
        host.advanceTime(60_000);
        host.expireTimer(60_000);
        assert.equal(latestRequest(host).params.name, 'codex_progress_read');
        host.advanceTime(poll === 5 ? penultimateDelay : poll === 6 ? lastDelay : 0);
        await respondToCard(host, noticeFacts(poll === 6 ? finished : {}));
        assert.equal(latestRequest(host).params.arguments.operation, 'arm');
        await respondToCard(host, recoveryArmed(host));
      }
      for (let i = 0; i < 2; i++) {
        await noticeCycle(host, finished, 2_500, 2_500);
        assert.equal(host.nodes.get('status').textContent, '执行中');
        assert.equal(host.nodes.get('planProgress').value, 5);
        assert.equal(host.nodes.get('planProgress').max, 5);
        assert.equal(latestRequest(host).params.name, 'codex_progress_read');
        assert.equal(messagesSent(host).length, 0);
      }
      await noticeCycle(host, {
        ...finished, status: 'completed', durationMs: duration, durationSource: 'native',
        notices: ['gap'], reportPrefixVerified: true
      }, 2_500, 2_500);
      assert.equal(host.now() - started, duration);
      const claim = latestRequest(host).params.arguments;
      assert.equal(claim.operation, 'claim');
      assert.equal(claim.mountId, owner);
      await respondToCard(host, resultGrant({ ...claim, terminal: 'completed' }));
      await respondToCard(host, {});
      assert.deepEqual(operations(), [...Array(9).fill('arm'), 'claim']);
      assert.equal(messagesSent(host).length, 1);
      assert.equal(host.timerCount(2_500) + host.timerCount(60_000), 0);
      t.diagnostic(`elapsed ${duration} ms, arm 1, renew 8, claim 1, send 1; ${noticeText(host)}`);
    });
  }
});

test('R5-01B a timed-out prefix read can recover on the same visible report mount', async t => {
  const task = { projectId: 'fixture', taskKey: 'prefix', bindingRevision: 1 };
  const context = { scope: boundProgressScope, tag: task };
  const offers = reportOffers();
  const original = offers.issue('fixture', context, false);
  const { version, ref, offer } = original;
  const { expires } = offers.verify('fixture', context, ref, offer);
  const positions = progressContinuations();
  const readFacts = (cursor, fields = {}) => ({
    task, cursor, continuation: positions.seal(boundProgressScope, cursor, { eventCursor: cursor }), ...fields
  });
  const gap = { notices: ['gap'], reportPrefixVerified: true };
  const opening = noticeFacts(readFacts('opening', { report: { version, ref }, reportTaskNumber: reportTaskNumber(ref) }));
  opening._meta = { 'codexBridge/reportOffer': original, 'codexBridge/reportRecovery': true,
    'codexBridge/reportRelativeHold': true };
  const operations = host => noticeCalls(host).map(call => call.params.arguments.operation);
  const arm = async (host, cursor) => {
    const args = latestRequest(host).params.arguments;
    assert.equal(args.operation, 'arm');
    assert.equal(args.cursor, cursor);
    assert.equal(args.ref, ref);
    assert.deepEqual({ ...args.task }, task);
    assert.ok(offers.verify('fixture', context, args.ref, args.offer)?.expires > host.now());
    assert.ok(positions.open(args.continuation, boundProgressScope, args.cursor));
    const armed = { version, ref, mountId: args.mountId, state: 'armed' };
    const lease = offers.lease(offer, args.mountId);
    const offerMs = expires - host.now();
    await respondToCard(host, controlReply(armed, {
      'codexBridge/reportLease': { ...armed, lease, holdUntil: host.now() + 150_000 },
      'codexBridge/reportTiming': { offerMs, holdMs: 150_000 }
    }));
    return args.mountId;
  };
  const finish = async (host, mountId) => {
    await noticeCycle(host, readFacts('terminal', { status: 'completed', ...gap }));
    const { operation, ...claim } = latestRequest(host).params.arguments;
    assert.equal(operation, 'claim');
    assert.equal(claim.mountId, mountId);
    assert.equal(claim.cursor, 'terminal');
    assert.equal(messagesSent(host).length, 0);
    const grant = resultGrant({ ...claim, terminal: 'completed' });
    const claimId = latestRequest(host).id;
    await respondToCard(host, grant);
    const message = latestRequest(host);
    assert.match(message.params.content[0].text, /\[CB-[A-Za-z0-9_-]{16}\]/);
    assert.match(noticeText(host), /正在请求汇报/);
    await respondToCard(host, {});
    assert.match(noticeText(host), /^宿主已确认收到请求.*是否有答复/);
    host.receive({ id: claimId, result: grant });
    await refreshProgressCard(host, readFacts('claimed', { status: 'completed', reportClaimed: true, resultRequest: 'occupied' }));
    await host.click('viewResult');
    assert.deepEqual(operations(host), ['arm', 'claim']);
    assert.equal(messagesSent(host).length, 1);
  };

  for (const mode of ['timeout', 'late reply', 'second timeout', 'unproved', 'changed binding', 'interaction', 'occupied',
    'host refusal', 'offline']) await t.test(mode, async t => {
    const host = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
    const first = latestRequest(host);
    await respondToCard(host, noticeFacts(readFacts('gap', { notices: ['gap'] })));
    assert.equal(operations(host).length, 0);
    host.advanceTime(250);
    host.expireTimer(250);
    await uiTick();
    const replay = latestRequest(host);
    assert.notEqual(replay.id, first.id);
    assert.deepEqual(replay.params, first.params);
    const proof = noticeFacts(readFacts('proved', { ...gap, reportPending: false }));
    if (mode === 'host refusal') {
      host.receive({ id: replay.id, error: { code: -32602 } });
      await uiTick();
      assert.equal(host.timerCount(1_000), 1);
      assert.match(noticeText(host), /当前无法自动汇报/);
    } else {
      host.advanceTime(25_000);
      if (mode === 'late reply') host.receive({ id: replay.id, result: proof });
      else host.expireTimer(25_000);
      await uiTick();
      if (mode === 'timeout' || mode === 'late reply') {
        t.diagnostic(`prefix response window elapsed, label ${noticeText(host)}, arm 0, renew 0, claim 0, send 0`);
      }
      assert.equal(operations(host).length, 0);
      assert.equal(messagesSent(host).length, 0);
      assert.equal(host.document.visibilityState, 'visible');
      assert.ok(host.now() < expires);
      assert.equal(host.timerCount(1_000), 1);
      if (mode === 'offline') host.setOnline(false);
      host.advanceTime(1_000);
      host.expireTimer(1_000, mode === 'offline' ? 2 : 1);
      await uiTick();
      if (mode === 'offline') {
        assert.equal(latestRequest(host).id, replay.id);
      } else {
        const retry = latestRequest(host);
        assert.notEqual(retry.id, replay.id);
        assert.deepEqual(retry.params, first.params);
        host.receive({ id: replay.id, result: proof });
        assert.equal(operations(host).length, 0);
        if (mode === 'second timeout') {
          host.advanceTime(25_000);
          host.expireTimer(25_000);
          await uiTick();
          assert.equal(host.timerCount(1_000), 1);
        } else if (mode === 'timeout' || mode === 'late reply') {
          await respondToCard(host, proof);
          await finish(host, await arm(host, 'proved'));
          t.diagnostic('same mount with fresh proof: arm 1, renew 0, claim 1, send 1');
          return;
        } else {
          const evidence = {
            unproved: { reportPrefixVerified: undefined },
            'changed binding': { task: { ...task, bindingRevision: 2 } },
            interaction: { waiting: 'approval', pendingApprovals: 1 },
            occupied: { status: 'completed', resultRequest: 'occupied', reportClaimed: true }
          }[mode];
          await respondToCard(host, noticeFacts(readFacts('blocked', { ...gap, ...evidence })));
        }
      }
    }
    assert.deepEqual(operations(host), []);
    assert.equal(messagesSent(host).length, 0);
  });
});

test('progress prefix recheck fails closed without fresh same-gap proof and never repeats', async t => {
  const openedTask = { projectId: 'project', taskKey: 'task', bindingRevision: 1 };
  const confirmed = { notices: ['gap'], reportPrefixVerified: true };
  for (const [mode, facts] of [
    ['missing', { notices: ['gap'] }],
    ['advanced without proof', { notices: [] }],
    ['proof without gap', { notices: [], reportPrefixVerified: true }],
    ['event loss', { ...confirmed, notices: ['gap', 'threadFault'] }],
    ['unverified terminal', { ...confirmed, status: 'completed', terminalUnconfirmed: true }],
    ['pending', { ...confirmed, waiting: 'userInput' }],
    ['scope', { ...confirmed, scope: { ...progressScope, turnId: 'next-turn' } }],
    ['device', { ...confirmed, deviceId: 'a'.repeat(64) }],
    ['admission', { ...confirmed, admissionGeneration: 'next-generation' }],
    ['task', { ...confirmed, task: { ...openedTask, bindingRevision: 2 } }],
    ['candidate', { ...confirmed, report: { version: 1, ref: '095244f8-b29e-4b77-a0fe-ced8e062ce9c' } }],
    ['hidden before read', confirmed],
    ['visibility changed during read', confirmed],
    ['offer expired', confirmed],
    ['read timeout', confirmed],
    ['manual refresh', confirmed]
  ]) {
    const opening = noticeOpening();
    Object.assign(opening.structuredContent, confirmed, { task: openedTask });
    opening._meta['codexBridge/reportOffer'].offer = String(Date.now() + 10_000) + '.' + 'O'.repeat(43);
    const host = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
    const first = latestRequest(host);
    await respondToCard(host, noticeFacts({ notices: ['gap'], cursor: 'advanced' }));
    assert.equal(host.timerCount(250), 1, mode);
    if (mode === 'hidden before read') host.setVisibility('hidden');
    if (mode === 'manual refresh') await host.click('refresh');
    if (mode === 'offer expired') host.advanceTime(10_100);
    host.expireTimer(250);
    await uiTick();
    if (['hidden before read', 'offer expired', 'manual refresh'].includes(mode)) {
      assert.equal(latestRequest(host).id, first.id, mode);
    } else {
      const recheck = latestRequest(host);
      assert.notEqual(recheck.id, first.id, mode);
      assert.deepEqual(recheck.params, first.params, mode);
      if (mode === 'visibility changed during read') {
        host.setVisibility('hidden');
        host.setVisibility('visible');
      }
      if (mode === 'read timeout') host.expireTimer(25_000);
      else await respondToCard(host, noticeFacts(facts));
      await uiTick();
    }
    host.setVisibility('visible');
    assert.equal(host.timerCount(250), 0, mode);
    assert.equal(noticeCalls(host).length, 0, mode);
    assert.equal(messagesSent(host).length, 0, mode);
    await noticeCycle(host, { status: 'completed' });
    assert.equal(host.nodes.get('viewResult').hidden, false, mode);
    assert.equal(noticeCalls(host).length, 0, mode);
  }
});

test('terminal progress shows the automatic fallback with just one read-only result request', async t => {
  const { host } = await requestGrant(t);
  const { html, nodes } = host;
  const suppressed = controlReply({ version: 1, state: 'suppressed', reason: 'unverifiedTerminal' });
  await respondToCard(host, suppressed);
  // The VM does not derive visibility from markup ancestry. Verify the live
  // The report stage stays visible when the progress-message controls disappear.
  assert.ok(/<section id="reportStage"[^>]*>\s*<h2[^>]*>[^<]*<\/h2>\s*<p id="noticeStatus" role="status" hidden><\/p>\s*<button id="viewResult"/.test(html),
    'notice must be outside the terminal-hidden controls');
  assert.equal(nodes.get('noticeStatus').hidden, false);
  assert.match(noticeText(host), /^此卡片当前无法自动汇报。$/);
  assert.equal(nodes.get('messageRefreshArea').hidden, true);
  assert.equal(nodes.get('viewResult').hidden, false);
  assert.equal(nodes.get('refresh').disabled, false);
  await host.click('messageRefresh');
  assert.equal(messagesSent(host).length, 0);

  const refresh = host.click('refresh');
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'end' }));
  await refresh;
  assert.match(noticeText(host), /^此卡片当前无法自动汇报。$/);
  assert.equal(noticeCalls(host).length, 2);
  assert.equal(messagesSent(host).length, 0);

  const sending = host.click('viewResult');
  await confirmManualResultRead(host);
  assertChatMessage(latestRequest(host), '请汇报这项任务的结果。',
    { version: 1, action: 'refreshProgress', scope: boundProgressScope });
  await respondToCard(host, {});
  await sending;
  await host.click('viewResult');
  await host.click('messageRefresh');
  assert.equal(messagesSent(host).length, 1);
  assert.equal(nodes.get('viewResult').hidden, true);
  assert.equal(nodes.get('noticeStatus').hidden, false);
  assert.equal(nodes.get('reportStage').hidden, false);
  assert.equal(nodes.get('noticeStatus').textContent, '宿主已确认收到请求，请在原对话查看是否有答复。');
  assert.equal(nodes.get('refresh').disabled, false);
});

test('progress mount markers distinguish initialization, accepted results and the first read without replay', async t => {
  const stage = host => host.nodes.get('status').getAttribute('data-mount-stage');
  const host = await approvalHost(t, 'https://fixture.invalid', { resource: 'progress', v2: true });
  assert.match(host.html, /data-mount-stage="template"/);
  assert.equal(stage(host), 'initializing');
  host.receive(progressNotification(noticeOpening()));
  assert.equal(stage(host), 'initializing');
  await respondToCard(host, uiInit);
  assert.equal(stage(host), 'awaiting-result');
  host.receive(progressNotification(noticeOpening()), { from: 'https://other.invalid' });
  assert.equal(stage(host), 'awaiting-result');
  assert.equal(host.sent.length, 2);
  host.setVisibility('hidden');
  host.receive(progressNotification(noticeOpening()));
  assert.equal(stage(host), 'tool-result');
  host.setVisibility('visible');
  assert.equal(stage(host), 'first-read');
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  host.expireTimer(25_000);
  await uiTick();
  assert.equal(stage(host), 'first-read-failed');
  const retry = host.click('refresh');
  await respondToCard(host, noticeFacts());
  await retry;
  assert.equal(stage(host), 'first-read-failed');
  assert.equal(noticeCalls(host).length, 0);
  assert.equal(messagesSent(host).length, 0);

  const timeout = await approvalHost(t, 'https://fixture.invalid', { resource: 'progress', v2: true });
  timeout.expireTimer(25_000);
  await uiTick();
  assert.equal(stage(timeout), 'connection-failed');
  assert.equal(timeout.sent.length, 1);
  const invalid = await approvalHost(t, 'https://fixture.invalid', { resource: 'progress', v2: true });
  await respondToCard(invalid, uiInit);
  invalid.receive(progressNotification({}));
  assert.equal(stage(invalid), 'invalid-result');
  assert.equal(invalid.sent.length, 2);
});

test('progress v2 sends one scoped automatic request only after a correlated grant and distinguishes receipt from delivery', async t => {
  const task = { projectId: 'fixture', taskKey: 'automatic-result', bindingRevision: 1 };
  for (const [ack, status] of [[{}, /^宿主已确认收到请求/], [{ isError: false }, /^宿主已确认收到请求/],
    [{ isError: true }, /宿主明确拒绝/], [{ extra: true }, /送达状态未知/], [null, /送达状态未知/], [undefined, /送达状态未知/]]) {
    const { host, grant, id } = await requestGrant(t, { task });
    assert.equal(messagesSent(host).length, 0);
    host.receive({ id: id - 1, result: grant });
    assert.equal(messagesSent(host).length, 0);
    await respondToCard(host, grant);
    assert.match(noticeText(host), /^正在请求汇报…$/);
    const message = latestRequest(host);
    assertChatMessage(message, '请汇报这项任务的执行结果。',
      { version: 1, action: 'reportCompletedTurn', scope: boundProgressScope, ref: noticeRef, task }, '任务关联');
    for (const secret of [noticeLease, noticeOffer, fixtureContinuation, 'exitCode', 'attemptId', 'mountId']) {
      assert.ok(!JSON.stringify(message.params.content).includes(secret));
    }
    if (ack === undefined) host.expireTimer(25_000);
    else host.receive({ id: message.id, result: ack });
    await uiTick();
    host.receive({ id: message.id, result: {} });
    host.receive({ id, result: grant });
    host.receive(progressNotification(noticeOpening()));
    host.setVisibility('hidden');
    host.setVisibility('visible');
    await uiTick();
    assert.match(host.nodes.get('noticeStatus').textContent, status);
    assert.doesNotMatch(noticeText(host), /已汇报|已生成答复/);
    assert.equal(messagesSent(host).length, 1);
    assert.equal(noticeCalls(host).length, 2);
    assert.equal(host.timerCount(60_000), 0);
    assert.equal(host.nodes.get('messageRefreshArea').hidden, true);
    assert.equal(host.nodes.get('noticeStatus').hidden, false);
    assert.equal(host.nodes.get('viewResult').hidden, ack?.isError !== true);
    assert.equal(host.nodes.get('refresh').disabled, false);
  }
});

for (const status of ['inProgress', 'interrupted']) {
  test('manual v2 card and remount leave window diagnostics out of ' + status, async t => {
    const opening = noticeFacts({ status, notices: ['gap'] });
    for (const result of [opening, { content: [{ type: 'text', text: JSON.stringify(opening.structuredContent) }] }]) {
      const host = await mountProgress(t, result, chatCapabilities, false, undefined, true);
      host.selectLanguage('en');
      assert.equal(host.nodes.get('noticeStatus').hidden, true);
      const detail = status === 'interrupted' ? { verification: { exitCode: 0 } } : {};
      await respondToCard(host, noticeFacts({ status, notices: ['gap'], ...detail }));
      assert.equal(host.nodes.get('warning').hidden, true);
      assert.equal(host.nodes.get('planStatus').textContent, 'Steps unverified');
      if (status === 'interrupted') {
        assert.equal(host.nodes.get('status').textContent, 'Interrupted');
        assert.match(host.nodes.get('advice').textContent, /may still be running/);
        assert.equal(host.timerCount(60_000), 0);
      }
      assert.doesNotMatch(noticeText(host), /registration|skipped|unavailable/i);
      host.selectLanguage('zh-CN');
      assert.equal(host.nodes.get('planStatus').textContent, '步骤待核实');
      assert.equal(host.nodes.get('refresh').disabled, false);
      assert.equal(noticeCalls(host).length, 0);
      assert.equal(messagesSent(host).length, 0);
    }
  });
}

test('requested v2 card without a candidate falls back to one manual request', async t => {
  for (const facts of [{ notices: ['gap'] }, { notices: ['gap', 'eventTruncated'] }, { waiting: 'userInput' }, {}]) {
    const initial = noticeFacts({ ...facts, autoReportRequested: true });
    const host = await mountProgress(t, initial, chatCapabilities, false, undefined, true);
    await respondToCard(host, noticeFacts());
    assert.equal(noticeText(host), '此卡片当前无法自动汇报。');
    await noticeCycle(host, { status: 'completed' });
    assert.equal(noticeText(host), '此卡片当前无法自动汇报。');
    assert.equal(host.nodes.get('viewResult').hidden, false);
    assert.equal(host.nodes.get('messageRefreshArea').hidden, true);
    assert.equal(noticeCalls(host).length, 0);
    assert.equal(messagesSent(host).length, 0);
  }
});

for (const phase of ['open', 'first read']) {
  test('report prefix proof gates registration at ' + phase, async t => {
    for (const [eligible, extra] of [
      [true, {}], [false, { reportPrefixVerified: undefined }], [false, { reportPrefixVerified: 1 }],
      [false, { notices: ['gap', 'eventMore'] }], [true, { notices: ['gap', 'eventTruncated'] }],
      [false, { notices: ['gap', 'eventTruncated'], reportPrefixVerified: undefined }],
      [false, { notices: ['gap', 'conflictingStatus'] }], [false, { notices: ['gap', 'unknown'] }],
      [false, { nativeError: true }], [false, { waiting: 'userInput' }], [false, { pendingApprovals: 1 }],
      [false, { activeTurnVerified: false }], [phase === 'first read', { status: 'completed' }]
    ]) {
      const gap = { notices: ['gap'], reportPrefixVerified: true, ...extra };
      if (gap.reportPrefixVerified === undefined) delete gap.reportPrefixVerified;
      const initial = noticeOpening();
      if (phase === 'open') Object.assign(initial.structuredContent, gap);
      const host = await mountProgress(t, initial, chatCapabilities, false, undefined, true);
      await respondToCard(host, noticeFacts(phase === 'open' ? {} : gap));
      assert.equal(noticeCalls(host).length, eligible ? 1 : 0, JSON.stringify(extra));
      assert.equal(messagesSent(host).length, 0);
      if (phase === 'first read' && gap.notices.length === 1 && gap.notices[0] === 'gap' && gap.reportPrefixVerified !== true) {
        host.expireTimer(250);
        await uiTick();
        await respondToCard(host, noticeFacts(gap));
        assert.equal(noticeCalls(host).length, 0);
        assert.equal(host.timerCount(250), 0);
      }
      if (eligible) {
        assert.equal(noticeCalls(host)[0].params.arguments.operation, 'arm');
        assert.equal(noticeText(host), '正在准备汇报请求…');
      } else if (!gap.reportPrefixVerified) {
        assert.equal(noticeText(host), '此卡片当前无法自动汇报。');
        assert.equal(host.nodes.get('refresh').disabled, false);
      }
    }
  });
}

test('automatic mode needs the v2 template, matching metadata, live activity, extended messaging and no blockers', async t => {
  for (const mode of ['legacy', 'manual', 'missing', 'version', 'ref', 'no text', 'no capabilities', 'unverified terminal', 'pending', 'error', 'arm timeout']) {
    const initial = mode === 'manual' ? noticeFacts() : noticeOpening();
    if (mode === 'missing') delete initial._meta;
    if (mode === 'version') initial.structuredContent.report.version = 2;
    if (mode === 'ref') initial._meta['codexBridge/reportOffer'].ref = webcrypto.randomUUID();
    const capabilities = mode === 'no text' ? { experimental: chatCapabilities.experimental } :
      mode === 'no capabilities' ? {} : chatCapabilities;
    const host = await mountProgress(t, initial, capabilities, false, undefined, mode !== 'legacy');
    await respondToCard(host, noticeFacts(mode === 'unverified terminal' ? { status: 'completed', terminalUnconfirmed: true } :
      mode === 'pending' ? { waiting: 'userInput' } : mode === 'error' ? { nativeError: true } : {}));
    if (mode === 'arm timeout') { host.expireTimer(25_000); await uiTick(); }
    assert.equal(host.nodes.get('status').getAttribute('data-mount-stage'), 'first-read-applied');
    const expected = ['legacy', 'manual'].includes(mode) ? '仅手动请求' :
      ['unverified terminal', 'error'].includes(mode) ? '' : '此卡片当前无法自动汇报。';
    assert.equal(noticeText(host), expected, mode);
    assert.equal(noticeCalls(host).length, mode === 'arm timeout' ? 1 : 0);
    assert.equal(messagesSent(host).length, 0);
    assert.equal(host.nodes.get('refresh').disabled, false);
  }
});

test('automatic mode needs both messaging capabilities before an offer can arm or recover', async t => {
  const invalidCapabilities = [
    legacyMessageCapabilities,
    { ...legacyMessageCapabilities, experimental: {} },
    ...[true, null, []].map(value => ({ ...legacyMessageCapabilities, experimental: { 'openai/message': value } })),
    { ...chatCapabilities, message: { text: true } }
  ];
  for (const capabilities of invalidCapabilities) {
    const opening = noticeOpening();
    const host = await mountProgress(t, opening, capabilities, false, undefined, true);
    await respondToCard(host, noticeFacts());
    assert.equal(noticeCalls(host).length, 0, JSON.stringify(capabilities));

    const firstRead = latestRequest(host);
    host.setVisibility('hidden');
    host.setOnline(false);
    host.setOnline(true);
    host.setVisibility('visible');
    const recoveryRead = latestRequest(host);
    assert.notEqual(recoveryRead.id, firstRead.id);
    assert.equal(recoveryRead.params.name, 'codex_progress_read');
    host.receive(progressNotification(opening));
    await respondToCard(host, noticeFacts({ status: 'completed', cursor: 'end' }));
    assert.equal(host.nodes.get('status').textContent, '本轮已结束');
    assert.equal(host.nodes.get('refresh').disabled, false);
    assert.equal(host.nodes.get('viewResult').hidden, true);
    assert.equal(noticeCalls(host).length, 0);
    assert.equal(messagesSent(host).length, 0);
  }
});

test('progress v2 keeps uncertain or occupied claims read-only without exposing control replies or retrying', async t => {
  const suppressed = reason => controlReply({ version: 1, state: 'suppressed', reason });
  const mismatch = suppressed('expired');
  mismatch.content[0].text = '{}';
  const rejected = (error, extra = {}) => ({ ...controlReply({ state: 'error', error, ...extra }), isError: true });
  const refusal = rejected({ code: 'scopeRejected', message: noticeOffer });
  const ownerError = { code: 'scopeRejected', message: 'Invalid report owner' };
  const invalidRequest = rejected({ code: 'requestRejected', message: 'Invalid progress report operation' });
  const mixed = rejected(ownerError);
  mixed.content = invalidRequest.content;
  for (const [operation, reply, claimUnknown = false] of [
    // The RPC id matches, but an error body must not identify a different mount.
    ['claim', rejected(ownerError, { mountId: noticeRef }), true],
    ['arm', suppressed('expired')],
    ['arm', suppressed('alreadyArmed'), true],
    ['arm', suppressed('unavailable')],
    ['arm', suppressed('notEligible')],
    ['arm', suppressed('alreadyClaimed'), true],
    ['arm', suppressed('pendingInteraction')],
    ['arm', suppressed('unverifiedTerminal')],
    ['arm', refusal],
    ['arm', invalidRequest],
    ['arm', rejected({ code: 'scopeRejected' })],
    ['arm', rejected({ ...ownerError, message: 42 })],
    ['arm', rejected({ ...ownerError, code: ['scopeRejected'] })],
    ['arm', rejected(null)],
    ['arm', mismatch],
    ['arm', null],
    ['claim', suppressed('pendingInteraction')],
    ['claim', suppressed('unverifiedTerminal')],
    ['claim', suppressed('alreadyClaimed'), true],
    ['claim', suppressed('notEligible')],
    ['claim', suppressed('expired')],
    ['claim', suppressed('alreadyArmed'), true],
    ['claim', suppressed('unavailable'), true],
    ['claim', rejected(ownerError)],
    ['claim', invalidRequest],
    ['claim', rejected({ ...ownerError, attemptId: noticeRef }), true],
    ['claim', rejected({ code: 'bridgeError', message: noticeLease }), true],
    ['claim', mixed, true],
    ['claim', suppressed(noticeLease), true],
    ['claim', suppressed('__proto__'), true]
  ]) {
    const arm = operation === 'arm';
    const host = arm ? await mountProgress(t, noticeOpening(), chatCapabilities, false, undefined, true)
      : (await requestGrant(t)).host;
    if (arm) await respondToCard(host, noticeFacts());
    const { id, params } = latestRequest(host);
    assert.equal(params.arguments.operation, operation);
    await respondToCard(host, reply ?? controlReply({ version: 1, ref: noticeRef, mountId: params.arguments.mountId, state: 'armed' }));
    host.receive({ id, result: suppressed('expired') });
    if (arm) await noticeCycle(host, { status: 'completed' });
    const feedback = () => noticeText(host);
    for (const [locale, copy] of [
      ['zh-CN', claimUnknown ? '此卡片无法确认结果范围或发送资格，请在原对话只读核对。' : '此卡片当前无法自动汇报。'],
      ['en', claimUnknown ? 'This card cannot verify the result scope or send permission. Check the original conversation without resending.' : 'This card cannot report automatically right now.']
    ]) {
      host.selectLanguage(locale);
      assert.equal(feedback(), copy);
      for (const raw of [noticeLease, noticeOffer, noticeRef, fixtureContinuation, '__proto__', ownerError.message,
        invalidRequest.structuredContent.error.message]) assert.ok(!feedback().includes(raw));
    }
    assert.equal(host.nodes.get('viewResult').hidden, claimUnknown);
    if (claimUnknown) await host.click('viewResult');
    assert.equal(noticeCalls(host).length, arm ? 1 : 2);
    assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), arm ? ['arm'] : ['arm', 'claim']);
    assert.equal(messagesSent(host).length, 0);
    assert.equal(host.nodes.get('refresh').disabled, false);
    assert.equal(host.nodes.get('messageRefreshArea').hidden, true);
  }
});

test('a fresh visible read after hiding may confirm the original terminal', async t => {
  for (const first of ['completed', 'inProgress']) {
    const host = await registeredCard(t);
    host.setVisibility('hidden');
    host.setVisibility('visible');
    await noticeCycle(host, { status: first });
    assert.equal(messagesSent(host).length, 0);
    if (first === 'inProgress') {
      assert.equal(noticeCalls(host).length, 1);
      await noticeCycle(host, { status: 'completed' });
    }
    assert.equal(noticeCalls(host).length, 2);
    assert.equal(latestRequest(host).params.arguments.operation, 'claim');
    host.expireTimer(25_000);
    await uiTick();
    assert.equal(host.nodes.get('noticeStatus').textContent, '此卡片无法确认结果范围或发送资格，请在原对话只读核对。');
    assert.equal(host.nodes.get('viewResult').hidden, true);
    assert.equal(messagesSent(host).length, 0);
    assert.equal(host.timerCount(60_000), 0);
  }
});

test('only a matching automatic check can claim after manual refresh, late wake or a native wait', async t => {
  for (const mode of ['manual', 'hidden', 'late', 'conflict', 'approval', 'userInput', 'form']) {
    const host = await registeredCard(t);
    if (mode === 'manual') {
      host.click('messageRefresh');
      assertChatMessage(latestRequest(host), '请汇报这项任务的进度。',
        { version: 1, action: 'refreshProgress', scope: boundProgressScope });
      await respondToCard(host, {});
      host.click('refresh');
      assert.equal(latestRequest(host).params.name, 'codex_progress_read');
      await respondToCard(host, noticeFacts({ status: 'completed' }));
      assert.equal(noticeCalls(host).length, 1);
      await noticeCycle(host, { status: 'completed' }, 250, 250);
    } else if (mode === 'hidden') {
      host.setVisibility('hidden');
      host.advanceTime(65_000);
      host.setVisibility('visible');
      await respondToCard(host, noticeFacts({ status: 'completed' }));
    } else if (mode === 'late' || mode === 'conflict') {
      await noticeCycle(host, { status: 'completed', notices: mode === 'conflict' ? ['conflictingStatus'] : [] },
        mode === 'late' ? 120_000 : 60_000);
    } else {
      await noticeCycle(host, { waiting: mode, pendingApprovals: mode === 'userInput' ? 0 : 1 });
      assert.equal(noticeCalls(host).length, 1);
      assert.equal(noticeText(host), '有原生请求，自动汇报已暂停。');
      await noticeCycle(host, { status: 'completed' });
    }
    assert.equal(noticeCalls(host).length, mode === 'conflict' ? 1 : 2);
    assert.equal(messagesSent(host).length, mode === 'manual' ? 1 : 0);
    if (mode !== 'conflict') {
      const { arguments: { attemptId, mountId, lease } } = latestRequest(host).params;
      assert.equal(mountId, noticeCalls(host)[0].params.arguments.mountId);
      assert.equal(lease, noticeLease);
      await respondToCard(host, controlReply({ version: 1, ref: noticeRef, attemptId, mountId, state: 'granted', terminal: 'completed' }));
      assert.equal(messagesSent(host).length, mode === 'manual' ? 2 : 1);
    }
  }
  const host = await registeredCard(t);
  host.setVisibility('hidden');
  host.advanceTime(65_000);
  host.setVisibility('visible');
  await respondToCard(host, noticeFacts());
  await noticeCycle(host, { status: 'unknown', provisionalTerminal: 'completed', terminalUnconfirmed: true, notices: ['eventMore'] });
  assert.equal(noticeCalls(host).length, 1);
  await noticeCycle(host, { status: 'completed', notices: ['gap'] });
  assert.equal(noticeCalls(host).length, 2);
  assert.equal(messagesSent(host).length, 0);
});

test('failed and interrupted cards request the original result only after a matching terminal grant', async t => {
  for (const status of ['failed', 'interrupted']) {
    for (const matching of [true, false]) {
      const host = await registeredCard(t);
      host.selectLanguage('en');
      await noticeCycle(host, { status: 'inProgress', nativeError: true });
      assert.equal(noticeCalls(host).length, 1);
      await noticeCycle(host, { status, nativeError: status === 'failed', verification: { exitCode: 7 } });
      const { attemptId, mountId } = latestRequest(host).params.arguments;
      assert.equal(latestRequest(host).params.arguments.operation, 'claim');
      await respondToCard(host, controlReply({ version: 1, ref: noticeRef, attemptId, mountId,
        state: 'granted', terminal: matching ? status : 'completed' }));
      assert.equal(messagesSent(host).length, matching ? 1 : 0);
      assert.equal(noticeCalls(host).length, 2);
      if (matching) {
        assertChatMessage(latestRequest(host), 'Please report how this task ended.',
          { version: 1, action: 'reportCompletedTurn', scope: boundProgressScope, ref: noticeRef }, 'Task context');
        await respondToCard(host, {});
        assert.match(noticeText(host), /^The host acknowledged the request/);
      }
    }
  }
});

test('a visibility change during a read leaves terminal reporting for a new visible read', async t => {
  const host = await registeredCard(t);
  host.advanceTime(60_000);
  host.expireTimer(60_000);
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  host.setVisibility('hidden');
  await respondToCard(host, noticeFacts({ status: 'completed' }));
  assert.equal(noticeCalls(host).length, 1);
  assert.equal(host.timerCount(60_000), 0);
  host.advanceTime(65_000);
  host.setVisibility('visible');
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  await respondToCard(host, noticeFacts({ status: 'completed' }));
  assert.equal(noticeCalls(host).length, 2);
  assert.equal(messagesSent(host).length, 0);
});

test('a read response queued before the timeout callback must still meet both notice deadlines', async t => {
  for (const initial of [true, false]) {
    for (const [wall, tick] of [[25_001, 25_001], [25_000, 1], [1, 25_000], [-1, 1], [1, -1], [1, NaN]]) {
      const host = initial
        ? await mountProgress(t, noticeOpening(), chatCapabilities, false, undefined, true)
        : await registeredCard(t);
      if (!initial) {
        host.advanceTime(60_000);
        host.expireTimer(60_000);
      }
      assert.equal(latestRequest(host).params.name, 'codex_progress_read');
      host.adjustWallTime(wall);
      host.adjustMonotonicTime(tick);
      assert.equal(host.timerCount(25_000), 1);
      await respondToCard(host, noticeFacts({ status: initial ? 'inProgress' : 'completed' }));
      assert.equal(host.timerCount(25_000), 0);
      assert.equal(noticeText(host), '此卡片当前无法自动汇报。');
      assert.equal(host.nodes.get('status').textContent, initial ? '执行中' : '本轮已结束');
      assert.equal(host.nodes.get('refresh').disabled, false);
      assert.equal(host.nodes.get('messageRefreshArea').hidden, !initial);
      if (!initial) assert.equal(host.nodes.get('viewResult').hidden, false);
      if (initial) await noticeCycle(host, { status: 'completed' });
      assert.deepEqual(noticeCalls(host).map(m => m.params.arguments.operation), initial ? [] : ['arm']);
      assert.equal(messagesSent(host).length, 0);
      assert.equal(host.timerCount(60_000), 0);
    }
  }
});

test('a visible cycle rounds up both remaining times and waits once for a slightly early timer', async t => {
  const resumed = await registeredCard(t);
  resumed.setVisibility('hidden');
  resumed.adjustWallTime(1);
  resumed.adjustMonotonicTime(0.6);
  resumed.setVisibility('visible');
  assert.equal(resumed.timerCount(59_999), 0);
  assert.equal(resumed.timerCount(60_000), 1);
  await noticeCycle(resumed, { status: 'completed' });
  assert.equal(noticeCalls(resumed).length, 2);
  assert.equal(messagesSent(resumed).length, 0);

  for (const [wallDelay, early] of [[0, 0.4], [0, 2], [4999, 0.4]]) {
    const host = await registeredCard(t);
    const count = host.sent.length;
    const wait = Math.ceil(early);
    host.advanceTime(60_000);
    host.adjustWallTime(wallDelay);
    host.adjustMonotonicTime(-early);
    host.expireTimer(60_000);
    assert.equal(host.sent.length, count);
    assert.equal(host.timerCount(wait), 1);
    host.advanceTime(wait);
    host.expireTimer(wait);
    assert.equal(host.timerCount(wait), 0);
    assert.equal(host.sent.length, count + 1);
    assert.equal(latestRequest(host).params.name, 'codex_progress_read');
    await respondToCard(host, noticeFacts({ status: 'completed' }));
    assert.deepEqual(noticeCalls(host).map(m => m.params.arguments.operation), ['arm', 'claim']);
    assert.equal(messagesSent(host).length, 0);
  }
});

test('an armed timer still early after one wait or outside tolerance skips the read and resumes at normal cadence', async t => {
  for (const [wall, tick, wait, advance, nextStatus] of [
    [0, -0.4, 1, 0, 'completed'], [-2, -0.4, 2, 1, 'inProgress'],
    [0, -2.1, 0, 0, 'completed'], [-3, 0, 0, 0, 'inProgress']
  ]) {
    const host = await registeredCard(t);
    const count = host.sent.length, timers = host.waiterCount;
    host.advanceTime(60_000);
    host.adjustWallTime(wall);
    host.adjustMonotonicTime(tick);
    host.expireTimer(60_000);
    if (wait) {
      assert.equal(host.sent.length, count);
      host.advanceTime(advance);
      host.expireTimer(wait);
    }
    assert.equal(host.sent.length, count);
    assert.equal(host.timerCount(1), 0);
    assert.equal(host.timerCount(2), 0);
    assert.equal(host.timerCount(60_000), 1);
    assert.equal(host.waiterCount, timers);
    assert.deepEqual(noticeCalls(host).map(m => m.params.arguments.operation), ['arm']);
    assert.equal(messagesSent(host).length, 0);

    // The next regular read can confirm the original Turn.
    await noticeCycle(host, { status: nextStatus });
    const newCalls = () => host.sent.slice(count).map(({ message }) => {
      assert.equal(message.method, 'tools/call');
      assert.equal(message.params.arguments.threadId, boundProgressScope.threadId);
      assert.equal(message.params.arguments.turnId, boundProgressScope.turnId);
      return message.params.name;
    });
    const read = 'codex_progress_read', claim = 'codex_progress_report';
    if (nextStatus === 'inProgress') {
      assert.deepEqual(newCalls(), [read]);
      assert.equal(noticeCalls(host).length, 1);
      await noticeCycle(host, { status: 'completed' });
    }
    assert.deepEqual(newCalls(), nextStatus === 'inProgress' ? [read, read, claim] : [read, claim]);
    assert.deepEqual(noticeCalls(host).map(m => m.params.arguments.operation), ['arm', 'claim']);
    assert.equal(host.timerCount(60_000), 0);
    assert.equal(messagesSent(host).length, 0);
  }
});

test('late visible cycles may check the terminal with a fresh bounded request', async t => {
  for (const [wall, tick] of [[0, 0], [4999, 4999.9], [5000, 4999], [4999, 5000]]) {
    const host = await registeredCard(t);
    host.adjustWallTime(wall);
    host.adjustMonotonicTime(tick);
    await noticeCycle(host, { status: 'completed' });
    assert.deepEqual(noticeCalls(host).map(m => m.params.arguments.operation), ['arm', 'claim']);
    assert.equal(messagesSent(host).length, 0);
    assert.equal(host.timerCount(60_000), 0);
  }
});

test('a lost, replaced or late progress grant cannot send or retry', async t => {
  for (const reason of ['hidden', 'teardown', 'timeout', 'late', 'manual refused', 'different owner', 'different attempt', 'mixed content', 'suppressed']) {
    const { host, grant, id } = await requestGrant(t);
    if (reason === 'hidden') { host.setVisibility('hidden'); host.setVisibility('visible'); }
    if (reason === 'manual refused') {
      assert.equal(host.nodes.get('refresh').disabled, true);
      const count = host.sent.length;
      await host.click('refresh', false);
      await host.click('refresh');
      assert.equal(host.sent.length, count);
    }
    if (reason === 'teardown') host.receive({ method: 'ui/resource-teardown', id: 'closing' });
    if (reason === 'timeout') host.expireTimer(25_000);
    if (reason === 'late') host.advanceTime(25_001);
    const wrong = { ...grant.structuredContent };
    if (reason === 'different owner') wrong.mountId = webcrypto.randomUUID();
    if (reason === 'different attempt') wrong.attemptId = webcrypto.randomUUID();
    const result = reason === 'suppressed' ? controlReply({ version: 1, state: 'suppressed', reason: 'alreadyClaimed' })
      : reason === 'manual refused' ? { ...controlReply({ state: 'error',
        error: { code: 'scopeRejected', message: 'Invalid report owner' } }), isError: true }
        : controlReply(wrong);
    if (reason === 'mixed content') result.content[0].text = '{}';
    host.receive({ id, result });
    await uiTick();
    host.receive({ id, result: grant });
    await uiTick();
    assert.equal(messagesSent(host).length, 0, reason);
    assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'claim'], reason);
    if (reason !== 'teardown') assert.equal(host.nodes.get('refresh').disabled, false);
  }
  const { host, id, grant } = await requestGrant(t);
  assert.equal(host.nodes.get('refresh').disabled, true);
  const count = host.sent.length;
  await host.click('refresh', false);
  await host.click('refresh');
  assert.equal(host.sent.length, count);
  host.receive({ id, result: grant });
  await uiTick();
  assert.equal(messagesSent(host).length, 1);
  assertChatMessage(latestRequest(host), '请汇报这项任务的执行结果。',
    { version: 1, action: 'reportCompletedTurn', scope: boundProgressScope, ref: noticeRef }, '任务关联');
  await respondToCard(host, {});
  host.receive({ id, result: grant });
  await uiTick();
  assert.equal(messagesSent(host).length, 1);
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'claim']);
});

// Existing rendering and interaction cases start after a successful round trip with unchanged facts.
async function openProgress(t, origin, initial = progressResult(), hostCapabilities) {
  const host = await mountProgress(t, initial, hostCapabilities, false, origin);
  const { message } = host.sent[2];
  assert.equal(message.method, 'tools/call');
  assert.equal(message.params.name, 'codex_progress_read');
  assert.equal(host.nodes.get('refresh').disabled, true);
  host.receive({ id: message.id, result: initial });
  await uiTick();
  assert.equal(host.sent.length, 3);
  assert.equal(host.nodes.get('refresh').disabled, false);
  return host;
}

test('a remounted progress card checks the original Turn once before exposing actions', async t => {
  const initial = progressResult({ plan: progressIntentPlan, elapsedMsAtRead: 7000 });
  const completed = progressResult({ status: 'completed', durationMs: 4200, durationSource: 'native' });
  for (const hidden of [false, true]) {
    const host = await mountProgress(t, initial, chatCapabilities, hidden);
    const n = key => host.nodes.get(key);
    assert.match(n('alerts').textContent, /历史快照.*当前状态未核实/);
    assert.notEqual(n('status').textContent, '执行中');
    assert.equal(n('stageSection').hidden, true);
    assert.equal(n('elapsedRow').hidden, true);
    assert.equal(n('plan').children.length, 3);
    assert.doesNotMatch(n('plan').textContent, /执行中/);
    assert.equal(n('planCount').hidden, true);
    assert.equal(host.timerCount(60000), 0);
    for (const name of ['interrupt', 'interruptConfirm', 'supplement', 'handlePending', 'nextStep', 'continueTask']) {
      assert.equal(n(name).hidden, true);
      await host.click(name);
    }
    host.receive(progressNotification(completed));
    if (hidden) assert.equal(host.sent.length, 2);
    host.setVisibility('visible');
    host.setVisibility('visible');
    await host.click('refresh');
    assert.equal(host.sent.length, 3);
    const { message } = host.sent[2];
    assert.equal(message.method, 'tools/call');
    assert.deepEqual(JSON.parse(JSON.stringify(message.params)), { name: 'codex_progress_read',
      arguments: { ...boundProgressScope, cursor: 'first-cursor', continuation: fixtureContinuation } });
    host.advanceTime(3000);
    host.receive({ id: message.id, result: completed });
    await uiTick();
    assert.equal(n('status').textContent, '本轮已结束');
    assert.equal(n('elapsed').textContent, '4.2 秒');
    assert.match(n('lastRead').textContent, /初始读取$/);
    assert.equal(n('viewResult').hidden, false);
    host.receive(progressNotification(initial));
    await host.click('interrupt');
    await host.click('interruptConfirm');
    assert.equal(n('status').textContent, '本轮已结束');
    assert.equal(host.timerCount(60000), 0);
    assert.equal(host.sent.length, 3);
    host.hide();
  }
});

test('terminal snapshots require a read even when hidden and never authorize stale follow-ups', async t => {
  const initial = progressResult({ status: 'completed', durationMs: 4500, durationSource: 'native', plan: progressIntentPlan });
  const host = await mountProgress(t, initial, chatCapabilities, true);
  const n = key => host.nodes.get(key);
  assert.match(n('alerts').textContent, /历史快照.*已完成/);
  assert.equal(n('elapsed').textContent, '4.5 秒');
  assert.equal(n('nextStep').hidden, true);
  host.advanceTime(120000);
  host.setVisibility('visible');
  const { message } = host.sent[2];
  assert.equal(message.params.name, 'codex_progress_read');
  host.receive({ id: message.id, result: initial });
  await uiTick();
  assert.equal(n('nextStep').hidden, false);
  assert.equal(n('elapsed').textContent, '4.5 秒');
  assert.equal(host.timerCount(60000), 0);
  await refreshProgressCard(host, { waiting: 'approval' });
  assert.equal(n('status').textContent, '状态待核实');
  assert.equal(host.timerCount(60000), 0);
  assert.match(n('elapsedLabel').textContent, /历史耗时.*已完成/);
  assert.equal(n('elapsed').textContent, '4.5 秒');
  await refreshProgressCard(host, { status: 'interrupted' });
  assert.match(n('alerts').textContent, /终态不一致/);
  for (const key of ['handlePending', 'continueTask', 'nextStep', 'interrupt']) {
    assert.equal(n(key).hidden, true);
    await host.click(key);
  }
  assert.ok(host.sent.slice(2).every(({ message }) => message.params.name === 'codex_progress_read'));
});

test('a terminal conflict on the first read stops scheduling but keeps manual reconciliation', async t => {
  const initial = progressResult({ status: 'completed', durationMs: 4500, durationSource: 'native', plan: progressIntentPlan });
  for (const reply of [{ status: 'failed' }, { status: 'unknown', notices: ['conflictingStatus'] }]) {
    const host = await mountProgress(t, initial, chatCapabilities);
    const n = key => host.nodes.get(key);
    host.receive({ id: host.sent[2].message.id, result: progressResult({ ...reply, cursor: 'conflict' }) });
    await uiTick();
    const checkConflict = () => {
      assert.equal(n('status').textContent, '状态待核实');
      assert.match(n('alerts').textContent, /终态不一致/);
      assert.equal(n('elapsedRow').hidden, true);
      assert.equal(n('terminalHistory').hidden, true);
      assert.equal(host.nodes.has('autoRefresh'), false);
      assert.equal(host.timerCount(60000), 0);
      assert.equal(n('refresh').disabled, false);
      assert.equal(n('inspect').hidden, false);
      assert.equal(n('messageRefresh').disabled, true);
    };
    checkConflict();
    for (const key of ['interrupt', 'interruptConfirm', 'supplement', 'handlePending', 'continueTask', 'nextStep', 'viewResult']) {
      assert.equal(n(key).hidden, true);
      await host.click(key);
    }
    for (let i = 0; i < 3; i++) {
      host.setVisibility('hidden');
      host.advanceTime(60000);
      host.setVisibility('visible');
      checkConflict();
      assert.equal(host.sent.length, 3);
    }
    await refreshProgressCard(host, { status: 'completed', durationMs: 4500, durationSource: 'native' });
    assert.equal(host.sent.length, 4);
    assert.deepEqual(JSON.parse(JSON.stringify(host.sent[3].message.params)),
      { name: 'codex_progress_read', arguments: { ...boundProgressScope, cursor: 'conflict', continuation: fixtureContinuation } });
    checkConflict();
    host.hide();
  }
});

test('scheduled reads drain conflict pages and still recheck a provisional terminal', async t => {
  const conflict = { status: 'unknown', notices: ['conflictingStatus'] };
  const host = await mountProgress(t, progressResult(conflict));
  host.receive({ id: host.sent[2].message.id, result: progressResult({
    status: 'unknown', notices: ['conflictingStatus', 'eventMore'], cursor: 'unread'
  }) });
  await uiTick();
  assert.equal(host.timerCount(60000), 1);
  host.advanceTime(60000);
  host.expireTimer(60000);
  const { message } = host.sent[3];
  assert.deepEqual(JSON.parse(JSON.stringify(message.params)),
    { name: 'codex_progress_read', arguments: { ...boundProgressScope, cursor: 'unread', continuation: fixtureContinuation } });
  host.receive({ id: message.id, result: progressResult(conflict) });
  await uiTick();
  assert.equal(host.nodes.get('status').textContent, '状态待核实');
  assert.equal(host.timerCount(60000), 0);
  host.hide();

  const pending = await openProgress(t, undefined, progressResult({
    status: 'unknown', terminalUnconfirmed: true, provisionalTerminal: 'completed'
  }));
  assert.equal(pending.timerCount(60000), 1);
  pending.advanceTime(60000);
  pending.expireTimer(60000);
  pending.receive({ id: pending.sent[3].message.id, result: progressResult({
    status: 'completed', durationMs: 4500, durationSource: 'native'
  }) });
  await uiTick();
  assert.equal(pending.nodes.get('status').textContent, '本轮已结束');
  assert.equal(pending.nodes.get('elapsed').textContent, '4.5 秒');
  assert.equal(pending.timerCount(60000), 0);
  pending.hide();
});

test('progress failed or unverifiable first checks keep the snapshot read-only until a bound retry', async t => {
  const initial = progressResult({ waiting: 'approval' });
  const legacy = progressResult();
  delete legacy.structuredContent.activeTurnVerified;
  for (const [reply, reason] of [
    [null, /刷新超时，进度待核实/], [{ error: { code: -32601 } }, /不支持进度刷新/],
    [{ result: { isError: true, structuredContent: { state: 'error', error: { message: 'Native connection not ready' } } } }, /刷新失败，进度待核实.*原生连接不可用/],
    [{ result: legacy }, /当前状态未核实/],
    [{ result: progressResult({ deviceId: 'c'.repeat(64) }) }, /接入不再匹配/]
  ]) {
    const host = await mountProgress(t, initial, chatCapabilities);
    const n = key => host.nodes.get(key);
    assert.equal(n('waitHint').hidden, true);
    const { id } = host.sent[2].message;
    if (reply) host.receive({ id, ...reply });
    else host.expireTimer(25000);
    await uiTick();
    host.receive({ id, result: initial });
    assert.match(n('status').textContent + n('alerts').textContent, reason);
    assert.equal(n('lastRead').textContent, '尚无已核实的查询结果。');
    for (const key of ['handlePending', 'interrupt', 'interruptConfirm', 'supplement']) {
      assert.equal(n(key).hidden, true);
      await host.click(key);
    }
    assert.equal(host.sent.length, 3);
    if (reply?.result !== legacy) assert.equal(host.timerCount(60000), 0);
    if (reply?.result?.structuredContent?.deviceId === 'c'.repeat(64)) {
      assert.equal(n('refresh').disabled, true);
    } else {
      assert.equal(n('inspect').hidden, reply?.result !== legacy);
      await refreshProgressCard(host, {});
      assert.equal(n('interrupt').hidden, false);
      await refreshProgressCard(host, { waiting: 'approval' });
      assert.equal(n('handlePending').hidden, false);
    }
    host.hide();
  }
});

test('mount checks only retry expired nonterminal checkpoints and retain the exact binding', async t => {
  const expired = { isError: true, structuredContent: { state: 'error',
    error: { code: 'scopeRejected', message: 'Progress continuation expired' } } };
  const task = { projectId: 'demo', taskKey: 'read', bindingRevision: 3 };
  for (const facts of [{}, { status: 'completed' }, { status: 'unknown', terminalUnconfirmed: true }]) {
    const host = await mountProgress(t, progressResult({ ...facts, task }), chatCapabilities);
    const first = host.sent[2].message;
    assert.deepEqual(JSON.parse(JSON.stringify(first.params.arguments)),
      { ...boundProgressScope, task, cursor: 'first-cursor', continuation: fixtureContinuation });
    host.receive({ id: first.id, result: expired });
    await uiTick();
    if (!facts.status) {
      const retry = host.sent[3].message;
      assert.deepEqual(JSON.parse(JSON.stringify(retry.params)),
        { name: 'codex_progress_read', arguments: { ...boundProgressScope, task } });
      host.receive({ id: retry.id, result: expired });
      await uiTick();
    }
    assert.equal(host.sent.length, facts.status ? 3 : 4);
    assert.equal(host.nodes.get('refresh').disabled, true);
    assert.equal(host.nodes.get('interrupt').hidden, true);
    assert.equal(host.timerCount(60000), 0);
  }
});

test('only an expired same-scope checkpoint retains the terminal snapshot without retry or actions', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const codec = progressContinuations();
  const scope = { ...progressScope, ...progressBinding };
  const cursor = 'terminal-cursor';
  const terminal = { status: 'completed', durationMs: 4500, durationSource: 'native' };
  const continuation = codec.seal(scope, cursor, { eventCursor: cursor, terminal });
  const initial = progressResult({ ...terminal, cursor, continuation, plan: progressIntentPlan, verification: { exitCode: 0 } });
  now += 1_800_001;
  assert.throws(() => codec.open(continuation, scope, cursor), /Progress continuation expired/);
  const rejection = message => ({ isError: true, structuredContent: { state: 'error', error: { code: 'scopeRejected', message } } });
  const expired = rejection('Progress continuation expired');
  for (const result of [expired, rejection('Stale epoch'), rejection('Invalid progress continuation'),
    progressResult({ deviceId: 'c'.repeat(64) }), progressResult({ admissionGeneration: 'changed' })]) {
    const host = await mountProgress(t, initial, chatCapabilities);
    const n = key => host.nodes.get(key);
    const { message } = host.sent[2];
    assert.deepEqual(JSON.parse(JSON.stringify(message.params)),
      { name: 'codex_progress_read', arguments: { ...boundProgressScope, cursor, continuation } });
    host.receive({ id: message.id, result });
    await uiTick();
    assert.equal(n('status').textContent, '卡片已失效');
    assert.equal(n('lastRead').textContent, '尚无已核实的查询结果。');
    for (const key of ['metrics', 'timing', 'planSection']) {
      assert.equal(n(key).hidden, result !== expired, key);
    }
    assert.equal(n('verificationSection').hidden, true);
    if (result === expired) {
      assert.equal(n('warning').hidden, false);
      assert.match(n('alerts').textContent, /历史快照.*已完成.*历史读取已过期.*当前状态未核实/);
      assert.equal(n('elapsedRow').hidden, false);
      assert.match(n('elapsedLabel').textContent, /历史快照.*已完成/);
      assert.equal(n('elapsed').textContent, '4.5 秒');
      assert.match(n('planLabel').textContent, /本轮步骤历史.*完成情况待核实/);
      assert.match(n('plan').textContent, /Confirm supported data fields/);
      assert.equal(n('planProgress').hidden, true);
      assert.match(n('verification').textContent, /此前观察到的命令退出码 0/);
      assert.equal(n('noReplay').hidden, false);
      assert.match(n('noReplay').textContent, /请勿重复派发.*只读核对原轮次/);
      assert.doesNotMatch(n('noReplay').textContent, /刷新/);
      host.selectLanguage('en');
      assert.match(n('alerts').textContent, /Historical snapshot.*Completed.*Current state unverified/);
      assert.match(n('noReplay').textContent, /read-only check of the original turn/);
    } else {
      assert.doesNotMatch(n('alerts').textContent, /历史快照|已完成/);
      assert.equal(n('terminalHistory').hidden, true);
      assert.equal(n('elapsedRow').hidden, true);
      assert.equal(n('plan').children.length, 0);
      assert.doesNotMatch(n('verification').textContent, /退出码/);
    }
    assert.equal(n('actionArea').hidden, true);
    assert.equal(n('messageRefresh').disabled, true);
    assert.equal(n('refresh').disabled, true);
    for (const key of ['refresh', 'messageRefresh', 'viewResult', 'nextStep', 'continueTask', 'interrupt']) await host.click(key);
    host.setVisibility('hidden');
    host.advanceTime(180000);
    host.setVisibility('visible');
    assert.equal(host.timerCount(60000), 0);
    assert.equal(host.sent.length, 3);
    host.hide();
  }
});

test('progress action intents require extended messaging, trusted clicks, and fixed admission scope', async t => {
  const deviceId = 'a'.repeat(64), admissionGeneration = 'generation-1';
  const facts = progressResult({ deviceId, admissionGeneration });
  const fallback = await openProgress(t, undefined, facts, { message: { image: {} } });
  assert.equal(fallback.nodes.get('supplement').hidden, true);
  assert.match(fallback.nodes.get('actionStatus').textContent, /顶部刷新.*原任务/);
  const host = await openProgress(t, undefined, facts, chatCapabilities);
  assert.equal(host.nodes.get('supplement').hidden, false);
  host.nodes.get('supplementText').value = 'Check the existing output';
  await host.click('supplement', false);
  assert.equal(host.sent.length, 3);
  assert.equal(host.nodes.get('supplementText').hidden, true);
  await host.click('supplement');
  assert.equal(host.nodes.get('supplementText').hidden, false);
  await host.click('supplementCancel');
  assert.equal(host.nodes.get('supplementText').value, 'Check the existing output');
  await host.click('supplement');
  const sent = host.click('supplementSend');
  const message = host.sent.at(-1).message;
  assert.equal(message.method, 'ui/message');
  assertChatMessage(message, '请将以下补充指令转达给 Codex：\nCheck the existing output',
    { version: 1, action: 'supplement', scope: { ...progressScope, expectedDeviceId: deviceId,
      expectedAdmissionGeneration: admissionGeneration } });
  await host.click('supplementSend');
  assert.equal(host.sent.length, 4);
  host.receive({ id: message.id, result: {} });
  await sent;
  assert.match(host.nodes.get('actionStatus').textContent, /^已提交补充指令$/);
  await host.click('interrupt');
  assert.equal(host.sent.length, 4);
  assert.equal(host.nodes.get('interruptConfirm').hidden, false);
  await host.click('interruptCancel');
  await host.click('interruptConfirm');
  assert.equal(host.sent.length, 4);
  await host.click('interrupt');
  const interrupt = host.click('interruptConfirm');
  assertChatMessage(latestRequest(host), '请中断这项任务。', { version: 1, action: 'interrupt',
    scope: { ...progressScope, expectedDeviceId: deviceId, expectedAdmissionGeneration: admissionGeneration } });
  host.expireTimer(25000);
  await interrupt;
  assert.equal(host.sent.length, 5);
  assert.match(host.nodes.get('actionStatus').textContent, /送达状态未知/);
  await host.click('interrupt');
  await host.click('interruptConfirm');
  assert.equal(host.sent.length, 5);
  const refreshing = host.click('refresh');
  const read = host.sent.at(-1).message;
  assert.equal(read.params.arguments.expectedAdmissionGeneration, admissionGeneration);
  assert.equal(read.params.arguments.expectedDeviceId, deviceId);
  host.receive({ id: read.id, result: { structuredContent: { ...facts.structuredContent, admissionGeneration: 'generation-2' } } });
  await refreshing;
  assert.equal(host.nodes.get('refresh').disabled, true);
  assert.equal(host.nodes.get('supplement').hidden, true);
});

test('progress actions expose pending, terminal and read-only recovery without direct native writes', async t => {
  const scoped = { deviceId: 'a'.repeat(64), admissionGeneration: 'generation-1' };
  const capabilities = chatCapabilities;
  for (const [facts, button, english, chinese] of [
    [{ waiting: 'approval' }, 'handlePending', 'Please check what needs my attention.', '请查看有哪些事项需要我处理。'],
    [{ status: 'completed' }, 'viewResult', 'Please show the result of this task.', '请汇报这项任务的结果。'],
    [{ status: 'interrupted' }, 'continueTask', 'Please check whether this task can continue.', '请确认这项任务能否继续。'],
    [{ status: 'completed', plan: [{ step: 'Remaining', status: 'pending' }] }, 'nextStep',
      'Please review the next step for this task.', '请确认这项任务的下一步。'],
    [{ status: 'failed' }, 'viewResult', 'Please show the result of this task.', '请汇报这项任务的结果。'],
    [{ nativeError: true }, 'inspectFailure', 'Please check what went wrong with this task.', '请查看这项任务失败或异常的原因。'],
    [{ status: 'unknown', notices: ['threadFault'] }, 'inspect', 'Please check this task’s history.', '请查看这项任务的历史。']
  ]) {
    for (const [language, visible] of [['en', english], ['zh-CN', chinese]]) {
      const host = await openProgress(t, undefined, progressResult({ ...scoped, ...facts }), capabilities);
      host.selectLanguage(language);
      assert.equal(host.nodes.get(button).hidden, false);
      assert.equal(host.nodes.get('supplement').hidden, true);
      const sending = host.click(button);
      if (button === 'viewResult') await confirmManualResultRead(host, facts.status, scoped);
      assertChatMessage(latestRequest(host), visible, { version: 1, action: button === 'viewResult' ? 'refreshProgress' : button, scope: {
        ...progressScope, expectedDeviceId: scoped.deviceId, expectedAdmissionGeneration: scoped.admissionGeneration
      } });
      host.receive({ id: 'close', method: 'ui/resource-teardown' });
      await sending;
      assert.deepEqual(host.sent.map(entry => entry.message.method), ['ui/initialize', 'ui/notifications/initialized', 'tools/call',
        ...(button === 'viewResult' ? ['tools/call', 'tools/call'] : []), 'ui/message', undefined]);
      assert.equal(host.nodes.get(button).hidden, true);
    }
  }
});

test('progress sends an English supplement verbatim and leaves native writes to the confirmation flow', async t => {
  const host = await openProgress(t, undefined, noticeFacts(), chatCapabilities);
  host.selectLanguage('en');
  const instruction = 'Check the original log.\nAsk before running any command.';
  await host.click('supplement');
  host.nodes.get('supplementText').value = instruction;
  const supplement = host.click('supplementSend');
  assertChatMessage(latestRequest(host), 'Please pass this instruction to Codex:\n' + instruction,
    { version: 1, action: 'supplement', scope: boundProgressScope });
  await respondToCard(host, { isError: true });
  await supplement;
  assert.equal(host.nodes.get('supplementText').value, instruction);
  await host.click('supplementCancel');
  await host.click('interrupt');
  assert.equal(messagesSent(host).length, 1);
  const interruption = host.click('interruptConfirm');
  assertChatMessage(latestRequest(host), 'Please interrupt this task.',
    { version: 1, action: 'interrupt', scope: boundProgressScope });
  await respondToCard(host, {});
  await interruption;
  assert.deepEqual(uiToolNames(host), ['codex_progress_read']);
});

test('progress chat scope stays with its own card and rejects a cross-card read or forged message', async t => {
  const task = { projectId: 'fixture/project', taskKey: 'first', bindingRevision: 1 };
  const first = noticeFacts({ task });
  const other = noticeFacts({ task: { ...task, taskKey: 'other' }, scope: { ...progressScope, turnId: 'other' } });
  const left = await openProgress(t, undefined, first, chatCapabilities);
  const right = await openProgress(t, undefined, other, chatCapabilities);
  const sending = left.click('messageRefresh');
  const otherSending = right.click('messageRefresh');
  const message = latestRequest(left);
  assertChatMessage(message, '请汇报这项任务的进度。', { version: 1, action: 'refreshProgress', scope: boundProgressScope, task });
  const otherMessage = latestRequest(right);
  assertChatMessage(otherMessage, '请汇报这项任务的进度。', { version: 1, action: 'refreshProgress',
    scope: { ...boundProgressScope, turnId: 'other' }, task: { ...task, taskKey: 'other' } });
  right.receive(message);
  right.receive(progressNotification(first));
  right.receive({ id: otherMessage.id, result: {} }, { source: {} });
  await respondToCard(left, {});
  await sending;
  assert.notEqual(right.nodes.get('messageRefreshStatus').textContent, left.nodes.get('messageRefreshStatus').textContent);
  assert.equal(right.nodes.get('messageRefresh').disabled, true);
  await respondToCard(right, {});
  await otherSending;
  const refreshing = right.click('refresh');
  await respondToCard(right, { structuredContent: { ...other.structuredContent, task } });
  await refreshing;
  assert.equal(right.nodes.get('messageRefresh').disabled, true);
  await right.click('messageRefresh');
  assert.equal(messagesSent(right).length, 1);
  assert.equal(messagesSent(left).length, 1);
});

test('view result requests only the original outcome and distinguishes ambiguous receipt from chat reporting', async t => {
  for (const locale of ['en', 'zh-CN']) {
    const host = await openProgress(t, undefined, progressResult({ status: 'completed' }), chatCapabilities);
    host.selectLanguage(locale);
    const viewing = host.click('viewResult');
    await confirmManualResultRead(host);
    assertChatMessage(latestRequest(host), locale === 'en' ? 'Please show the result of this task.' : '请汇报这项任务的结果。',
      { version: 1, action: 'refreshProgress', scope: boundProgressScope });
    await respondToCard(host, { isError: false });
    await viewing;
    assert.match(host.nodes.get('noticeStatus').textContent, /^(The host acknowledged the request|宿主已确认收到请求)/);
    assert.equal(messagesSent(host).length, 1);
    await host.click('messageRefresh');
    await host.click('viewResult');
    assert.equal(messagesSent(host).length, 1);
    assert.equal(host.nodes.get('messageRefreshArea').hidden, true);
    assert.equal(host.nodes.get('viewResult').hidden, true);
    assert.equal(host.nodes.get('refresh').disabled, false);
    const uncertain = await openProgress(t, undefined, progressResult({ status: 'completed' }), chatCapabilities);
    uncertain.selectLanguage(locale);
    const pending = uncertain.click('viewResult');
    await confirmManualResultRead(uncertain);
    await respondToCard(uncertain, { isError: false, unknown: true });
    await pending;
    assert.match(uncertain.nodes.get('noticeStatus').textContent, /unknown|未知/i);
    assert.equal(uncertain.nodes.get('viewResult').hidden, true);
    assert.equal(uncertain.nodes.get('refresh').disabled, false);
  }
});

test('result click rechecks the original Turn across views before, during and after a claim', async t => {
  const task = { projectId: 'fixture', taskKey: 'shared', bindingRevision: 1 };
  for (const order of ['before click', 'while checking', 'after sending']) {
    const original = await registeredCard(t, { task });
    const second = await openProgress(t, undefined, noticeFacts({ task }), chatCapabilities);
    await refreshProgressCard(second, { status: 'completed', task, pendingApprovals: 0, cursor: 'second-terminal' });
    assert.equal(second.nodes.get('viewResult').hidden, false);
    const claimOriginal = async (occupied = false) => {
      await noticeCycle(original, { status: 'completed', task });
      const { version, ref, mountId, attemptId, operation } = latestRequest(original).params.arguments;
      assert.equal(operation, 'claim');
      if (occupied) {
        await respondToCard(original, controlReply({ version: 1, state: 'suppressed', reason: 'alreadyClaimed' }));
        assert.equal(messagesSent(original).length, 0);
        return;
      }
      await respondToCard(original, controlReply({ version, ref, mountId, attemptId, state: 'granted', terminal: 'completed' }));
      assert.equal(messagesSent(original).length, 1);
      await respondToCard(original, {});
    };
    if (order === 'before click') await claimOriginal();
    const checking = second.click('viewResult');
    const read = latestRequest(second);
    assert.deepEqual(JSON.parse(JSON.stringify(read.params)), { name: 'codex_progress_read', arguments: {
      ...boundProgressScope, task, verifyTaskBinding: true, cursor: 'second-terminal', continuation: fixtureContinuation
    } });
    assert.equal(second.nodes.get('viewResult').disabled, true);
    await second.click('viewResult');
    await second.click('refresh');
    assert.equal(latestRequest(second).id, read.id);
    assert.equal(messagesSent(second).length, 0);
    if (order === 'while checking') await claimOriginal();
    await confirmManualResultRead(second, 'completed', { task, ...(order !== 'after sending' && { reportClaimed: true }) });
    if (order === 'after sending') {
      assertChatMessage(latestRequest(second), '请汇报这项任务的结果。',
        { version: 1, action: 'refreshProgress', scope: boundProgressScope, task });
      await respondToCard(second, {});
      await claimOriginal(true);
    } else {
      assert.equal(second.nodes.get('noticeStatus').textContent, '已领取发送许可，请在原对话核对结果。');
      assert.equal(second.nodes.get('refresh').disabled, false);
    }
    await checking;
    second.receive({ id: read.id, result: noticeFacts({ status: 'completed', task }) });
    await second.click('viewResult');
    assert.equal(messagesSent(second).length, order === 'after sending' ? 1 : 0);
    assert.equal(second.nodes.get('viewResult').hidden, true);
    assert.equal(second.timerCount(60_000), 0);
    assert.deepEqual(noticeCalls(second), []);
  }
});

test('result click stops on mismatched, unread, expired and unverified evidence without retrying', async t => {
  const task = { projectId: 'fixture', taskKey: 'same', bindingRevision: 1 };
  const original = noticeFacts({ status: 'completed', task, durationMs: 82, durationSource: 'native' });
  const facts = extra => noticeFacts({ status: 'completed', task, ...extra });
  const unlinked = noticeFacts({ status: 'completed' });
  for (const reply of [facts({ reportClaimed: true, deviceId: 'a'.repeat(64) }), facts({ admissionGeneration: 'other' }),
    ...Object.keys(progressScope).map(field => facts({ scope: { ...progressScope, [field]: 'other' } })),
    facts({ task: { ...task, bindingRevision: 2 } }), unlinked, facts({ status: 'interrupted' }),
    facts({ status: 'unknown', state: 'unverified' }), facts({ notices: ['eventMore'], reportClaimed: true }),
    facts({ terminalUnconfirmed: true }), facts({ notices: ['gap'] }), facts({ pendingApprovals: 1 }),
    facts({ reportClaimed: 'true' }), facts({ activeTurnVerified: 'false' }),
    facts({ durationMs: 83, durationSource: 'native' }),
    { isError: true, structuredContent: { state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' } } },
    { isError: true }, 'timeout', 'late', 'hidden']) {
    const host = await openProgress(t, undefined, original, chatCapabilities);
    const count = host.sent.length;
    const checking = host.click('viewResult');
    assert.equal(host.sent.length, count + 1);
    if (reply === 'timeout') host.expireTimer(25_000);
    else {
      if (reply === 'late') host.advanceTime(25_000);
      if (reply === 'hidden') { host.setVisibility('hidden'); host.setVisibility('visible'); }
      await respondToCard(host, typeof reply === 'string' ? facts({}) : reply);
    }
    await checking;
    assert.equal(host.nodes.get('noticeStatus').textContent, '此卡片无法确认结果范围或发送资格，请在原对话只读核对。');
    host.selectLanguage('en');
    assert.match(host.nodes.get('noticeStatus').textContent, /cannot verify the result scope or send permission/);
    assert.equal(host.nodes.get('refresh').disabled, false);
    assert.equal(host.nodes.get('viewResult').hidden, true);
    await host.click('viewResult');
    assert.equal(host.sent.length, count + 1);
    assert.deepEqual(messagesSent(host), []);
    assert.deepEqual(noticeCalls(host), []);
    const reconciling = host.click('refresh');
    assert.equal(latestRequest(host).params.arguments.verifyTaskBinding, true);
    await respondToCard(host, facts({}));
    await reconciling;
    assert.equal(host.nodes.get('viewResult').hidden, false);
    assert.deepEqual(messagesSent(host), []);
  }

  const { deviceId, admissionGeneration, ...unboundFacts } = noticeFacts({ status: 'completed' }).structuredContent;
  const unbound = await openProgress(t, undefined, { structuredContent: unboundFacts }, chatCapabilities);
  const count = unbound.sent.length;
  await unbound.click('viewResult');
  assert.equal(unbound.sent.length, count);
});

test('result click preserves manual reporting of verified failed and interrupted outcomes', async t => {
  for (const status of ['failed', 'interrupted']) {
    const facts = noticeFacts({ status, nativeError: true });
    const host = await openProgress(t, undefined, facts, chatCapabilities);
    const sending = host.click('viewResult');
    await confirmManualResultRead(host, status, facts.structuredContent);
    assertChatMessage(latestRequest(host), '请汇报这项任务的结果。',
      { version: 1, action: 'refreshProgress', scope: boundProgressScope });
    await respondToCard(host, {});
    await sending;
    assert.equal(messagesSent(host).length, 1);
    assert.deepEqual(noticeCalls(host), []);
  }
});

test('AR05 manual result accepts an independently verified display gap', async t => {
  const opening = noticeFacts({ status: 'completed', notices: ['gap'], planStale: true });
  const host = await openProgress(t, undefined, opening, chatCapabilities);
  const sending = host.click('viewResult');
  await confirmManualResultRead(host, 'completed', { notices: ['gap'], reportPrefixVerified: true });
  assert.equal(manualCalls(host).length, 1);
  assert.equal(latestRequest(host).method, 'ui/message');
  await respondToCard(host, {});
  await sending;
  assert.equal(messagesSent(host).length, 1);
});

test('terminal result sends from two views require one grant and stay occupied on a new mount', async t => {
  for (const outcome of ['received', 'timeout', 'ambiguous refusal']) {
    const opening = noticeFacts({ status: 'completed' });
    const left = await openProgress(t, undefined, opening, chatCapabilities);
    const right = await openProgress(t, undefined, opening, chatCapabilities);
    const sendLeft = left.click('viewResult'), sendRight = right.click('viewResult');
    for (const host of [left, right]) {
      assert.equal(latestRequest(host).params.name, 'codex_progress_read');
      await respondToCard(host, opening);
      assert.equal(manualCalls(host).length, 1);
      assert.equal(messagesSent(host).length, 0);
    }
    await respondToCard(right, controlReply({ version: 1, state: 'suppressed', reason: 'alreadyClaimed' }));
    await sendRight;
    assert.equal(messagesSent(right).length, 0);
    assert.equal(right.nodes.get('noticeStatus').textContent, '发送资格已被占用，请在原对话只读核对。');
    await respondToCard(left, resultGrant(latestRequest(left).params.arguments));
    assert.equal(messagesSent(left).length, 1);
    if (outcome === 'timeout') left.expireTimer(25_000);
    else await respondToCard(left, outcome === 'received' ? {} : { isError: true, unexpected: true });
    await sendLeft;
    await left.click('viewResult');
    assert.equal(messagesSent(left).length, 1);
    assert.equal(manualCalls(left).length, 1);
    const remount = await openProgress(t, undefined, noticeFacts({ status: 'completed', resultRequest: 'occupied' }), chatCapabilities);
    assert.equal(remount.nodes.get('viewResult').hidden, true);
    assert.equal(remount.nodes.get('refresh').disabled, false);
    await remount.click('viewResult');
    assert.deepEqual(messagesSent(remount), []);
    assert.deepEqual(manualCalls(remount), []);
  }
});

test('an exact manual refusal permits only a newly checked attempt by the original view', async t => {
  const host = await openProgress(t, undefined, noticeFacts({ status: 'completed' }), chatCapabilities);
  const initial = host.click('viewResult');
  await confirmManualResultRead(host);
  const first = manualCalls(host)[0].params.arguments;
  const oldMessage = latestRequest(host).id;
  await respondToCard(host, { isError: true });
  await initial;
  assert.equal(host.nodes.get('viewResult').hidden, false);
  assert.equal(messagesSent(host).length, 1);
  const retrying = host.click('viewResult');
  await confirmManualResultRead(host, 'completed', { resultRequest: 'occupied' });
  const retry = manualCalls(host)[1].params.arguments;
  assert.deepEqual(JSON.parse(JSON.stringify(retry.retry)), { attemptId: first.attemptId, token: resultRetryToken });
  assert.equal(retry.mountId, first.mountId);
  assert.notEqual(retry.attemptId, first.attemptId);
  host.receive({ id: oldMessage, result: { isError: true } });
  await respondToCard(host, {});
  await retrying;
  await host.click('viewResult');
  assert.equal(messagesSent(host).length, 2);
});

test('only a correlated explicit automatic refusal permits the original view to recheck and request a result', async t => {
  for (const ack of [{ isError: true }, { isError: true, unexpected: true }]) {
    const { host, grant } = await requestGrant(t);
    await respondToCard(host, grant);
    await respondToCard(host, ack);
    const count = host.sent.length;
    const sending = host.click('viewResult');
    if (ack.unexpected) {
      await sending;
      assert.equal(host.sent.length, count);
      assert.equal(messagesSent(host).length, 1);
    } else {
      await confirmManualResultRead(host, 'completed', { reportClaimed: true, resultRequest: 'occupied' });
      const original = noticeCalls(host)[1].params.arguments;
      const retry = manualCalls(host)[0].params.arguments;
      assert.equal(retry.mountId, original.mountId);
      assert.equal(retry.retry.attemptId, original.attemptId);
      assert.equal(retry.retry.token, resultRetryToken);
      assertChatMessage(latestRequest(host), '请汇报这项任务的结果。',
        { version: 1, action: 'refreshProgress', scope: boundProgressScope });
      await respondToCard(host, {});
      await sending;
      assert.equal(host.sent.length, count + 3);
      assert.equal(messagesSent(host).length, 2);
      assert.equal(host.nodes.get('viewResult').hidden, true);
    }
    assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'claim']);
  }
  for (const changed of [{ task: { projectId: 'fixture', taskKey: 'later', bindingRevision: 2 } },
    { admissionGeneration: 'later' }, { waiting: 'userInput' }, { status: 'unknown', terminalUnconfirmed: true }]) {
    const { host, grant } = await requestGrant(t);
    await respondToCard(host, grant);
    await respondToCard(host, { isError: true });
    const clicking = host.click('viewResult');
    await respondToCard(host, noticeFacts({ status: 'completed', reportClaimed: true, resultRequest: 'occupied', ...changed }));
    await clicking;
    assert.equal(messagesSent(host).length, 1);
    assert.deepEqual(manualCalls(host), []);
  }
});

test('AR01 and AR03 original mount retries only a correlated refusal after a verified terminal read', async t => {
  const failureCases = [
    ['eventMore', { notices: ['gap', 'eventMore'] }],
    ['provisional', { terminalUnconfirmed: true }],
    ['pending', { pendingApprovals: 1 }],
    ['conflict', { notices: ['conflictingDuration'] }],
    ['unknown prefix', { resultRequest: 'unavailable' }],
    ['unknown eligibility', { resultRequest: 'checking' }],
    ['wrong permit state', { resultRequest: 'available' }],
    ['wrong Turn', { scope: { ...progressScope, turnId: 'other' } }],
    ['wrong epoch', { scope: { ...progressScope, epoch: 'other' } }],
    ['wrong device', { deviceId: 'a'.repeat(64) }],
    ['wrong admission', { admissionGeneration: 'other' }],
    ['wrong task', { task: { projectId: 'other', taskKey: 'task', bindingRevision: 1 } }],
    ['unsigned', { cursor: undefined, continuation: undefined }]
  ];
  const cases = [
    ['gap and exact ACK refusal', { notices: ['gap'] }],
    ['clipping and method unavailable', { notices: ['gap', 'eventTruncated'] }],
    ['clipping and parameters rejected', { notices: ['eventTruncated'] }],
    ...failureCases, ['missing receipt'], ['malformed receipt'], ['timeout'], ['unknown ACK'], ['received'], ['control timeout']
  ];
  for (const [mode, facts] of cases) await t.test(mode, async t => {
    const { host, grant } = await requestGrant(t);
    const original = noticeCalls(host).at(-1).params.arguments;
    const response = mode === 'missing receipt' ? { ...grant, _meta: undefined } :
      mode === 'malformed receipt' ? { ...grant, _meta: { 'codexBridge/resultRetry': {
        ...grant._meta['codexBridge/resultRetry'], attemptId: original.mountId } } } : grant;
    await respondToCard(host, response);
    const notice = latestRequest(host);
    const rpc = mode.includes('method unavailable') ? -32601 : mode.includes('parameters rejected') ? -32602 : undefined;
    if (rpc) host.receive({ id: notice.id, error: { code: rpc, message: 'private host diagnostic' } });
    else if (mode === 'timeout') host.expireTimer(25_000);
    else await respondToCard(host, mode === 'unknown ACK' ? { isError: true, extra: true } :
      mode === 'received' ? {} : { isError: true });
    await uiTick();
    if (mode === 'received') assert.match(noticeText(host), /宿主已确认收到请求/);
    else if (['timeout', 'unknown ACK'].includes(mode)) assert.match(noticeText(host), /送达状态未知/);
    else assert.match(noticeText(host), rpc === -32601 ? /消息方法不可用/ :
      rpc === -32602 ? /拒绝了汇报消息参数/ : /宿主明确拒绝/);
    assert.doesNotMatch(noticeText(host), /private host diagnostic|[A-Z]{43}/);

    const eligible = !!facts || mode === 'control timeout';
    assert.equal(host.nodes.get('viewResult').hidden, !eligible);
    if (eligible) {
      assert.equal(host.nodes.get('viewResult').textContent, '在原对话重试请求结果');
      assert.equal(host.nodes.get('actionStatus').textContent, '');
    }
    const click = host.click('viewResult');
    const valid = mode.includes(' and ') || mode === 'control timeout';
    if (eligible) {
      const read = latestRequest(host);
      assert.equal(read.params.name, 'codex_progress_read');
      assert.equal(read.params.arguments.continuation, fixtureContinuation);
      await respondToCard(host, noticeFacts({ status: 'completed', reportClaimed: true,
        resultRequest: 'occupied', cursor: 'terminal-retry', ...facts }));
    }
    if (valid) {
      const retry = manualCalls(host)[0].params.arguments;
      assert.equal(retry.cursor, 'terminal-retry');
      assert.equal(retry.mountId, original.mountId);
      assert.notEqual(retry.attemptId, original.attemptId);
      assert.deepEqual({ ...retry.retry }, { attemptId: original.attemptId, token: resultRetryToken });
      if (mode === 'control timeout') {
        host.expireTimer(25_000);
        await click;
        const reading = host.click('refresh');
        await respondToCard(host, noticeFacts({ status: 'completed', reportClaimed: true, resultRequest: 'occupied' }));
        await reading;
      } else {
        await respondToCard(host, resultGrant(retry));
        assertChatMessage(latestRequest(host), '请汇报这项任务的结果。',
          { version: 1, action: 'refreshProgress', scope: boundProgressScope });
        await respondToCard(host, {});
        assert.match(host.nodes.get('noticeStatus').textContent, /宿主已确认收到请求/);
      }
    } else if (eligible) {
      assert.equal(host.nodes.get('noticeStatus').hidden, false);
      assert.match(host.nodes.get('noticeStatus').textContent, /无法确认/);
    }
    await click;
    await host.click('viewResult');
    assert.equal(manualCalls(host).length, Number(valid));
    assert.equal(messagesSent(host).length, valid && mode !== 'control timeout' ? 2 : 1);
    assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm', 'claim']);
  });
});

test('AR08 a second method-unavailable refusal leaves scoped read-only recovery', async t => {
  const { host, grant } = await requestGrant(t);
  await respondToCard(host, grant);
  const rejectMethod = async () => {
    const request = latestRequest(host);
    assert.equal(request.method, 'ui/message');
    host.receive({ id: request.id, error: { code: -32601, message: 'private host detail' } });
    await uiTick();
  };
  await rejectMethod();
  assert.equal(host.nodes.get('viewResult').hidden, false);
  const retry = host.click('viewResult');
  await confirmManualResultRead(host, 'completed', { reportClaimed: true, resultRequest: 'occupied', notices: ['gap'] });
  const control = manualCalls(host)[0].params.arguments;
  assert.equal(control.mountId, noticeCalls(host)[1].params.arguments.mountId);
  assert.equal(control.retry.token, resultRetryToken);
  await rejectMethod();
  await retry;
  assert.match(host.nodes.get('noticeStatus').textContent, /消息方法不可用.*原对话只读核对/);
  assert.equal(host.nodes.get('viewResult').hidden, true);
  await host.click('viewResult');
  const check = host.click('refresh');
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  await respondToCard(host, noticeFacts({ status: 'completed', resultRequest: 'occupied', reportClaimed: true }));
  await check;
  assert.equal(host.nodes.get('viewResult').hidden, true);
  assert.equal(messagesSent(host).length, 2);
  assert.equal(manualCalls(host).length, 1);
});

test('bottom progress refresh sends one scoped read-only request while top and timer only read the card', async t => {
  const deviceId = 'a'.repeat(64), admissionGeneration = 'generation-original';
  const facts = progressResult({ deviceId, admissionGeneration });
  const host = await openProgress(t, undefined, facts, chatCapabilities);
  const messages = () => host.sent.slice(3).map(entry => entry.message);
  const binding = { ...progressScope, expectedDeviceId: deviceId, expectedAdmissionGeneration: admissionGeneration };
  assert.equal(host.nodes.get('messageRefreshLabel').textContent, '在对话中汇报');
  host.selectLanguage('en');
  assert.equal(host.nodes.get('messageRefreshLabel').textContent, 'Report in chat');
  assert.match(host.nodes.get('lastRead').textContent, /Initial read$/);
  const manual = host.click('refresh');
  await host.click('messageRefresh');
  assert.equal(messages().length, 1);
  host.receive({ id: messages()[0].id, result: facts });
  await manual;
  assert.match(host.nodes.get('lastRead').textContent, /Manual read$/);
  host.advanceTime(60000);
  host.expireTimer(60000);
  assert.equal(messages().length, 2);
  for (const { method, params } of messages()) {
    assert.equal(method, 'tools/call');
    assert.equal(params.name, 'codex_progress_read');
    assert.deepEqual(JSON.parse(JSON.stringify(params.arguments)), { ...binding, cursor: 'first-cursor', continuation: fixtureContinuation });
  }
  host.receive({ id: messages()[1].id, result: facts });
  await uiTick();
  assert.match(host.nodes.get('lastRead').textContent, /Automatic read$/);
  await host.click('messageRefresh', false);
  assert.equal(messages().length, 2);
  const sending = host.click('messageRefresh');
  await host.click('messageRefresh');
  await host.click('refresh');
  assert.equal(messages().length, 3);
  const sent = messages()[2];
  assertChatMessage(sent, 'Please report progress on this task.', { version: 1, action: 'refreshProgress', scope: binding });
  host.receive({ id: sent.id, result: {} });
  await sending;
  assert.equal(host.nodes.get('messageRefreshStatus').textContent,
    'The host acknowledged the request. Check the original conversation for a reply.');
  assert.equal(messages().length, 3);
});

test('Chinese bottom progress report sends one scoped read-only request without plan text', async t => {
  const deviceId = 'a'.repeat(64), admissionGeneration = 'first';
  const host = await openProgress(t, undefined, progressResult({ deviceId, admissionGeneration,
    plan: [{ step: '{"output":"MACHINE_SAMPLE"}', status: 'completed' }] }), chatCapabilities);
  const done = host.click('messageRefresh');
  const { message } = host.sent.at(-1);
  assertChatMessage(message, '请汇报这项任务的进度。', { version: 1, action: 'refreshProgress', scope: {
    ...progressScope, expectedDeviceId: deviceId, expectedAdmissionGeneration: admissionGeneration
  } });
  host.receive({ id: message.id, result: {} });
  await done;
  assert.equal(host.sent.length, 4);
  assert.equal(host.nodes.get('messageRefreshStatus').textContent, '宿主已确认收到请求，请在原对话查看是否有答复。');
  assertNoMachineText(host);
});

test('the same refresh action distinguishes progress from a permitted terminal result in one paired message', async t => {
  for (const [status, button, text] of [
    ['inProgress', 'messageRefresh', 'Please report progress on this task.'],
    ['completed', 'viewResult', 'Please show the result of this task.']
  ]) {
    const host = await openProgress(t, undefined, progressResult({ status, pendingApprovals: 0 }), chatCapabilities);
    host.selectLanguage('en');
    await host.click(button, false);
    assert.equal(messagesSent(host).length, 0);
    const click = host.click(button);
    if (status === 'completed') {
      assert.equal(messagesSent(host).length, 0);
      await confirmManualResultRead(host);
    }
    assertChatMessage(latestRequest(host), text, { version: 1, action: 'refreshProgress', scope: boundProgressScope });
    await respondToCard(host, {});
    await click;
    assert.equal(messagesSent(host).length, 1);
    assert.equal(manualCalls(host).length, Number(status === 'completed'));
  }
});

test('bottom progress refresh fails closed without support, binding or valid card scope', async t => {
  const scope = { deviceId: 'a'.repeat(64), admissionGeneration: 'generation-original' };
  const supported = chatCapabilities;
  for (const [facts, capabilities, reason] of [
    [scope, { message: { image: {} } }, /请刷新进度.*原任务/],
    [scope, legacyMessageCapabilities, /请刷新进度.*原任务/],
    [scope, { ...legacyMessageCapabilities, experimental: { 'openai/message': true } }, /请刷新进度.*原任务/],
    [null, supported, /任务范围待核实/],
    [{ ...scope, state: 'unverified', status: 'unknown' }, supported, /请先刷新进度/],
    [{ ...scope, status: 'unknown', notices: ['threadFault'] }, supported, /请先刷新进度/]
  ]) {
    const result = progressResult(facts ?? {});
    if (!facts) {
      delete result.structuredContent.deviceId;
      delete result.structuredContent.admissionGeneration;
      delete result.structuredContent.activeTurnVerified;
    }
    const host = await openProgress(t, undefined, result, capabilities);
    if (!facts) {
      assert.deepEqual(JSON.parse(JSON.stringify(host.sent[2].message.params.arguments)),
        { ...progressScope, cursor: 'first-cursor', continuation: fixtureContinuation });
      assert.match(host.nodes.get('alerts').textContent, /历史快照.*当前状态未核实/);
    }
    assert.equal(host.nodes.get('messageRefresh').disabled, true);
    assert.match(host.nodes.get('messageRefreshStatus').textContent, reason);
    const canInspectInChat = !!facts && capabilities === supported;
    assert.equal(host.nodes.get('actionArea').hidden, !canInspectInChat);
    if (canInspectInChat) {
      assert.ok(['inspect', 'inspectFailure'].some(id => !host.nodes.get(id).hidden));
    }
    await host.click('messageRefresh');
    assert.equal(host.sent.length, 3);
  }
  for (const reply of [
    progressResult({ ...scope, admissionGeneration: 'new-generation' }),
    { isError: true, structuredContent: { state: 'error', error: { code: 'scopeRejected', message: 'Stale epoch' } } },
    { isError: true, structuredContent: { state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' } } },
    { isError: true }
  ]) {
    const host = await openProgress(t, undefined, progressResult({ ...scope, status: 'completed' }), supported);
    const refresh = host.click('refresh');
    host.receive({ id: host.sent.at(-1).message.id, result: reply });
    const expired = reply.structuredContent?.error?.message === 'Progress continuation expired';
    if (expired) {
      await uiTick();
      await respondToCard(host, reply);
    }
    await refresh;
    assert.equal(host.nodes.get('messageRefresh').disabled, true);
    assert.equal(host.nodes.get('viewResult').hidden, true);
    await host.click('messageRefresh');
    await host.click('viewResult');
    assert.deepEqual(host.sent.slice(2).map(({ message }) => message.method), Array(expired ? 3 : 2).fill('tools/call'));
  }
});

test('terminal result request preserves duration and never retries rejection, timeout or teardown', async t => {
  const facts = noticeFacts({ deviceId: 'a'.repeat(64), admissionGeneration: 'generation-original', status: 'completed', durationMs: 4550, durationSource: 'native' });
  const capabilities = chatCapabilities;
  for (const kind of ['rejection', 'timeout', 'teardown']) {
    const host = await openProgress(t, undefined, facts, capabilities);
    assert.equal(host.nodes.get('viewResult').disabled, false);
    assert.equal(host.nodes.get('elapsed').textContent, '4.55 秒');
    const sending = host.click('viewResult');
    await confirmManualResultRead(host, 'completed', { ...facts.structuredContent, pendingApprovals: 0 });
    const id = host.sent.at(-1).message.id;
    if (kind === 'rejection') host.receive({ id, result: { isError: true } });
    if (kind === 'timeout') host.expireTimer(25000);
    if (kind === 'teardown') host.receive({ id: 'close', method: 'ui/resource-teardown' });
    await sending;
    host.receive({ id, result: {} });
    assert.equal(host.sent.filter(({ message }) => message.method === 'ui/message').length, 1);
    assert.equal(host.sent.filter(({ message }) => message.method === 'tools/call').length, 3);
    assert.equal(host.timerCount(60000), 0);
    if (kind === 'teardown') assert.equal(host.nodes.get('messageRefreshArea').hidden, true);
    else {
      assert.equal(host.nodes.get('elapsed').textContent, '4.55 秒');
      assert.match(host.nodes.get('noticeStatus').textContent, kind === 'timeout' ? /送达状态未知/ : /宿主明确拒绝/);
      assert.equal(host.nodes.get('viewResult').hidden, kind === 'timeout');
    }
    if (kind !== 'rejection') {
      await host.click('viewResult');
      assert.equal(host.sent.filter(({ message }) => message.method === 'ui/message').length, 1);
    }
  }
});

test('R01 a completed card shows unknown after isolation and retains historical duration', async t => {
  const host = await openProgress(t, undefined, progressResult({ status: 'completed', durationMs: 2500, durationSource: 'native' }));
  const refreshing = host.click('refresh');
  const request = host.sent.at(-1).message;
  host.receive({ id: request.id, result: progressResult({ status: 'unknown', notices: ['threadFault'], nativeError: true }) });
  await refreshing;
  assert.match(host.nodes.get('status').textContent, /状态待核实/);
  assert.match(host.nodes.get('elapsedLabel').textContent, /历史/);
  assert.match(host.nodes.get('elapsed').textContent, /2.5/);
});

test('R01 Thread card VM replaces selection modes, pages with real cursors, and inspects before retrying', async t => {
  const host = await approvalHost(t, 'https://fixture.invalid', { resource: 'thread-admissions' });
  const node = id => host.nodes.get(id);
  const deviceId = 'a'.repeat(64), epoch = 'fixture';
  host.receive({ id: host.sent[0].message.id, result: { ...uiInit, hostContext: { locale: 'zh-CN', theme: 'dark' } } });
  await uiTick();
  assert.equal(host.document.documentElement.lang, 'zh-CN');
  assert.equal(host.document.documentElement.attributes.get('data-theme'), 'dark');
  assert.match(host.html, /<details><summary/);
  assert.match(host.html, /min-height:\s*44px/);
  assert.match(host.html, /Content-Security-Policy/);
  const row = threadId => ({ threadId, generation: threadId, cwd: 'fixture', status: 'idleCandidate' });
  const page = (threadId, pageCursor, nextCursor) => ({ epoch, deviceId, canRelease: true, total: 2, items: [row(threadId)], pageCursor, nextCursor });
  host.receive({ method: 'ui/notifications/tool-result', params: { structuredContent: page('A', 'start', 'next') } });
  assert.equal(node('rows').children[0].children[0].children[0].checked, false);
  await host.click('pageSelect');
  const forward = host.click('page');
  const requestCount = host.sent.length;
  host.receive(hostContextChange({ theme: 'light', styles: { variables: { '--font-text-md-size': '15px' } } }));
  assert.equal(host.document.documentElement.attributes.get('data-theme'), 'light');
  assert.equal(node('rows').children[0].children[0].children[0].checked, true);
  assert.equal(host.sent.length, requestCount);
  const reply = data => host.receive({ id: host.sent.at(-1).message.id, result: { structuredContent: { epoch, deviceId, ...data } } });
  const args = () => host.sent.at(-1).message.params.arguments.request;
  assert.equal(args().cursor, 'next');
  reply(page('B', 'next', null)); await forward;
  const back = host.click('previous');
  assert.equal(args().cursor, 'start');
  reply(page('A', 'start', 'next')); await back;
  const again = host.click('page'); reply(page('B', 'next', null)); await again;
  host.document.querySelectorAll('[data-oldest]')[0].handlers.get('click')({ isTrusted: true });
  await host.click('pageSelect');
  host.selectLanguage('en');
  assert.match(node('selection').textContent, /^1 selected/);
  node('pageSize').value = '50';
  const resize = node('pageSize').handlers.get('change')({ isTrusted: true });
  assert.equal(args().limit, 50);
  assert.equal(args().cursor, undefined);
  reply(page('B', 'resized', null)); await resize;
  await host.click('all');
  const exclusion = node('rows').children[0].children[0].children[0];
  exclusion.checked = false;
  exclusion.handlers.get('change')({ isTrusted: true });
  assert.match(node('selection').textContent, /exclusions: 1/);
  await host.click('pageSelect');
  const previewing = host.click('preview');
  assert.deepEqual(JSON.parse(JSON.stringify(args().selection)), { kind: 'ids', targets: [{ threadId: 'B', generation: 'B' }] });
  assert.equal(host.sent.at(-1).message.params.arguments.expectedDeviceId, deviceId);
  const batch = { preview: 'preview-1', selected: 1, next: 0, counts: { unsent: 1, inFlight: 0, success: 0 },
    estimatedRemaining: 1, expiresAt: Date.now() + 60000 };
  const details = { items: [{ ...row('B'), index: 0, state: 'unsent' }], total: 1, pageCursor: 'details', nextCursor: null };
  reply(batch); await uiTick();
  reply({ ...batch, ...details }); await previewing;
  const confirming = host.click('confirm');
  assert.equal(args().action, 'confirm');
  const sent = host.sent.length;
  host.expireTimer(25000); await confirming;
  await host.click('confirm');
  assert.equal(host.sent.length, sent);
  assert.match(node('status').textContent, /Outcome unknown/);
  const inspecting = host.click('details');
  assert.equal(args().action, 'inspect');
  reply({ ...batch, ...details, confirmed: true, stopped: true }); await inspecting;
  assert.equal(node('closeResult').hidden, false);
  const closing = host.click('closeResult');
  assert.equal(args().action, 'close');
  reply({ ...batch, closed: true }); await closing;
  assert.equal(node('plan').hidden, true);
  assert.equal(args().action, 'close');
});

async function resourceCardFixture(t, visibleAdmissions = 5) {
  const host = await approvalHost(t, 'https://fixture.invalid', { resource: 'thread-admissions', language: 'en' });
  const scope = { epoch: 'fixture', deviceId: 'b'.repeat(64) };
  const rows = [
    { threadId: 'thread-a', name: 'Shared name', cwd: 'D:/fixture/A', generation: 'original-a', status: 'idleCandidate' },
    { threadId: 'thread-b', cwd: 'D:/fixture/B', generation: 'original-b', status: 'idleCandidate' },
    { threadId: 'thread-running', cwd: 'D:/fixture/Running', generation: 'original-c', status: 'active' }
  ];
  const page = { ...scope, canRelease: true, total: 3, visibleAdmissions,
    counts: { idleCandidate: 2, active: 1, blocked: visibleAdmissions - 3 },
    items: rows, pageCursor: 'list', nextCursor: null };
  const batch = { preview: 'fixture-preview', selected: 2, next: 0, estimatedRemaining: visibleAdmissions - 2,
    confirmed: false, stopped: false, closed: false,
    counts: { success: 0, skipped: 0, failed: 0, unknown: 0, unsent: 2, inFlight: 0 }, expiresAt: host.now() + 60000 };
  const detail = (index, overrides = {}) => ({ ...batch, items: [{ ...rows[index], index, state: 'unsent' }], total: 2,
    pageCursor: 'detail-' + index, nextCursor: index === 0 ? 'detail-1' : null, ...overrides });
  const reply = data => host.receive({ id: host.sent.at(-1).message.id, result: { structuredContent: { ...scope, ...data } } });
  const actions = () => host.sent.filter(entry => entry.message.method === 'tools/call').map(entry =>
    JSON.parse(JSON.stringify(entry.message.params.arguments.request)));
  host.receive({ id: host.sent[0].message.id, result: uiInit });
  await uiTick();
  host.receive({ method: 'ui/notifications/tool-result', params: { structuredContent: page } });
  return { ...host, rows, page, batch, detail, reply, actions, node: id => host.nodes.get(id) };
}

test('CUI05 confirmation waits for matching fixed details and clears failed or expired evidence', async t => {
  const h = await resourceCardFixture(t);
  await h.click('pageSelect');
  const opening = h.click('preview');
  h.reply(h.batch);
  await uiTick();
  assert.equal(h.document.activeElement, h.node('planTitle'));
  assert.equal(h.node('confirm').disabled, true);
  assert.deepEqual(h.actions().map(x => x.action), ['preview', 'inspect']);
  h.reply({ state: 'error', error: { message: 'Fixture read unavailable' } });
  await opening;
  assert.match(h.node('detailStatus').textContent, /could not be verified/);
  assert.equal(h.node('results').children.length, 0);
  await h.click('confirm');
  assert.equal(h.actions().length, 2);
  let read = h.click('details');
  h.reply(h.detail(0, { preview: 'unrelated-preview' }));
  await read;
  assert.equal(h.node('confirm').disabled, true);
  assert.equal(h.node('results').children.length, 0);
  read = h.click('details');
  h.reply(h.detail(0));
  await read;
  assert.match(h.node('detailStatus').textContent, /remaining target pages/);
  assert.equal(h.node('confirm').disabled, true);
  assert.match(h.node('results').textContent, /Shared name.*D:\/fixture\/A/);
  read = h.click('detailsNext');
  assert.equal(h.actions().at(-1).cursor, 'detail-1');
  h.reply(h.detail(1, { items: [{ index: 1, state: 'unsent' }] }));
  await read;
  assert.equal(h.node('confirm').disabled, true);
  assert.match(h.node('detailStatus').textContent, /no longer available/);
  read = h.click('detailsPrevious');
  assert.equal(h.actions().at(-1).cursor, 'detail-0');
  h.reply(h.detail(0));
  await read;
  read = h.click('detailsNext');
  h.reply(h.detail(1));
  await read;
  assert.equal(h.node('confirm').disabled, false);
  assert.match(h.node('risk').textContent, /other Chats.*task bindings and files/);
  assert.equal(h.node('summary').textContent, '2 selected · If all selected Threads are released, estimated remaining 3');
  assert.equal(h.node('status').textContent, '');
  read = h.click('details');
  assert.equal(h.node('confirm').disabled, true);
  assert.equal(h.node('results').children.length, 0);
  h.expireTimer(25000);
  await read;
  assert.match(h.node('detailStatus').textContent, /could not be verified/);
  assert.equal(h.node('confirm').disabled, true);
  read = h.click('details');
  h.reply(h.detail(0)); await read;
  read = h.click('detailsNext');
  h.reply(h.detail(1)); await read;
  assert.equal(h.node('confirm').disabled, false);
  h.advanceTime(61000);
  h.expireTimer(60000);
  await h.click('confirm');
  assert(h.actions().every(x => x.action !== 'confirm' && x.action !== 'next'));
  assert.equal(h.node('confirm').disabled, true);
  assert.equal(h.node('results').children.length, 0);
  assert.match(h.node('detailStatus').textContent, /preview expired/);
  await h.click('back');
  assert.equal(h.document.activeElement, h.node('preview'));
});

test('CUI05 localizes connection and shows one empty-list message with the release threshold in the count', async t => {
  const host = await approvalHost(t, 'https://fixture.invalid', { resource: 'thread-admissions', language: 'zh-CN' });
  const n = id => host.nodes.get(id);
  assert.equal(n('status').textContent, '正在连接…');
  host.receive({ id: host.sent[0].message.id, result: { ...uiInit, hostContext: { locale: 'zh-CN' } } });
  await uiTick();
  host.receive({ method: 'ui/notifications/tool-result', params: { structuredContent: {
    epoch: 'epoch', deviceId: 'b'.repeat(64), items: [], total: 0, canRelease: true, visibleAdmissions: 5,
    releaseSuggested: true, releaseThreshold: 4
  } } });
  assert.equal(n('rows').textContent, '没有匹配会话');
  assert.equal(n('status').textContent, '');
  assert.equal(n('metricTotal').textContent, '已接入 5 · 已达到释放提醒阈值 4');
  host.selectLanguage('en');
  assert.equal(n('rows').textContent, 'No matching Threads');
  assert.equal(n('metricTotal').textContent, 'Admissions 5 · Release suggested at threshold 4');
  assert.equal(n('status').textContent, '');
  assert.equal(n('preview').disabled, true);
  assert.equal(host.sent.filter(({ message }) => message.method === 'tools/call').length, 0);
});

test('CUI05 list retains input and rechecks changed admissions before preview', async t => {
  const h = await resourceCardFixture(t);
  assert.equal(h.node('metricTotal').textContent, 'Admissions 5');
  assert.equal(h.node('metricIdle').textContent, 'Idle candidate 2');
  assert.equal(h.node('metricBusy').textContent, 'Running 1');
  assert.equal(h.node('metricBlocked').textContent, 'Blocked 2');
  assert.match(h.node('device').textContent, /^Device b{12}$/);
  assert.equal(h.node('rows').children[2].children[0].children[0].disabled, true);
  assert.equal(h.node('rows').children[1].children[0].children[1].textContent, 'B');
  assert.equal(h.node('rows').children[1].children[3].tag, 'details');
  await h.click('pageSelect');
  const refresh = h.click('refresh');
  h.reply({ ...h.page, items: [{ ...h.rows[0], generation: 'new-a' }, ...h.rows.slice(1)] });
  await refresh;
  assert.match(h.node('status').textContent, /Selection changed/);
  assert.match(h.node('selection').textContent, /^1 selected/);
  const search = h.node('search');
  search.value = 'Fixture';
  search.handlers.get('input')({ isTrusted: true });
  h.receive(hostContextChange({ theme: 'dark', styles: { variables: { '--font-sans': 'Arial' } } }));
  assert.equal(h.actions().length, 1);
  assert.equal(search.value, 'Fixture');
  assert.equal(h.node('preview').disabled, true);
  h.node('state').value = 'idleCandidate';
  const finding = search.handlers.get('keydown')({ isTrusted: true, key: 'Enter', preventDefault() {} });
  assert.deepEqual(h.actions().at(-1), { action: 'list', filter: { search: 'Fixture', status: 'idleCandidate' }, limit: 20 });
  h.reply({ ...h.page, items: [h.rows[1]], total: 1 });
  await finding;
  await h.click('pageSelect');
  const opening = h.click('preview');
  h.reply(h.batch); await uiTick();
  h.reply(h.detail(0)); await opening;
  const reading = h.click('detailsNext');
  h.reply(h.detail(1, { epoch: 'retired' })); await reading;
  assert.equal(h.node('confirm').disabled, true);
  assert.equal(h.node('results').children.length, 0);
  const count = h.actions().length;
  await h.click('confirm');
  await h.click('details');
  assert.equal(h.actions().length, count);
  assert.match(h.node('status').textContent, /scope changed/);
});

test('CUI05 stop preserves an issued item and the fixed preview remains inspectable', async t => {
  const h = await resourceCardFixture(t);
  await h.click('pageSelect');
  const opening = h.click('preview');
  h.reply(h.batch); await uiTick();
  h.reply(h.detail(0, { items: h.rows.slice(0, 2).map((row, index) => ({ ...row, index, state: 'unsent' })), nextCursor: null }));
  await opening;
  const confirmation = h.click('confirm');
  const confirmed = { ...h.batch, confirmed: true };
  h.reply(confirmed); await uiTick();
  assert.deepEqual(h.actions().at(-1), { action: 'next', preview: h.batch.preview, index: 0 });
  h.reply({ ...confirmed, counts: { ...confirmed.counts, inFlight: 1, unsent: 1 } });
  await uiTick();
  await h.click('stop');
  h.expireTimer(800); await uiTick();
  assert.equal(h.actions().at(-1).action, 'stop');
  const stopped = { ...confirmed, stopped: true, next: 1, counts: { ...confirmed.counts, unknown: 1, unsent: 1 } };
  h.reply(stopped); await uiTick();
  assert.equal(h.actions().at(-1).action, 'inspect');
  h.reply(h.detail(0, { ...stopped, items: h.rows.slice(0, 2).map((row, index) =>
    ({ ...row, index, state: index ? 'unsent' : 'unknown' })), nextCursor: null }));
  await confirmation;
  assert.match(h.node('status').textContent, /issued request may still finish/);
  assert.match(h.node('results').textContent, /Shared name.*Unknown.*B.*Unsent/);
  await h.click('resumeRelease');
  await h.click('confirm');
  assert.deepEqual(h.actions().map(x => x.action), ['preview', 'inspect', 'confirm', 'next', 'stop', 'inspect']);
});

test('Thread release shows the estimate only before confirmation and actual counts after stop', async t => {
  const h = await resourceCardFixture(t, 6);
  await h.click('pageSelect');
  const opening = h.click('preview');
  h.reply(h.batch); await uiTick();
  const items = h.rows.slice(0, 2).map((row, index) => ({ ...row, index, state: 'unsent' }));
  h.reply(h.detail(0, { items, nextCursor: null }));
  await opening;
  assert.match(h.node('summary').textContent, /If all selected Threads are released, estimated remaining 4/);
  const confirmation = h.click('confirm');
  assert.equal(h.node('summary').textContent, '2 selected');
  const confirmed = { ...h.batch, confirmed: true };
  h.reply(confirmed); await uiTick();
  assert.doesNotMatch(h.node('summary').textContent, /estimated remaining/);
  h.reply({ ...confirmed, counts: { ...confirmed.counts, inFlight: 1, unsent: 1 } }); await uiTick();
  await h.click('stop');
  h.expireTimer(800); await uiTick();
  const stopped = { ...confirmed, stopped: true, next: 1, counts: { ...confirmed.counts, success: 1, unsent: 1 } };
  h.reply(stopped); await uiTick();
  h.reply(h.detail(0, { ...stopped, items: [{ ...items[0], state: 'success' }, items[1]], nextCursor: null }));
  await confirmation;
  assert.equal(h.node('summary').textContent, 'Processed 1/2 · Released 1 · Skipped 0 · Failed 0 · Unknown 0 · Unsent 1 · In flight 0');
  assert.deepEqual(h.actions().map(x => x.action), ['preview', 'inspect', 'confirm', 'next', 'stop', 'inspect']);
});

test('CUI05 a lost stop receipt fences release until fixed preview inspection and an explicit continue', async t => {
  const h = await resourceCardFixture(t);
  await h.click('pageSelect');
  const opening = h.click('preview');
  h.reply(h.batch); await uiTick();
  h.reply(h.detail(0, { items: h.rows.slice(0, 2).map((row, index) => ({ ...row, index, state: 'unsent' })), nextCursor: null }));
  await opening;
  const confirming = h.click('confirm');
  const confirmed = { ...h.batch, confirmed: true };
  h.reply(confirmed); await uiTick();
  assert.equal(h.actions().at(-1).action, 'next');
  h.expireTimer(25_000);
  await confirming;
  const idle = { ...confirmed, next: 1, counts: { ...confirmed.counts, success: 1, unsent: 1 } };
  const beforeStop = h.click('details');
  h.reply(h.detail(0, idle)); await beforeStop;
  assert.equal(h.node('resumeRelease').hidden, false);

  // Stop is clicked while an earlier read is in flight. That result cannot
  // satisfy Stop or cause the next release to be sent.
  const earlier = h.click('details');
  await h.click('stop');
  assert.equal(h.node('resumeRelease').hidden, true);
  h.reply(h.detail(0, idle)); await uiTick();
  assert.deepEqual(h.actions().at(-1), { action: 'stop', preview: h.batch.preview });
  const stop = latestRequest(h).id;
  h.expireTimer(25_000);
  await earlier;
  h.selectLanguage('zh-CN');
  assert.equal(h.node('status').textContent, '停止状态未知，请先核对');
  assert.equal(h.node('resumeRelease').hidden, true);
  h.receive({ id: stop, result: { structuredContent: { ...h.page, ...idle, stopped: true } } });
  const count = h.actions().length;
  h.setVisibility('hidden');
  h.setOnline(false);
  h.setVisibility('visible');
  h.setOnline(true);
  await h.click('resumeRelease');
  await h.click('stop');
  assert.equal(h.actions().length, count);
  const inspected = h.click('details');
  assert.deepEqual(h.actions().at(-1), { action: 'inspect', preview: h.batch.preview });
  h.reply(h.detail(0, idle));
  await inspected;
  assert.equal(h.node('resumeRelease').hidden, false);
  assert.equal(h.actions().filter(action => action.action === 'next').length, 1);
  assert.equal(h.actions().length, count + 1);
  const resumed = h.click('resumeRelease');
  assert.deepEqual(h.actions().at(-1), { action: 'next', preview: h.batch.preview, index: 1 });
  const complete = { ...idle, next: 2, counts: { ...idle.counts, success: 2, unsent: 0 } };
  h.reply(complete); await uiTick();
  h.reply(h.detail(0, complete));
  await resumed;
});

test('CUI05 failed list refresh and abandoning an unconfirmed preview never send a release on return', async t => {
  const h = await resourceCardFixture(t);
  await h.click('pageSelect');
  const saved = h.node('selection').textContent;
  const refresh = h.click('refresh');
  h.expireTimer(25_000);
  await refresh;
  assert.equal(h.node('selection').textContent, saved);
  const opening = h.click('preview');
  h.reply(h.batch); await uiTick();
  h.reply(h.detail(0)); await opening;
  const abandoning = h.click('back');
  assert.deepEqual(h.actions().at(-1), { action: 'stop', preview: h.batch.preview });
  h.expireTimer(25_000);
  await abandoning;
  h.setVisibility('hidden');
  h.setVisibility('visible');
  h.setOnline(true);
  await h.click('confirm');
  assert.deepEqual(h.actions().map(action => action.action), ['list', 'preview', 'inspect', 'stop']);
  assert.equal(h.node('confirm').disabled, true);
});

test('R01 three standalone cards provide scoped themes, wrapping and touch controls', async () => {
  const typography = [], gutters = [], adapters = [];
  for (const file of ['thread-admissions', 'progress', 'approval']) {
    const html = await readFile(new URL(`../src/${file}.html`, import.meta.url), 'utf8');
    assert.match(html, /color-scheme:\s*light dark/);
    assert.match(html, /border-radius:\s*16px/);
    assert.match(html, /min-height:\s*44px/);
    assert.match(html, /overflow-wrap:\s*anywhere/);
    assert.match(html, /:focus-visible/);
    assert.match(html, /Content-Security-Policy/);
    const source = html.replaceAll('\r\n', '\n');
    const sharedTheme = source.match(/\/\* R2 typography roles[\s\S]+?strong \{[^}]+\}/)[0];
    // The warning background is a local token for cards that render it.
    assert.equal(/^    --warn-bg:/m.test(sharedTheme), source.includes('var(--warn-bg)'));
    typography.push(sharedTheme.replace(/^    --warn-bg: [^;\n]+;\n/m, ''));
    gutters.push(source.match(/:root\[data-host-mobile="true"\] body \{[^}]+\}/)[0]);
    adapters.push(source.match(/function applyHostAppearance\(context\) \{[\s\S]+?\n  \}/)[0]);
    assert.doesNotThrow(() => new Function(html.match(/<script(?: type="module")?>([\s\S]+)<\/script>/)[1]));
  }
  assert.equal(new Set(typography).size, 1);
  assert.equal(new Set(gutters).size, 1);
  assert.equal(new Set(adapters).size, 1);
});

test('CUI03 all three views apply trusted typography patches without RPCs or losing scope', async t => {
  for (const resource of ['progress', 'approval', 'thread-admissions']) {
    const host = await approvalHost(t, 'https://fixture.invalid', { resource });
    const root = host.document.documentElement;
    const changed = hostContextChange({ theme: 'dark', styles: { variables: { '--font-sans': 'Arial, sans-serif' } } });
    host.receive(changed);
    assert.equal(root.attributes.has('data-theme'), false);
    host.receive({ id: host.sent[0].message.id, result: { ...uiInit,
      hostContext: { theme: 'light', styles: { variables: { '--font-text-md-size': '15px' } } } } });
    await uiTick();
    const count = host.sent.length;
    host.receive(changed, { from: 'https://other.invalid' });
    host.receive(changed, { source: {} });
    host.receive({ ...changed, id: 42 });
    assert.equal(root.attributes.get('data-theme'), 'light');
    assert.deepEqual([...host.styleProperties], [['--font-text-md-size', '15px']]);
    host.receive(changed);
    assert.equal(root.attributes.get('data-theme'), 'dark');
    assert.equal(host.styleProperties.get('--font-sans'), 'Arial, sans-serif');
    assert.equal(host.styleProperties.get('--font-text-md-size'), '15px');
    host.receive(hostContextChange({ styles: { variables: {
      '--font-text-md-size': '', '--font-heading-sm-line-height': '1.35', '--unlisted': '3px',
      '--font-sans': 'initial', '--font-weight-semibold': 600
    }, css: { fonts: 'fixture font stylesheet' } } }));
    assert.deepEqual([...host.styleProperties], [['--font-sans', 'Arial, sans-serif'], ['--font-heading-sm-line-height', '1.35']]);
    assert.equal(host.sent.length, count);
    host.hide();
    host.receive(hostContextChange({ theme: 'light', styles: { variables: { '--font-sans': 'Consolas' } } }));
    assert.equal(root.attributes.get('data-theme'), 'dark');
    assert.equal(host.styleProperties.get('--font-sans'), 'Arial, sans-serif');
  }
});

test('progress reports reject mixed, clipped and non-commentary content as a whole', async () => {
  const header = 'CB_STEPS_V1\n';
  const text = header + '[>] Review';
  const item = { type: 'agentMessage', phase: 'commentary', text };
  const project = async ({ method = 'item/completed', change, scope, truncated = false }) => {
    const message = { method, params: { ...progressScope, ...scope, item: { ...item, ...change } } };
    return progressFacts(await readProgress(progressScope, undefined, {
      active: () => true, pending: () => [], supports: () => false,
      receive: () => ({ messages: [{ sequence: 1, message, truncated }] })
    }));
  };
  for (const invalid of [
    { method: 'item/started' }, { method: 'item/agentMessage/delta' }, { truncated: true }, { change: { truncated: true } },
    { change: { type: 'userMessage' } }, { change: { type: 'commandExecution' } }, { change: { phase: 'final_answer' } },
    { scope: { threadId: 'other' } }, { scope: { turnId: 'other' } },
    ...['Review', 'Note\n' + text, 'CB_STEPS_V1 plan update\n[>] Review', header + '\n[>] Review',
      '~~~\n' + text + '\n~~~', text + '\nDone', text + '\n\n', text + ' \n', text + '\n[?] Missing',
      header, header + '[x]  Extra', text + '\r', text + '\u202e', text + '\t', text + '\0', text + '<img>',
      text + '\n[ ] [REDACTED]', header + '[ ] ' + 'a'.repeat(181), text + '\n[ ] Next'.repeat(16)]
      .map(text => ({ change: { text } }))
  ]) assert.equal((await project(invalid)).reportedSteps, undefined);
  assert.deepEqual((await project({})).reportedSteps, [{ step: 'Review', status: 'inProgress' }]);
  assert.deepEqual((await project({ change: { text: text + '\n' } })).reportedSteps, [{ step: 'Review', status: 'inProgress' }]);
  const max = await project({ change: { text: header + Array(16).fill('[x] ' + '证'.repeat(180)).join('\n') + '\n' } });
  assert.equal(max.reportedSteps.length, 16);
  assert.equal(max.status, 'inProgress');
  assert.equal(max.plan, undefined);
  assert.equal(max.verification, undefined);
  const prefix = header + ('[x] ' + '证'.repeat(180) + '\n').repeat(45) + '[ ] ';
  const atLimit = prefix + 'a'.repeat(progressEventPageBytes - Buffer.byteLength(prefix));
  const snapshot = text => stepSnapshot({ method: 'item/completed', params: { item: { ...item, text } } });
  assert.deepEqual(snapshot(atLimit), { reportedStepsOverLimit: true });
  assert.deepEqual(snapshot(atLimit.slice(0, -1) + '\n'), { reportedStepsOverLimit: true });
  assert.equal(snapshot(atLimit + '\n'), undefined);
});

test('P2 executor blocker accepts one safe bounded reason and preserves old checklist semantics', () => {
  const header = 'CB_STEPS_V1\n';
  const blocker = '[!] Check CI | 工作流程待确认';
  const snapshot = text => stepSnapshot({ method: 'item/completed', params: {
    item: { type: 'agentMessage', phase: 'commentary', text: header + text }
  } });
  assert.deepEqual(snapshot('[x] Scope\n' + blocker + '\n[>] Active\n[ ] Review\n').reportedSteps, [
    { step: 'Scope', status: 'completed' },
    { step: 'Check CI', status: 'inProgress', blocked: true, blockerReason: '工作流程待确认' },
    { step: 'Active', status: 'inProgress' }, { step: 'Review', status: 'pending' }
  ]);
  for (const invalid of [blocker + '\n' + blocker, '[!] Scope', '[!] Scope | ', '[!] Scope |  Extra',
    '[!] Scope | Reason ', '[!] Scope | Reason | Other', '[!] Scope | [REDACTED]', '[!] Scope | <img>',
    '[!] Scope | Bad\u202e', '[!] Scope | Bad\t', '[!] Scope | Bad\r', '[!] Scope | ' + '证'.repeat(81),
    '[!] ' + '证'.repeat(181) + ' | Reason', '[>] Scope | Reason']) assert.equal(snapshot(invalid), undefined);
  assert.deepEqual(snapshot(blocker + '\n[ ] Later'.repeat(16)), { reportedStepsOverLimit: true });
});

test('progress steps follow signed snapshots through idle ticks, parallel work, gaps and replacement', async t => {
  const codec = progressContinuations();
  let sequence = 0;
  const snapshot = async (args, plan, gap = false) => {
    const { cursor, continuation } = args ?? {};
    const messages = plan ? [{ sequence: ++sequence, message: { method: 'turn/plan/updated',
      params: { ...progressScope, plan } } }] : [];
    return { structuredContent: boundProgressFacts(await readProgress(progressScope, cursor, {
      active: () => true, pending: () => [], supports: () => false,
      receive: () => ({ messages, gap, nextCursor: 'position-' + sequence }),
      seal: (key, history) => codec.seal(progressScope, key, history)
    }, continuation && codec.open(continuation, progressScope, cursor))) };
  };
  const host = await openProgress(t, undefined, await snapshot(undefined, progressIntentPlan));
  const n = id => host.nodes.get(id);
  const tick = async (plan, gap) => {
    host.advanceTime(60000);
    host.expireTimer(60000);
    const { id, params } = host.sent.at(-1).message;
    assert.equal(params.name, 'codex_progress_read');
    assert.ok(params.arguments.continuation);
    host.receive({ id, result: await snapshot(params.arguments, plan, gap) });
    await uiTick();
  };
  assert.equal(n('planCount').textContent, '已完成 1 / 3');
  assert.equal(n('plan').children[0].children[0].textContent, '✓');
  assert.equal(n('plan').children[1].children[0].textContent, '2');
  assert.doesNotMatch(host.html, /id="details"|执行详情与验证证据|Execution details and verification evidence/);
  assert.equal(n('verificationSection').hidden, true);
  await tick();
  await tick();
  assert.equal(n('planCount').textContent, '已完成 1 / 3');
  assert.equal(n('stage').textContent, progressIntentPlan[1].step);
  const parallel = [...progressIntentPlan, { step: '核对样本', status: 'inProgress' }];
  await tick(parallel);
  assert.deepEqual(n('segments').children.map(el => el.getAttribute('data-step')),
    ['completed', 'inProgress', 'pending', 'inProgress']);
  assert.equal(n('plan').children.filter(el => el.getAttribute('data-step') === 'inProgress').length, 2);
  assert.match(n('stage').textContent, /2/);
  await tick(undefined, true);
  await tick();
  assert.equal(n('planCount').hidden, true);
  assert.equal(n('stageSection').hidden, true);
  assert.equal(n('segments').children.length, 0);
  await tick(parallel.map((step, i) => i === 1 ? { ...step, status: 'completed' } : step));
  assert.equal(n('planCount').textContent, '已完成 2 / 4');
  assert.equal(n('stage').textContent, '核对样本');
  await tick([]);
  assert.equal(n('plan').children.length, 0);
  assert.equal(n('planSection').hidden, true);
  assert.equal(n('planStatus').hidden, true);
  assert.equal(host.sent.filter(({ message }) => message.method === 'ui/message').length, 0);
});

test('progress steps label executor evidence without granting actions or replacing native history', async t => {
  const binding = { deviceId: 'a'.repeat(64), admissionGeneration: 'one' };
  const report = { ...binding, reportedSteps: progressIntentPlan };
  const host = await openProgress(t, undefined, progressResult(report), chatCapabilities);
  const n = id => host.nodes.get(id);
  const refresh = async facts => {
    const done = host.click('refresh');
    host.receive({ id: host.sent.at(-1).message.id, result: progressResult({ ...report, ...facts }) });
    await done;
  };
  assert.match(n('planLabel').textContent, /执行方上报/);
  assert.match(n('stageLabel').textContent, /执行方上报/);
  const originalTime = successfulTime(host);
  const failed = host.click('refresh');
  host.receive({ id: host.sent.at(-1).message.id, result: { isError: true,
    structuredContent: { state: 'error', error: { message: 'Native connection not ready' } } } });
  await failed;
  assert.equal(successfulTime(host), originalTime);
  assert.match(n('planLabel').textContent, /执行方上报.*步骤待核实/);
  assert.equal(n('status').textContent, '刷新失败，进度待核实');
  assert.equal(host.timerCount(60_000), 0);
  assert.equal(n('planCount').hidden, true);
  assert.equal(n('stageSection').hidden, true);
  await refresh({ notices: ['gap'], planStale: true });
  assert.equal(n('plan').children.length, 3);
  assert.equal(n('planCount').hidden, true);
  assert.doesNotMatch(n('plan').textContent, /执行中/);
  await refresh({ waiting: 'userInput' });
  assert.equal(n('planCount').hidden, false);
  assert.equal(n('waitHint').hidden, false);
  assert.equal(n('supplement').hidden, true);
  assert.equal(n('interrupt').hidden, true);
  await refresh({ status: 'completed', verification: { exitCode: 0 } });
  assert.equal(n('nextStep').hidden, true);
  assert.equal(n('viewResult').hidden, false);
  assert.doesNotMatch(n('plan').textContent, /执行中/);
  host.selectLanguage('en');
  assert.match(n('planLabel').textContent, /Executor report/);
  await refresh({ status: 'completed', plan: [] });
  await refresh({ status: 'completed' });
  assert.equal(n('plan').children.length, 0);
  await refresh({ scope: { ...progressScope, turnId: 'successor' } });
  assert.equal(n('refresh').disabled, true);
  assert.equal(n('actionArea').hidden, true);
  assert.equal(n('planSection').hidden, true);
  assert.equal(n('messageRefresh').disabled, true);
});

test('progress custom stage labels waiting steps as history even with parallel work', async t => {
  const plan = [...progressIntentPlan, { step: 'Review', status: 'inProgress' }];
  const host = await openProgress(t, undefined, progressResult({ components: ['stage', 'plan'], plan, waiting: 'approval' }));
  const n = id => host.nodes.get(id);
  assert.equal(n('waitHint').hidden, false);
  assert.equal(n('stageLabel').textContent, '上次进行');
  assert.doesNotMatch(n('stage').textContent + n('plan').textContent, /同时进行|执行中/);
  host.selectLanguage('en');
  assert.equal(n('stageLabel').textContent, 'Last active');
  assert.doesNotMatch(n('stage').textContent, /in progress/i);
  const done = host.click('refresh');
  host.receive({ id: host.sent.at(-1).message.id, result: progressResult({ plan, pendingApprovals: 0 }) });
  await done;
  assert.equal(n('stageLabel').textContent, 'Current stage');
  assert.match(n('stage').textContent, /Steps in progress · 2/);
});

test('V4 progress lays out the same native facts for progress, waiting, evidence and a custom order', async t => {
  const facts = progressFacts(await readProgress(progressScope, undefined, progressIntentFixture()));
  const nodeIds = { status: 'statusRow', stage: 'stageSection', completed: 'completedSection',
    next: 'nextSection', updated: 'lastRead', waiting: 'waitHint', verification: 'verificationSection', plan: 'planSection' };
  for (const components of progressIntentLayouts) {
    const host = await openProgress(t, undefined, progressResult({ ...facts, components }));
    const children = () => host.nodes.get('components').children.filter(node => !node.hidden);
    const visible = components.filter(name => !components.includes('plan') || !['completed', 'next'].includes(name));
    const evidence = visible.filter(name => !['status', 'waiting', 'updated'].includes(name));
    const assertOrder = () => {
      assert.deepEqual(children(), evidence.map(name => host.nodes.get(nodeIds[name])));
      assert.equal(host.nodes.get('statusRow').hidden, false);
      assert.equal(host.nodes.get('waitHint').hidden, false);
      assert.equal(host.nodes.get('lastRead').hidden, !components.includes('updated'));
    };
    assertOrder();
    if (components.includes('stage')) assert.equal(host.nodes.get('stage').textContent, progressIntentPlan[1].step);
    if (components.includes('completed')) assert.equal(host.nodes.get('completedSteps').textContent, progressIntentPlan[0].step);
    if (visible.includes('next')) assert.equal(host.nodes.get('nextSteps').textContent, progressIntentPlan[2].step);
    if (components.includes('waiting')) assert.match(host.nodes.get('waitHint').textContent, /回答原生问题/);
    if (components.includes('verification')) {
      assert.match(host.nodes.get('verification').textContent, /命令退出码 0/);
    }
    host.selectLanguage('en');
    assertOrder();
    host.receive(progressNotification(progressResult({ ...facts, components: ['status'] })));
    assertOrder();
    assert.equal(host.sent.filter(({ message }) => message.method === 'ui/initialize').length, 1);
    const refreshing = host.click('refresh');
    const { message } = host.sent.at(-1);
    assert.equal(message.params.name, 'codex_progress_read');
    assert.deepEqual(JSON.parse(JSON.stringify(message.params.arguments)),
      { ...boundProgressScope, cursor: 'first-cursor', continuation: fixtureContinuation });
    host.receive({ id: message.id, result: progressResult({ ...facts, components: ['status'] }) });
    await refreshing;
    assertOrder();
    assert.equal(host.sent.filter(({ message }) => message.method === 'tools/call').length, 2);
  }
});

test('V4 progress distinguishes missing or stale evidence and fails closed on an invalid layout', async t => {
  const facts = progressFacts(await readProgress(progressScope, undefined, progressIntentFixture({ gap: true })));
  const components = ['stage', 'plan', 'verification', 'waiting'];
  const host = await openProgress(t, undefined, progressResult({ ...facts, components }));
  assert.equal(host.nodes.get('stageSection').hidden, true);
  assert.match(host.nodes.get('planLabel').textContent, /步骤待核实/);
  assert.match(host.nodes.get('verification').textContent, /此前观察到/);
  assert.equal(host.nodes.get('waitHint').hidden, false);
  const empty = await openProgress(t, undefined, progressResult({ components: ['verification'] }));
  assert.match(empty.nodes.get('verification').textContent, /暂无可核实/);
  const accepted = await openProgress(t, undefined, progressResult({ activity: null }));
  assert.equal(accepted.nodes.get('statusRow').hidden, false);
  assert.equal(accepted.nodes.get('verificationSection').hidden, true);
  const failed = await openProgress(t, undefined, progressResult({ components: ['updated'], status: 'failed',
    nativeError: true }));
  assert.equal(failed.nodes.get('statusRow').hidden, false);
  assert.equal(failed.nodes.get('warning').hidden, false);
  assert.ok(failed.html.indexOf('id="warning"') < failed.html.indexOf('id="actionArea"'));
  const invalid = await approvalHost(t, 'https://fixture.invalid', { resource: 'progress' });
  invalid.receive({ id: invalid.sent[0].message.id, result: uiInit });
  await uiTick();
  invalid.receive(progressNotification(progressResult({ components: ['status', 'status'] })));
  assert.equal(invalid.nodes.get('refresh').disabled, true);
  assert.equal(invalid.timerCount(60000), 0);
  assert.equal(invalid.sent.some(({ message }) => message.method === 'tools/call'), false);
});

test('V4-R02 progress UI separates partial plans from stale plans and never infers a unique stage', async t => {
  const seventeen = Array.from({ length: 17 }, (_, i) => ({ step: 'Inventory review ' + (i + 1),
    status: i === 2 || i === 16 ? 'inProgress' : i < 2 ? 'completed' : 'pending' }));
  const facts = async (plan, gap = false) => progressFacts(await readProgress(progressScope, undefined, {
    ...progressIntentFixture(),
    receive: () => ({ gap, messages: [{ sequence: 1, message: { method: 'turn/plan/updated',
      params: { ...progressScope, plan } } }], nextCursor: 'first-cursor', pendingRequests: [] })
  }));
  const partial = await facts(seventeen);
  const host = await openProgress(t, undefined,
    progressResult({ ...partial, components: ['stage', 'plan', 'completed', 'next'] }));
  const elements = host.nodes;
  function partialLabels(pattern) {
    for (const key of ['planLabel', 'completedLabel', 'nextLabel']) assert.match(elements.get(key).textContent, pattern);
  }
  const refresh = async data => {
    const done = host.click('refresh');
    host.receive({ id: host.sent.at(-1).message.id, result: progressResult(data) });
    await done;
  };
  assert.equal(elements.get('stageSection').hidden, true);
  assert.equal(elements.get('plan').children.length, 16);
  assert.equal(elements.get('planCount').hidden, true);
  partialLabels(/部分列表/);
  assert.doesNotMatch(elements.get('planLabel').textContent, /步骤待核实/);
  await refresh({});
  partialLabels(/部分列表/);
  assert.equal(elements.get('stageSection').hidden, true);
  await refresh(await facts(seventeen, true));
  partialLabels(/步骤待核实.*部分列表/);
  await refresh(await facts(seventeen.slice(0, 5)));
  assert.equal(elements.get('stageSection').hidden, false);
  assert.equal(elements.get('stage').textContent, seventeen[2].step);
  for (const key of ['planLabel', 'completedLabel', 'nextLabel']) assert.doesNotMatch(elements.get(key).textContent, /部分列表|步骤待核实/);
  host.selectLanguage('en');
  await refresh(partial);
  partialLabels(/Partial list/);
  assert.equal(elements.get('stageSection').hidden, true);
});

test('historical executor reads reject partial item pages even with a complete-looking list', async () => {
  for (const flags of [{ state: 'partial' }, { state: 'ok', truncated: true }]) {
    const view = await readProgress(progressScope, undefined, {
      active: () => false, pending: () => [], historySteps: true, supports: () => true,
      receive: () => ({ messages: [] }),
      query: method => method === 'thread/turns/list'
        ? { state: 'ok', result: { data: [{ id: progressScope.turnId, status: 'completed' }] } }
        : { ...flags, result: { data: [{ turnId: progressScope.turnId, item: { id: 'partial',
          type: 'agentMessage', phase: 'commentary', text: 'CB_STEPS_V1\n[x] Check' } }] } }
    });
    assert.equal(view.historical, undefined);
    assert.ok(view.notices.includes('historyPartial'));
  }
});

test('unverified steps remain labeled after cursor reads without showing window diagnostics', async t => {
  const facts = { status: 'completed', durationMs: 265620, notices: ['gap'], planStale: true };
  const host = await mountProgress(t, noticeFacts(facts), chatCapabilities, false, undefined, true);
  const n = id => host.nodes.get(id);
  assert.equal(n('planStatus').textContent, '步骤待核实');
  await respondToCard(host, noticeFacts({ status: 'completed' }));
  assert.equal(n('warning').hidden, true);
  assert.equal(n('status').textContent, '本轮已结束');
  assert.equal(n('planStatus').textContent, '步骤待核实');
  await refreshProgressCard(host, { status: 'completed', pendingApprovals: 0 });
  host.selectLanguage('en');
  assert.equal(n('planStatus').textContent, 'Steps unverified');
  assert.equal(n('planCount').hidden, true);
  assert.equal(noticeCalls(host).length, 0);
});

test('historical prefix permits only independently verified history on a manual terminal card', async t => {
  const historicalReportedSteps = ['Check', 'Review', 'Verify'].map(step => ({ step, status: 'completed' }));
  const facts = { status: 'completed', historicalReportedSteps, historyGapExcluded: true,
    pendingApprovals: 0, notices: ['gap'], planStale: true, verification: { exitCode: 0, prior: true } };
  const host = await mountProgress(t, noticeFacts(facts), chatCapabilities, false, undefined, true);
  const n = id => host.nodes.get(id);
  assert.equal(n('plan').children.length, 0);
  await respondToCard(host, noticeFacts(facts));
  for (let i = 0; i < 2; i++) {
    assert.equal(n('planLabel').textContent, '本轮步骤历史 · 执行方上报');
    assert.equal(n('planCount').textContent, '已完成 3 / 3');
    assert.match(n('verification').textContent, /此前观察到的命令退出码 0/);
    assert.equal(n('warning').hidden, true);
    assert.equal(n('stageSection').hidden, true);
    for (const action of ['nextStep', 'continueTask', 'interrupt', 'handlePending']) assert.equal(n(action).hidden, true);
    await refreshProgressCard(host, facts);
  }
  // The old card can retain a prior exit. It must obtain the list afresh.
  await refreshProgressCard(host, { status: 'completed', pendingApprovals: 0, planStale: true,
    notices: ['gap'], historyBlocked: 'eventScope' });
  assert.equal(n('plan').children.length, 0);
  assert.match(n('verification').textContent, /此前观察到的命令退出码 0/);
  await refreshProgressCard(host, facts);
  assert.equal(n('planCount').textContent, '已完成 3 / 3');
  for (const variation of [{ notices: ['gap', 'eventMore'] }, { notices: ['gap', 'eventTruncated'] },
    { historyGapExcluded: undefined }, { planTruncated: true }, { plan: [] }]) {
    await refreshProgressCard(host, { ...facts, ...variation });
    assert.equal(n('plan').children.length, 0);
  }
  assert.equal(host.timerCount(60_000), 0);
  assert.equal(messagesSent(host).length, 0);
  assert.equal(noticeCalls(host).length, 0);
});

test('R4-02 labels only the independent executor history and leaves native progress and actions alone', async t => {
  const lastExecutorReport = ['Check', 'Review', 'Verify'].map(step => ({ step, status: 'completed' }));
  const old = lastExecutorReport.map(({ step }, i) => ({ step, status: i ? 'pending' : 'inProgress' }));
  const opening = noticeFacts({ stepSequence: 366, reportedSteps: old });
  const terminal = { status: 'completed', stepSequence: 366, reportedSteps: old, planStale: true,
    notices: ['gap'], resultRequest: 'unavailable', pendingApprovals: 0 };
  const host = await mountProgress(t, opening, chatCapabilities);
  const n = name => host.nodes.get(name);
  await respondToCard(host, noticeFacts({ ...terminal, lastExecutorReport }));
  assert.match(n('planLabel').textContent, /^执行方最后上报（历史记录）$/);
  assert.equal(n('planCount').textContent, '3 / 3');
  assert.equal(n('planProgress').hidden, true);
  assert.equal(n('status').textContent, '本轮已结束');
  assert.equal(n('viewResult').hidden, true);
  host.selectLanguage('en');
  assert.equal(n('planLabel').textContent, 'Last executor report (history)');
  assert.equal(n('plan').children[0].getAttribute('data-step'), 'completed');

  const incomplete = [lastExecutorReport[0], { step: 'Review', status: 'inProgress', blocked: true, blockerReason: 'Waiting for CI' },
    { step: 'Verify', status: 'pending' }];
  await refreshProgressCard(host, { ...terminal, stepSequence: 715, lastExecutorReport: incomplete });
  assert.equal(n('planCount').textContent, '1 / 3');
  assert.equal(n('plan').children[1].getAttribute('data-step'), 'reportedBlocker');
  assert.match(n('plan').children[1].textContent, /Waiting for CI.*Blocked \(historical report\)/);
  assert.equal(n('status').textContent, 'Turn ended');
  await refreshProgressCard(host, terminal);
  assert.match(n('planLabel').textContent, /Step completion unverified/);
  assert.equal(n('planCount').hidden, true);
  assert.equal(n('refresh').disabled, false);
  assert.equal(host.timerCount(60_000), 0);
  assert.deepEqual(noticeCalls(host), []);
  assert.deepEqual(messagesSent(host), []);

  for (const override of [
    { plan: [] }, { plan: [old[0]], planPartial: true }, { planTruncated: true },
    { notices: ['gap', 'eventMore'] }, { notices: ['gap', 'conflictingDuration'] },
    { status: 'failed' }, { status: 'interrupted' }, { status: 'unknown' }, { pendingApprovals: 1 },
    { lastExecutorReport: [{ ...lastExecutorReport[0], extra: true }] },
    { task: { projectId: 'fixture', taskKey: 'other', bindingRevision: 1 } }
  ]) {
    const card = await mountProgress(t, opening, chatCapabilities);
    await respondToCard(card, noticeFacts({ ...terminal, lastExecutorReport, ...override }));
    assert.doesNotMatch(card.nodes.get('planLabel').textContent, /执行方最后上报/);
    assert.deepEqual(noticeCalls(card), []);
    assert.deepEqual(messagesSent(card), []);
  }
});

test('R4-02 signed continuation history does not feed a gap into report control or schedule another read', async t => {
  const terminal = { status: 'completed', resultRequest: 'unavailable', notices: [], pendingApprovals: 0 };
  const history = { ...terminal, planStale: true, lastExecutorReport: [{ step: 'Historical check', status: 'completed' }] };
  const host = await mountProgress(t, noticeFacts({ ...history, notices: ['gap'] }), chatCapabilities, false, undefined, true);
  assert.equal(latestRequest(host).params.arguments.reportCheck, undefined);
  await respondToCard(host, noticeFacts(history));
  assert.equal(host.nodes.get('planCount').textContent, '1 / 1');
  assert.equal(host.nodes.get('viewResult').hidden, true);
  await refreshProgressCard(host, history);
  await host.click('viewResult');
  assert.equal(host.sent.filter(({ message }) => message.params?.name === 'codex_progress_read').length, 2);
  assert.equal(host.timerCount(60_000) + host.timerCount(250), 0);
  assert.deepEqual(noticeCalls(host), []);
  assert.deepEqual(manualCalls(host), []);
  assert.deepEqual(messagesSent(host), []);

  // A cached running opening can still contain an original offer. Its control
  // path must see the same empty notices with or without the historical display.
  for (const facts of [terminal, history]) {
    const cached = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
    await respondToCard(cached, noticeFacts(facts));
    assert.deepEqual(noticeCalls(cached).map(call => call.params.arguments.operation), ['arm']);
    await respondToCard(cached, controlReply({ version: 1, state: 'suppressed', reason: 'notEligible' }));
    assert.equal(cached.sent.filter(({ message }) => message.params?.name === 'codex_progress_read').length, 1);
    assert.equal(cached.timerCount(60_000) + cached.timerCount(250), 0);
    assert.equal(cached.nodes.get('viewResult').hidden, true);
    assert.deepEqual(manualCalls(cached), []);
    assert.deepEqual(messagesSent(cached), []);
  }
});

test('historical executor steps are read-only on every verified terminal mount', async t => {
  const historicalReportedSteps = ['Check', 'Review', 'Verify'].map(step => ({ step, status: 'completed' }));
  for (const status of ['completed', 'interrupted']) {
    const facts = { status, historicalReportedSteps, pendingApprovals: 0 };
    const initial = progressResult(facts);
    const host = await mountProgress(t, initial, chatCapabilities, false);
    const n = id => host.nodes.get(id);
    assert.equal(n('plan').children.length, 0);
    host.receive({ id: host.sent[2].message.id, result: initial });
    await uiTick();
    assert.match(n('planLabel').textContent, /历史.*执行方上报/);
    assert.equal(n('planCount').textContent, '已完成 3 / 3');
    assert.equal(n('planStatus').hidden, true);
    assert.equal(n('stageSection').hidden, true);
    assert.equal(n('nextStep').hidden, true);
    assert.equal(n('status').textContent, status === 'completed' ? '已完成' : '已中断');
    host.selectLanguage('en');
    assert.match(n('planLabel').textContent, /history.*Executor report/);
    await refreshProgressCard(host, { status });
    assert.equal(n('plan').children.length, 0);
    await refreshProgressCard(host, { ...facts, notices: ['gap'] });
    assert.equal(n('plan').children.length, 0);
    await refreshProgressCard(host, { ...facts, plan: [] });
    assert.equal(n('plan').children.length, 0);
    assert.ok(host.sent.filter(x => x.message.method === 'tools/call').every(x =>
      x.message.params.name === 'codex_progress_read'));
    assert.equal(host.sent.some(x => x.message.method === 'ui/message'), false);
  }
  for (const fields of [{}, { status: 'completed', planTruncated: true },
    { status: 'completed', historicalReportedSteps: [{ step: '<bad>', status: 'pending' }] }]) {
    const host = await openProgress(t, undefined, progressResult({ historicalReportedSteps, ...fields }));
    assert.equal(host.nodes.get('plan').children.length, 0);
    host.hide();
  }
});

test('progress follows verified activity until real steps replace it', async t => {
  for (const source of ['plan', 'reportedSteps']) {
    const host = await openProgress(t, undefined, progressResult({ pendingApprovals: 0, activity: null }));
    const n = id => host.nodes.get(id);
    const refresh = data => refreshProgressCard(host, { pendingApprovals: 0, ...data });
    assert.equal(n('stageSection').hidden, false);
    assert.equal(n('stage').textContent, '暂无可核实的步骤或活动。');
    assert.equal(n('status').textContent, '执行中');
    const activity = { kind: 'commandExecution', state: 'current', phase: 'started', sequence: 1, text: 'PRIVATE' };
    await refresh({ activity });
    assert.match(n('stage').textContent, /当前活动.*命令执行/);
    assert.doesNotMatch(n('stage').textContent, /PRIVATE|%|1\s*\/\s*1/);
    assert.equal(n('planCount').hidden, true);
    await refresh({ activity, waiting: 'approval', pendingApprovals: 1 });
    assert.equal(n('status').textContent, '等待审批');
    assert.doesNotMatch(n('stage').textContent, /当前活动/);
    await refresh({ activity, notices: ['gap'] });
    assert.equal(n('planStatus').textContent, '步骤待核实');
    assert.equal(n('warning').hidden, true);
    assert.doesNotMatch(n('stage').textContent, /当前活动/);
    await refresh({ [source]: progressIntentPlan, stepSequence: 4 });
    assert.equal(n('planStatus').hidden, true);
    assert.equal(n('plan').children.length, 3);
    await refresh({ [source]: [{ step: 'Older', status: 'completed' }], stepSequence: 2 });
    assert.equal(n('planCount').hidden, true);
    assert.doesNotMatch(n('plan').textContent, /Older/);
    host.hide();
  }
});

test('default terminal progress describes command and observed activity without inventing steps', async t => {
  const observed = { kind: 'agentMessage', state: 'observed', phase: 'finished', sequence: 4, text: 'PRIVATE' };
  for (const [status, exitCode, prior, expected] of [
    ['completed', 0, false, '本轮已结束'], ['completed', 7, false, '本轮已结束'],
    ['failed', 7, true, '失败'], ['interrupted', 0, true, '已中断']
  ]) {
    const host = await openProgress(t, undefined, progressResult({ status, durationMs: 31000,
      activity: observed, verification: { exitCode, prior } }));
    const n = id => host.nodes.get(id);
    assert.equal(n('status').textContent, expected);
    assert.equal(n('stageSection').hidden, false);
    assert.match(n('stage').textContent, new RegExp('命令执行.*' + (prior ? '此前' : '最近') + '.*退出码 ' + exitCode));
    assert.doesNotMatch(n('stage').textContent, /PRIVATE|验收通过|%|\/ 1/);
    assert.ok(n('planSection').hidden && n('planCount').hidden && n('planProgress').hidden);
    host.hide();
  }
  const host = await openProgress(t, undefined, progressResult({ status: 'completed', activity: observed }));
  const n = id => host.nodes.get(id);
  assert.match(n('stage').textContent, /最近观察到的结束.*Codex 消息/);
  await refreshProgressCard(host, { status: 'completed', notices: ['gap'], activity: observed });
  assert.equal(n('stageSection').hidden, true);
  assert.equal(n('planStatus').textContent, '步骤待核实');
  await refreshProgressCard(host, { status: 'completed', plan: progressIntentPlan, stepSequence: 6,
    activity: observed, verification: { exitCode: 0 } });
  assert.equal(n('stageSection').hidden, true);
  assert.equal(n('plan').children.length, 3);
  host.hide();

  const custom = await openProgress(t, undefined, progressResult({ status: 'completed', components: ['status'],
    verification: { exitCode: 0 } }));
  assert.equal(custom.nodes.get('stageSection').hidden, true);
  assert.equal(custom.nodes.get('verificationSection').hidden, true);
  custom.hide();
});

test('explicit verification separates command exit, interruption and acceptance', async t => {
  for (const [status, exitCode] of [['completed', 7], ['interrupted', 0]]) {
    const facts = { status, components: ['status', 'verification'], verification: { exitCode }, activity: { kind: 'agentMessage',
      phase: 'finished', state: 'observed', sequence: 9 }, result: { text: 'PRIVATE' } };
    const host = await openProgress(t, undefined, progressResult(facts));
    const n = id => host.nodes.get(id);
    assert.equal(n('status').textContent, status === 'completed' ? '本轮已结束' : '已中断');
    assert.match(n('verification').textContent, new RegExp('命令退出码 ' + exitCode));
    assert.doesNotMatch(n('verification').textContent, /PRIVATE|验收通过/);
    assert.equal(n('planProgress').hidden, true);
    host.selectLanguage('en');
    assert.match(n('verification').textContent, /command exit code/);
    if (status === 'interrupted') assert.match(n('advice').textContent, /may still be running/);
    await refreshProgressCard(host, { status, notices: ['gap'], verification: { exitCode, prior: true } });
    assert.match(n('verification').textContent, /Earlier observed/);
  }
  const host = await openProgress(t, undefined, progressResult({ status: 'completed',
    activity: { kind: 'mcpToolCall', state: 'observed', phase: 'finished', sequence: 3 } }));
  assert.match(host.nodes.get('stage').textContent, /最近观察到的结束.*MCP 工具调用/);
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
});

test('CUI02 progress UI clears an empty Plan and describes only verified activity as current', async t => {
  const current = { kind: 'commandExecution', phase: 'started', sequence: 2, state: 'current' };
  const plan = [{ step: 'Prior native stage', status: 'inProgress' }];
  const host = await openProgress(t, undefined, progressResult({ plan, activity: current }));
  const n = id => host.nodes.get(id);
  const refresh = async data => {
    const done = host.click('refresh');
    host.receive({ id: host.sent.at(-1).message.id, result: progressResult(data) });
    await done;
  };
  assert.equal(n('stage').textContent, plan[0].step);
  assert.equal(n('planCount').hidden, false);
  assert.equal(n('planProgress').value, 0);
  assert.equal(n('planProgress').max, 1);

  await refresh({ plan: [], activity: current });
  assert.equal(n('plan').children.length, 0);
  assert.equal(n('planCount').hidden, true);
  assert.equal(n('planCount').textContent, '');
  assert.equal(n('planProgress').hidden, true);
  assert.equal(n('planProgress').value, undefined);
  assert.equal(n('planProgress').max, undefined);
  assert.equal(n('planSection').hidden, true);
  assert.equal(n('stage').textContent, '当前活动 · 命令执行');

  await refresh({ plan: [], planPartial: true, activity: current });
  assert.equal(n('planSection').hidden, false);
  assert.match(n('planLabel').textContent, /部分列表/);
  assert.equal(n('planCount').hidden, true);
  await refresh({ plan, planPartial: true, activity: current });
  assert.equal(n('stage').textContent, '当前活动 · 命令执行');
  assert.equal(n('planCount').hidden, true);
  await refresh({ plan, planStale: true, activity: current, notices: ['gap'] });
  assert.equal(n('stage').textContent, '最近观察到的开始 · 命令执行');
  assert.equal(n('warning').hidden, true);
  assert.match(n('planLabel').textContent, /步骤待核实/);
  const observed = { ...current, phase: 'finished', sequence: 3, state: 'observed' };
  await refresh({ plan: [], activity: observed });
  assert.equal(n('stage').textContent, '最近观察到的结束 · 命令执行');
  await refresh({ plan: [], activity: current, waiting: 'form' });
  assert.equal(n('stage').textContent, '最近观察到的开始 · 命令执行');
  assert.equal(n('status').textContent, '等待处理 MCP 表单请求');

  await refresh({ plan: [], activity: null });
  assert.equal(n('stage').textContent, '暂无可核实的步骤或活动。');
  host.selectLanguage('en');
  assert.equal(n('status').textContent, 'In progress');
  await refresh({ plan: [] });
  assert.equal(n('stage').textContent, 'No verified steps or activity available.');
  await refresh({ plan: [], activity: current });
  assert.equal(n('stage').textContent, 'Current activity · Command execution');
  await refresh({ status: 'completed', plan: [], activity: observed, durationMs: 420 });
  assert.equal(n('stage').textContent, 'Last observed end · Command execution');
  assert.equal(n('planCount').hidden, true);
});

test('CUI02-R02 progress shows incomplete evidence without Plan or displayable activity', async t => {
  for (const notices of [['gap'], ['eventTruncated'], ['eventMore'], ['gap', 'eventTruncated', 'eventMore']]) {
    const host = await openProgress(t, undefined, progressResult({ notices }));
    const n = id => host.nodes.get(id);
    assert.equal(n('planSection').hidden, true);
    assert.equal(n('stageSection').hidden, true);
    assert.equal(n('warning').hidden, true);
    assert.equal(n('planStatus').textContent, '步骤待核实');
    assert.equal(n('noReplay').hidden, true);
    host.hide();
  }

  const wait = await openProgress(t, undefined, progressResult({ notices: ['gap'], waiting: 'userInput', activity: null }));
  assert.equal(wait.nodes.get('status').textContent, '等待用户回答');
  assert.match(wait.nodes.get('waitHint').textContent, /回答原生问题/);
  assert.doesNotMatch(wait.nodes.get('waitHint').textContent, /缺口/);
  assert.equal(wait.nodes.get('warning').hidden, true);
  assert.doesNotMatch(wait.nodes.get('stage').textContent, /任务已接收/);
  wait.hide();

  const priority = await openProgress(t, undefined, progressResult({
    notices: ['threadFault', 'eventTruncated'], components: ['updated']
  }));
  assert.equal(priority.nodes.get('status').textContent, '状态待核实');
  assert.match(priority.nodes.get('alerts').children[0].textContent, /无法确认任务状态/);
  assert.equal(priority.nodes.get('alerts').children.length, 1);
  assert.match(priority.nodes.get('noReplay').textContent, /请勿重复派发/);
  priority.hide();
});

test('CUI02-R02 progress first frame of an unverified Turn allows only scoped verification', async t => {
  const admission = { deviceId: 'a'.repeat(64), admissionGeneration: 'generation-1' };
  const host = await openProgress(t, undefined, progressResult({ ...admission, state: 'unverified', status: 'unknown',
    notices: ['eventMore'], activity: { kind: 'commandExecution', phase: 'started', sequence: 2, state: 'observed' } }),
  chatCapabilities);
  const n = id => host.nodes.get(id);
  assert.equal(n('status').textContent, '状态待核实');
  assert.equal(n('stageSection').hidden, true);
  assert.equal(n('elapsedRow').hidden, true);
  assert.equal(n('lastRead').textContent, '尚无已核实的查询结果。');
  assert.equal(n('inspect').hidden, false);
  for (const action of ['supplement', 'interrupt', 'handlePending', 'continueTask', 'viewResult']) assert.equal(n(action).hidden, true);
  assert.equal(n('messageRefresh').disabled, true);
  assert.match(n('noReplay').textContent, /请勿重复派发/);
  const refresh = host.click('refresh');
  assert.equal(host.sent.at(-1).message.method, 'tools/call');
  assert.deepEqual(JSON.parse(JSON.stringify(host.sent.at(-1).message.params)), {
    name: 'codex_progress_read', arguments: { ...progressScope, expectedDeviceId: admission.deviceId,
      expectedAdmissionGeneration: admission.admissionGeneration, cursor: 'first-cursor', continuation: fixtureContinuation }
  });
  host.receive({ id: host.sent.at(-1).message.id, result: progressResult({ ...admission, status: 'completed', durationMs: 420 }) });
  await refresh;
  assert.equal(n('status').textContent, '本轮已结束');
  assert.match(n('elapsed').textContent, /0\.42/);
  assert.equal(n('viewResult').hidden, false);
  assert.equal(n('interrupt').hidden, true);
  assert.equal(host.timerCount(60000), 0);
});

test('CUI02 progress reserves the signed 16 KiB budget for native plan and history receipts', async () => {
  const scope = { ...progressScope, threadId: '界'.repeat(512), turnId: '行'.repeat(512) };
  const binding = { ...scope, deviceId: 'a'.repeat(64), admissionGeneration: 'generation-1' };
  const codec = progressContinuations();
  const plan = Array.from({ length: 8 }, () => ({ step: '证'.repeat(180), status: 'pending' }));
  const pending = { method: 'thread/turns/list', rpcId: 'existing-query', remaining: 1,
    params: { threadId: scope.threadId, limit: 8, cursor: 'x'.repeat(2450) } };
  const messages = Array.from({ length: 8 }, (_, index) => ({ sequence: index + 1, message: {
    method: 'item/started', params: { ...scope, item: { id: 'command-' + index, type: 'commandExecution', status: 'inProgress' } }
  } }));
  const sealAttempts = [];
  const view = await readProgress(scope, 'prior-progress-cursor', {
    receive: () => ({ messages, pendingRequests: [], nextCursor: 'event-tail' }),
    active: () => true,
    supports: () => true,
    resume: original => {
      assert.equal(original.rpcId, pending.rpcId);
      return { state: 'pending', rpcId: original.rpcId };
    },
    query: () => assert.fail('a pending receipt should not be sent again'),
    itemKey: id => codec.itemKey(binding, id),
    seal: (cursor, data) => {
      const token = codec.seal(binding, cursor, data);
      sealAttempts.push({ withActivity: Object.hasOwn(data, 'activity'), signed: !!token });
      return token;
    }
  }, { ...pending, plan, eventCursor: 'prior-event-cursor' });
  const facts = progressFacts(view);
  assert.deepEqual(sealAttempts, [{ withActivity: true, signed: false }, { withActivity: false, signed: true }]);
  assert.equal(facts.status, 'inProgress');
  assert.equal(facts.activity.state, 'observed');
  assert.ok(view.notices.includes('historyPending'));
  assert.ok(facts.continuation.length <= 16 * 1024);
  const checkpoint = codec.open(facts.continuation, binding, facts.cursor);
  assert.deepEqual(checkpoint.plan, plan);
  assert.deepEqual(checkpoint.params, pending.params);
  assert.equal(checkpoint.rpcId, pending.rpcId);
  assert.equal(checkpoint.activity, undefined);
});

test('F01-R01 progress UI follows the actual unverified cursor from open or an existing binding', async t => {
  for (const alreadyBound of [false, true]) {
    const codec = progressContinuations();
    let dispatched = 0;
    const reads = {
      receive: ({ cursor }) => cursor === 'C3' ? {
        nextCursor: 'C4', pendingRequests: [], messages: [{ sequence: 17, message: {
          method: 'turn/completed', params: { threadId: progressScope.threadId, turn: { id: progressScope.turnId, status: 'completed' } }
        } }]
      } : { nextCursor: cursor === 'C2' ? 'C3' : cursor === 'C1' ? 'C2' : 'C1', pendingRequests: [], hasMore: true, messages: Array.from({ length: 16 }, (_, i) => ({
        sequence: i + 1, message: { method: 'item/completed', params: { threadId: progressScope.threadId, turnId: 'other',
          item: { type: 'commandExecution', status: 'completed' } } }
      })) },
      active: () => false,
      supports: () => true,
      query(method) {
        if (method === 'thread/turns/list') { dispatched++; return { state: 'pending', rpcId: 'history-A' }; }
        return { state: 'ok', result: { data: [] } };
      },
      resume(history) {
        assert.equal(history.rpcId, 'history-A');
        return { state: 'ok', result: { data: [] } };
      },
      seal: (cursor, history) => codec.seal(progressScope, cursor, history)
    };
    const read = ({ cursor, continuation }) => readProgress(progressScope, cursor, reads,
      continuation && codec.open(continuation, progressScope, cursor));
    const initial = await read({});
    assert.equal(initial.state, 'unverified');
    const host = await openProgress(t, undefined, alreadyBound
      ? progressResult({ cursor: 'C0', continuation: codec.seal(progressScope, 'C0', { eventCursor: 'C0' }) })
      : { structuredContent: boundProgressFacts(initial) });
    const refresh = async () => {
      const done = host.click('refresh');
      const { message } = host.sent.at(-1);
      assert.equal(message.params.name, 'codex_progress_read');
      const data = await read(message.params.arguments);
      host.receive({ id: message.id, result: { structuredContent: boundProgressFacts(data) } });
      await done;
      const { cursor, continuation } = message.params.arguments;
      return codec.open(continuation, progressScope, cursor).eventCursor;
    };
    if (alreadyBound) assert.equal(await refresh(), 'C0');
    assert.equal(host.nodes.get('status').textContent, '状态待核实');
    assert.equal(host.nodes.get('noReplay').textContent, '状态无法确认，请勿重复派发；刷新后再试。');
    assert.equal(await refresh(), 'C3');
    assert.equal(host.nodes.get('status').textContent, '本轮已结束');
    assert.equal(dispatched, alreadyBound ? 2 : 1);
    host.hide();
  }
});

test('progress UI binds once, refreshes with its own cursor, and renders bilingual status and risk warnings', async t => {
  for (const origin of ['https://fixture.invalid', 'null']) {
    const host = await openProgress(t, origin);
    assert.equal(host.nodes.get('status').textContent, '执行中');
    assert.equal(host.nodes.get('elapsed').textContent, '不可用');
    assert.equal(host.nodes.get('elapsedRow').hidden, true);
    host.receive(progressNotification(progressResult({ scope: { ...progressScope, turnId: 'other' }, status: 'failed' })));
    await host.click('refresh', false);
    assert.equal(host.sent.length, 3);
    const refreshing = host.click('refresh');
    await host.click('refresh');
    assert.equal(host.sent.length, 4);
    const { message, target } = host.sent.at(-1);
    assert.equal(target, origin === 'null' ? '*' : origin);
    assert.deepEqual(JSON.parse(JSON.stringify(message.params)), {
      name: 'codex_progress_read', arguments: { ...boundProgressScope, cursor: 'first-cursor', continuation: fixtureContinuation }
    });
    host.receive({ id: message.id + 1, result: progressResult({ status: 'failed' }) });
    host.receive({ id: message.id, result: progressResult({ status: 'failed' }) }, { from: 'https://other.invalid' });
    const literal = '<img src=x onerror=alert(1)>';
    host.receive({ id: message.id, result: progressResult({ status: 'completed', durationMs: 4300, pendingApprovals: 0,
      plan: [{ step: '<b>Plan</b>', status: 'completed' }], result: { text: literal, truncated: true },
      events: [{ sequence: 8, kind: 'commandExecution', phase: 'finished', command: 'private command' }],
      notices: ['gap', 'threadFault', 'historyMore'], cursor: 'next-cursor' }) });
    await refreshing;
    host.receive({ id: message.id, result: progressResult({ status: 'failed' }) });
    assert.equal(host.nodes.get('status').textContent, '状态待核实');
    assert.equal(host.nodes.get('elapsedRow').hidden, true);
    assert.equal(host.nodes.get('terminalHistory').hidden, true);
    for (const id of ['view', 'activePlan', 'terminalPlan', 'activity', 'activitySection',
      'result', 'resultSection', 'raw', 'rawEvents', 'events', 'binding', 'scope', 'epoch', 'threadId', 'turnId', 'summary']) {
      assert.equal(host.nodes.has(id), false, id);
    }
    assert.equal(host.nodes.get('planSection').hidden, false);
    assert.match(host.nodes.get('plan').children[0].textContent, /已省略技术内容/);
    assert.doesNotMatch([...host.nodes.values()].map(node => node.textContent).join(' '), /onerror|private command/);
    assert.match(host.nodes.get('alerts').textContent, /无法确认任务状态/);
    assert.doesNotMatch(host.nodes.get('alerts').textContent, /缺口/);
    assert.match(host.nodes.get('noReplay').textContent, /请勿重复派发/);
    host.selectLanguage('en');
    assert.equal(host.document.documentElement.lang, 'en');
    assert.equal(host.nodes.get('status').textContent, 'Status unverified');
    assert.equal(host.nodes.get('elapsedRow').hidden, true);
    const next = host.click('refresh');
    assert.equal(host.sent.at(-1).message.params.arguments.cursor, 'next-cursor');
    host.receive({ id: host.sent.at(-1).message.id, result: progressResult({ cursor: 'later-cursor' }) });
    await next;
    assert.equal(host.nodes.get('status').textContent, 'Status unverified');
    assert.equal(host.nodes.get('terminalHistory').hidden, true);
    const verified = host.click('refresh');
    assert.equal(host.sent.at(-1).message.params.arguments.cursor, 'later-cursor');
    host.receive({ id: host.sent.at(-1).message.id, result: progressResult({ status: 'completed', durationMs: 4300, durationSource: 'native' }) });
    await verified;
    assert.equal(host.nodes.get('status').textContent, 'Turn ended');
    assert.equal(host.nodes.get('elapsed').textContent, '4.3 s');
    assert.doesNotMatch(host.nodes.get('alerts').textContent, /gap/);
    host.hide();
  }
});

const progressText = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

test('H03 opens and refreshes from the MCP JSON text representation', async t => {
  const initial = progressResult({ components: ['status', 'updated', 'verification'] }).structuredContent;
  const host = await openProgress(t, undefined, progressText(initial));
  const updated = host.nodes.get('lastRead').textContent;
  host.advanceTime(86_122);
  const done = host.click('refresh');
  const { id } = host.sent.at(-1).message;
  const completed = progressResult({ status: 'completed', durationMs: 86_122, verification: { exitCode: 0 } }).structuredContent;
  host.receive({ id, result: progressText(completed) });
  await done;
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
  assert.match(host.nodes.get('verification').textContent, /退出码 0/);
  assert.notEqual(host.nodes.get('lastRead').textContent, updated);
  assert.equal(host.timerCount(60000), 0);
});

test('H03 rejects inconsistent, malformed and out-of-scope refresh responses without consuming them', async t => {
  const completed = progressResult({ status: 'completed', verification: { exitCode: 0 } }).structuredContent;
  const host = await openProgress(t);
  const updated = successfulTime(host);
  host.advanceTime(86_122);
  const reply = async response => {
    const done = host.click('refresh');
    host.receive({ id: host.sent.at(-1).message.id, ...response });
    await done;
    assert.equal(successfulTime(host), updated);
    assert.doesNotMatch(host.nodes.get('alerts').textContent, /private-detail/);
  };
  for (const result of [
    { structuredContent: completed, ...progressText({ ...completed, status: 'failed' }) },
    { content: [{ type: 'text', text: 'private-detail' }] },
    { structuredContent: completed, content: [{ type: 'text', text: 'private-detail' }] },
    progressText({ ...completed, continuation: null }),
    progressText({ ...completed, status: 'made-up' }),
    progressText({ ...completed, notices: {} }),
    { isError: true, ...progressText(completed) }
  ]) {
    await reply({ result });
    assert.match(host.nodes.get('alerts').textContent, /响应格式或内容无效/);
    assert.equal(host.nodes.get('refresh').disabled, false);
  }
  for (const [code, expected] of [[-32601, /不支持进度刷新/], [-32602, /拒绝了刷新参数/]]) {
    await reply({ error: { code, message: 'private-detail', data: { secret: 'private-detail' } } });
    assert.match(host.nodes.get('alerts').textContent, expected);
  }
  await reply({ error: { code: -32603, message: 'private-detail', data: { secret: 'private-detail' } } });
  assert.equal(host.nodes.get('status').textContent, '刷新失败，进度待核实');
  assert.equal(host.timerCount(60_000), 0);
  await reply({ result: progressText(completed), error: { code: -32603 } });
  assert.match(host.nodes.get('alerts').textContent, /响应格式或内容无效/);
  for (const key of ['epoch', 'threadId', 'turnId']) {
    const scoped = await openProgress(t);
    const done = scoped.click('refresh');
    scoped.receive({ id: scoped.sent.at(-1).message.id, result: progressText({
      ...completed, scope: { ...progressScope, [key]: 'other' }
    }) });
    await done;
    assert.equal(scoped.nodes.get('status').textContent, '卡片已失效');
    assert.equal(scoped.nodes.get('refresh').disabled, true);
  }
  const reordered = Object.fromEntries(Object.entries(completed).reverse());
  const done = host.click('refresh');
  assert.equal(host.sent.at(-1).message.params.arguments.cursor, 'first-cursor');
  host.receive({ id: host.sent.at(-1).message.id, result: { structuredContent: completed, ...progressText(reordered) } });
  await done;
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
});

test('H03-R01 enforces the same size and structure budget before applying progress', async t => {
  const complete = progressResult({ status: 'completed', padding: '' }).structuredContent;
  const atSize = length => ({ ...complete, padding: 'x'.repeat(length - JSON.stringify(complete).length) });
  const wire = [
    data => ({ structuredContent: data }),
    progressText,
    data => ({ structuredContent: data, ...progressText(data) })
  ];
  const deeplyNested = Array.from({ length: 16 }).reduce(value => ({ value }), {});
  for (const encode of wire) {
    const host = await openProgress(t);
    const updated = successfulTime(host);
    host.advanceTime(86_122);
    async function reply(result) {
      const done = host.click('refresh');
      host.receive({ id: host.sent.at(-1).message.id, result });
      await done;
    }
    for (const data of [atSize(66803), atSize(65537), { ...complete, padding: deeplyNested },
      { ...complete, padding: ['"'.repeat(20000), '\\'.repeat(20000)] }]) {
      await reply(encode(data));
      assert.match(host.nodes.get('alerts').textContent, /响应格式或内容无效/);
      assert.equal(successfulTime(host), updated);
    }
    await reply({ structuredContent: { ...complete, padding: new Date() } });
    assert.match(host.nodes.get('alerts').textContent, /响应格式或内容无效/);
    assert.equal(successfulTime(host), updated);
    await reply({ structuredContent: atSize(65536), ...progressText(atSize(65535)) });
    assert.match(host.nodes.get('alerts').textContent, /响应格式或内容无效/);
    assert.equal(successfulTime(host), updated);
    await reply(encode(atSize(65536)));
    assert.equal(host.nodes.get('status').textContent, '本轮已结束');
    assert.notEqual(successfulTime(host), updated);
  }
});

test('progress UI clears waiters on timeout and teardown, and rejects cross-scope or stale replies', async t => {
  const host = await openProgress(t);
  const expired = host.click('refresh');
  const first = host.sent.at(-1).message.id;
  host.expireTimer(25000);
  await expired;
  assert.equal(host.nodes.get('refresh').disabled, false);
  assert.equal(host.nodes.get('status').textContent, '刷新超时，进度待核实');
  const cross = host.click('refresh');
  const second = host.sent.at(-1).message.id;
  host.receive({ id: first, result: progressResult({ status: 'completed' }) });
  host.receive({ id: second, result: progressResult({ scope: { ...progressScope, threadId: 'different' }, cursor: 'bad' }) });
  await cross;
  assert.equal(host.nodes.get('status').textContent, '卡片已失效');
  assert.match(host.nodes.get('alerts').textContent, /此卡片与当前接入不再匹配。请在会话中核对作用域后重新开卡。/);
  assert.equal(host.nodes.get('refresh').disabled, true);
  assert.equal(host.timerCount(60000), 0);
  const staleHost = await openProgress(t);
  const stale = staleHost.click('refresh');
  assert.equal(staleHost.sent.at(-1).message.params.arguments.cursor, 'first-cursor');
  staleHost.receive({ id: staleHost.sent.at(-1).message.id, result: { isError: true, structuredContent: {
    state: 'error', error: { code: 'scopeRejected', message: 'Stale epoch' }
  } } });
  await stale;
  assert.match(staleHost.nodes.get('alerts').children[0].textContent, /此卡片已失效/);
  assert.equal(staleHost.nodes.get('refresh').disabled, true);
  assert.equal(staleHost.waiterCount, 0);

  const open = await openProgress(t);
  const pending = open.click('refresh');
  const id = open.sent.at(-1).message.id;
  open.receive({ id: 'teardown', method: 'ui/resource-teardown' });
  await pending;
  assert.equal(open.sent.at(-1).message.id, 'teardown');
  assert.equal(open.waiterCount, 0);
  open.receive({ id, result: progressResult({ status: 'completed' }) });
  await open.click('refresh');
  assert.equal(open.sent.at(-1).message.id, 'teardown');
  assert.equal(open.nodes.get('status').textContent, '卡片已关闭');
});

test('V2 progress separates questions and approvals and does not infer a wait from unverified facts', async t => {
  for (const [facts, expected] of [
    [{ waiting: 'userInput', pendingApprovals: 0 }, '等待用户回答'],
    [{ waiting: 'approval', pendingApprovals: 1 }, '等待审批'],
    [{ waiting: 'form', pendingApprovals: 0 }, '等待处理 MCP 表单请求'],
    [{ waiting: 'url', pendingApprovals: 0 }, '等待授权'],
    [{ waiting: 'approval', pendingApprovals: 0 }, '执行中'],
    [{ waiting: 'userInput', notices: ['gap'] }, '等待用户回答'],
    [{ status: 'unknown' }, '状态待核实'],
    [{ state: 'unverified', status: 'unknown', waiting: 'userInput' }, '状态待核实'],
    [{ status: 'failed', waiting: 'approval', nativeError: true }, '失败']
  ]) {
    const host = await openProgress(t, undefined, progressResult(facts));
    assert.equal(host.nodes.get('status').textContent, expected);
    assert.equal(host.nodes.get('waitHint').hidden, !expected.startsWith('等待'));
    if (expected === '等待审批') {
      for (const id of ['metrics', 'pendingRow', 'waitHint']) assert.equal(host.nodes.get(id).hidden, false);
      assert.equal(host.nodes.get('pendingLabel').textContent, '待审批');
      assert.equal(host.nodes.get('pending').textContent, '1');
      assert.match(host.nodes.get('waitHint').textContent, /待审批请求/);
    }
    if (facts.waiting === 'form') {
      assert.equal(host.nodes.get('waitHint').textContent, '请在原生交互中核对可用操作。');
      host.selectLanguage('en');
      assert.equal(host.nodes.get('status').textContent, 'Waiting on an MCP form request');
      assert.equal(host.nodes.get('waitHint').textContent, 'Review the native request for the available actions.');
    }
    if (facts.nativeError) assert.equal(host.nodes.get('warning').hidden, false);
    if (facts.notices?.includes('gap')) assert.equal(host.nodes.get('warning').hidden, true);
    if (expected === '状态待核实') assert.equal(host.nodes.get('noReplay').hidden, false);
    host.hide();
  }
});

test('progress shows a responding blocker without offering another native answer', async t => {
  const waiting = { waiting: 'form', pendingApprovals: 1, waitingResponding: true };
  const host = await openProgress(t, undefined, progressResult(waiting), chatCapabilities);
  assert.equal(host.nodes.get('status').textContent, '正在提交，等候确认');
  assert.equal(host.nodes.get('messageRefresh').disabled, false);
  for (const name of ['handlePending', 'supplement', 'interrupt']) {
    assert.equal(host.nodes.get(name).hidden, true);
    await host.click(name);
  }
  assert.equal(messagesSent(host).length, 0);
  await refreshProgressCard(host, { waiting: 'approval', pendingApprovals: 2 });
  assert.equal(host.nodes.get('status').textContent, '等待审批');
  assert.equal(host.nodes.get('handlePending').hidden, false);
  const review = host.click('handlePending');
  assertChatMessage(latestRequest(host), '请查看有哪些事项需要我处理。',
    { version: 1, action: 'handlePending', scope: boundProgressScope });
  await respondToCard(host, {});
  await review;
  await refreshProgressCard(host, { pendingApprovals: 0 });
  assert.equal(host.nodes.get('status').textContent, '执行中');
  assert.equal(host.nodes.get('handlePending').hidden, true);
  assert.equal(messagesSent(host).length, 1);
  assert.deepEqual(noticeCalls(host), []);
});

test('progress card shows the local login command and HTTP status for failed Codex authentication', async t => {
  const host = await openProgress(t, undefined, progressResult({ status: 'failed', nativeError: true,
    nativeErrorDetails: { reason: 'authenticationRequired', httpStatusCode: 401, message: 'private-detail' } }));
  const warning = host.nodes.get('alerts').textContent;
  assert.match(warning, /未登录/);
  assert.match(warning, /codex login --device-auth/);
  assert.match(warning, /HTTP 401/);
  assert.doesNotMatch(warning, /private-detail/);
  host.hide();
});

test('progress card clears an earlier retry warning only on verified completion of the same Turn', async t => {
  const retry = progressResult({ nativeError: true, notices: ['nativeError'] });
  const host = await openProgress(t, undefined, retry);
  const refresh = async (card, facts) => {
    const done = card.click('refresh');
    card.receive({ id: card.sent.at(-1).message.id, result: progressResult(facts) });
    await done;
  };
  const alerts = card => card.nodes.get('alerts').textContent;
  assert.match(alerts(host), /Codex 执行出错/);
  for (const facts of [
    { state: 'unverified', status: 'unknown' },
    { status: 'unknown', terminalUnconfirmed: true, provisionalTerminal: 'completed' },
    { status: 'completed', continuation: 'invalid' }
  ]) {
    await refresh(host, facts);
    assert.match(alerts(host), /Codex 执行出错/);
  }
  await refresh(host, { status: 'completed' });
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
  assert.equal(host.nodes.get('warning').hidden, true);

  const conflicting = await openProgress(t, undefined, retry);
  await refresh(conflicting, { status: 'unknown', notices: ['conflictingStatus'] });
  assert.match(alerts(conflicting), /Codex 执行出错/);

  const wrongTurn = await openProgress(t, undefined, retry);
  await refresh(wrongTurn, { scope: { ...progressScope, turnId: 'old-turn' }, status: 'completed' });
  assert.equal(wrongTurn.nodes.get('status').textContent, '卡片已失效');
  assert.match(alerts(wrongTurn), /Codex 执行出错/);
});

function uiDetailResult(approvalCard) {
  return { structuredContent: approvalCard };
}

async function verifyQuestionMount(host, data) {
  const { message } = host.sent.at(-1);
  const { epoch, threadId, turnId, requestHandle, continuationScope, ...details } = data;
  const scope = { epoch, threadId, turnId, requestHandle };
  assert.equal(message.params.name, 'codex_interaction_read');
  assert.equal(canonicalJson(message.params.arguments), canonicalJson(scope));
  assert.equal(host.nodes.get('accept').disabled, true);
  host.receive({ id: message.id, result: uiDetailResult({ ...scope, ...details }) });
  await uiTick();
}

function uiReadyDetail({ kind = 'elicitation', mode = kind === 'elicitation' ? 'form' : undefined, ...data } = {}) {
  const view = { state: 'ready', kind, ...(mode && { mode, serverName: 'fixture' }),
    ...(mode === 'form' && { fields: [] }), decisions: ['accept', 'decline'], expiresAt: Date.now() + 60000, ...data };
  const previewVersion = '1'.repeat(64);
  const previewDigest = '2'.repeat(64);
  return uiDetailResult({ ...uiScope, ...view, previewVersion, previewDigest });
}

async function startUiDetail(t, { language = 'zh-CN' } = {}) {
  const host = await approvalHost(t, 'https://fixture.invalid', { language });
  host.receive({ id: host.sent[0].message.id, result: uiInit });
  await uiTick();
  host.receive({ ...uiSummary, params: { structuredContent: { ...uiScope, state: 'pending' } } });
  const next = host.next();
  host.click('refresh');
  const { message } = await next;
  assert.equal(message.params.name, 'codex_approval_read');
  assert.equal(canonicalJson(message.params.arguments), canonicalJson(uiScope));
  return { host, id: message.id, done: host.nextStatus() };
}

const uiToolNames = host => host.sent.filter(({ message }) => message.method === 'tools/call').map(({ message }) => message.params.name);

test('unified R-01 trusted question, approval and form forwarding each request one scoped status update', async t => {
  for (const [kind, action] of [['question', 'accept'], ['command', 'accept'], ['command', 'decline'],
    ['command', 'cancel'], ['elicitation', 'accept'], ['elicitation', 'decline'], ['elicitation', 'cancel']]) {
    await t.test(kind + ' ' + action, async t => {
      const host = await approvalHost(t, 'https://fixture.invalid', { language: 'en' });
      host.receive({ id: host.sent[0].message.id, result: { ...uiInit, hostCapabilities: chatCapabilities } });
      await uiTick();
      const continuationScope = { ...uiScope, deviceId: 'a'.repeat(64), turnId: 'original', admissionGeneration: 'generation' };
      const question = kind === 'question';
      const card = question ? uiDetailResult({ ...uiScope, turnId: continuationScope.turnId, continuationScope,
        state: 'ready', kind: 'userInput', questions: [
          { id: 'choice', header: 'Choice', question: 'Choose', options: [{ label: 'First' }, { label: 'Second' }] },
          { id: 'note', header: 'Note', question: 'Add a note' }
        ] }) : uiReadyDetail({ kind, continuationScope, decisions: ['accept', 'decline', 'cancel'],
        ...(kind === 'elicitation' && { fields: [{ name: 'opaque-fixture', required: true, type: 'string' }] }) });
      host.receive({ ...uiSummary, params: card });
      if (question) await verifyQuestionMount(host, card.structuredContent);
      const fields = host.nodes.get('fields').children;
      if (question) {
        fields[0].children.at(-2).children[1].children[0].checked = true;
        fields[1].children.at(-2).children[0].value = 'Note for native reply only';
      } else if (fields.length) {
        fields[0].children.at(-2).children[0].value = 'Value for native reply only';
      }
      const chinese = action !== 'decline';
      host.selectLanguage(chinese ? 'zh-CN' : 'en');
      host.receive(hostContextChange({ theme: 'dark' }));
      const notifications = () => host.sent.filter(({ message }) => message.method === 'ui/message');
      await host.click(action, false);
      assert.equal(notifications().length, 0);
      const submitted = host.click(action);
      const request = host.sent.at(-1).message;
      assert.equal(request.params.name, question ? 'codex_interaction_answer' : 'codex_approval_submit');
      if (question) assert.deepEqual(JSON.parse(JSON.stringify(request.params.arguments.answers)), {
        choice: { answers: ['Second'] }, note: { answers: ['user_note: Note for native reply only'] }
      });
      else if (kind === 'elicitation' && action === 'accept') {
        assert.equal(request.params.arguments.content['opaque-fixture'], 'Value for native reply only');
      }
      await host.click(action);
      assert.equal(notifications().length, 0);
      host.receive({ id: request.id, result: uiDetailResult({ state: 'forwarded', decision: question ? 'answered' : action,
        continuationScope: { ...continuationScope, details: 'not in message' } }) });
      await submitted;
      const [{ message }] = notifications();
      assertChatMessage(message, chinese ? '请查询我回复后的任务状态。' : 'Please check the status after my reply.',
        { version: 1, action: 'interactionForwarded', state: 'forwarded', scope: continuationScope });
      assert.match(host.nodes.get('status').textContent, chinese ? /^回复已转发$/ : /^Reply forwarded\.$/);
      host.receive({ id: message.id, result: {} });
      await uiTick();
      host.selectLanguage('en');
      assert.equal(host.nodes.get('handoff-status').textContent, 'Status check requested.');
      host.selectLanguage('zh-CN');
      assert.equal(host.nodes.get('handoff-status').textContent, '已请求查询状态');
      await host.click(action);
      assert.equal(notifications().length, 1);
      assert.deepEqual(uiToolNames(host), [...(question ? ['codex_interaction_read'] : []), request.params.name]);
    });
  }
});

test('unified R-01 never retries handoff or treats history, mismatches or message ambiguity as success', async t => {
  for (const scenario of ['history', 'pending', 'unknown', 'expired', 'invalid', 'isError', 'missing', 'changed',
    'no capability', 'old host', 'rejected', 'needs confirmation', 'timeout', 'closed before reply', 'closed during message']) {
    await t.test(scenario, async t => {
      const host = await approvalHost(t, 'https://fixture.invalid', { language: 'en' });
      host.receive({ id: host.sent[0].message.id, result: { ...uiInit,
        hostCapabilities: scenario === 'no capability' ? {} :
          scenario === 'old host' ? legacyMessageCapabilities : chatCapabilities } });
      await uiTick();
      const continuationScope = { ...uiScope, turnId: 'original', deviceId: 'a'.repeat(64), admissionGeneration: 'generation' };
      const card = uiDetailResult({ ...uiScope, turnId: 'original', continuationScope, state: 'ready', kind: 'userInput',
        questions: [{ id: 'note', header: 'Note', question: 'Add a note' }] });
      host.receive({ ...uiSummary, params: card });
      await verifyQuestionMount(host, card.structuredContent);
      host.nodes.get('fields').children[0].children.at(-2).children[0].value = 'Fixture note';
      const submitted = host.click('accept');
      const { id } = host.sent.at(-1).message;
      const state = { history: 'alreadyResponded', pending: 'pending', unknown: 'unknown', expired: 'stale', invalid: 'error' }[scenario] ?? 'forwarded';
      const result = { ...uiDetailResult({ state, reason: scenario, continuationScope: scenario === 'missing' ? undefined
        : { ...continuationScope, ...(scenario === 'changed' && { turnId: 'new-turn' }) } }), ...(scenario === 'isError' && { isError: true }) };
      if (scenario === 'closed before reply') host.hide();
      host.receive({ id, result });
      await submitted;
      const messages = () => host.sent.filter(({ message }) => message.method === 'ui/message');
      const delivered = ['rejected', 'needs confirmation', 'timeout', 'closed during message'].includes(scenario);
      assert.equal(messages().length, Number(delivered));
      if (['no capability', 'old host', 'missing', 'changed'].includes(scenario)) {
        assert.match(host.nodes.get('handoff-status').textContent, /Check the original turn in chat/);
      }
      if (delivered) {
        const messageId = messages()[0].message.id;
        assertChatMessage(messages()[0].message, 'Please check the status after my reply.',
          { version: 1, action: 'interactionForwarded', state: 'forwarded', scope: continuationScope });
        if (scenario === 'timeout') host.expireTimer(25000);
        else {
          if (scenario === 'closed during message') host.hide();
          host.receive({ id: messageId, result: scenario === 'rejected' ? { isError: true } : { requiresConfirmation: true } });
        }
        await uiTick();
        assert.match(host.nodes.get('handoff-status').textContent, scenario === 'rejected' ? /rejected/ :
          scenario === 'closed during message' ? /Requesting/ : /delivery unknown/);
        assert.match(host.nodes.get('status').textContent, /forwarded/i);
        host.receive({ id: messageId, result: {} });
        await host.click('refresh');
        assertUiActionsDisabled(host);
        assert.deepEqual(uiToolNames(host), ['codex_interaction_read', 'codex_interaction_answer']);
      }
      if (scenario === 'isError') assert.match(host.nodes.get('status').textContent, /Submission status unknown/);
      if (['pending', 'unknown', 'isError'].includes(scenario)) {
        const queried = host.click('refresh');
        assert.equal(host.sent.at(-1).message.params.name, 'codex_interaction_read');
        host.receive({ id: host.sent.at(-1).message.id,
          result: uiDetailResult({ state: 'alreadyResponded', decision: 'answered', continuationScope }) });
        await queried;
      }
      host.receive(hostContextChange({ theme: 'dark' }));
      await host.click('accept');
      assert.equal(messages().length, Number(delivered));
      assert.equal(uiToolNames(host).filter(name => name === 'codex_interaction_answer').length, 1);
    });
  }
});

test('R-01-R1 distinguishes unsent answers, unavailable details and unconfirmed replies', async t => {
  const scope = { ...uiScope, turnId: 'fixture-turn' };
  const detail = { ...scope, state: 'ready', kind: 'userInput',
    questions: [{ id: 'note', header: 'Note', question: 'Enter a note' }] };
  async function open(t, { summary = detail, rejectPost } = {}) {
    const host = await approvalHost(t, 'https://fixture.invalid', { language: 'zh-CN', rejectPost });
    host.receive({ id: host.sent[0].message.id, result: { ...uiInit, hostCapabilities: chatCapabilities } });
    await uiTick();
    host.receive({ ...uiSummary, params: uiDetailResult(summary) });
    if (summary.kind === 'userInput' && summary.state === 'ready') await verifyQuestionMount(host, summary);
    return host;
  }
  function copy(host, zh, en) {
    assert.match(host.nodes.get('status').textContent, zh);
    host.selectLanguage('en');
    assert.match(host.nodes.get('status').textContent, en);
    host.selectLanguage('zh-CN');
    assert.match(host.nodes.get('status').textContent, zh);
  }
  async function checkReadFailure(host) {
    const read = host.click('refresh');
    const { message } = host.sent.at(-1);
    assert.equal(message.params.name, 'codex_interaction_read');
    assert.equal(canonicalJson(message.params.arguments), canonicalJson(scope));
    host.receive({ id: message.id, result: { isError: true } });
    await read;
  }
  const rejectAnswer = message => message.params?.name === 'codex_interaction_answer';

  await t.test('initial question details are unavailable', async t => {
    const host = await open(t, { summary: { ...detail, state: 'pending' } });
    await checkReadFailure(host);
    copy(host, /问答详情不可用/, /Question details unavailable/);
    assert.deepEqual(uiToolNames(host), ['codex_interaction_read']);
  });
  await t.test('answer was never posted', async t => {
    const host = await open(t, { rejectPost: rejectAnswer });
    host.nodes.get('fields').children[0].children.at(-2).children[0].value = 'Fixture note';
    await host.click('accept');
    copy(host, /本次回答尚未提交/, /No answer was submitted/);
    assert.deepEqual(uiToolNames(host), ['codex_interaction_read']);
    await checkReadFailure(host);
    copy(host, /问答详情不可用/, /Question details unavailable/);
  });
  for (const result of ['timeout', 'pending']) await t.test(result + ' then a failed read', async t => {
    const host = await open(t);
    host.nodes.get('fields').children[0].children.at(-2).children[0].value = 'Fixture note';
    const submit = host.click('accept');
    if (result === 'timeout') host.expireTimer(25000);
    else host.receive({ id: host.sent.at(-1).message.id, result: uiDetailResult({ state: 'pending' }) });
    await submit;
    if (result === 'timeout') copy(host, /提交状态未知/, /Submission status unknown/);
    await checkReadFailure(host);
    if (result === 'timeout') copy(host, /查询失败，提交状态仍未知/, /Status check failed.*still unconfirmed/);
    else copy(host, /回答状态待核实，请先查询状态/, /Answer unconfirmed.*Check status/);
    assert.equal(host.nodes.get('accept').disabled, true);
    await host.click('accept');
    assert.deepEqual(uiToolNames(host), ['codex_interaction_read', 'codex_interaction_answer', 'codex_interaction_read']);
    assert.equal(host.sent.filter(({ message }) => message.method === 'ui/message').length, 0);
  });
  await t.test('approval retains decision wording', async t => {
    const host = await open(t, { summary: uiReadyDetail({ kind: 'command' }).structuredContent,
      rejectPost: message => message.params?.name === 'codex_approval_submit' });
    await host.click('decline');
    copy(host, /本次批准或拒绝未提交/, /No decision was submitted/);
    const read = host.click('refresh');
    const { message } = host.sent.at(-1);
    assert.equal(message.params.name, 'codex_approval_read');
    host.receive({ id: message.id, result: { isError: true } });
    await read;
    copy(host, /审批详情不可用，尚未提交决定/, /Approval details unavailable.*No decision was submitted/);
    assert.deepEqual(uiToolNames(host), ['codex_approval_read']);
  });
});

function assertUiActionsDisabled(host) {
  for (const id of ['accept', 'decline', 'cancel']) {
    assert.equal(host.nodes.get(id).disabled, true);
    host.click(id);
  }
}

async function refreshUiDetail(host, result) {
  const next = host.next();
  const done = host.click('refresh');
  const { message } = await next;
  assert.equal(message.params.name, 'codex_approval_read');
  assert.equal(host.nodes.get('refresh').disabled, true);
  host.receive({ id: message.id, result });
  await done;
}

test('approval UI ignores premature tool results and rejects invalid host initialization', async t => {
  for (const result of [{ ...uiInit, protocolVersion: '2025-01-01' }, { ...uiInit, hostCapabilities: [] }]) {
    const host = await approvalHost(t, 'https://fixture.invalid');
    assert.equal(host.sent[0].message.method, 'ui/initialize');
    host.receive(uiSummary);
    await uiTick();
    assert.equal(host.nodes.get('request').hidden, true);
    host.receive({ id: host.sent[0].message.id, result });
    host.receive(uiSummary);
    await uiTick();
    assert.equal(host.sent.length, 1);
    assert.equal(host.nodes.get('request').hidden, true);
    assert.match(host.nodes.get('status').textContent, /未建立审批界面连接/);
  }
});

test('approval UI clears detail waiters on teardown and ignores a late preview', async t => {
  const { host, id } = await startUiDetail(t);
  assert.equal(host.waiterCount, 1);
  host.receive({ id: 'teardown', method: 'ui/resource-teardown' });
  host.receive({ id, result: uiReadyDetail() });
  await uiTick();
  assert.equal(host.waiterCount, 0);
  assert.equal(host.sent.at(-1).message.id, 'teardown');
  assert.equal(host.nodes.get('request').hidden, true);
  assert.equal(host.nodes.get('refresh').disabled, true);
  assertUiActionsDisabled(host);
});

test('R08 approval UI opens directly and requests local confirmation only on click', async t => {
  for (const origin of ['https://fixture.invalid', 'null']) {
    const host = await approvalHost(t, origin, { language: 'en-US' });
    host.receive({ id: host.sent[0].message.id, result: uiInit });
    await uiTick();
    const preview = uiReadyDetail({ kind: 'command', commandKind: 'command', cwd: 'D:/fixture' }).structuredContent;
    host.receive({ ...uiSummary, params: { structuredContent: preview } });
    assert.equal(host.nodes.get('cwd').textContent, 'D:/fixture');
    assert.equal(host.nodes.get('request').hidden, false);
    assert.equal(host.nodes.get('accept').disabled, false);
    host.click('accept', false);
    assert.deepEqual(uiToolNames(host), []);
    const done = host.click('accept');
    const { message } = host.sent.at(-1);
    assert.match(host.nodes.get('status').textContent, /^Waiting for local confirmation\.$/);
    assert.equal(message.params.name, 'codex_approval_submit');
    assert.equal(message.params.arguments.proof, undefined);
    host.receive({ id: message.id, result: { structuredContent: { state: 'error', error: { code: 'localConfirmationRequired' } } } });
    await done;
    assert.match(host.nodes.get('status').textContent, /Local approval was not confirmed/);
    assertUiActionsDisabled(host);
  }
});

test('approval UI times out the detail host call at 25 seconds and a read-only refresh can load it', { timeout: 5000 }, async t => {
  const { host, id, done } = await startUiDetail(t);
  host.expireTimer(25000);
  await done;
  const { nodes } = host;
  assert.match(nodes.get('status').textContent, /审批详情不可用，尚未提交决定/);
  assert.doesNotMatch(nodes.get('status').textContent, /提交状态未知/);
  assert.equal(nodes.get('request').hidden, true);
  assertUiActionsDisabled(host);
  host.receive({ id, result: uiReadyDetail() });
  await uiTick();
  assert.equal(nodes.get('request').hidden, true);
  await refreshUiDetail(host, uiReadyDetail());
  assert.equal(nodes.get('status').textContent, '');
  assert.equal(nodes.get('request').hidden, false);
  assert.equal(nodes.get('accept').disabled, false);
  assert.equal(nodes.get('decline').disabled, false);
  assert.equal(nodes.get('refresh').disabled, false);
  assert.deepEqual(uiToolNames(host), ['codex_approval_read', 'codex_approval_read']);
});

test('approval UI keeps explicit Bridge unknown read-only even if a refresh returns active detail', { timeout: 5000 }, async t => {
  const { host, id, done } = await startUiDetail(t);
  host.receive({ id, result: uiDetailResult({ state: 'unknown' }) });
  await done;
  assert.match(host.nodes.get('status').textContent, /提交状态未知/);
  await refreshUiDetail(host, uiReadyDetail());
  assert.match(host.nodes.get('status').textContent, /请先查询状态/);
  assert.equal(host.nodes.get('request').hidden, false);
  assertUiActionsDisabled(host);
  assert.deepEqual(uiToolNames(host), ['codex_approval_read', 'codex_approval_read']);
});

test('approval UI never repeats a timed-out submit and refresh can confirm its history', { timeout: 5000 }, async t => {
  const { host, id, done } = await startUiDetail(t);
  host.receive({ id, result: uiReadyDetail() });
  await done;
  const next = host.next();
  host.click('decline');
  const { message } = await next;
  assert.equal(message.params.name, 'codex_approval_submit');
  assert.equal(message.params.arguments.decision, 'decline');
  assert.equal(host.nodes.get('refresh').hidden, true);
  host.expireTimer(25000);
  await uiTick();
  const { nodes } = host;
  assert.match(nodes.get('status').textContent, /^提交状态未知，请先查询状态$/);
  host.selectLanguage('en');
  assert.match(nodes.get('status').textContent, /Check status first/);
  assertUiActionsDisabled(host);
  host.selectLanguage('zh-CN');
  assert.equal(nodes.get('refresh').hidden, false);
  assertUiActionsDisabled(host);
  await refreshUiDetail(host, uiReadyDetail());
  assert.equal(nodes.get('request').hidden, false);
  assert.match(nodes.get('status').textContent, /请先查询状态/);
  assertUiActionsDisabled(host);
  await refreshUiDetail(host, { isError: true, content: [] });
  assert.match(nodes.get('status').textContent, /^查询失败，提交状态仍未知。$/);
  assertUiActionsDisabled(host);
  await refreshUiDetail(host, uiDetailResult({ state: 'alreadyResponded', decision: 'decline' }));
  assert.match(nodes.get('status').textContent, /^回复已转发$/);
  assert.equal(nodes.get('refresh').hidden, true);
  assertUiActionsDisabled(host);
  assert.deepEqual(uiToolNames(host), ['codex_approval_read', 'codex_approval_submit',
    'codex_approval_read', 'codex_approval_read', 'codex_approval_read']);
});


test('approval UI selects an available host locale, falls back, and honors a manual choice', async t => {
  for (const { language, locale, expected, manual } of [
    { language: 'zh-CN', locale: 'en-US', expected: 'en' },
    { language: 'en-US', locale: 'zh-Hans-CN', expected: 'zh-CN' },
    { language: 'zh-CN', locale: 'fr-FR', expected: 'en' },
    { language: 'zh-CN', locale: 'invalid_locale', expected: 'zh-CN' },
    { language: 'fr-FR', expected: 'en' },
    { language: '', expected: 'en' },
    { language: 'en-US', locale: 'en-US', expected: 'zh-CN', manual: 'zh-CN' }
  ]) {
    const host = await approvalHost(t, 'https://fixture.invalid', { language });
    if (manual) host.selectLanguage(manual);
    host.receive({ id: host.sent[0].message.id, result: { ...uiInit, hostContext: { locale } } });
    await uiTick();
    assert.equal(host.document.documentElement.lang, expected);
    assert.equal(host.document.title, expected === 'en' ? 'Codex Bridge approval request' : 'Codex Bridge 授权请求');
    assert.equal(host.nodes.get('refresh').attributes.get('aria-label'), expected === 'en' ? 'Check status again' : '重新查询状态');
    const sends = host.sent.length;
    host.selectLanguage(expected === 'en' ? 'zh-CN' : 'en');
    assert.notEqual(host.document.documentElement.lang, expected);
    assert.equal(host.sent.length, sends);
  }
});

test('approval UI preserves native form values while switching before and during submission', { timeout: 5000 }, async t => {
  const { host, id, done } = await startUiDetail(t, { language: 'en-US' });
  const title = '原生 title';
  const result = uiReadyDetail({
    serverName: '原生-server',
    message: '原生 message',
    fields: [
      { name: 'nativeText', type: 'string', title, description: '原生 description', required: true, minLength: 2, maxLength: 16 },
      { name: 'nativeChoice', type: 'string', options: [{ value: 'unchanged', label: '原生 option' }], required: true },
      { name: 'nativeBool', type: 'boolean', required: false, default: true },
      { name: 'omitted', type: 'boolean', required: false, default: true }
    ]
  });
  host.selectLanguage('zh-CN');
  assert.deepEqual(uiToolNames(host), ['codex_approval_read']);
  host.receive({ id, result });
  await done;
  const { nodes } = host;
  const fields = nodes.get('fields');
  const [textGroup, choiceGroup, boolGroup, omittedGroup] = fields.children;
  const textBox = textGroup.children.at(-2).children[0];
  const choice = choiceGroup.children.at(-2).children[0];
  const optional = boolGroup.children[1];
  const boolControls = boolGroup.children.at(-2);
  const boolSelect = boolControls.children[0];
  assert.equal(optional.children[0].checked, false);
  assert.equal(boolControls.hidden, true);
  assert.equal(omittedGroup.children.at(-2).hidden, true);
  assert.equal(textGroup.children[0].textContent, title + '（必填）');
  assert.equal(textGroup.children[1].textContent, '原生 description');
  assert.equal(choice.children[1].textContent, '原生 option');
  assert.equal(nodes.get('server').textContent, '原生-server');
  assert.equal(nodes.get('message').textContent, '原生 message');
  textBox.value = 'x';
  host.click('accept');
  assert.match(nodes.get('status').textContent, /长度超出/);
  assert.match(textGroup.children.at(-1).textContent, /长度超出/);
  assert.equal(textBox.getAttribute('aria-invalid'), 'true');
  assert.equal(host.document.activeElement, textBox);
  host.selectLanguage('en');
  assert.match(nodes.get('status').textContent, /length of 原生 title/);
  assert.equal(textGroup.children[0].textContent, title + ' (required)');
  assert.equal(optional.children[1].textContent, 'Fill in this field');
  assert.equal(boolSelect.children[0].textContent, 'Select an option');
  assert.equal(boolSelect.children[1].textContent, 'Yes');
  textBox.value = '原生 value';
  choice.selectedIndex = 1;
  optional.children[0].checked = true;
  optional.children[0].handlers.get('change')();
  assert.equal(boolControls.hidden, false);
  boolSelect.selectedIndex = 2;
  optional.children[0].checked = false;
  optional.children[0].handlers.get('change')();
  assert.equal(boolControls.hidden, true);
  optional.children[0].checked = true;
  optional.children[0].handlers.get('change')();
  assert.equal(boolSelect.selectedIndex, 2);
  const requestCount = host.sent.length;
  host.receive(hostContextChange({ theme: 'dark', styles: { variables: { '--font-sans': 'Arial, sans-serif' } } }));
  assert.equal(host.sent.length, requestCount);
  assert.equal(host.document.documentElement.attributes.get('data-theme'), 'dark');
  assert.equal(fields.children[0], textGroup);
  assert.equal(textBox.value, '原生 value');
  assert.equal(choice.selectedIndex, 1);
  host.selectLanguage('zh-CN');
  assert.equal(fields.children[0], textGroup);
  assert.equal(textBox.value, '原生 value');
  assert.equal(choice.selectedIndex, 1);
  assert.equal(choice.children[1].textContent, '原生 option');
  assert.equal(optional.children[0].checked, true);
  assert.equal(boolSelect.selectedIndex, 2);
  assert.equal(boolSelect.children[2].textContent, '否');

  const next = host.next();
  host.click('accept');
  const { message } = await next;
  const payload = message.params.arguments;
  const expected = {
    ...uiScope, previewDigest: result.structuredContent.previewDigest, decision: 'accept',
    content: { nativeText: '原生 value', nativeChoice: 'unchanged', nativeBool: false }
  };
  assert.equal(canonicalJson(payload), canonicalJson(expected));
  host.selectLanguage('en');
  assert.match(nodes.get('status').textContent, /^Waiting for local confirmation\.$/);
  assertUiActionsDisabled(host);
  host.receive({ id: message.id, result: { structuredContent: { state: 'forwarded', decision: 'accept' } } });
  await uiTick();
  assert.match(nodes.get('status').textContent, /^Reply forwarded\.$/);
  host.selectLanguage('zh-CN');
  assert.match(nodes.get('status').textContent, /^回复已转发$/);
  assert.deepEqual(uiToolNames(host), ['codex_approval_read', 'codex_approval_submit']);
});

test('approval form read failure preserves the same preview input without replaying local confirmation', async t => {
  const { host, id, done } = await startUiDetail(t);
  const detail = uiReadyDetail({ fields: [{ name: 'note', type: 'string', required: true }] });
  host.receive({ id, result: detail });
  await done;
  const input = () => host.nodes.get('fields').children[0].children.at(-2).children[0];
  input().value = 'fixture note';
  await host.click('accept');
  const submit = latestRequest(host);
  assert.equal(submit.params.name, 'codex_approval_submit');
  assert.match(host.nodes.get('status').textContent, /等待本机确认/);
  await respondToCard(host, uiDetailResult({ error: { code: 'localConfirmationRequired' } }));
  await refreshUiDetail(host, { isError: true });
  assertUiActionsDisabled(host);
  await refreshUiDetail(host, detail);
  assert.equal(input().value, 'fixture note');
  assert.deepEqual(uiToolNames(host), ['codex_approval_read', 'codex_approval_submit', 'codex_approval_read', 'codex_approval_read']);
  assert.equal(host.nodes.get('accept').disabled, false);
});

test('R08 URL card offers refusal without displaying an unverified link', async t => {
  const { host, id, done } = await startUiDetail(t);
  host.receive({ id, result: uiReadyDetail({ mode: 'url', restriction: 'unsafeUrl', decisions: ['decline', 'cancel'] }) });
  await done;
  for (const lang of ['en', 'zh-CN']) {
    host.selectLanguage(lang);
    assert.equal(host.nodes.has('open-url'), false);
    assert.equal(host.nodes.get('accept').hidden, true);
    assert.equal(host.nodes.get('cancel').disabled, false);
  }
});

test('approval UI shows local and network targets and a readable permission restriction', async t => {
  const hiddenDetails = { source: 'private source', reason: 'private AI reason', command: 'private command' };
  for (const [details, visible] of [
    [{ kind: 'command', commandKind: 'command', cwd: 'D:/fixture' }, 'cwd'],
    [{ kind: 'command', commandKind: 'command', cwd: 'D:/private cwd',
      network: { host: 'example.invalid:443', protocol: 'https' } }, 'network'],
    [{ kind: 'permissions', restriction: 'permissionPolicy', decisions: ['decline'],
      permissionProfile: { network: { enabled: true }, fileSystem: { write: ['private permission path'] } } }, 'permissions']
  ]) {
    const { host, id, done } = await startUiDetail(t);
    host.receive({ id, result: uiReadyDetail({ ...hiddenDetails, ...details }) });
    await done;
    const { nodes } = host;
    for (const target of ['cwd', 'network']) {
      assert.equal(nodes.get(target + '-row').hidden, target !== visible);
    }
    const expected = { cwd: 'D:/fixture', network: 'example.invalid:443 · https', permissions: /网络访问\s+写入文件.*private permission path/ }[visible];
    if (typeof expected === 'string') assert.equal(nodes.get(visible).textContent, expected);
    else {
      assert.equal(nodes.get('restriction').hidden, false);
      assert.match(nodes.get('restriction').textContent, /禁止额外授权/);
      assert.equal(nodes.get('accept').hidden, true);
      assert.equal(nodes.get('decline').disabled, false);
    }
    if (visible !== 'permissions') {
      assert.equal(nodes.get('accept').textContent, '批准一次');
      assert.equal(nodes.get('accept').disabled, false);
    }
    for (const removed of ['source', 'source-row', 'reason', 'expires', 'expiry', 'command', 'codebox', 'diff', 'permissionProfile']) {
      assert.equal(nodes.has(removed), false, removed);
    }
    const rendered = [...nodes.values()].map(node => node.textContent).join(' ');
    assert.doesNotMatch(rendered, /private source|enabled|fileSystem|private cwd|private command/);
    if (visible === 'network') assert.equal(nodes.get('network').textContent, 'example.invalid:443 · https');
    host.hide();
  }
});

test('approval UI shows only file paths and change labels and keeps the stale-preview gate', { timeout: 5000 }, async t => {
  const { host, id, done } = await startUiDetail(t);
  const diff = '@@ fixture @@\n+原生 patch';
  const path = '原生/example.txt';
  host.receive({ id, result: uiReadyDetail({ kind: 'fileChange', changes: [
    { path, kind: { type: 'update', move_path: '原生/moved.txt' }, diff },
    { path: 'add.txt', kind: { type: 'add' }, diff },
    { path: 'delete.txt', kind: { type: 'delete' }, diff },
    { path: 'another.txt', kind: { type: 'add' }, diff },
    { path: 'other.txt', kind: { type: 'other' }, diff }
  ] }) });
  await done;
  const changes = host.nodes.get('changes');
  assert.equal(changes.hidden, false);
  const groups = () => changes.children.map(({ children: [heading, list] }) =>
    [heading.textContent, ...list.children.map(row => row.textContent)]);
  assert.deepEqual(groups(), [
    ['新增', 'add.txt', 'another.txt'], ['修改', path + ' → 原生/moved.txt'], ['删除', 'delete.txt'], ['未知变更类型', 'other.txt']
  ]);
  host.selectLanguage('en');
  assert.deepEqual(groups(), [
    ['Added', 'add.txt', 'another.txt'], ['Modified', path + ' → 原生/moved.txt'], ['Deleted', 'delete.txt'], ['Unknown change type', 'other.txt']
  ]);
  assert.doesNotMatch(changes.textContent, /原生 patch/);
  const next = host.next();
  host.click('accept');
  const { message } = await next;
  host.receive({ id: message.id, result: { structuredContent: { state: 'error', error: { code: 'previewChanged' } } } });
  await uiTick();
  assert.match(host.nodes.get('status').textContent, /review it/);
  host.selectLanguage('zh-CN');
  assert.match(host.nodes.get('status').textContent, /最新预览/);
  assert.equal(host.nodes.get('accept').disabled, true);
  host.click('accept');
  assert.deepEqual(uiToolNames(host), ['codex_approval_read', 'codex_approval_submit']);
});

for (const source of ['plan', 'reportedSteps']) {
  test('live step completion stays separate from Turn completion for ' + source, async t => {
    const done = ['Read', 'Check'].map(step => ({ step, status: 'completed' }));
    const facts = { [source]: done, stepSequence: 1, pendingApprovals: 0,
      activity: { state: 'current', kind: 'agentMessage', phase: 'started', sequence: 2 } };
    const host = await openProgress(t, undefined, progressResult(facts), chatCapabilities);
    const n = id => host.nodes.get(id);
    assert.equal(n('status').textContent, '执行中');
    assert.equal(n('stage').textContent, '当前步骤已完成，任务仍在执行');
    assert.equal(host.nodes.has('observed'), false);
    assert.equal(n('planCount').textContent, '已完成 2 / 2');
    assert.equal(n('viewResult').hidden, true);
    assert.equal(host.timerCount(60_000), 1);
    host.selectLanguage('en');
    assert.match(n('stage').textContent, /steps are complete.*still running/);
    for (const flags of [{ waiting: 'userInput' }, { planStale: true }, { notices: ['gap'] }, { planPartial: true }]) {
      await refreshProgressCard(host, { ...facts, ...flags });
      assert.doesNotMatch(n('stage').textContent, /steps are complete|final report/);
    }
    await refreshProgressCard(host, { ...facts, status: 'completed' });
    assert.equal(n('stageSection').hidden, true);
    assert.equal(n('status').textContent, 'Completed');
    assert.equal(host.timerCount(60_000), 0);
  });

  test('live step changes compare only consecutive verified lists for ' + source, async t => {
    let sequence = 0;
    const snapshot = names => ({ [source]: names.map((step, i) => ({ step, status: i < 2 ? 'completed' : 'pending' })),
      stepSequence: ++sequence });
    const host = await openProgress(t, undefined, progressResult(snapshot(['Read', 'Check'])));
    const n = id => host.nodes.get(id);
    await refreshProgressCard(host, snapshot(['Read', 'Check', 'Review']));
    assert.equal(n('planCount').textContent, '已完成 2 / 3');
    assert.match(n('planLabel').textContent, /新增 1 步/);
    assert.equal(n('status').textContent, '执行中');
    host.selectLanguage('en');
    assert.match(n('planLabel').textContent, /1 step added/);
    host.selectLanguage('zh-CN');
    await refreshProgressCard(host, snapshot(['Read', 'Review']));
    assert.match(n('planLabel').textContent, /移除 1 步/);
    await refreshProgressCard(host, snapshot(['Build', 'Review', 'Check']));
    assert.match(n('planLabel').textContent, /步骤已调整/);
    assert.doesNotMatch(n('planLabel').textContent, /新增/);
    await refreshProgressCard(host, { ...snapshot(['Build']), notices: ['gap'] });
    await refreshProgressCard(host, snapshot(['Build', 'Check']));
    assert.doesNotMatch(n('planLabel').textContent, /新增|移除|调整/);
    await refreshProgressCard(host, { plan: [], stepSequence: ++sequence });
    assert.equal(n('planCount').hidden, true);
    assert.equal(n('plan').children.length, 0);
    assert.equal(n('planStatus').hidden, true);
    await refreshProgressCard(host, { plan: progressIntentPlan, stepSequence: ++sequence });
    assert.doesNotMatch(n('planLabel').textContent, /新增|移除|调整/);
  });
}

test('bound step recovery shows verified steps and labels unverified lists inline', async t => {
  const host = await openProgress(t, undefined, progressResult({ plan: progressIntentPlan, stepSequence: 1 }));
  const facts = { plan: [{ step: 'Review', status: 'inProgress' }], stepSequence: 9, stepsRecovered: true,
    verification: { exitCode: 0, prior: true }, notices: ['gap'] };
  const n = id => host.nodes.get(id);
  await refreshProgressCard(host, facts);
  assert.equal(n('stage').textContent, 'Review');
  assert.equal(n('planCount').textContent, '已完成 0 / 1');
  assert.doesNotMatch(n('alerts').textContent, /缺口/);
  assert.equal(n('warning').hidden, true);
  assert.equal(n('planStatus').hidden, true);
  assert.doesNotMatch(n('planLabel').textContent, /步骤待核实/);
  assert.equal(n('verificationSection').hidden, true);
  for (const flags of [{ activeTurnVerified: false }, { planStale: true }, { notices: ['gap', 'eventMore'] },
    { notices: ['gap', 'eventTruncated'] }, { stepsRecovered: undefined, reportPrefixVerified: true, historyGapExcluded: true },
    { planPartial: true }, { stepSequence: 2 }]) {
    const data = { ...facts, ...flags };
    if (data.stepsRecovered === undefined) delete data.stepsRecovered;
    await refreshProgressCard(host, data);
    assert.equal(n('planCount').hidden, true);
    assert.doesNotMatch(n('stage').textContent, /Review/);
    assert.match(n('planLabel').textContent, /步骤待核实|部分列表/);
    assert.doesNotMatch(n('alerts').textContent, /缺口|截断/);
    if (flags.activeTurnVerified === false) {
      assert.equal(n('status').textContent, '状态待核实');
      assert.match(n('noReplay').textContent, /请勿重复派发/);
    } else assert.equal(n('warning').hidden, true);
  }
});

test('default progress leaves command evidence and acceptance out of running and terminal views', async t => {
  const host = await openProgress(t, undefined, progressResult({ verification: { exitCode: 1 } }));
  assert.equal(host.nodes.get('verificationSection').hidden, true);
  assert.doesNotMatch(host.html, /id="(?:acceptance|details|autoRefresh|readAgeWarning)"|任务验收尚未确认|另行核实提交与发布|Execution details and verification evidence/);
  await refreshProgressCard(host, { status: 'completed', verification: { exitCode: 0 } });
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
  assert.equal(host.nodes.get('verificationSection').hidden, true);
  assert.equal(host.nodes.get('warning').hidden, true);
});
test('live step evidence ages command results independently of task acceptance and actions', async t => {
  const host = await openProgress(t, undefined, progressResult({ plan: progressIntentPlan,
    verification: { exitCode: 0 } }), chatCapabilities);
  const n = id => host.nodes.get(id);
  assert.match(n('verification').textContent, /命令退出码 0/);
  host.advanceTime(121_000);
  host.expireTimer(1000);
  assert.match(n('verification').textContent, /此前观察到/);
  assert.equal(n('interrupt').hidden, true);
  assert.equal(n('planCount').hidden, true);
  assert.equal(n('inspect').hidden, false);
  assert.equal(messagesSent(host).length, 0);
});

test('terminal replay cannot restore active actions across late replies, remounts or a successor Turn', async t => {
  const terminal = progressResult({ status: 'completed', durationMs: 3100, durationSource: 'native' });
  const running = progressResult({ plan: progressIntentPlan });
  const host = await openProgress(t, undefined, terminal, chatCapabilities);
  const firstId = latestRequest(host).id;
  const reading = host.click('refresh');
  host.receive({ id: firstId, result: running });
  await respondToCard(host, terminal);
  await reading;
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
  await refreshProgressCard(host, running.structuredContent);
  assert.equal(host.nodes.get('status').textContent, '状态待核实');
  assert.match(host.nodes.get('elapsedLabel').textContent, /历史耗时.*已完成/);
  assert.equal(host.nodes.get('elapsed').textContent, '3.1 秒');
  assert.equal(host.nodes.get('interrupt').hidden, true);
  assert.equal(host.timerCount(60_000), 0);
  const remount = await mountProgress(t, terminal, chatCapabilities);
  await respondToCard(remount, running);
  assert.equal(remount.nodes.get('status').textContent, '状态待核实');
  assert.equal(remount.nodes.get('supplement').hidden, true);
  const successor = progressResult({ scope: { ...progressScope, turnId: 'new-turn' } });
  await refreshProgressCard(host, successor.structuredContent);
  assert.equal(host.nodes.get('status').textContent, '卡片已失效');
  const next = await openProgress(t, undefined, successor, chatCapabilities);
  assert.equal(next.nodes.get('status').textContent, '执行中');
  assert.equal(next.nodes.get('terminalHistory').hidden, true);
  for (const card of [host, remount, next]) assert.equal(messagesSent(card).length, 0);
});

test('H03-P retains native plan steps after any terminal outcome and only counts trustworthy complete lists', async t => {
  for (const [status, flags, showCount] of [
    ['completed', {}, true], ['failed', { nativeError: true }, true], ['interrupted', {}, true],
    ['completed', { planPartial: true }, false], ['completed', { planStale: true }, false],
    ['unknown', { notices: ['conflictingStatus'] }, false]
  ]) {
    const host = await openProgress(t, undefined, progressResult({ status, plan: progressIntentPlan, ...flags,
      components: ['plan', 'stage', 'completed', 'next', 'updated'] }));
    const nodes = host.nodes;
    assert.equal(nodes.get('planSection').hidden, false);
    assert.equal(nodes.get('plan').children.length, 3);
    const unfinished = showCount ? /未记录完成/ : /完成情况待核实/;
    assert.match(nodes.get('plan').children[1].textContent, status === 'completed' ? unfinished : /上次进行中/);
    assert.doesNotMatch(nodes.get('plan').textContent, /执行中/);
    assert.match(nodes.get('plan').children[2].textContent, status === 'completed' ? unfinished : /待开始/);
    if (status === 'failed') assert.match(nodes.get('alerts').textContent, /Codex 执行出错/);
    if (status === 'interrupted') assert.equal(nodes.get('advice').hidden, false);
    assert.equal(nodes.get('stageSection').hidden, true);
    assert.equal(nodes.get('completedSection').hidden, true);
    assert.equal(nodes.get('nextSection').hidden, true);
    assert.equal(nodes.get('planProgress').hidden, !showCount);
    assert.equal(nodes.get('terminalPlanHint').hidden, !showCount);
    if (showCount) {
      assert.equal(nodes.get('planProgress').value, 1);
      assert.equal(nodes.get('planProgress').max, 3);
      assert.match(nodes.get('planCount').textContent, /1 \/ 3/);
    }
    if (flags.planPartial) assert.match(nodes.get('planLabel').textContent, /部分列表/);
    if (flags.planStale || flags.planPartial) assert.match(nodes.get('planLabel').textContent, /完成情况待核实/);
    if (status === 'unknown') assert.match(nodes.get('planLabel').textContent, /步骤待核实/);
  }
  const host = await openProgress(t, undefined, progressResult({ status: 'completed' }));
  assert.equal(host.nodes.get('planSection').hidden, true);
  assert.equal(host.nodes.get('planProgress').hidden, true);
});

test('terminal step history describes incomplete native and reported lists without changing counts', async t => {
  const cases = [
    ['plan', 'completed', ['pending'], '0 / 1'], ['plan', 'failed', ['completed', 'inProgress'], '1 / 2'],
    ['reportedSteps', 'interrupted', ['inProgress'], '0 / 1'], ['historicalReportedSteps', 'completed', ['pending'], '0 / 1'],
    ['reportedSteps', 'completed', ['completed'], '1 / 1']
  ];
  for (const [source, status, statuses, count] of cases) {
    const list = statuses.map((status, i) => ({ step: 'Step ' + (i + 1), status }));
    const host = await openProgress(t, undefined, progressResult({ status, [source]: list }));
    const n = key => host.nodes.get(key);
    const incomplete = statuses.some(value => value !== 'completed');
    assert.ok(n('planCount').textContent.endsWith(count));
    assert.equal(n('terminalPlanHint').hidden, !incomplete);
    assert.match(n('planLabel').textContent, source === 'plan' ? /历史/ : /历史.*执行方上报/);
    if (incomplete) {
      assert.equal(n('terminalPlanHint').textContent, '本轮已结束，以下为最后记录的步骤状态。');
      host.selectLanguage('en');
      assert.match(n('terminalPlanHint').textContent, /last recorded status/);
    }
    assert.equal(n('stageSection').hidden, true);
    await refreshProgressCard(host, { status, [source]: list, planStale: true });
    assert.equal(n('terminalPlanHint').hidden, true);
    assert.equal(n('planCount').hidden, true);
  }
});

test('R4-01 distinguishes unverified completion from recorded unfinished steps in both languages', async t => {
  const completed = { step: 'Review evidence', status: 'completed' };
  const inProgress = { step: 'Check results', status: 'inProgress' };
  const host = await openProgress(t, undefined, progressResult({ reportedSteps: [completed, inProgress], stepSequence: 1 }));
  const n = name => host.nodes.get(name);
  const row = index => n('plan').children[index];
  const tone = index => row(index).getAttribute('data-step');
  assert.equal(tone(0), 'completed');
  assert.equal(tone(1), 'inProgress');

  await refreshProgressCard(host, { status: 'inProgress', reportedSteps: [completed, inProgress], stepSequence: 1,
    planStale: true, notices: ['gap'] });
  assert.equal(tone(1), 'inactive');
  assert.match(row(1).textContent, /上次进行中/);
  host.selectLanguage('en');
  assert.match(row(1).textContent, /In progress at last check/);

  const terminal = { status: 'completed', reportedSteps: [completed, inProgress], stepSequence: 2 };
  await refreshProgressCard(host, terminal);
  assert.match(row(1).textContent, /Completion not recorded/);
  assert.equal(tone(1), 'inactive');
  assert.equal(n('planCount').hidden, false);
  host.selectLanguage('zh-CN');
  assert.match(row(1).textContent, /未记录完成/);
  assert.equal(n('planCount').textContent, '已完成 1 / 2');

  for (const [name, data] of [
    ['stale', { ...terminal, planStale: true, notices: ['gap'] }],
    ['partial', { status: 'completed', plan: [completed, inProgress], planPartial: true, stepSequence: 3 }],
    ['conflicting', { ...terminal, reportedSteps: [completed, { ...inProgress, step: 'Different result' }] }]
  ]) await t.test(name, async t => {
    const card = await openProgress(t, undefined, progressResult(terminal));
    const nodes = key => card.nodes.get(key);
    await refreshProgressCard(card, data);
    assert.match(nodes('planLabel').textContent, /完成情况待核实/);
    assert.doesNotMatch(nodes('plan').textContent, /未记录完成/);
    assert.equal(nodes('planCount').hidden, true);
    assert.equal(nodes('plan').children[1].getAttribute('data-step'), 'inactive');
    assert.equal(nodes('status').textContent, '本轮已结束');
    card.selectLanguage('en');
    assert.match(nodes('planLabel').textContent, /Step completion unverified/);
    assert.doesNotMatch(nodes('plan').textContent, /Completion not recorded/);
    assert.equal(nodes('status').textContent, 'Turn ended');
  });
});

test('P2 card keeps explicit blockers scoped to trustworthy executor steps and preserves native outcomes', async t => {
  const reportedSteps = [{ step: 'Check checkout', status: 'completed' },
    { step: 'Verify CI', status: 'inProgress', blocked: true, blockerReason: 'CI needs maintainer approval' },
    { step: 'Review results', status: 'inProgress' },
    ...['Check docs', 'Verify release', 'Summarize evidence'].map(step => ({ step, status: 'pending' }))];
  const check = (host, expected) => assert.equal(host.nodes.get('status').textContent, expected);
  const done = { status: 'completed', reportedSteps, stepSequence: 12 };
  const host = await openProgress(t, undefined, progressResult(done));
  const n = key => host.nodes.get(key);
  check(host, '本轮已结束 · 执行受阻（上报） · 步骤记录 1/6');
  assert.equal(n('status').getAttribute('data-tone'), 'waiting');
  assert.equal(n('planCount').textContent, '已完成 1 / 6');
  assert.match(n('plan').children[1].textContent, /CI needs maintainer approval.*执行受阻（上报）/);
  assert.match(n('plan').children[2].textContent, /未记录完成/);
  assert.match(n('plan').children[3].textContent, /待执行（最后记录）/);
  host.selectLanguage('en');
  check(host, 'Turn ended · Blocked (executor report) · Recorded steps 1/6');
  assert.match(n('plan').children[3].textContent, /Pending \(last recorded\)/);
  const conflicting = reportedSteps.map(step => step.blocked ? { ...step, blockerReason: 'Another reason' } : step);
  await refreshProgressCard(host, { ...done, reportedSteps: conflicting });
  check(host, 'Turn ended');
  assert.doesNotMatch(n('plan').textContent, /Blocked|maintainer approval|Another reason/);
  assert.equal(n('planCount').hidden, true);
  const complete = reportedSteps.map(({ step }) => ({ step, status: 'completed' }));
  await refreshProgressCard(host, { ...done, reportedSteps: complete, stepSequence: 13 });
  check(host, 'Completed');
  assert.equal(n('planCount').textContent, 'Completed 6 / 6');
  assert.doesNotMatch(n('plan').textContent, /Blocked|maintainer approval/);
  await refreshProgressCard(host, { ...done, scope: { ...progressScope, turnId: 'other-turn' } });
  check(host, 'Card expired');

  for (const [data, expected, annotation] of [
    [{ ...done, status: 'interrupted' }, '已中断', /执行受阻（上报）/],
    [{ ...done, status: 'failed', nativeError: true }, '失败', /执行受阻（上报）/],
    [{ ...done, status: 'inProgress' }, '执行中', /执行受阻（上报）/],
    [{ ...done, status: 'inProgress', waiting: 'approval' }, '等待审批', /执行受阻（上报）/],
    [{ ...done, plan: [] }, '本轮已结束'],
    [{ ...done, planTruncated: true }, '本轮已结束'],
    [{ ...done, planStale: true, notices: ['gap'] }, '本轮已结束'],
    [{ ...done, stepsRecovered: true, notices: ['gap'] }, '本轮已结束 · 执行受阻（上报） · 步骤记录 1/6', /执行受阻（上报）/],
    [{ status: 'completed', historicalReportedSteps: reportedSteps }, '本轮已结束 · 步骤记录 1/6', /执行受阻（历史上报）/]
  ]) {
    const card = await openProgress(t, undefined, progressResult(data));
    check(card, expected);
    const list = card.nodes.get('plan').textContent;
    if (annotation) assert.match(list, annotation);
    else assert.doesNotMatch(list, /执行受阻|maintainer approval/);
    assert.equal(messagesSent(card).length, 0);
  }
});

test('returning to a completed Turn shows a partial checklist without inventing or restoring old steps', async t => {
  const steps = count => Array.from({ length: 6 }, (_, i) => ({
    step: 'Step ' + (i + 1), status: i < count ? 'completed' : 'pending'
  }));
  const partial = { reportedSteps: steps(1), stepSequence: 11 };
  const completed = { ...partial, status: 'completed', durationMs: 210_073, durationSource: 'native' };
  const view = await openProgress(t, undefined, progressResult(partial), chatCapabilities);
  view.setVisibility('hidden');
  view.advanceTime(60_000);
  view.setVisibility('visible');
  assert.equal(latestRequest(view).params.name, 'codex_progress_read');
  await respondToCard(view, progressResult(completed));
  const node = name => view.nodes.get(name);
  assert.equal(node('status').textContent, '本轮已结束 · 步骤记录 1/6');
  assert.notEqual(node('status').getAttribute('data-tone'), 'complete');
  assert.equal(node('planCount').textContent, '已完成 1 / 6');
  assert.equal(node('plan').children.length, 6);
  assert.equal(node('plan').textContent.match(/未记录完成/g)?.length, 5);
  assert.doesNotMatch(node('plan').textContent, /待开始|失败|跳过/);
  assert.equal(node('viewResult').hidden, false);
  view.selectLanguage('en');
  assert.equal(node('status').textContent, 'Turn ended · Recorded steps 1/6');
  assert.equal(node('plan').textContent.match(/Completion not recorded/g)?.length, 5);
  await refreshProgressCard(view, { status: 'completed', planStale: true, notices: ['gap'] });
  assert.equal(node('status').textContent, 'Turn ended');
  assert.equal(node('planCount').hidden, true);
  assert.equal(messagesSent(view).length, 0);

  const remount = await mountProgress(t, progressResult(completed), chatCapabilities);
  assert.equal(remount.nodes.get('planCount').hidden, true);
  const full = { ...completed, reportedSteps: steps(6), stepSequence: 12 };
  await respondToCard(remount, progressResult(full));
  assert.equal(remount.nodes.get('status').textContent, '已完成');
  assert.equal(remount.nodes.get('status').getAttribute('data-tone'), 'complete');
  assert.equal(remount.nodes.get('planCount').textContent, '已完成 6 / 6');
  await refreshProgressCard(remount, completed);
  assert.equal(remount.nodes.get('status').textContent, '本轮已结束');
  assert.equal(remount.nodes.get('planCount').hidden, true);
  assert.doesNotMatch(remount.nodes.get('plan').textContent, /未记录完成/);
});

test('same-sequence complete steps keep their last trusted list until a higher complete update', async t => {
  for (const source of ['plan', 'reportedSteps']) {
    const original = [{ step: 'Original stage', status: 'inProgress' }];
    const changed = [{ step: 'Changed stage', status: 'completed' }];
    const host = await openProgress(t, undefined, progressResult({ [source]: original, stepSequence: 9 }), chatCapabilities);
    const node = key => host.nodes.get(key);
    await refreshProgressCard(host, { [source]: changed, stepSequence: 9, planPartial: true });
    assert.equal(node('planCount').hidden, true);
    await refreshProgressCard(host, { [source]: original, stepSequence: 9, stepsRecovered: true, notices: ['gap'] });
    assert.equal(node('planCount').hidden, false);
    await refreshProgressCard(host, { [source]: changed, stepSequence: 9 });
    assert.match(node('plan').textContent, /Original stage/);
    assert.match(node('planLabel').textContent, /步骤待核实/);
    assert.equal(node('planCount').hidden, true);
    assert.equal(node('stageSection').hidden, true);
    await refreshProgressCard(host, { [source]: original, stepSequence: 9, status: 'completed', durationMs: 15 });
    assert.equal(node('status').textContent, '本轮已结束');
    assert.equal(node('planCount').hidden, true);
    await refreshProgressCard(host, { [source]: changed, stepSequence: 10, status: 'completed', durationMs: 15 });
    assert.match(node('plan').textContent, /Changed stage/);
    assert.equal(node('planCount').textContent, '已完成 1 / 1');
  }
  const empty = await openProgress(t, undefined, progressResult({ plan: [], stepSequence: 5 }));
  await refreshProgressCard(empty, { plan: [{ step: 'Unexpected', status: 'pending' }], stepSequence: 5 });
  assert.equal(empty.nodes.get('planSection').hidden, true);
  assert.match(empty.nodes.get('planStatus').textContent, /步骤待核实/);
  const stable = [{ step: 'Recorded stage', status: 'inProgress' }];
  const completed = await openProgress(t, undefined, progressResult({ plan: stable, stepSequence: 2 }));
  await refreshProgressCard(completed, { status: 'completed', plan: stable, stepSequence: 2, durationMs: 2500 });
  assert.equal(completed.nodes.get('terminalPlanHint').hidden, false);
  assert.match(completed.nodes.get('planCount').textContent, /0 \/ 1/);
});

test('H03-P local clocks keep a successful absolute time, age active facts and freeze native terminal duration', async t => {
  const host = await openProgress(t, undefined, progressResult({ elapsedMsAtRead: 7000, plan: progressIntentPlan }));
  const n = host.nodes;
  const first = successfulTime(host);
  const readCount = () => host.sent.filter(({ message }) => message.method === 'tools/call').length;
  assert.match(n.get('elapsed').textContent, /约 7 秒/);
  assert.equal(host.timerCount(1000), 1);

  host.advanceTime(1000);
  host.adjustWallTime(-60000);
  host.expireTimer(1000);
  assert.match(n.get('elapsed').textContent, /约 8 秒/);
  assert.equal(successfulTime(host), first);
  assert.equal(readCount(), 1);

  const failed = host.click('refresh');
  host.receive({ id: host.sent.at(-1).message.id, error: { code: -32603 } });
  await failed;
  host.advanceTime(119000);
  host.expireTimer(1000);
  assert.equal(n.has('readAgeWarning'), false);
  host.advanceTime(1000);
  host.expireTimer(1000);
  assert.match(n.get('planLabel').textContent, /步骤待核实/);
  assert.match(n.get('lastRead').textContent, /2\s*分钟/);
  assert.equal(successfulTime(host), first);
  assert.equal(n.get('planProgress').hidden, true);
  assert.equal(readCount(), 2);

  host.setVisibility('hidden');
  assert.equal(host.timerCount(1000), 0);
  assert.equal(host.timerCount(60000), 0);
  host.adjustWallTime(60000);
  host.setVisibility('visible');
  assert.equal(readCount(), 3);
  assert.equal(host.timerCount(1000), 1);
  host.receive({ id: host.sent.at(-1).message.id, result: progressResult({ status: 'completed', durationMs: 4550 }) });
  await uiTick();
  const terminalRead = successfulTime(host);
  assert.notEqual(terminalRead, first);
  host.advanceTime(180000);
  host.expireTimer(1000);
  assert.equal(n.get('elapsed').textContent, '4.55 秒');
  assert.equal(successfulTime(host), terminalRead);
  assert.match(n.get('lastRead').textContent, /3\s*分钟/);
  assert.equal(n.has('readAgeWarning'), false);
  assert.equal(readCount(), 3);
  assert.equal(host.timerCount(60000), 0);
  host.hide();
  assert.equal(host.waiterCount, 0);
});

test('H03-P projects running elapsed only from matching native Turn timing and keeps terminal duration authoritative', async t => {
  let now = 1_800_000_010_000;
  t.mock.method(Date, 'now', () => now);
  const codec = progressContinuations();
  const startedAt = 1_800_000_000;
  const event = (method, turn) => ({ sequence: 1, message: { method, params: { threadId: progressScope.threadId, turn } } });
  const start = turn => event('turn/started', { id: progressScope.turnId, status: 'inProgress', ...turn });
  const read = async (messages, previous, active = true) => progressFacts(await readProgress(progressScope, previous?.cursor, {
    receive: () => ({ messages, pendingRequests: [], nextCursor: 'event-tail' }), active: () => active, supports: () => false,
    seal: (cursor, data) => codec.seal(progressScope, cursor, data)
  }, previous && codec.open(previous.continuation, progressScope, previous.cursor)));
  for (const events of [[], [start({ startedAt: null })], [start({ startedAt, id: 'other-turn' })], [start({ startedAt: now })]]) {
    assert.equal((await read(events)).elapsedMsAtRead, undefined);
  }
  const initial = await read([start({ startedAt })]);
  assert.equal(initial.elapsedMsAtRead, 10000);
  now += 2000;
  assert.equal((await read([], initial)).elapsedMsAtRead, 12000);
  assert.equal((await read([start({ startedAt: startedAt - 1 })], initial)).elapsedMsAtRead, undefined);
  assert.equal((await read([start({ startedAt: startedAt + 60 })])).elapsedMsAtRead, undefined);
  const terminal = await read([event('turn/completed', { id: progressScope.turnId, status: 'completed',
    startedAt, completedAt: startedAt + 12, durationMs: 4550 })], initial, false);
  assert.equal(terminal.durationMs, 4550);
  assert.equal(terminal.elapsedMsAtRead, undefined);
});

test('H03-P-R01 prefers native duration over timestamp fallback within a page and signed continuation', async () => {
  const codec = progressContinuations();
  const end = (turn, sequence = 1) => ({ sequence, message: { method: 'turn/completed', params: {
    threadId: progressScope.threadId, turn: { id: progressScope.turnId, status: 'completed', ...turn }
  } } });
  const read = async (messages, previous) => progressFacts(await readProgress(progressScope, previous?.cursor, {
    receive: () => ({ messages, pendingRequests: [], nextCursor: 'event-tail' }),
    active: () => false,
    supports: () => false,
    seal: (cursor, data) => codec.seal(progressScope, cursor, data)
  }, previous && codec.open(previous.continuation, progressScope, previous.cursor)));
  const native = end({ durationMs: 4550 });
  const fallback = end({ startedAt: 100, completedAt: 112 }, 2);
  const first = await read([native]);
  assert.equal(first.durationMs, 4550);
  assert.equal(first.durationSource, 'native');
  assert.deepEqual({
    continued: (await read([fallback], first)).durationMs,
    samePage: (await read([native, fallback])).durationMs
  }, { continued: 4550, samePage: 4550 });
  const empty = await read([end({ durationMs: null })]);
  assert.equal(empty.durationMs, undefined);
  const estimated = await read([fallback], empty);
  assert.equal(estimated.durationMs, 12000);
  assert.equal(estimated.durationSource, 'timestamps');
  assert.equal((await read([], estimated)).durationSource, 'timestamps');
  const invalid = end({ durationMs: -1, startedAt: 112, completedAt: 100 }, 3);
  const cross = end({ id: 'other-turn', durationMs: 10 }, 4);
  assert.equal((await read([invalid, cross], estimated)).durationMs, 12000);
  assert.equal((await read([native], estimated)).durationSource, 'native');
  assert.equal((await read([native], estimated)).durationMs, 4550);

  const differing = end({ durationMs: 5000 }, 5);
  for (const conflict of [await read([differing], first), await read([native, differing])]) {
    assert.equal(conflict.status, 'completed');
    assert.equal(conflict.durationMs, undefined);
    assert.equal(conflict.durationSource, undefined);
    assert.ok(conflict.notices.includes('conflictingDuration'));
    const next = await read([fallback, native], conflict);
    assert.equal(next.durationMs, undefined);
    assert.ok(next.notices.includes('conflictingDuration'));
  }
  const wrongTerminal = await read([end({ status: 'failed', durationMs: 6000 }, 6)], first);
  assert.equal(wrongTerminal.status, 'unknown');
  assert.equal(wrongTerminal.durationMs, undefined);
  assert.ok(wrongTerminal.notices.includes('conflictingStatus'));
  assert.ok(!wrongTerminal.notices.includes('conflictingDuration'));
});

test('H03-P-R01 terminal card keeps actual duration on a fallback refresh', async t => {
  const host = await openProgress(t, undefined, progressResult({ status: 'completed' }));
  const elapsed = () => host.nodes.get('elapsed').textContent;
  const refresh = async data => {
    const done = host.click('refresh');
    host.receive({ id: host.sent.at(-1).message.id, result: progressResult({ status: 'completed', ...data }) });
    await done;
  };
  assert.equal(host.nodes.get('elapsedRow').hidden, true);
  await refresh({ durationMs: 12000, durationSource: 'timestamps' });
  assert.equal(elapsed(), '约 12 秒');
  await refresh({ durationMs: 4550, durationSource: 'native' });
  assert.equal(host.nodes.get('elapsed').textContent, '4.55 秒');
  for (const data of [
    { durationMs: 12000, durationSource: 'timestamps' },
    { durationMs: 10000 },
    { durationMs: -1, durationSource: 'native' },
    { durationMs: 9, durationSource: 'invalid' },
    { status: 'unknown', state: 'unverified', durationMs: 9, durationSource: 'native' },
    { durationMs: 4550, durationSource: 'native' }
  ]) {
    await refresh(data);
    assert.equal(elapsed(), '4.55 秒');
  }
  await refresh({ durationMs: 5000, durationSource: 'native' });
  assert.equal(host.nodes.get('elapsedRow').hidden, true);
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
  assert.match(host.nodes.get('alerts').textContent, /原生耗时记录不一致/);
  await refresh({ durationMs: 4550, durationSource: 'native' });
  assert.equal(host.nodes.get('elapsedRow').hidden, true);
  await refresh({ scope: { ...progressScope, turnId: 'other-turn' }, durationMs: 1, durationSource: 'native' });
  assert.equal(host.nodes.get('status').textContent, '卡片已失效');
  assert.equal(host.nodes.get('metrics').hidden, true);
});

async function refreshProgressCard(host, data) {
  const done = host.click('refresh');
  host.receive({ id: host.sent.at(-1).message.id, result: progressResult(data) });
  await done;
}

test('long progress renders all stages, keeps commands separate and shows a stage reopened for repair', async t => {
  for (const source of ['native', 'executor']) {
    const steps = Array.from({ length: 16 }, (_, i) => 'Review stage ' + (i + 1));
    const messages = [];
    const event = (method, details) => messages.push({ sequence: messages.length + 1,
      message: { method, params: { ...progressScope, ...details } } });
    const update = (count, active) => {
      const names = count === 17 ? [...steps, 'Excess stage'] : steps.slice(0, count);
      const plan = names.map((step, i) => ({ step, status: i < active ? 'completed' : i === active ? 'inProgress' : 'pending' }));
      if (source === 'native') event('turn/plan/updated', { plan });
      else event('item/completed', { item: { type: 'agentMessage', phase: 'commentary', id: 'report-' + messages.length,
        text: ['CB_STEPS_V1', ...plan.map(({ step, status }) =>
          ({ completed: '[x] ', inProgress: '[>] ', pending: '[ ] ' })[status] + step)].join('\n') } });
    };
    const facts = async () => boundProgressFacts(await readProgress(progressScope, undefined, {
      receive: () => ({ messages, nextCursor: 'position' }),
      active: () => true, pending: () => [], supports: () => false, itemKey: id => id
    }));
    update(10, 8);
    const host = await openProgress(t, undefined, progressResult(await facts()));
    const n = id => host.nodes.get(id);
    const refresh = async () => { const result = await facts(); await refreshProgressCard(host, result); return result; };
    const check = (done, count) => {
      assert.equal(n('plan').children.length, count);
      assert.match(n('plan').children.at(-1).textContent, new RegExp('Review stage ' + count + '\\b'));
      assert.equal(n('planCount').textContent, '已完成 ' + done + ' / ' + count);
      assert.equal(n('stage').textContent, steps[done]);
    };
    check(8, 10);
    update(12, 9);
    await refresh();
    check(9, 12);
    update(16, 10);
    await refresh();
    check(10, 16);
    const command = (method, id, status, exitCode) =>
      event(method, { item: { type: 'commandExecution', id, status, exitCode } });
    for (const id of ['read', 'compare']) {
      command('item/started', id, 'inProgress');
      const running = await refresh();
      assert.equal(running.activity.kind, 'commandExecution');
      assert.equal(running.activity.state, 'current');
      check(10, 16);
      command('item/completed', id, id === 'compare' ? 'failed' : 'completed', id === 'compare' ? 7 : 0);
      const result = await refresh();
      assert.equal(result.verification.exitCode, id === 'compare' ? 7 : 0);
      check(10, 16);
    }
    update(16, 9);
    await refresh();
    check(9, 16);
    assert.match(n('verification').textContent, /7/);
    command('item/completed', 'recheck', 'completed', 0);
    update(16, 12);
    await refresh();
    check(12, 16);
    assert.match(n('verification').textContent, /0/);
    update(17, 12);
    const overLimit = await refresh();
    assert.equal(n('planCount').hidden, true);
    if (source === 'executor') {
      assert.equal(overLimit.reportedStepsOverLimit, true);
      assert.match(n('planLabel').textContent, /步骤待核实/);
    } else assert.match(n('planLabel').textContent, /部分列表/);
    update(16, 13);
    await refresh();
    check(13, 16);
    assert.doesNotMatch(n('planLabel').textContent, /步骤待核实|部分列表/);
  }
});

function assertNoMachineText(host, forbidden = ['MACHINE_SAMPLE', 'CB_STEPS_V1']) {
  function check(node) {
    for (const value of [node.textContent, node.title, node.ariaLabel, ...node.attributes.values()]) {
      for (const text of forbidden) assert.ok(!String(value).includes(text));
    }
    node.children.forEach(check);
  }
  for (const text of forbidden) assert.ok(!host.document.title.includes(text));
  host.nodes.forEach(check);
}

test('progress omits machine text from stage, steps, history and alternate layouts', async t => {
  const plan = [
    { step: '检查 JSON schema 和 src/progress.html', status: 'completed' },
    { step: '{"arguments":{"command":"MACHINE_SAMPLE"}}', status: 'inProgress' },
    { step: 'Review git diff and HTTP 500 handling', status: 'pending' },
    ...['[{"result":"MACHINE_SAMPLE"}]', 'const x = "MACHINE_SAMPLE";', '2026-01-01T12:00:00Z INFO MACHINE_SAMPLE',
      'diff --git a/MACHINE_SAMPLE b/x', 'CB_STEPS_V1'].map(step => ({ step, status: 'pending' }))
  ];
  const host = await openProgress(t, undefined, progressText(progressResult({ plan }).structuredContent));
  const n = id => host.nodes.get(id);
  assert.equal(n('stage').textContent, '已省略技术内容');
  assert.equal(n('planCount').textContent, '已完成 1 / 8');
  assert.deepEqual(n('plan').children.map(item => item.getAttribute('data-step')), plan.map(item => item.status));
  for (const [i, { step }] of plan.entries()) {
    assert.equal(n('plan').children[i].children[1].textContent, i === 0 || i === 2 ? step : '已省略技术内容');
  }
  assertNoMachineText(host);
  host.selectLanguage('en');
  assert.equal(n('stage').textContent, 'Technical content omitted');
  await refreshProgressCard(host, { status: 'completed' });
  assert.match(n('plan').textContent, /Technical content omitted/);
  assertNoMachineText(host);
  const other = await openProgress(t, undefined, progressResult({ components: progressIntentLayouts[0], plan: [
    { step: '@@ -1 +1 @@ MACHINE_SAMPLE', status: 'completed' },
    { step: 'npm run MACHINE_SAMPLE', status: 'inProgress' },
    { step: '日志 {"value":"MACHINE_SAMPLE"}', status: 'pending' }
  ] }));
  for (const id of ['completedSteps', 'stage', 'nextSteps']) assert.equal(other.nodes.get(id).textContent, '已省略技术内容');
  assertNoMachineText(other);
});

test('progress refresh distinguishes technical descriptions from machine syntax', async t => {
  const host = await openProgress(t);
  const readable = ['Error handling for JSON responses', 'Debug HTTP 500 retries', 'npm 包兼容性检查',
    'git diff 与变更说明核对', 'Review update_plan and API v2', '验证 Node.js 24 和 TypeScript'];
  const machine = ['[ERROR] MACHINE_SAMPLE', 'INFO MACHINE_SAMPLE', 'git diff -- MACHINE_SAMPLE',
    '+const value = MACHINE_SAMPLE', 'console.log("MACHINE_SAMPLE")', 'tool_call: MACHINE_SAMPLE',
    '*** Begin Patch MACHINE_SAMPLE', '["MACHINE_SAMPLE", 1]'];
  for (const names of [machine, readable]) {
    await refreshProgressCard(host, { plan: names.map((step, i) => ({ step, status: i ? 'pending' : 'inProgress' })) });
    const expected = names === machine ? names.map(() => '已省略技术内容') : names;
    assert.deepEqual(host.nodes.get('plan').children.map(item => item.children[1].textContent), expected);
    assert.equal(host.nodes.get('stage').textContent, expected[0]);
    assertNoMachineText(host);
  }
});

const testCommand = 'pytest -q --disable-warnings --maxfail 1';
const embeddedMaterial = [
  '结果数组：[1, 2, 3]', '命令输出 ["first","second"]', '+return value;', '-oldValue = 1;',
  'git diff src/progress.html', 'TypeError: Cannot read properties of undefined', testCommand, '*** Update File: src/progress.html'
];
const technicalLabels = [
  'npm test 结果复核', '检查 /api/users/{id} 接口路径兼容性', 'List<T> 泛型兼容性',
  'JSON.parse() 接口兼容性', 'INFO 日志脱敏检查', '复核 JSON 返回值', '检查 HTTP 404 处理', 'Review git diff output'
];
const commandTitles = ['验证 npm test', '复核 git diff', 'Review git diff', '检查 git status', 'Verify npm test', '检查 npm run build'];
for (const [kind, names, omit] of [
  ['titles ending in a command name', commandTitles, false],
  ['titles with a suffix', ['验证 npm test 结果', '复核 git diff 输出', 'Review git diff output',
    '检查 git status 结果', 'Verify npm test results', '检查 npm run build 输出'], false],
  ['standalone commands and explicit arguments', ['npm test', 'git diff', 'git status', 'npm run build',
    '命令：git diff', 'Review git diff --stat', '复核 git diff src/progress.html', '验证 npm test -- --runInBand'], true],
  ['shell invocations', ['env npm test', 'exec git status', 'command git diff', 'sudo npm run build'], true],
  ['embedded machine material', embeddedMaterial, true],
  ['technical labels', technicalLabels, false],
  ['machine variants', ['返回值为 [true, false, null]', '执行：cargo test --all --quiet', 'cat ./src/progress.html',
    'Uncaught RangeError: Invalid array length', 'java.lang.IllegalStateException: failed',
    '*** Add File: demo.md', '*** Delete File: old.md', '+export default value'], true],
  ['command and log variants', ['git diff --stat', '运行：node --test tests/sample.mjs', 'pytest --maxfail 1 -q',
    'runner --quiet --coverage', 'TypeError [ERR_INVALID_ARG_TYPE]: expected a number',
    'console.log(JSON.stringify(values))', 'INFO 日志 requestId=sample', '结果：[0]'], true],
  ['descriptions with punctuation', ['Review --json and --verbose compatibility', 'node --test 参数 --watch 兼容性检查',
    'GET /v1/{itemId} 路径检查', 'Array<string> 兼容性', 'JSON.parse() 兼容性检查 (API)',
    '[INFO] 日志脱敏检查', 'WARN 与 ERROR 日志检查', 'npm test / CI 结果复核'], false],
  ['label variants', ['node --test 结果复核', 'API(/v1/items) 兼容性检查', 'Map<string, List<T>> 兼容性',
    'JSON.parse(text) compatibility review', 'ERROR log redaction checks', '接口参数 (可选) 检查',
    '检查 API /v1/items 路径', 'npm test results review'], false]
]) test('progress displays native steps and history appropriately for ' + kind, async t => {
  const plan = names.map((step, i) => ({ step, status: i === 1 ? 'inProgress' : i === 0 ? 'completed' : 'pending' }));
  const initial = progressResult({ plan }).structuredContent;
  const host = await openProgress(t, undefined, progressText(initial));
  const n = id => host.nodes.get(id);
  function check(placeholder) {
    const expected = omit ? names.map(() => placeholder) : names;
    assert.deepEqual(n('plan').children.map(row => row.children[1].textContent), expected);
    if (!n('stageSection').hidden) assert.equal(n('stage').textContent, expected[1]);
    if (omit) assertNoMachineText(host, names);
  }
  assert.equal(n('stageSection').hidden, false);
  assert.equal(n('planCount').textContent, '已完成 1 / ' + names.length);
  assert.deepEqual(n('plan').children.map(row => row.getAttribute('data-step')), plan.map(item => item.status));
  check('已省略技术内容');
  host.selectLanguage('en');
  check('Technical content omitted');
  await refreshProgressCard(host, { status: 'completed' });
  assert.equal(n('planSection').hidden, false);
  check('Technical content omitted');
  assert.deepEqual(initial.plan.map(item => item.step), names);
});

test('progress preserves four task titles in the stage, executor steps, history and accessible goal', async t => {
  const names = ['验证 npm test', '验证 npm test 结果', '复核 git diff', '复核 git diff 输出'];
  const task = { projectId: 'demo', taskKey: 'layout', bindingRevision: 1 };
  const binding = { deviceId: 'a'.repeat(64), admissionGeneration: 'first', task };
  const host = await openProgress(t, undefined, progressResult(binding));
  const n = key => host.nodes.get(key);
  const titles = () => n('plan').children.map(row => row.children[1].textContent);
  for (const [i, goal] of names.entries()) {
    const reportedSteps = names.map((step, j) => ({ step, status: j < i ? 'completed' : j === i ? 'inProgress' : 'pending' }));
    const overall = { revision: i + 1, goal, status: 'pending', needsReconciliation: false, steps: [], todo: [], groups: [] };
    await refreshProgressCard(host, { ...binding, reportedSteps, overall });
    assert.equal(n('stageSection').hidden, false);
    assert.equal(n('stage').textContent, goal);
    assert.deepEqual(titles(), names);
    assert.deepEqual(n('plan').children.map(row => row.getAttribute('data-step')), reportedSteps.map(item => item.status));
    assert.equal(n('planCount').textContent, '已完成 ' + i + ' / 4');
    await host.click('overallTask');
    assert.equal(n('overall').hidden, false);
    assert.match(host.html, /id="overall"[^>]*aria-labelledby="overallGoal"/);
    assert.equal(n('overallGoal').textContent, '宿主上报 · ' + goal);
    await host.click('currentTask');
  }
  const plan = names.map(step => ({ step, status: 'completed' }));
  const completed = { ...binding, status: 'completed', plan };
  await refreshProgressCard(host, completed);
  const opened = await openProgress(t, undefined, progressResult(completed));
  for (const { nodes } of [host, opened]) {
    assert.equal(nodes.get('planSection').hidden, false);
    const rows = nodes.get('plan').children;
    assert.deepEqual(rows.map(row => row.children[1].textContent), names);
    assert.deepEqual(rows.map(row => row.getAttribute('data-step')), plan.map(item => item.status));
    assert.equal(nodes.get('planCount').hidden, false);
    assert.equal(nodes.get('planCount').textContent, '已完成 4 / 4');
  }
  await refreshProgressCard(host, { ...binding, status: 'completed' });
  assert.equal(n('planSection').hidden, false);
  assert.deepEqual(titles(), names);
});

test('progress filters a valid multi-option command across executor and overall labels', async t => {
  const task = { projectId: 'demo', taskKey: 'layout', bindingRevision: 1 };
  const deviceId = 'a'.repeat(64), id = 'c60e5396-1413-4c84-9fe9-d1e149baa306';
  const report = stepSnapshot({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'commentary',
    text: 'CB_STEPS_V1\n[x] npm test 结果复核\n[>] ' + testCommand + '\n[ ] INFO 日志脱敏检查' } } });
  assert.equal(report.reportedSteps[1].step, testCommand);
  const { request } = handoffSaveInput.parse({ expectedDeviceId: deviceId, ...task, threadId: id, cwd: '/project',
    expectedRevision: 1, request: {
      requirements: { revision: 1, digest: deviceId, goal: testCommand, limits: 'Local', stop: 'Review' },
      candidate: { revision: 1, commit: 'a'.repeat(40), tree: 'b'.repeat(40), diffDigest: deviceId, untrackedDigest: deviceId },
      hostReport: { basis: deviceId, status: 'waiting', waitingFor: testCommand, todo: [testCommand],
        steps: [{ name: testCommand, status: 'active' }, { name: 'JSON.parse() 兼容性检查', status: 'done' }],
        evidence: [{ basis: deviceId, role: 'author', scope: testCommand, threadId: id, turnId: id,
          referenceDigest: deviceId, kind: 'received' }] }
    } });
  const { status, waitingFor, steps, todo, evidence } = request.hostReport;
  const overall = { revision: 1, goal: request.requirements.goal, status, waitingFor, steps, todo, needsReconciliation: false,
    groups: evidence.map(({ scope, role, kind }) => ({ session: 1, scope, role, kinds: [kind] })) };
  const data = { deviceId, admissionGeneration: 'first', task, overall, ...report };
  const host = await openProgress(t, undefined, progressText(progressResult(data).structuredContent));
  const n = key => host.nodes.get(key);
  assert.equal(n('stage').textContent, '已省略技术内容');
  assert.equal(n('planCount').textContent, '已完成 1 / 3');
  assert.deepEqual(n('plan').children.map(row => row.children[1].textContent),
    ['npm test 结果复核', '已省略技术内容', 'INFO 日志脱敏检查']);
  const forbidden = ['pytest', 'disable-warnings', 'maxfail'];
  assertNoMachineText(host, forbidden);
  await host.click('overallTask');
  assert.match(host.html, /id="overall"[^>]*aria-labelledby="overallGoal"/);
  function checkOverall(placeholder) {
    assert.equal(n('overall').hidden, false);
    for (const key of ['overallGoal', 'overallState', 'overallSteps', 'overallTodo', 'overallGroups']) {
      assert.ok(n(key).textContent.includes(placeholder), key);
    }
    assert.match(n('overallSteps').textContent, /JSON\.parse\(\) 兼容性检查/);
    assertNoMachineText(host, forbidden);
  }
  checkOverall('已省略技术内容');
  host.selectLanguage('en');
  checkOverall('Technical content omitted');
  await refreshProgressCard(host, data);
  checkOverall('Technical content omitted');
  await host.click('currentTask');
  await refreshProgressCard(host, { deviceId, admissionGeneration: 'first', status: 'completed' });
  assert.match(n('plan').textContent, /Technical content omitted/);
  assertNoMachineText(host, forbidden);
});

test('progress omits machine text from executor reports and all overall labels', async t => {
  const task = { projectId: 'demo', taskKey: 'layout', bindingRevision: 1 };
  const overall = { revision: 1, goal: 'CB_STEPS_V1', status: 'waiting', waitingFor: 'MACHINE_SAMPLE()',
    needsReconciliation: false, todo: ['console.log(MACHINE_SAMPLE)', '复核 API v2'],
    steps: [{ name: '(authorized-wait) CB_STEPS_V1', status: 'pending' }],
    groups: [{ session: 1, role: 'author', scope: 'CB_STEPS_V1', kinds: ['received'] }] };
  const host = await openProgress(t, undefined, progressResult({ deviceId: 'a'.repeat(64), admissionGeneration: 'first',
    task, overall, reportedSteps: [{ step: 'CB_STEPS_V1', status: 'inProgress' }] }));
  assert.equal(host.nodes.get('stage').textContent, '已省略技术内容');
  assertNoMachineText(host);
  await host.click('overallTask');
  for (const id of ['overallGoal', 'overallState', 'overallTodo', 'overallSteps', 'overallGroups']) {
    assert.match(host.nodes.get(id).textContent, /已省略技术内容/);
  }
  assert.match(host.nodes.get('overallTodo').textContent, /复核 API v2/);
  assert.equal(host.nodes.get('overallCount').textContent, '已完成 0 / 1');
  assertNoMachineText(host);
});

for (const [first, second] of [[4550, 5000], [8250, 9660], [1230, 2400], [0, 5500], [4550, undefined]]) {
  test(`progress card never restores conflicting duration ${first} after ${second ?? 'a conflict notice'}`, async t => {
    const initial = { status: 'completed', durationMs: first, durationSource: 'native' };
    const host = await openProgress(t, undefined, progressResult(initial));
    const { nodes } = host;
    assert.equal(nodes.get('elapsedRow').hidden, false);
    assert.equal(nodes.get('elapsed').textContent, first / 1000 + ' 秒');
    const conflict = second === undefined ? { status: 'completed', notices: ['conflictingDuration'] }
      : { ...initial, durationMs: second };
    const unknown = { status: 'unknown', notices: ['threadFault'] };
    for (const data of [conflict, unknown, initial, unknown]) {
      await refreshProgressCard(host, data);
      const historical = data === unknown;
      assert.equal(nodes.get('status').textContent, historical ? '状态待核实' : '本轮已结束');
      assert.match(nodes.get('alerts').textContent, /原生耗时记录不一致/);
      assert.equal(nodes.get('elapsedRow').hidden, true);
      assert.equal(nodes.get('elapsed').textContent, '不可用');
      assert.equal(nodes.get('terminalHistory').hidden, !historical);
      if (historical) assert.equal(nodes.get('terminalHistory').textContent, '上次已核实的历史终态 · 已完成');
    }
    await refreshProgressCard(host, { ...initial, scope: { ...progressScope, turnId: 'other' } });
    assert.equal(nodes.get('status').textContent, '卡片已失效');
    assert.equal(nodes.get('terminalHistory').hidden, true);
    assert.equal(nodes.get('refresh').disabled, true);
  });
}

test('progress card retains equal native measurements as history until terminal states disagree', async t => {
  for (const durationMs of [0, 4550]) {
    const host = await openProgress(t, undefined, progressResult({
      status: 'completed', durationMs: 12000, durationSource: 'timestamps'
    }));
    const { nodes } = host;
    assert.equal(nodes.get('elapsed').textContent, '约 12 秒');
    const native = { status: 'completed', durationMs, durationSource: 'native' };
    for (const data of [native, native, { status: 'unknown', notices: ['threadFault'] }]) {
      await refreshProgressCard(host, data);
      assert.equal(nodes.get('elapsedRow').hidden, false);
      assert.equal(nodes.get('elapsed').textContent, durationMs / 1000 + ' 秒');
      assert.doesNotMatch(nodes.get('alerts').textContent, /耗时记录不一致/);
    }
    assert.equal(nodes.get('status').textContent, '状态待核实');
    assert.match(nodes.get('elapsedLabel').textContent, /历史耗时.*已完成/);
    for (const data of [{ status: 'failed' }, { status: 'unknown' }, native]) {
      await refreshProgressCard(host, data);
      assert.equal(nodes.get('status').textContent, '状态待核实');
      assert.match(nodes.get('alerts').textContent, /终态不一致/);
      assert.equal(nodes.get('elapsedRow').hidden, true);
      assert.equal(nodes.get('elapsed').textContent, '不可用');
      assert.equal(nodes.get('terminalHistory').hidden, true);
    }
  }
});

test('interrupted card keeps the side effect warning after a late command exit in both languages', async t => {
  const initial = { status: 'interrupted', durationMs: 12862, durationSource: 'native' };
  const host = await openProgress(t, undefined, progressResult(initial));
  await refreshProgressCard(host, { ...initial, verification: { exitCode: 0 } });
  const { nodes } = host;
  assert.equal(nodes.get('status').textContent, '已中断');
  assert.equal(nodes.get('elapsed').textContent, '12.862 秒');
  assert.match(nodes.get('verification').textContent, /命令退出码 0$/);
  await refreshProgressCard(host, initial);
  assert.match(nodes.get('verification').textContent, /此前观察到的命令退出码 0$/);
  assert.equal(nodes.get('advice').hidden, false);
  assert.match(nodes.get('advice').textContent, /命令.*仍.*运行.*重试.*续接.*结果.*文件.*副作用.*授权.*原 Thread.*空闲/);
  host.selectLanguage('en');
  assert.match(nodes.get('advice').textContent, /commands.*still be running.*retrying.*continuing.*results.*file.*side effects.*authorization.*original Thread.*idle/i);
});

test('V3 progress shows only a verified live plan and keeps its last successful check on failure', async t => {
  const host = await openProgress(t, undefined, progressResult({ plan: [{ step: 'Fixture step', status: 'inProgress' }] }));
  assert.equal(host.nodes.get('planSection').hidden, false);
  assert.match(host.nodes.get('plan').textContent, /Fixture step/);
  const lastRead = host.nodes.get('lastRead').textContent;
  assert.match(lastRead, /最近成功查询/);
  await host.click('refresh', false);
  const pending = host.click('refresh');
  const { id } = host.sent.at(-1).message;
  host.receive({ id, result: { isError: true } });
  await pending;
  assert.equal(host.nodes.get('status').textContent, '刷新失败，已暂停自动刷新');
  assert.equal(host.nodes.get('planSection').hidden, false);
  assert.match(host.nodes.get('planLabel').textContent, /步骤待核实/);
  assert.equal(host.nodes.get('lastRead').textContent, lastRead);
});

test('progress window gap recovers verified current waiting and never reconstructs a lost plan', async () => {
  const cursors = [];
  const pending = { method: 'item/tool/requestUserInput', params: { ...progressScope, isBlocking: true } };
  const view = await readProgress(progressScope, 'old', {
    receive({ cursor }) {
      cursors.push(cursor);
      return { nextCursor: cursor === 'old' ? 'next' : 'tail', hasMore: cursor === 'old', gap: cursor === 'old',
        messages: [], pendingRequests: [] };
    },
    pending: () => [pending],
    active: () => true,
    supports: () => false,
    query: () => assert.fail('verified current Turn does not need a history retry')
  });
  assert.deepEqual(cursors, ['old', 'next']);
  assert.equal(view.status, 'inProgress');
  assert.equal(view.waiting, 'userInput');
  assert.equal(view.plan, undefined);
  assert.equal(view.planStale, true);
  assert.ok(view.notices.includes('gap'));
  assert.ok(!view.notices.includes('eventMore'));
});

test('progress first frame and existing refresh show terminal evidence with fixed duration', async t => {
  const terminal = { status: 'completed', durationMs: 1250, durationSource: 'native' };
  for (const atOpen of [true, false]) {
    const host = await openProgress(t, undefined, progressResult(atOpen ? terminal : {}));
    assert.equal(host.nodes.get('status').textContent, atOpen ? '本轮已结束' : '执行中');
    if (!atOpen) {
      const refresh = host.click('refresh');
      const { id, params } = host.sent.at(-1).message;
      assert.equal(params.name, 'codex_progress_read');
      assert.equal(params.arguments.turnId, progressScope.turnId);
      host.receive({ id, result: progressResult(terminal) });
      await refresh;
    }
    assert.equal(host.nodes.get('status').textContent, '本轮已结束');
    assert.match(host.nodes.get('elapsed').textContent, /1\.25/);
  assert.equal(host.timerCount(60000), 0);
    const calls = host.sent.length;
    host.advanceTime(120000);
    assert.match(host.nodes.get('elapsed').textContent, /1\.25/);
    assert.equal(host.sent.length, calls);
  }
});

test('P0 progress auto refresh advances native evidence and stops at terminal without manual input', async t => {
  const codec = progressContinuations();
  const page = (nextCursor, messages = []) => ({ nextCursor, messages, pendingRequests: [] });
  const pages = new Map([
    [undefined, page('native-first')],
    ['native-first', page('native-next')],
    ['native-next', page('native-terminal', [{ sequence: 1, message: {
      method: 'turn/completed', params: { threadId: progressScope.threadId,
        turn: { id: progressScope.turnId, status: 'completed', durationMs: 4200 } }
    } }])]
  ]);
  let active = true;
  const snapshot = async ({ cursor, continuation } = {}) => ({ structuredContent: boundProgressFacts(await readProgress(progressScope,
    cursor, {
      receive: ({ cursor }) => {
        assert.ok(pages.has(cursor));
        return pages.get(cursor);
      },
      active: () => active,
      supports: () => false,
      seal: (key, checkpoint) => codec.seal(progressScope, key, checkpoint)
    }, continuation && codec.open(continuation, progressScope, cursor))) });
  const initial = await snapshot();
  const host = await openProgress(t, undefined, initial);
  assert.match(host.nodes.get('lastRead').textContent, /初始读取$/);
  assert.equal(host.nodes.has('autoRefresh'), false);
  const requests = () => host.sent.map(({ message }) => message).filter(message => message.method === 'tools/call');
  const tick = () => {
    host.advanceTime(60_000);
    host.expireTimer(60_000);
    const message = requests().at(-1);
    assert.equal(message.params.name, 'codex_progress_read');
    const args = JSON.parse(JSON.stringify(message.params.arguments));
    assert.deepEqual({ epoch: args.epoch, threadId: args.threadId, turnId: args.turnId }, progressScope);
    return { message, args };
  };

  const first = tick();
  assert.equal(first.args.continuation, initial.structuredContent.continuation);
  const next = await snapshot(first.args);
  assert.notEqual(next.structuredContent.continuation, first.args.continuation);
  host.receive({ id: first.message.id, result: next });
  await uiTick();
  assert.equal(host.nodes.get('status').textContent, '执行中');
  assert.equal(requests().length, 2);
  assert.match(host.nodes.get('lastRead').textContent, /自动读取$/);
  const checked = successfulTime(host);

  const timed = tick();
  assert.deepEqual(timed.args, { ...boundProgressScope, cursor: next.structuredContent.cursor, continuation: next.structuredContent.continuation });
  host.advanceTime(25_000);
  host.expireTimer(25_000);
  await uiTick();
  assert.equal(requests().length, 3);
  assert.equal(host.nodes.get('status').textContent, '刷新超时，进度待核实');
  assert.equal(successfulTime(host), checked);
  assert.match(host.nodes.get('lastRead').textContent, /自动读取$/);
  assert.equal(host.timerCount(60_000), 0);

  active = false;
  host.setVisibility('hidden');
  host.setVisibility('visible');
  const final = requests().at(-1);
  assert.notEqual(final.id, timed.message.id);
  assert.equal(final.params.name, 'codex_progress_read');
  const finalArgs = JSON.parse(JSON.stringify(final.params.arguments));
  assert.deepEqual(finalArgs, timed.args);
  host.receive({ id: final.id, result: await snapshot(finalArgs) });
  await uiTick();
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
  assert.match(host.nodes.get('elapsed').textContent, /4\.2/);
  assert.match(host.nodes.get('lastRead').textContent, /自动读取$/);
  assert.notEqual(successfulTime(host), checked);
  assert.equal(host.timerCount(60_000), 0);
  assert.equal(requests().length, 4);
  assert.equal(host.sent.some(({ message }) => message.method === 'ui/message'), false);
});

test('P0 progress auto refresh waits for an in-flight report message and reads once when it settles', async t => {
  const binding = { deviceId: 'a'.repeat(64), admissionGeneration: 'generation-1' };
  const host = await openProgress(t, undefined, progressResult(binding), chatCapabilities);
  const messages = () => host.sent.slice(3).map(({ message }) => message);
  host.advanceTime(59_000);
  const report = host.click('messageRefresh');
  assert.deepEqual(messages().map(({ method }) => method), ['ui/message']);
  host.advanceTime(1_000);
  host.expireTimer(60_000);
  assert.equal(messages().length, 1);
  host.receive({ id: messages()[0].id, result: {} });
  await report;
  assert.deepEqual(messages().map(({ method }) => method), ['ui/message', 'tools/call']);
  assert.equal(messages()[1].params.name, 'codex_progress_read');
  assert.deepEqual(JSON.parse(JSON.stringify(messages()[1].params.arguments)), {
    ...progressScope, expectedDeviceId: binding.deviceId, expectedAdmissionGeneration: binding.admissionGeneration,
    cursor: 'first-cursor', continuation: fixtureContinuation
  });
  host.receive({ id: messages()[1].id, result: progressResult(binding) });
  await uiTick();
  assert.equal(host.timerCount(60_000), 1);
  host.hide();
  assert.equal(host.timerCount(60_000), 0);
  assert.equal(messages().length, 2);
});

test('progress auto refresh pauses after timeout, wakes once and leaves a failed recovery manual', async t => {
  const host = await openProgress(t);
  const readRequests = () => host.sent.filter(({ message }) => message.method === 'tools/call').map(({ message }) => message);
  assert.equal(host.timerCount(60000), 1);
  assert.equal(host.nodes.get('stage').textContent, '暂无可核实的步骤或活动。');
  assert.equal(host.nodes.has('autoRefresh'), false);
  host.advanceTime(60000);
  host.expireTimer(60000);
  await host.click('refresh');
  assert.equal(readRequests().length, 2);
  const reply = result => host.receive({ id: readRequests().at(-1).id, result });
  host.expireTimer(25_000);
  await uiTick();
  assert.equal(host.nodes.get('status').textContent, '刷新超时，进度待核实');
  assert.equal(host.nodes.get('refreshLabel').textContent, '重试刷新');
  assert.match(host.nodes.get('lastRead').textContent, /初始读取$/);
  assert.equal(host.timerCount(60000), 0);
  host.setVisibility('hidden');
  host.setOnline(false);
  await host.click('refresh');
  await host.click('messageRefresh');
  assert.equal(host.timerCount(60000), 0);
  host.advanceTime(60001);
  assert.equal(readRequests().length, 2);
  host.setOnline(true);
  assert.equal(readRequests().length, 2);
  host.setVisibility('visible');
  host.setOnline(true);
  host.setVisibility('visible');
  assert.equal(readRequests().length, 3);
  host.expireTimer(25_000);
  await uiTick();
  host.setVisibility('hidden');
  host.setVisibility('visible');
  host.setOnline(true);
  assert.equal(readRequests().length, 3);
  assert.equal(host.nodes.get('refresh').disabled, false);
  const manual = host.click('refresh');
  assert.equal(readRequests().length, 4);
  reply(progressResult());
  await manual;
  assert.equal(host.timerCount(60000), 1);
  host.advanceTime(60_000);
  host.expireTimer(60_000);
  reply(progressResult({ status: 'completed', verification: { exitCode: 0 } }));
  await uiTick();
  assert.equal(readRequests().length, 5);
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
  assert.match(host.nodes.get('verification').textContent, /退出码 0/);
  assert.equal(host.timerCount(60000), 0);
  assert.equal(host.nodes.has('autoRefresh'), false);
  host.advanceTime(120000);
  assert.equal(readRequests().length, 5);
  assert.equal(messagesSent(host).length, 0);
  for (const read of readRequests()) {
    assert.equal(read.params.name, 'codex_progress_read');
    assert.equal(read.params.arguments.threadId, progressScope.threadId);
    assert.equal(read.params.arguments.turnId, progressScope.turnId);
    assert.equal(read.params.arguments.epoch, progressScope.epoch);
  }
});

test('R3 manual cards wake once after a transient first read failure and leave hard failures to manual handling', async t => {
  const toolError = (code, message) => ({ isError: true, ...controlReply({ state: 'error', error: { code, message } }) });
  const task = { projectId: 'fixture', taskKey: 'manual', bindingRevision: 1 };
  const opening = noticeFacts({ task });
  for (const [mode, reply, recovers] of [
    ['focus after timeout', undefined, true],
    ['visibility after host transport error', { error: { code: -32001, message: 'Fixture transport failure' } }, true],
    ['online after outage', { error: { code: -32001, message: 'Fixture offline transport' } }, true],
    ['scope rejected', { result: toolError('scopeRejected', 'Stale epoch') }, false],
    ['Bridge error', { result: toolError('bridgeError', 'Bridge request failed') }, false],
    ['tool rejected', { result: toolError('requestRejected', 'Progress rejected') }, false]
  ]) await t.test(mode, async t => {
    const host = await mountProgress(t, opening, chatCapabilities);
    const first = latestRequest(host);
    if (mode.startsWith('online')) host.setOnline(false);
    if (reply) host.receive({ id: first.id, ...reply });
    else host.expireTimer(25_000);
    await uiTick();
    assert.match(host.nodes.get('lastRead').textContent, /尚无已核实/);
    assert.equal(host.timerCount(60_000), 0);
    if (!mode.startsWith('focus')) {
      host.setVisibility('hidden');
      host.setVisibility('visible');
    }
    host.setFocus(true);
    host.setOnline(true);
    const calls = host.sent.map(({ message }) => message).filter(message => message.method === 'tools/call');
    assert.equal(calls.length, recovers ? 2 : 1);
    if (recovers) {
      const retry = calls[1];
      assert.equal(retry.params.name, 'codex_progress_read');
      assert.deepEqual(JSON.parse(JSON.stringify(retry.params.arguments)), {
        ...boundProgressScope, task, cursor: 'first-cursor', continuation: fixtureContinuation
      });
      await respondToCard(host, noticeFacts({ task }));
      assert.equal(host.nodes.get('status').textContent, '执行中');
      assert.doesNotMatch(host.nodes.get('lastRead').textContent, /尚无已核实/);
      assert.equal(host.timerCount(60_000), 1);
    }
    assert.deepEqual(noticeCalls(host), []);
    assert.deepEqual(manualCalls(host), []);
    assert.deepEqual(messagesSent(host), []);
  });
});

test('R3 scoped chat check survives first and later transient reads on manual and automatic cards', async t => {
  const task = { projectId: 'fixture', taskKey: 'recovery', bindingRevision: 1 };
  for (const [name, automatic, first, transport] of [
    ['manual first timeout', false, true, false], ['manual later transport failure', false, false, true],
    ['autoReport first transport failure', true, true, true], ['autoReport later timeout', true, false, false]
  ]) await t.test(name, async t => {
    const opening = automatic ? recoveryOpening() : noticeFacts();
    opening.structuredContent.task = task;
    const host = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
    let refreshing;
    if (!first) {
      await respondToCard(host, noticeFacts({ task }));
      if (automatic) await respondToCard(host, recoveryArmed(host));
      refreshing = host.click('refresh');
    }
    const read = latestRequest(host);
    assert.equal(read.params.name, 'codex_progress_read');
    if (transport) host.receive({ id: read.id, error: { code: -32001, message: 'Fixture transport failure' } });
    else host.expireTimer(25_000);
    await refreshing;
    await uiTick();
    const status = host.nodes.get('status');
    assert.equal(status.textContent, transport ? '刷新失败，进度待核实' : '刷新超时，进度待核实');
    host.selectLanguage('en');
    assert.equal(status.textContent, transport ? 'Refresh failed. Progress unverified.' : 'Refresh timed out. Progress unverified.');
    assert.equal(host.nodes.get('messageRefreshLabel').textContent, 'Check progress in chat');
    assert.equal(host.nodes.get('messageRefresh').disabled, false);
    for (const action of ['viewResult', 'supplement', 'interrupt']) assert.equal(host.nodes.get(action).hidden, true);
    const before = host.sent.length;
    await host.click('messageRefresh', false);
    assert.equal(host.sent.length, before);
    const checking = host.click('messageRefresh');
    assertChatMessage(latestRequest(host), 'Please check this task’s history.', { version: 1, action: 'inspect', scope: boundProgressScope, task });
    assert.equal(host.nodes.get('messageRefresh').disabled, true);
    assert.equal(status.textContent, transport ? 'Refresh failed. Progress unverified.' : 'Refresh timed out. Progress unverified.');
    await host.click('messageRefresh');
    await respondToCard(host, {});
    await checking;
    await host.click('messageRefresh');
    assert.match(host.nodes.get('messageRefreshStatus').textContent, /acknowledged.*check the original conversation/i);
    assert.equal(host.sent.length, before + 1);
    assert.deepEqual(manualCalls(host), []);
    assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), automatic && !first ? ['arm'] : []);
  });
});

test('R3 a failed first read exposes only a safely bound chat check', async t => {
  for (const [name, fields, capabilities] of [
    ['unbound', { deviceId: undefined, admissionGeneration: undefined }, chatCapabilities],
    ['unverified', { state: 'unverified', status: 'unknown' }, chatCapabilities],
    ['scope fault', { notices: ['threadFault'] }, chatCapabilities],
    ['invalid task', { task: { taskKey: 'task' } }, chatCapabilities],
    ['unsupported host', {}, legacyMessageCapabilities],
    ['claimed opening', { status: 'completed', reportClaimed: true, resultRequest: 'occupied' }, chatCapabilities]
  ]) await t.test(name, async t => {
    const opening = noticeFacts(fields);
    if (name === 'unbound') {
      delete opening.structuredContent.deviceId;
      delete opening.structuredContent.admissionGeneration;
    }
    const host = await mountProgress(t, opening, capabilities);
    host.expireTimer(25_000);
    await uiTick();
    assert.equal(host.nodes.get('messageRefresh').disabled, true);
    assert.match(host.nodes.get('messageRefreshStatus').textContent, /请.*在对话中.*只读核对原轮次/);
    await host.click('messageRefresh');
    assert.deepEqual(messagesSent(host), []);
    assert.deepEqual(manualCalls(host), []);
    assert.deepEqual(noticeCalls(host), []);
  });
});

test('R3 a timeout cannot restore chat checks revoked by a hard read failure or conflict', async t => {
  for (const [name, reply] of [
    ['host rejected params', { error: { code: -32602, message: 'Fixture refusal' } }],
    ['malformed response', { result: {} }],
    ['conflicting status', { result: noticeFacts({ status: 'interrupted' }) }]
  ]) await t.test(name, async t => {
    const host = await openProgress(t, undefined, noticeFacts({ status: 'completed' }), chatCapabilities);
    const failed = host.click('refresh');
    host.receive({ id: latestRequest(host).id, ...reply });
    await failed;
    const checking = host.click('refresh');
    host.expireTimer(25_000);
    await checking;
    assert.equal(host.nodes.get('messageRefresh').disabled, true);
    assert.equal(host.nodes.get('viewResult').hidden, true);
    await host.click('messageRefresh');
    await host.click('viewResult');
    assert.deepEqual(messagesSent(host), []);
    assert.deepEqual(manualCalls(host), []);
    assert.deepEqual(noticeCalls(host), []);
  });
});

test('R3 a recovery message refusal or missing ACK never causes a second send', async t => {
  for (const refusal of [true, false]) await t.test(refusal ? 'explicit refusal' : 'send timeout', async t => {
    const host = await mountProgress(t, noticeFacts(), chatCapabilities);
    host.expireTimer(25_000);
    await uiTick();
    const check = host.click('messageRefresh');
    assert.equal(latestRequest(host).method, 'ui/message');
    if (refusal) await respondToCard(host, { isError: true });
    else host.expireTimer(25_000);
    await check;
    assert.equal(host.nodes.get('status').textContent, '刷新超时，进度待核实');
    assert.match(host.nodes.get('messageRefreshStatus').textContent, refusal ? /请求被拒绝/ : /送达状态未知/);
    assert.match(host.nodes.get('messageRefreshStatus').textContent, /请勿重复派发/);
    assert.equal(host.nodes.get('messageRefresh').disabled, true);
    await host.click('messageRefresh');
    await host.click('inspect');
    assert.equal(messagesSent(host).length, 1);
    assert.deepEqual(manualCalls(host), []);
    assert.deepEqual(noticeCalls(host), []);
  });
});

test('R3 an offline hint blocks chat until the host can make a fresh check', async t => {
  const opening = noticeFacts();
  const host = await openProgress(t, undefined, opening, chatCapabilities);
  host.setOnline(false);
  assert.match(host.nodes.get('status').textContent, /^已离线/);
  assert.equal(host.nodes.get('messageRefresh').disabled, true);
  assert.match(host.nodes.get('messageRefreshStatus').textContent, /恢复连接.*请勿重复派发.*只读核对/);
  await host.click('messageRefresh');
  assert.deepEqual(messagesSent(host), []);
  host.setOnline(true);
  assert.equal(latestRequest(host).params.name, 'codex_progress_read');
  assert.equal(host.nodes.get('messageRefresh').disabled, true);
  host.expireTimer(25_000);
  await uiTick();
  assert.equal(host.nodes.get('status').textContent, '刷新超时，进度待核实');
  assert.equal(host.nodes.get('messageRefresh').disabled, false);
  const check = host.click('messageRefresh');
  assertChatMessage(latestRequest(host), '请查看这项任务的历史。', { version: 1, action: 'inspect', scope: boundProgressScope });
  await respondToCard(host, {});
  await check;
  assert.equal(messagesSent(host).length, 1);
  assert.deepEqual(manualCalls(host), []);
  assert.deepEqual(noticeCalls(host), []);
});

test('R3 a stale verified snapshot still allows one explicit read-only check', async t => {
  const host = await openProgress(t, undefined, noticeFacts(), chatCapabilities);
  host.advanceTime(121_000);
  host.expireTimer(1000);
  assert.equal(host.nodes.get('inspect').hidden, false);
  assert.equal(host.nodes.get('inspect').disabled, false);
  assert.equal(host.nodes.get('viewResult').hidden, true);
  const checking = host.click('inspect');
  assertChatMessage(latestRequest(host), '请查看这项任务的历史。', { version: 1, action: 'inspect', scope: boundProgressScope });
  await host.click('inspect');
  await respondToCard(host, {});
  await checking;
  assert.equal(host.nodes.get('inspect').disabled, true);
  await host.click('inspect');
  assert.equal(messagesSent(host).length, 1);
  assert.deepEqual(manualCalls(host), []);
  assert.deepEqual(noticeCalls(host), []);
});

test('R3 first bound progress read can recover after a lock screen timeout', async t => {
  const host = await mountProgress(t, progressResult({ status: 'completed' }), chatCapabilities);
  host.expireTimer(25_000);
  await uiTick();
  assert.match(host.nodes.get('lastRead').textContent, /尚无已核实/);
  host.setFocus(false);
  host.setFocus(true);
  const resumed = latestRequest(host);
  assert.equal(host.sent.length, 4);
  assert.equal(resumed.params.name, 'codex_progress_read');
  assert.deepEqual(JSON.parse(JSON.stringify(resumed.params.arguments)), {
    ...boundProgressScope, cursor: 'first-cursor', continuation: fixtureContinuation
  });
  host.setVisibility('hidden');
  host.setVisibility('visible');
  host.setOnline(true);
  assert.equal(latestRequest(host).id, resumed.id);
  await respondToCard(host, progressResult({ status: 'completed' }));
  assert.match(host.nodes.get('lastRead').textContent, /尚无已核实/);
  assert.equal(host.timerCount(60_000), 0);
  assert.equal(host.nodes.get('refresh').disabled, false);
  await refreshProgressCard(host, { status: 'completed' });
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
  assert.equal(host.timerCount(60_000), 0);
  assert.deepEqual(noticeCalls(host), []);
  assert.deepEqual(messagesSent(host), []);
});

test('R3 stale offline hint permits only bound reads and stops again on failure', async t => {
  const host = await openProgress(t, undefined, noticeOpening(), chatCapabilities);
  const calls = () => host.sent.filter(({ message }) => message.method === 'tools/call');
  host.setOnline(false);
  assert.equal(host.timerCount(60_000), 0);
  host.hide(true);
  host.setFocus(true);
  assert.equal(calls().length, 1);
  host.restore();
  host.setFocus(true);
  host.setVisibility('visible');
  assert.equal(calls().length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(latestRequest(host).params.arguments)), {
    ...boundProgressScope, cursor: 'first-cursor', continuation: fixtureContinuation
  });
  await respondToCard(host, progressResult({ waiting: 'approval', pendingApprovals: 1 }));
  assert.equal(host.nodes.get('status').textContent, '等待审批');
  assert.equal(host.nodes.get('messageRefresh').disabled, true);
  await host.click('messageRefresh');
  await host.click('handlePending');
  assert.deepEqual(messagesSent(host), []);
  assert.equal(host.timerCount(60_000), 1);
  host.advanceTime(60_000);
  host.expireTimer(60_000);
  assert.equal(calls().length, 3);
  assert.equal(host.timerCount(25_000), 1);
  host.expireTimer(25_000);
  await uiTick();
  assert.equal(host.timerCount(60_000), 0);
  assert.equal(host.nodes.get('refresh').disabled, false);
  host.setFocus(false);
  host.setFocus(true);
  host.setVisibility('hidden');
  host.setVisibility('visible');
  assert.equal(calls().length, 3);
  await refreshProgressCard(host, { status: 'completed', resultRequest: 'occupied', reportClaimed: true });
  assert.equal(calls().length, 4);
  assert.equal(host.nodes.get('viewResult').hidden, true);
  assert.equal(host.timerCount(60_000), 0);
  assert.ok(calls().every(({ message }) => message.params.name === 'codex_progress_read' &&
    message.params.arguments.reportCheck === undefined));
  assert.deepEqual(messagesSent(host), []);
});

test('R3 one new online edge can recover after a failed probe without accelerating a healthy card', async t => {
  const host = await openProgress(t);
  const initial = latestRequest(host);
  host.setFocus(false);
  host.setFocus(true);
  assert.equal(latestRequest(host).id, initial.id);
  host.setOnline(false);
  host.setFocus(true);
  const probe = latestRequest(host);
  assert.notEqual(probe.id, initial.id);
  host.expireTimer(25_000);
  await uiTick();
  host.setFocus(true);
  assert.equal(latestRequest(host).id, probe.id);
  host.setOnline(true);
  const online = latestRequest(host);
  assert.notEqual(online.id, probe.id);
  host.setOnline(true);
  host.receive({ id: probe.id, result: progressResult({ status: 'completed' }) });
  assert.equal(latestRequest(host).id, online.id);
  await respondToCard(host, progressResult());
  assert.equal(host.nodes.get('status').textContent, '执行中');
  assert.equal(host.timerCount(60_000), 1);
});

test('R3 manual retry without browser events keeps an expired pair to one request and rechecks the original scope', async t => {
  const host = await openProgress(t);
  host.setOnline(false, false);
  const click = host.click('refresh');
  const first = latestRequest(host);
  assert.equal(first.params.arguments.continuation, fixtureContinuation);
  await respondToCard(host, {
    isError: true, ...controlReply({ state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' } })
  });
  await click;
  assert.equal(latestRequest(host).id, first.id);
  assert.equal(host.timerCount(60_000), 0);
  assert.equal(host.nodes.get('refresh').disabled, false);
  const retry = host.click('refresh');
  assert.deepEqual(JSON.parse(JSON.stringify(latestRequest(host).params.arguments)), boundProgressScope);
  await respondToCard(host, progressResult());
  await retry;
  assert.equal(host.timerCount(60_000), 1);
  assert.deepEqual(noticeCalls(host), []);
  assert.deepEqual(messagesSent(host), []);
});

test('R3 never verifies a recovery reply after a new outage, teardown or an invalid binding', async t => {
  for (const mode of ['outage', 'late mismatch', 'teardown', 'wrong epoch', 'wrong device', 'wrong Turn', 'wrong admission', 'invalid cursor',
    'unverified activity', 'provisional terminal']) await t.test(mode, async t => {
    const host = await openProgress(t);
    const before = host.nodes.get('lastRead').textContent;
    host.setOnline(false);
    host.setFocus(true);
    const pending = latestRequest(host);
    assert.equal(host.timerCount(25_000), 1);
    const changedScope = mode === 'wrong epoch' ? { epoch: 'other-epoch' } :
      ['wrong Turn', 'late mismatch'].includes(mode) ? { turnId: 'other-turn' } : {};
    const changedBinding = mode === 'wrong device' ? { deviceId: 'a'.repeat(64) } :
      mode === 'wrong admission' ? { admissionGeneration: 'other-admission' } : {};
    const data = progressResult({
      status: mode === 'unverified activity' ? 'inProgress' : mode === 'provisional terminal' ? 'unknown' : 'completed',
      scope: { ...progressScope, ...changedScope }, ...changedBinding,
      ...(mode === 'unverified activity' && { activeTurnVerified: false }),
      ...(mode === 'provisional terminal' && { terminalUnconfirmed: true, provisionalTerminal: 'completed', notices: ['eventMore'] })
    });
    if (mode === 'outage' || mode === 'late mismatch') host.setOnline(false);
    if (mode === 'teardown') host.hide();
    host.receive({ id: pending.id, result: mode === 'invalid cursor'
      ? { isError: true, ...controlReply({ state: 'error', error: { code: 'scopeRejected', message: 'Invalid cursor' } }) }
      : data });
    await uiTick();
    assert.equal(latestRequest(host).id, pending.id);
    assert.equal(host.timerCount(60_000), 0);
    assert.doesNotMatch(host.nodes.get('status').textContent, /本轮已结束|已完成/);
    if (mode !== 'teardown') assert.ok(host.nodes.get('lastRead').textContent.includes(before.split(' · ')[0]));
    if (mode.startsWith('wrong') || mode === 'invalid cursor') assert.equal(host.nodes.get('refresh').disabled, true);
    if (mode === 'late mismatch') assert.equal(host.nodes.get('refresh').disabled, false);
    assert.deepEqual(messagesSent(host), []);
  });
});

test('R3 stale hint does not turn a registered offer or a claimed result into a send', async t => {
  const host = await mountProgress(t, recoveryOpening(), chatCapabilities, false, undefined, true);
  await respondToCard(host, noticeFacts());
  const arm = latestRequest(host);
  await respondToCard(host, recoveryArmed(host, arm));
  host.setOnline(false);
  host.setFocus(true);
  const display = latestRequest(host);
  assert.equal(display.params.name, 'codex_progress_read');
  assert.equal(display.params.arguments.reportCheck, undefined);
  await respondToCard(host, noticeFacts({ status: 'completed', resultRequest: 'occupied', reportClaimed: true }));
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
  assert.equal(host.nodes.get('viewResult').hidden, true);
  assert.equal(host.timerCount(60_000), 0);
  assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), ['arm']);
  assert.deepEqual(messagesSent(host), []);
});

test('progress offline startup checks only a bound opening and does not wake unsupported or invalid reads', async t => {
  const offlineHost = await approvalHost(t, 'https://fixture.invalid', { resource: 'progress' });
  await respondToCard(offlineHost, { ...uiInit, hostCapabilities: chatCapabilities });
  offlineHost.setOnline(false);
  offlineHost.receive(progressNotification(progressResult()));
  await offlineHost.click('refresh');
  await offlineHost.click('messageRefresh');
  assert.equal(offlineHost.sent.length, 3);
  assert.equal(latestRequest(offlineHost).params.name, 'codex_progress_read');
  assert.match(offlineHost.nodes.get('lastRead').textContent, /尚无已核实/);
  await respondToCard(offlineHost, progressResult());
  offlineHost.setOnline(true);
  assert.equal(offlineHost.sent.length, 3);
  assert.equal(offlineHost.nodes.get('refresh').disabled, false);
  assert.equal(offlineHost.timerCount(60_000), 1);

  const unverified = await mountProgress(t, noticeOpening(), chatCapabilities, false, undefined, true);
  unverified.expireTimer(25_000);
  await uiTick();
  unverified.setVisibility('hidden');
  unverified.setVisibility('visible');
  unverified.setOnline(true);
  await unverified.click('messageRefresh');
  assert.equal(unverified.sent.length, 4);
  assert.equal(unverified.nodes.get('messageRefresh').disabled, true);
  assert.match(unverified.nodes.get('lastRead').textContent, /尚无已核实/);
  assert.equal(noticeCalls(unverified).length, 0);

  const unbound = await approvalHost(t, 'https://fixture.invalid', { resource: 'progress' });
  await respondToCard(unbound, uiInit);
  unbound.setOnline(false);
  unbound.receive(progressNotification(progressResult({ deviceId: undefined, admissionGeneration: undefined })));
  unbound.setFocus(true);
  await unbound.click('refresh');
  assert.equal(unbound.sent.length, 2);
  assert.equal(unbound.nodes.get('refresh').disabled, true);

  for (const response of [{ error: { code: -32601 } }, { error: { code: -32602 } }, { result: {} },
    { result: progressResult({ admissionGeneration: 'retired' }) }]) {
    const host = await openProgress(t, undefined, progressResult(), chatCapabilities);
    const read = host.click('refresh');
    host.receive({ id: latestRequest(host).id, ...response });
    await read;
    const count = host.sent.length;
    host.setOnline(false);
    host.setOnline(true);
    host.setVisibility('visible');
    await host.click('messageRefresh');
    assert.equal(host.sent.length, count);
    assert.equal(host.timerCount(60_000), 0);
    assert.equal(host.nodes.get('messageRefresh').disabled, true);
  }
  const replaced = await openProgress(t, undefined, progressResult(), chatCapabilities);
  const pending = replaced.click('refresh');
  const id = latestRequest(replaced).id;
  replaced.setOnline(false);
  replaced.setOnline(true);
  replaced.receive({ id, result: progressResult({ admissionGeneration: 'new-admission' }) });
  await pending;
  assert.equal(replaced.nodes.get('status').textContent, '卡片已失效');
  assert.equal(replaced.nodes.get('messageRefresh').disabled, true);
  assert.equal(latestRequest(replaced).id, id);
});

test('progress recovery offers a single scoped read-only chat request after a verified bound read', async t => {
  const task = { projectId: 'fixture', taskKey: 'progress', bindingRevision: 1 };
  for (const [checked, ack] of [[true, {}], [true, { requiresConfirmation: true }], [false, {}]]) {
    const host = await mountProgress(t, progressResult({ task }), chatCapabilities);
    await respondToCard(host, progressResult(checked ? { task } : {}));
    const checking = host.click('refresh');
    host.expireTimer(25_000);
    await checking;
    assert.equal(host.nodes.get('messageRefreshLabel').textContent, '在对话中核对进度');
    assert.equal(host.nodes.get('messageRefresh').disabled, !checked);
    await host.click('supplement');
    await host.click('interrupt');
    assert.equal(messagesSent(host).length, 0);
    if (!checked) { await host.click('messageRefresh'); assert.equal(messagesSent(host).length, 0); continue; }
    const inspect = host.click('messageRefresh');
    assertChatMessage(latestRequest(host), '请查看这项任务的历史。',
      { version: 1, action: 'inspect', scope: boundProgressScope, task });
    await host.click('messageRefresh');
    await respondToCard(host, ack);
    await inspect;
    await host.click('messageRefresh');
    assert.equal(messagesSent(host).length, 1);
    assert.equal(host.nodes.get('refresh').disabled, false);
    assert.match(host.nodes.get('messageRefreshStatus').textContent, ack.requiresConfirmation ? /送达状态未知/ : /宿主已确认收到请求/);
  }
});

test('a generic Bridge refresh failure leaves only a verified manual history check', async t => {
  const task = { projectId: 'fixture', taskKey: 'progress', bindingRevision: 1 };
  const error = { state: 'error', error: { code: 'bridgeError', message: 'Bridge request failed' } };
  for (const [name, status, checked, resultRequest] of [
    ['running', 'inProgress', true], ['terminal', 'completed', true],
    ['first read', 'inProgress', false], ['occupied terminal', 'completed', true, 'occupied']
  ]) await t.test(name, async t => {
    const opening = progressResult({ task, status, pendingApprovals: 0, ...(resultRequest && { resultRequest }) });
    const host = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
    if (checked) await respondToCard(host, opening);
    const refreshing = checked ? host.click('refresh') : undefined;
    await respondToCard(host, { isError: true, ...controlReply(error) });
    await refreshing;
    assert.equal(host.nodes.get('status').textContent, '刷新失败，已暂停自动刷新');
    assert.equal(host.nodes.get('viewResult').hidden, true);
    assert.equal(host.nodes.get('supplement').hidden, true);
    const count = host.sent.length;
    host.setVisibility('hidden');
    host.setVisibility('visible');
    host.setOnline(true);
    assert.equal(host.sent.length, count);
    assert.deepEqual(noticeCalls(host), []);
    const allowed = checked && !resultRequest;
    assert.equal(host.nodes.get('messageRefresh').disabled, !allowed);
    await host.click('messageRefresh', false);
    assert.equal(messagesSent(host).length, 0);
    const inspect = host.click('messageRefresh');
    if (allowed) {
      assertChatMessage(latestRequest(host), '请查看这项任务的历史。',
        { version: 1, action: 'inspect', scope: boundProgressScope, task });
      await host.click('messageRefresh');
      await respondToCard(host, {});
    }
    await inspect;
    await host.click('messageRefresh');
    assert.equal(messagesSent(host).length, Number(allowed));
    assert.deepEqual(noticeCalls(host), []);
    if (allowed) {
      const recovered = host.click('refresh');
      await respondToCard(host, opening);
      await recovered;
      assert.equal(host.nodes.get('status').textContent, status === 'completed' ? '本轮已结束' : '执行中');
      assert.equal(host.nodes.get('viewResult').hidden, status !== 'completed');
      assert.equal(host.nodes.get('messageRefreshArea').hidden, status === 'completed');
    }
  });
});

test('a fresh scoped read starts a new recovery check without clearing uncertain delivery or result permission', async t => {
  const failure = { isError: true, ...controlReply({ state: 'error', error: { code: 'bridgeError', message: 'Bridge request failed' } }) };
  for (const [name, ack, end, allowed] of [
    ['unsent', undefined, {}, true], ['acknowledged progress', {}, {}, true], ['acknowledged recovery', {}, {}, true],
    ['unknown delivery', { requiresConfirmation: true }, {}, false],
    ['occupied terminal', {}, { status: 'completed', resultRequest: 'occupied' }, false]
  ]) await t.test(name, async t => {
    const host = await openProgress(t, undefined, progressResult({ pendingApprovals: 0 }), chatCapabilities);
    if (ack) {
      if (name === 'acknowledged recovery') {
        const interrupted = host.click('refresh');
        await respondToCard(host, failure);
        await interrupted;
      }
      const sending = host.click('messageRefresh');
      await respondToCard(host, ack);
      await sending;
    }
    const healthy = host.click('refresh');
    await respondToCard(host, progressResult({ pendingApprovals: 0, cursor: 'new-read', ...end }));
    await healthy;
    const interrupted = host.click('refresh');
    await respondToCard(host, failure);
    await interrupted;
    const count = messagesSent(host).length;
    assert.equal(host.nodes.get('messageRefresh').disabled, !allowed);
    const recovery = host.click('messageRefresh');
    if (allowed) {
      assertChatMessage(latestRequest(host), '请查看这项任务的历史。',
        { version: 1, action: 'inspect', scope: boundProgressScope });
      await host.click('messageRefresh');
      await respondToCard(host, {});
    }
    await recovery;
    await host.click('messageRefresh');
    assert.equal(messagesSent(host).length, count + Number(allowed));
    assert.deepEqual(noticeCalls(host), []);
  });
});

test('a tracked single card needs matching task evidence on its latest good read to recover in chat', async t => {
  const task = { projectId: 'fixture', taskKey: 'progress', bindingRevision: 1 };
  for (const [name, later] of [['matching', { task }], ['missing', {}], ['changed', { task: { ...task, bindingRevision: 2 } }]]) {
    await t.test(name, async t => {
      const host = await mountProgress(t, progressResult({ task }), chatCapabilities, false, undefined, true);
      await respondToCard(host, progressResult({ task }));
      const healthy = host.click('refresh');
      await respondToCard(host, progressResult({ cursor: 'checked', ...later }));
      await healthy;
      assert.equal(host.nodes.get('status').textContent, '执行中');
      const interrupted = host.click('refresh');
      host.expireTimer(25_000);
      await interrupted;
      const allowed = name === 'matching';
      assert.equal(host.nodes.get('messageRefresh').disabled, !allowed);
      const check = host.click('messageRefresh');
      if (allowed) {
        assertChatMessage(latestRequest(host), '请查看这项任务的历史。',
          { version: 1, action: 'inspect', scope: boundProgressScope, task });
        await respondToCard(host, {});
      }
      await check;
      assert.equal(messagesSent(host).length, Number(allowed));
      assert.deepEqual(noticeCalls(host), []);
    });
  }
});

test('a failed read cannot use an expired or explicitly mismatched checkpoint for chat recovery', async t => {
  const task = { projectId: 'fixture', taskKey: 'progress', bindingRevision: 1 };
  const unavailable = { state: 'unavailable', ...progressBinding };
  const rejected = (code, message) => ({ isError: true, ...controlReply({ state: 'error', error: { code, message } }) });
  for (const [name, result] of [
    ['expired checkpoint', rejected('scopeRejected', 'Progress continuation expired')],
    ['expired epoch', rejected('scopeRejected', 'Stale epoch')],
    ['wrong admission on unavailable', controlReply({ ...unavailable, admissionGeneration: 'other' })],
    ['wrong Turn on unavailable', controlReply({ ...unavailable, scope: { ...progressScope, turnId: 'other' } })],
    ['wrong task on unavailable', controlReply({ ...unavailable, task: { ...task, bindingRevision: 2 } })],
    ['explicit tool refusal', rejected('requestRejected', 'Progress read rejected')]
  ]) await t.test(name, async t => {
    const opening = progressResult({ task, pendingApprovals: 0 });
    const host = await openProgress(t, undefined, opening, chatCapabilities);
    const checking = host.click('refresh');
    await respondToCard(host, result);
    if (name === 'expired checkpoint') {
      assert.equal(latestRequest(host).params.arguments.continuation, undefined);
      host.expireTimer(25_000);
    }
    await checking;
    assert.equal(host.nodes.get('messageRefresh').disabled, true);
    await host.click('messageRefresh');
    assert.equal(messagesSent(host).length, 0);
    assert.deepEqual(noticeCalls(host), []);
    if (name === 'expired checkpoint') {
      const recheck = host.click('refresh');
      await respondToCard(host, opening);
      await recheck;
      const timedOut = host.click('refresh');
      host.expireTimer(25_000);
      await timedOut;
      assert.equal(host.nodes.get('messageRefresh').disabled, false);
    }
  });
});

test('progress recovery reuses only a live original offer or armed lease and never repeats a claim', async t => {
  for (const outcome of ['recover', 'manual first', 'expired lease', 'claim timed out']) {
    const host = await registeredCard(t);
    if (outcome === 'claim timed out') {
      await noticeCycle(host, { status: 'completed' });
      host.expireTimer(25_000);
      await uiTick();
    }
    host.setOnline(false);
    if (outcome === 'expired lease') host.advanceTime(Number(noticeOffer.split('.')[0]) - Date.now() + 1_000);
    if (outcome === 'manual first') host.setVisibility('hidden');
    host.setOnline(true);
    if (outcome === 'manual first') {
      await refreshProgressCard(host, { status: 'completed' });
      assert.equal(noticeCalls(host).length, 1);
      host.setVisibility('visible');
      host.advanceTime(250);
      host.expireTimer(250);
    }
    assert.equal(latestRequest(host).params.name, 'codex_progress_read');
    await respondToCard(host, noticeFacts({ status: 'completed' }));
    const shouldClaim = outcome === 'recover' || outcome === 'manual first';
    assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation),
      shouldClaim || outcome === 'claim timed out' ? ['arm', 'claim'] : ['arm']);
    if (shouldClaim) {
      const { version, ref, mountId, attemptId, lease } = latestRequest(host).params.arguments;
      assert.equal(lease, noticeLease);
      await respondToCard(host, controlReply({ version, ref, mountId, attemptId, state: 'granted', terminal: 'completed' }));
      assertChatMessage(latestRequest(host), '请汇报这项任务的执行结果。',
        { version: 1, action: 'reportCompletedTurn', scope: boundProgressScope, ref: noticeRef }, '任务关联');
      await respondToCard(host, {});
    }
    host.setVisibility('hidden');
    host.setVisibility('visible');
    host.setOnline(true);
    assert.equal(messagesSent(host).length, Number(shouldClaim));
    assert.equal(host.nodes.get('viewResult').hidden, outcome !== 'expired lease');
  }
  for (const outcome of ['unattempted', 'expired offer', 'arm timed out']) {
    const opening = noticeOpening();
    opening._meta['codexBridge/reportOffer'].offer = String(Date.now() + 10_000) + '.' + 'O'.repeat(43);
    const host = await mountProgress(t, opening, chatCapabilities, false, undefined, true);
    if (outcome !== 'arm timed out') host.setVisibility('hidden');
    await respondToCard(host, noticeFacts());
    if (outcome === 'arm timed out') {
      assert.equal(noticeCalls(host).length, 1);
      host.expireTimer(25_000);
      await uiTick();
    }
    host.setOnline(false);
    if (outcome === 'expired offer') host.advanceTime(10_001);
    host.setOnline(true);
    host.setVisibility('visible');
    await respondToCard(host, noticeFacts());
    assert.deepEqual(noticeCalls(host).map(call => call.params.arguments.operation), outcome === 'expired offer' ? [] : ['arm']);
    assert.equal(messagesSent(host).length, 0);
  }
});

test('sensitive form card exposes only safe cancellation', async t => {
  const { host, id, done } = await startUiDetail(t);
  host.receive({ id, result: uiReadyDetail({ fields: null, restriction: 'credentialHandoff', decisions: ['cancel'] }) });
  await done;
  assert.equal(host.nodes.get('fields').hidden, true);
  assert.equal(host.nodes.get('accept').hidden, true);
  assert.equal(host.nodes.get('decline').hidden, true);
  assert.equal(host.nodes.get('cancel').disabled, false);
  assert.match(host.nodes.get('restriction').textContent, /可信授权渠道/);
  host.hide();
});

test('progress keeps scanning for a fourth-page terminal conflict and stops on wrong scope', async t => {
  const makePage = (after, messages, hasMore) => ({ nextCursor: after, messages, hasMore, pendingRequests: [] });
  const terminalEvent = (sequence, status) => ({ sequence, message: { method: 'turn/completed', params: {
    threadId: progressScope.threadId, turn: { id: progressScope.turnId, status }
  } } });
  const pages = {
    'first-cursor': makePage('p1', [terminalEvent(1, 'completed')], true),
    p1: makePage('p2', [], true), p2: makePage('p3', [], true),
    p3: makePage('p4', [terminalEvent(4, 'failed')], false)
  };
  const codec = progressContinuations();
  const reads = { receive: ({ cursor }) => pages[cursor], active: () => false, supports: () => false,
    seal: (cursor, checkpoint) => codec.seal(progressScope, cursor, checkpoint) };
  const host = await openProgress(t);
  async function deliver() {
    const { message } = host.sent.at(-1);
    const { cursor, continuation } = message.params.arguments;
    const data = boundProgressFacts(await readProgress(progressScope, cursor, reads,
      continuation && codec.open(continuation, progressScope, cursor)));
    host.receive({ id: message.id, result: { structuredContent: data } });
    await uiTick();
    return data;
  }
  const first = host.click('refresh');
  const provisional = await deliver();
  await first;
  assert.match(provisional.cursor, /^progress:/);
  assert.equal(typeof provisional.continuation, 'string');
  assert.equal(provisional.terminalUnconfirmed, true);
  assert.equal(host.nodes.get('status').textContent, '状态待核实');
  host.advanceTime(60000);
  host.expireTimer(60000);
  const reconciled = await deliver();
  assert.ok(reconciled.notices.includes('conflictingStatus'));
  assert.equal(host.timerCount(60000), 0);
  assert.equal(host.nodes.get('status').textContent, '状态待核实');
  assert.match(host.nodes.get('lastRead').textContent, /初始读取$/);
  assert.match(host.nodes.get('alerts').textContent, /终态不一致/);
  const wrong = host.click('refresh');
  const { id } = host.sent.at(-1).message;
  host.receive({ id, result: progressResult({ scope: { ...progressScope, turnId: 'wrong-turn' } }) });
  await wrong;
  assert.equal(host.nodes.get('status').textContent, '卡片已失效');
  assert.equal(host.nodes.get('refresh').disabled, true);
  assert.equal(host.timerCount(60000), 0);
});

for (const evidence of [
  { status: 'unknown', terminalUnconfirmed: true, provisionalTerminal: 'completed' },
  { status: 'unknown', notices: ['conflictingStatus'] }
]) test('V4-R01 progress UI stops on an expired required checkpoint for ' +
    (evidence.provisionalTerminal ? 'provisional' : evidence.status), async t => {
  const host = await openProgress(t, undefined, progressResult({
    ...evidence,
    cursor: 'progress:fixture', continuation: 'fixture.' + 'x'.repeat(43)
  }));
  const done = host.click('refresh');
  const { message } = host.sent.at(-1);
  assert.equal(message.params.arguments.cursor, 'progress:fixture');
  assert.equal(typeof message.params.arguments.continuation, 'string');
  host.receive({ id: message.id, result: { isError: true, structuredContent: {
    state: 'error',
    error: { code: 'scopeRejected', message: 'Progress continuation expired' }
  } } });
  await done;
  assert.equal(host.sent.filter(({ message }) => message.method === 'tools/call').length, 2);
  assert.equal(host.nodes.get('refresh').disabled, true);
  assert.equal(host.timerCount(60000), 0);
});

test('AR07 manual terminal refresh recovers one expired checkpoint in the same scope', async t => {
  const task = { projectId: 'fixture', taskKey: 'read-only', bindingRevision: 1 };
  const facts = noticeFacts({ status: 'completed', task, resultRequest: 'occupied' });
  const host = await openProgress(t, undefined, facts, chatCapabilities);
  const refresh = host.click('refresh');
  assert.equal(latestRequest(host).params.arguments.continuation, fixtureContinuation);
  await respondToCard(host, { ...controlReply({ state: 'error', error: { code: 'scopeRejected',
    message: 'Progress continuation expired' } }), isError: true });
  const { name, arguments: args } = latestRequest(host).params;
  assert.equal(name, 'codex_progress_read');
  assert.deepEqual(JSON.parse(JSON.stringify(args)), { ...boundProgressScope, task, verifyTaskBinding: true });
  assert.equal(host.nodes.get('viewResult').hidden, true);
  assert.equal(messagesSent(host).length, 0);
  await respondToCard(host, facts);
  await refresh;
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
  assert.equal(host.nodes.get('viewResult').hidden, true);
  assert.equal(host.nodes.get('refresh').disabled, false);
  assert.equal(messagesSent(host).length, 0);
  assert.equal(noticeCalls(host).length, 0);
});

for (const automatic of [false, true]) {
  test(`progress retains a masked terminal checkpoint on ${automatic ? 'visibility return after a gap' : 'manual refresh with unread events'}`, async t => {
    let now = Date.now(), page = 0;
    t.mock.method(Date, 'now', () => now);
    const codec = progressContinuations();
    const view = await readProgress(progressScope, undefined, {
      receive: () => ({
        messages: ++page === 1 ? [{ sequence: 1, message: { method: 'turn/completed',
          params: { threadId: progressScope.threadId, turn: { id: progressScope.turnId, status: 'completed' } } } }] : [],
        gap: automatic && page === 2, hasMore: !automatic || page === 1,
        threadFault: true, pendingRequests: [], nextCursor: 'tail-' + page
      }),
      active: () => false, supports: () => false,
      seal: (cursor, data) => codec.seal(progressScope, cursor, data)
    });
    assert.ok(view.notices.includes('historyUnavailable'));
    const facts = boundProgressFacts(view);
    assert.equal(facts.status, 'unknown');
    assert.ok(facts.notices.includes('threadFault'));
    assert.ok(facts.notices.includes(automatic ? 'gap' : 'eventMore'));
    assert.equal(facts.terminalUnconfirmed, true);
    assert.equal(facts.provisionalTerminal, undefined);
    assert.equal(codec.open(facts.continuation, progressScope, facts.cursor).terminal.status, 'completed');
    const host = await openProgress(t, undefined, automatic ? progressResult() : { structuredContent: facts });
    if (automatic) {
      await refreshProgressCard(host, facts);
      // A later unknown frame need not repeat the marker.
      await refreshProgressCard(host, { status: 'unknown', cursor: facts.cursor, continuation: facts.continuation });
      host.setVisibility('hidden');
    }
    assert.equal(host.nodes.get('status').textContent, '状态待核实');
    assert.equal(host.nodes.get('terminalHistory').hidden, true);
    now += 1_800_001;
    host.advanceTime(1_800_001);
    const before = host.sent.length;
    const done = automatic ? host.setVisibility('visible') : host.click('refresh');
    const { message } = host.sent.at(-1);
    assert.equal(message.params.name, 'codex_progress_read');
    const { cursor, continuation } = message.params.arguments;
    assert.throws(() => codec.open(continuation, progressScope, cursor), /Progress continuation expired/);
    host.receive({ id: message.id, result: { isError: true, ...progressText({
      state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' }
    }) } });
    await uiTick();
    assert.equal(host.sent.length - before, 1);
    await done;
    assert.match(host.nodes.get('alerts').textContent, /历史读取已过期/);
    assert.equal(host.nodes.get('refresh').disabled, true);
    assert.equal(host.timerCount(60000), 0);
  });
}

test('progress keeps an expired conflict checkpoint when a Thread fault obscures the terminal state', async t => {
  const codec = progressContinuations();
  const messages = [4550, 5000].map((durationMs, i) => ({ sequence: i + 1, message: {
    method: 'turn/completed', params: { threadId: progressScope.threadId,
      turn: { id: progressScope.turnId, status: 'completed', durationMs } }
  } }));
  const facts = boundProgressFacts(await readProgress(progressScope, undefined, {
    receive: () => ({ messages, threadFault: true, pendingRequests: [], nextCursor: 'tail' }),
    active: () => false, supports: () => false,
    seal: (cursor, data) => codec.seal(progressScope, cursor, data)
  }));
  assert.equal(facts.status, 'unknown');
  assert.ok(facts.notices.includes('conflictingDuration'));
  assert.ok(facts.continuation);
  const host = await openProgress(t, undefined, { structuredContent: facts });
  const done = host.click('refresh');
  host.receive({ id: host.sent.at(-1).message.id, result: { isError: true, structuredContent: {
    state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' }
  } } });
  await uiTick();
  assert.equal(host.sent.filter(({ message }) => message.method === 'tools/call').length, 2);
  await done;
  assert.equal(host.nodes.get('refresh').disabled, true);
  assert.equal(host.timerCount(60000), 0);
});

test('V4-R01 progress UI resumes a nonterminal expired read once using only its Turn scope', async t => {
  const host = await openProgress(t);
  host.setVisibility('hidden');
  host.advanceTime(1_800_001);
  host.setVisibility('visible');
  const first = host.sent.at(-1).message;
  assert.equal(first.params.arguments.continuation, fixtureContinuation);
  host.receive({ id: first.id, result: { isError: true, ...progressText({
    state: 'error',
    error: { code: 'scopeRejected', message: 'Progress continuation expired' }
  }) } });
  await uiTick();
  const fresh = host.sent.at(-1).message;
  assert.notEqual(fresh.id, first.id);
  assert.deepEqual(JSON.parse(JSON.stringify(fresh.params.arguments)), boundProgressScope);
  host.receive({ id: fresh.id, result: progressResult({ cursor: 'next-cursor' }) });
  await uiTick();
  assert.equal(host.nodes.get('status').textContent, '执行中');
  assert.equal(host.timerCount(60000), 1);
  assert.equal(host.sent.filter(({ message }) => message.method === 'tools/call').length, 3);
});

test('progress UI refreshes with the renewed continuation after the original 30-minute window', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const codec = progressContinuations();
  const history = { eventCursor: 'event-tail' };
  const initial = { cursor: 'first-cursor', continuation: codec.seal(progressScope, 'first-cursor', history) };
  const host = await openProgress(t, undefined, progressResult(initial));

  now += 20 * 60_000;
  host.advanceTime(20 * 60_000);
  const first = host.click('refresh');
  const firstMessage = host.sent.at(-1).message;
  assert.equal(firstMessage.params.arguments.continuation, initial.continuation);
  const renewed = { cursor: 'renewed-cursor', continuation: codec.seal(progressScope, 'renewed-cursor', history) };
  host.receive({ id: firstMessage.id, result: progressResult(renewed) });
  await first;

  now += 20 * 60_000;
  host.advanceTime(20 * 60_000);
  assert.throws(() => codec.open(initial.continuation, progressScope, initial.cursor), /Progress continuation expired/);
  const second = host.click('refresh');
  const secondMessage = host.sent.at(-1).message;
  const args = JSON.parse(JSON.stringify(secondMessage.params.arguments));
  assert.deepEqual(args, { ...boundProgressScope, ...renewed });
  assert.deepEqual(codec.open(args.continuation, progressScope, args.cursor), history);
  host.receive({ id: secondMessage.id, result: progressResult({ ...renewed, status: 'completed' }) });
  await second;
  assert.equal(host.nodes.get('status').textContent, '本轮已结束');
});

test('H03-R02 defers automatic expiry recovery while hidden, but preserves manual reads', async t => {
  const expired = { isError: true, ...progressText({
    state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' }
  }) };
  for (const mode of ['resume', 'resume-rejected', 'close', 'manual']) {
    const host = await openProgress(t);
    const reads = () => host.sent.slice(3).map(({ message }) => message).filter(message => message.method === 'tools/call');
    host.advanceTime(1_800_001);
    const manual = mode === 'manual' ? host.click('refresh') : undefined;
    if (!manual) host.expireTimer(60000);
    assert.equal(reads().length, 1);
    host.setVisibility('hidden');
    host.receive({ id: reads()[0].id, result: expired });
    await uiTick();
    if (!manual) {
      assert.equal(reads().length, 1);
      host.advanceTime(120000);
      if (mode === 'close') host.hide();
      host.setVisibility('visible');
      if (mode === 'close') {
        assert.equal(reads().length, 1);
        assert.equal(host.waiterCount, 0);
        continue;
      }
      await host.click('refresh');
    }
    assert.equal(reads().length, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(reads()[1].params.arguments)), boundProgressScope);
    host.receive({ id: reads()[1].id, result: mode === 'resume' ? progressResult({ status: 'completed' }) : expired });
    await (manual ?? uiTick());
    assert.equal(reads().length, 2);
    assert.equal(host.nodes.get('status').textContent, mode === 'resume' ? '本轮已结束' : '卡片已失效');
    assert.equal(host.waiterCount, mode === 'resume' ? 1 : 0);
  }
});

test('H03 expiry recovery is bounded and rejects a conflicting or cross-scope result', async t => {
  const expired = { state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' } };
  const retry = { isError: true, ...progressText(expired) };
  for (const response of [
    { ...retry, structuredContent: { ...expired, error: { ...expired.error, message: 'Stale epoch' } } },
    { ...retry, isError: false }
  ]) {
    const host = await openProgress(t);
    const done = host.click('refresh');
    host.receive({ id: host.sent.at(-1).message.id, result: response });
    await done;
    assert.match(host.nodes.get('alerts').textContent, /响应格式或内容无效/);
    assert.equal(host.sent.filter(({ message }) => message.method === 'tools/call').length, 2);
  }
  for (const result of [retry, progressText(progressResult({ scope: { ...progressScope, epoch: 'wrong' } }).structuredContent)]) {
    const host = await openProgress(t);
    const done = host.click('refresh');
    host.receive({ id: host.sent.at(-1).message.id, result: retry });
    await uiTick();
    const fresh = host.sent.at(-1).message;
    assert.deepEqual(JSON.parse(JSON.stringify(fresh.params.arguments)), boundProgressScope);
    host.receive({ id: fresh.id, result });
    await done;
    assert.equal(host.sent.filter(({ message }) => message.method === 'tools/call').length, 3);
    assert.equal(host.nodes.get('refresh').disabled, true);
    assert.equal(host.timerCount(60000), 0);
  }
});

test('progress reads accept only the exact continuation expiry envelope alias', async t => {
  const error = { state: 'error', error: { code: 'scopeRejected', message: 'Progress continuation expired' } };
  const liveAlias = { isError: true, ...progressText(error), structuredContent: { ...error, error_code: 'INVALID_ARGUMENT' } };
  for (const facts of [{}, { status: 'completed' }, { status: 'unknown', terminalUnconfirmed: true },
    { status: 'unknown', notices: ['conflictingStatus'] }, { status: 'completed', notices: ['conflictingDuration'] }]) {
    const host = await mountProgress(t, progressResult(facts), chatCapabilities);
    await respondToCard(host, liveAlias);
    if (!facts.status) {
      assert.deepEqual(JSON.parse(JSON.stringify(latestRequest(host).params.arguments)), boundProgressScope);
      await respondToCard(host, liveAlias);
    }
    assert.equal(host.sent.length, facts.status ? 3 : 4);
    assert.equal(host.nodes.get('refresh').disabled, true);
    assert.deepEqual(messagesSent(host), []);
  }
  for (const alias of [
    { ...liveAlias, isError: false },
    { ...liveAlias, structuredContent: { ...error, error_code: 'OTHER' } },
    { ...liveAlias, structuredContent: { ...error, error_code: 'INVALID_ARGUMENT', scope: progressScope } },
    { ...liveAlias, structuredContent: { ...error, error_code: 'INVALID_ARGUMENT', extra: true } },
    { ...controlReply({ ...error, error: { ...error.error, message: 'Stale epoch' } }), isError: true,
      structuredContent: { ...error, error_code: 'INVALID_ARGUMENT' } }
  ]) {
    const host = await mountProgress(t, progressResult(), chatCapabilities);
    await respondToCard(host, alias);
    assert.equal(host.sent.length, 3);
    assert.match(host.nodes.get('alerts').textContent, /响应格式或内容无效/);
    assert.deepEqual(messagesSent(host), []);
  }
});

test('progress keeps an old plan marked stale after a gap until a new verified plan arrives', async t => {
  const host = await openProgress(t, undefined, progressResult({ plan: [{ step: 'Original', status: 'inProgress' }] }));
  const refresh = async facts => {
    const done = host.click('refresh');
    host.receive({ id: host.sent.at(-1).message.id, result: progressResult(facts) });
    await done;
  };
  await refresh({ notices: ['gap'], planStale: true, waiting: 'url', pendingApprovals: 0 });
  assert.equal(host.nodes.get('status').textContent, '等待授权');
  assert.equal(host.nodes.get('warning').hidden, true);
  assert.match(host.nodes.get('planLabel').textContent, /步骤待核实/);
  await refresh({});
  assert.match(host.nodes.get('planLabel').textContent, /步骤待核实/);
  await refresh({ plan: [{ step: 'Replacement', status: 'completed' }] });
  assert.equal(host.nodes.get('planLabel').textContent, '本轮步骤');
  assert.match(host.nodes.get('plan').textContent, /Replacement已完成/);
  host.hide();
  assert.equal(host.timerCount(60000), 0);
});

test('V3 native question card maps the selected label to the original request and sends once', async t => {
  const host = await approvalHost(t, 'https://fixture.invalid');
  host.receive({ id: host.sent[0].message.id, result: uiInit });
  await uiTick();
  const scope = { ...uiScope, turnId: 'native-turn' };
  const card = { ...scope, state: 'ready', kind: 'userInput',
    questions: [{ id: 'mode', header: '检查方式', question: '选择检查方式', options: [{ label: 'Exact native option' }] }] };
  host.receive({ ...uiSummary, params: uiDetailResult(card) });
  await verifyQuestionMount(host, card);
  assert.equal(host.nodes.get('cancel').hidden, true);
  assert.equal(host.nodes.get('decline').hidden, true);
  assert.equal(host.nodes.get('message').textContent, '如需取消，请在原对话中明确指定并请求取消本题。');
  await host.click('cancel');
  assert.deepEqual(uiToolNames(host), ['codex_interaction_read']);
  const field = host.nodes.get('fields').children[0];
  field.children.at(-2).children[0].selectedIndex = 1;
  host.selectLanguage('en');
  assert.equal(host.nodes.get('accept').textContent, 'Send answer');
  assert.match(host.nodes.get('message').textContent, /this question in the original conversation/);
  await host.click('accept', false);
  assert.deepEqual(uiToolNames(host), ['codex_interaction_read']);
  const done = host.click('accept');
  const { message } = host.sent.at(-1);
  assert.equal(message.params.name, 'codex_interaction_answer');
  assert.deepEqual(JSON.parse(JSON.stringify(message.params.arguments)), { ...scope, answers: { mode: { answers: ['Exact native option'] } } });
  host.expireTimer(25000);
  await done;
  await host.click('accept');
  assert.deepEqual(uiToolNames(host), ['codex_interaction_read', 'codex_interaction_answer']);
  assert.match(host.nodes.get('status').textContent, /Submission status unknown/);
});

test('CUI04 question controls preserve native choices, descriptions and scoped receipt reads', async t => {
  const host = await approvalHost(t, 'https://fixture.invalid', { language: 'en-US' });
  host.receive({ id: host.sent[0].message.id, result: uiInit });
  await uiTick();
  const scope = { ...uiScope, turnId: 'current-turn' };
  const options = ['Tests', 'Docs'].map(label => ({ label, description: 'Review ' + label }));
  const questions = [
    { id: 'two', header: 'Choose scope', question: 'Which scope?', options, isOther: true },
    { id: 'six', header: 'Choose stage', question: 'Which stage?', options: Array.from({length: 6}, (_, i) =>
      ({label: 'Stage ' + i, description: 'Review stage ' + i})) },
    { id: 'note', header: 'Add note', question: 'What is the note?' }
  ];
  const card = { ...scope, state: 'ready', kind: 'userInput', expiresAt: null, questions };
  host.receive({ ...uiSummary, params: uiDetailResult(card) });
  await verifyQuestionMount(host, card);
  assert.equal(host.nodes.get('deadline').hidden, true);
  assert.match(host.nodes.get('title').textContent, /Your answer is needed/);
  assert.match(host.nodes.get('message').textContent, /cancel this entire question group.*sends an answer/);
  assert.equal(host.nodes.get('cancel').hidden, true);
  await host.click('cancel');
  assert.deepEqual(uiToolNames(host), ['codex_interaction_read']);
  const [small, many, free] = host.nodes.get('fields').children;
  const radios = small.children.at(-2).children;
  assert.deepEqual(radios.map(row => row.children[0].type), ['radio', 'radio', 'radio']);
  assert.equal(new Set(radios.map(row => row.children[0].name)).size, 1);
  assert.equal(radios.some(row => row.children[0].checked), false);
  assert.deepEqual(radios[0].children[1].children.map(node => node.textContent), ['Tests', 'Review Tests']);
  const [compact, description] = many.children.at(-2).children;
  assert.equal(compact.tag, 'select');
  assert.equal(compact.children.length, 7);
  assert.equal(compact.selectedIndex, 0);
  await host.click('accept');
  assert.equal(host.document.activeElement, radios[0].children[0]);
  assert.match(small.children.at(-1).textContent, /Select an option/);
  assert.deepEqual(uiToolNames(host), ['codex_interaction_read']);
  radios[2].children[0].checked = true;
  compact.selectedIndex = 3;
  compact.handlers.get('change')();
  assert.equal(description.textContent, 'Review stage 2');
  const note = free.children.at(-2).children[0];
  note.value = 'Fixture note';
  host.selectLanguage('zh-CN');
  assert.match(host.nodes.get('message').textContent, /取消整组问题.*其他.*会发送答案/);
  host.receive(hostContextChange({ theme: 'dark', styles: { variables: { '--font-sans': 'Arial' } } }));
  assert.equal(radios[2].children[0].checked, true);
  assert.equal(note.value, 'Fixture note');
  const done = host.click('accept');
  const { message } = host.sent.at(-1);
  assert.equal(message.params.name, 'codex_interaction_answer');
  assert.deepEqual(JSON.parse(JSON.stringify(message.params.arguments)), { ...scope, answers: {
    two: { answers: ['None of the above'] }, six: { answers: ['Stage 2'] }, note: { answers: ['user_note: Fixture note'] }
  } });
  host.expireTimer(25000);
  await done;
  for (const state of ['pending', 'unknown', 'ready', 'alreadyResponded']) {
    const reading = host.click('refresh');
    const { message: read } = host.sent.at(-1);
    assert.equal(read.params.name, 'codex_interaction_read');
    assert.deepEqual(JSON.parse(JSON.stringify(read.params.arguments)), scope);
    host.receive({ id: read.id, result: uiDetailResult(state === 'ready' ? card : { state, decision: 'answered' }) });
    await reading;
    assertUiActionsDisabled(host);
    await host.click('accept');
  }
  assert.match(host.nodes.get('status').textContent, /^回复已转发$/);
  assert.equal(host.nodes.get('title').textContent, '原生问答状态');
  assert.equal(host.nodes.get('message').hidden, true);
  assert.deepEqual(uiToolNames(host), ['codex_interaction_read', 'codex_interaction_answer', ...Array(4).fill('codex_interaction_read')]);
});

test('CUI04 finite card deadlines expire locally and no receipt evidence stays read-only', async t => {
  const { host, id, done } = await startUiDetail(t, { language: 'en-US' });
  const expiresAt = Date.now() + 2500;
  host.receive({ id, result: uiReadyDetail({ expiresAt }) });
  await done;
  assert.match(host.nodes.get('deadline').textContent, /Time remaining: [23] s/);
  assert.equal(host.nodes.get('deadline').hidden, false);
  host.advanceTime(3000);
  host.expireTimer(1000);
  assert.match(host.nodes.get('status').textContent, /expired/);
  assert.equal(host.nodes.get('deadline').hidden, true);
  assertUiActionsDisabled(host);
  await host.click('accept');
  assert.deepEqual(uiToolNames(host), ['codex_approval_read']);

  const question = await approvalHost(t, 'https://fixture.invalid', { language: 'en-US' });
  question.receive({ id: question.sent[0].message.id, result: uiInit });
  await uiTick();
  const scope = { ...uiScope, turnId: 'turn' };
  const card = { ...scope, state: 'ready', kind: 'userInput',
    expiresAt: Date.now() + 60000, questions: [{ id: 'note', header: 'Note', question: 'What is the note?' }] };
  question.receive({ ...uiSummary, params: uiDetailResult(card) });
  await verifyQuestionMount(question, card);
  assert.equal(question.nodes.get('deadline').hidden, false);
  const read = question.click('refresh');
  const request = question.sent.at(-1).message;
  assert.equal(request.params.name, 'codex_interaction_read');
  question.receive({ id: request.id, result: uiDetailResult({ state: 'noRetainedReceipt' }) });
  await read;
  assert.match(question.nodes.get('status').textContent, /No retained reply evidence/);
  assert.equal(question.nodes.get('title').textContent, 'Native question status');
  assert.equal(question.nodes.get('deadline').hidden, true);
  assertUiActionsDisabled(question);
  await question.click('accept');
  assert.deepEqual(uiToolNames(question), ['codex_interaction_read', 'codex_interaction_read']);
});

test('question cards lock during mount, visibility and BFCache checks without losing a draft', async t => {
  const host = await approvalHost(t, 'https://fixture.invalid', { language: 'en' });
  host.receive({ id: host.sent[0].message.id, result: uiInit });
  await uiTick();
  const scope = { ...uiScope, turnId: 'turn-verified' };
  const card = { ...scope, state: 'ready', kind: 'userInput', expiresAt: null,
    questions: [{ id: 'note', header: 'Note', question: 'What is the note?' }] };
  host.setVisibility('hidden');
  host.receive({ ...uiSummary, params: uiDetailResult(card) });
  const n = id => host.nodes.get(id);
  assert.equal(n('accept').disabled, true);
  await host.click('accept');
  assert.deepEqual(uiToolNames(host), []);
  host.setVisibility('visible');
  assert.deepEqual(uiToolNames(host), ['codex_interaction_read']);
  await verifyQuestionMount(host, card);
  assert.equal(n('accept').disabled, false);
  const input = n('fields').children[0].children.at(-2).children[0];
  input.value = 'Draft only';

  host.setVisibility('hidden');
  assert.equal(n('accept').disabled, true);
  host.setVisibility('visible');
  const first = host.sent.at(-1).message;
  assert.equal(first.params.name, 'codex_interaction_read');
  host.setVisibility('visible');
  await host.click('refresh');
  host.hide(true);
  host.restore();
  assert.equal(uiToolNames(host).length, 2);
  host.receive({ id: first.id, result: uiDetailResult(card) });
  await uiTick();
  assert.equal(n('accept').disabled, true);
  assert.equal(uiToolNames(host).length, 3);
  await verifyQuestionMount(host, card);
  assert.equal(n('accept').disabled, false);
  assert.equal(n('fields').children[0].children.at(-2).children[0], input);
  assert.equal(input.value, 'Draft only');

  const submit = host.click('accept');
  const answer = host.sent.at(-1).message;
  host.setVisibility('hidden');
  host.setVisibility('visible');
  assert.deepEqual(uiToolNames(host), [...Array(3).fill('codex_interaction_read'), 'codex_interaction_answer']);
  host.receive({ id: answer.id, result: uiDetailResult({ state: 'alreadyResponded', decision: 'answered' }) });
  await submit;
  assertUiActionsDisabled(host);
  assert.equal(n('status').textContent, 'Reply forwarded.');
  host.hide();
});

test('question mount never enables a cached, expired, unknown or changed question', async t => {
  for (const scenario of ['handled', 'expired', 'unknown', 'changed', 'wrong Turn', 'new topic during read', 'timed out']) {
    const host = await approvalHost(t, 'https://fixture.invalid');
    host.receive({ id: host.sent[0].message.id, result: uiInit });
    await uiTick();
    const card = { ...uiScope, turnId: 'turn', state: 'ready', kind: 'userInput', expiresAt: null,
      questions: [{ id: 'note', header: 'Note', question: 'Original question' }] };
    host.receive({ ...uiSummary, params: uiDetailResult(card) });
    const { id } = host.sent.at(-1).message;
    const responses = {
      handled: { state: 'alreadyResponded' }, expired: { state: 'stale', reason: 'expired' }, unknown: { state: 'unknown' },
      changed: { ...card, questions: [{ ...card.questions[0], question: 'Different question' }] },
      'wrong Turn': { ...card, turnId: 'other-turn' }
    };
    if (scenario === 'timed out') host.expireTimer(25000);
    else if (scenario === 'new topic during read') {
      host.receive({ ...uiSummary, params: uiDetailResult({ ...card, turnId: 'new-turn' }) });
      host.receive({ id, result: uiDetailResult(card) });
    } else host.receive({ id, result: uiDetailResult(responses[scenario]) });
    await uiTick();
    assertUiActionsDisabled(host);
    assert.equal(host.nodes.get('fields').children.length, 0, scenario);
    await host.click('accept');
    assert.deepEqual(uiToolNames(host), ['codex_interaction_read']);
    if (['changed', 'wrong Turn', 'new topic during read', 'timed out'].includes(scenario)) {
      const read = host.click('refresh');
      await verifyQuestionMount(host, card);
      await read;
      assert.equal(host.nodes.get('accept').disabled, scenario !== 'timed out');
    }
    host.hide();
  }
});

test('R08 separates native questions from application authorization and exposes no key issuer', async t => {
  const epoch = 'fixture', threadId = 'thread', turnId = 'turn';
  const pending = (requestHandle, method, params = {}) => ({ requestHandle, method, params: { threadId, turnId, ...params } });
  const question = pending('question', 'item/tool/requestUserInput', { isBlocking: true });
  let pendingRequests = [
    question,
    pending('form', 'mcpServer/elicitation/request', { mode: 'form' }),
    pending('url', 'mcpServer/elicitation/request', { mode: 'url' }),
    pending('file', 'item/fileChange/requestApproval'),
    pending('unavailable', 'mcpServer/elicitation/request', { mode: 'deviceVerification' }),
  ];
  const bridge = {
    protocol: { supportsUserInput: true }, userInputCard: () => ({}),
    userInputRead: scope => { readScope = scope; return { state: 'alreadyResponded', decision: 'answered' }; },
    browserApprovals: true,
    receive: async () => ({ pendingRequests }),
  };
  let readScope;
  const token = randomBytes(32).toString('base64url');
  const approvalHtml = await readFile(new URL('../src/approval.html', import.meta.url), 'utf8');
  const http = await startMcp({ bridge, token, port: 0, approvalHtml });
  const client = new Client({ name: 'v3-card-discovery', version: '1.0.0' });
  t.after(async () => { await client.close(); await new Promise(resolve => http.close(resolve)); });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + http.address().port + '/mcp'), {
    requestInit: { headers: { 'x-codex-bridge-token': token } }
  }));
  const { tools } = await client.listTools();
  assert.equal(tools.some(tool => tool.name === 'codex_approval_pair'), false);
  assert.equal((await client.callTool({ name: 'codex_approval_pair',
    arguments: { epoch, threadId, requestHandle: 'file' } })).isError, true);
  assert.equal(tools.find(tool => tool.name === 'codex_interaction_card')._meta.ui.resourceUri, 'ui://codex-bridge/approval-v8.html');
  const readTool = tools.find(tool => tool.name === 'codex_interaction_read');
  assert.equal(readTool.annotations.readOnlyHint, true);
  assert.deepEqual(readTool._meta.ui.visibility, ['app']);
  const request = { epoch, threadId, turnId, requestHandle: 'question' };
  assert.deepEqual((await client.callTool({ name: readTool.name, arguments: request })).structuredContent,
    { state: 'alreadyResponded', decision: 'answered' });
  assert.deepEqual(readScope, request);
  assert.deepEqual(tools.find(tool => tool.name === 'codex_interaction_answer')._meta.ui.visibility, ['app']);
  const result = await client.callTool({ name: 'codex_receive', arguments: { epoch, threadId, waitMs: 0 } });
  const cards = result.structuredContent.cards;
  assert.deepEqual(cards.map(({ kind, view, tool }) => [kind, view, tool]), [
    ['question', 'interaction', 'codex_interaction_card'], ['approval', 'approval', 'codex_approval_card'],
    ['url', 'interaction', 'codex_approval_card'], ['approval', 'approval', 'codex_approval_card']
  ]);
  assert.deepEqual(cards[0].scope, { epoch, threadId, turnId, requestHandle: 'question' });
  assert.deepEqual(cards[1].scope, { epoch, threadId, requestHandle: 'form' });
  assert.equal(cards[1].turnId, turnId);
  for (const name of ['codex_interaction_card', 'codex_respond']) {
    assert.match(tools.find(tool => tool.name === name).description,
      /Never request or disclose credentials in native questions or text fallback/);
  }

  const readInbox = () => client.callTool({ name: 'codex_receive', arguments: { epoch, threadId, waitMs: 0 } });
  pendingRequests = [question];
  const single = (await readInbox()).structuredContent;
  assert.deepEqual(single.pendingRequests, [question]);
  assert.deepEqual(single.cards, [cards[0]]);
  pendingRequests = [{ ...question, responding: true }];
  const inFlight = (await readInbox()).structuredContent;
  assert.equal(inFlight.pendingRequests[0].responding, true);
  assert.deepEqual(inFlight.cards, single.cards, 'the routing hint leaves actionability to the native request status');
});

test('actual Ajv compiles generated-style schemas and checks native request and response', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-ajv-')); t.after(() => rm(root, { recursive: true, force: true })); await mkdir(join(root, 'v2'));
  const put = (name, data) => writeFile(join(root, name), JSON.stringify(data));
  const p = { type: 'object', additionalProperties: false, required: ['threadId'], properties: { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } } };
  const variant = (method, params) => ({ type: 'object', properties: { method: { enum: [method] }, params } });
  const reviewerParams = enumValues => ({ type: 'object', properties: {
    approvalsReviewer: { anyOf: [{ enum: enumValues }, { type: 'null' }] }
  } });
  await put('ClientRequest.json', { definitions: { Read: p, Reviewer: { enum: ['user', 'auto_review'] } }, oneOf: [
    variant('thread/read', { $ref: '#/definitions/Read' }),
    variant('thread/start', { type: 'object', properties: { approvalsReviewer: { $ref: '#/definitions/Reviewer' } } }),
    variant('turn/start', reviewerParams(['user', 'guardian_subagent']))
  ] });
  const userInput = 'item/tool/requestUserInput';
  await put('ServerRequest.json', { oneOf: [variant(userInput, { type: 'object' })] });
  await put('ServerNotification.json', { oneOf: [] });
  await put('v2/ThreadReadResponse.json', { type: 'object', required: ['thread'], properties: { thread: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } });
  await put('v2/ThreadStartResponse.json', { type: 'object' });
  await put('v2/TurnStartResponse.json', { type: 'object' });
  const schema = await loadProtocol(root);
  assert.equal(schema.supportsOpenaiFormElicitation, false);
  assert.equal(schema.supportsUserInput, false);
  assert.equal(schema.knowsRequest(userInput), true);
  assert.equal(schema.request(userInput, {}), false);
  assert.equal(schema.params('thread/read', { threadId: 'x', includeTurns: false }), true);
  assert.equal(schema.params('thread/read', { threadId: 1 }), false);
  assert.equal(schema.params('thread/read', { threadId: 'x', injected: true }), false);
  assert.equal(schema.result('thread/read', { thread: { id: 'x' } }), true);
  assert.equal(schema.result('thread/read', { thread: { id: 1 } }), false);
  assert.equal(schema.supportsApprovalsReviewer('thread/start', 'auto_review'), true);
  assert.equal(schema.supportsApprovalsReviewer('turn/start', 'auto_review'), false);
  assert.equal(schema.supportsApprovalsReviewer('thread/read', 'auto_review'), false);
});

for (const kind of ['plan', 'reportedSteps', 'clear']) test('progress UI fences earlier steps after expiry: ' + kind, async t => {
  const field = kind === 'clear' ? 'plan' : kind;
  const steps = (name, stepSequence) => ({ stepSequence, [field]: name ? [{ step: name, status: 'inProgress' }] : [] });
  const latest = kind === 'clear' ? '' : 'B';
  const host = await openProgress(t, undefined, progressResult(steps(latest, 98)));
  const n = id => host.nodes.get(id);
  const refresh = async (data, expire = false) => {
    const done = host.click('refresh');
    let request = host.sent.at(-1).message;
    if (expire) {
      host.receive({ id: request.id, result: { isError: true, ...progressText({ state: 'error',
        error: { code: 'scopeRejected', message: 'Progress continuation expired' } }) } });
      await uiTick();
      request = host.sent.at(-1).message;
      assert.equal(request.params.arguments.continuation, undefined);
      assert.equal(n('planCount').hidden, true);
      if (latest) assert.match(n('planLabel').textContent, /步骤待核实/);
    }
    host.receive({ id: request.id, result: progressResult(data) });
    await done;
  };
  await refresh({ notices: ['eventMore'] }, true);
  await refresh({ ...steps('A', 49), notices: ['eventMore'] });
  assert.deepEqual(Array.from(n('plan').children, row => row.children[1].textContent), latest ? ['B'] : []);
  assert.equal(n('planCount').hidden, true);
  assert.equal(n('stageSection').hidden || !['A', 'B'].includes(n('stage').textContent), true);
  if (latest) assert.match(n('planLabel').textContent, /步骤待核实/);
  await refresh(steps(latest, 98));
  assert.equal(n('planCount').hidden, !latest);
  await refresh(steps('C', 99));
  assert.equal(n('plan').children[0].children[1].textContent, 'C');
  assert.equal(n('planCount').hidden, false);
});

test('progress UI drops fallback history on a truncated native plan', async t => {
  const host = await openProgress(t, undefined, progressResult({ stepSequence: 1,
    reportedSteps: [{ step: 'Report', status: 'inProgress' }] }));
  const done = host.click('refresh');
  host.receive({ id: host.sent.at(-1).message.id, result: progressResult({ stepSequence: 2,
    planTruncated: true, planStale: true }) });
  await done;
  assert.equal(host.nodes.get('planSection').hidden, true);
  assert.equal(host.nodes.get('planCount').hidden, true);
  assert.equal(host.nodes.get('planStatus').textContent, '步骤待核实');
});

test('overall progress localizes explicit pending stage labels without changing other names or actions', async t => {
  const task = { projectId: 'demo', taskKey: 'layout', bindingRevision: 7 };
  const steps = ['(authorized-wait) Build', '(needs-approval) Ship', 'Review', '(custom) Run']
    .map((name, i) => ({ name, status: i === 2 ? 'blocked' : 'pending' }));
  const overall = { revision: 2, goal: 'Layout', status: 'blocked', needsReconciliation: false, steps, todo: [], groups: [] };
  const host = await openProgress(t, undefined, progressResult({ deviceId: 'a'.repeat(64), admissionGeneration: 'first',
    task, overall, plan: [{ step: steps[0].name, status: 'pending' }] }));
  const n = id => host.nodes.get(id);
  assert.equal(n('plan').children[0].children[2].textContent, '待开始');
  await host.click('overallTask');
  const badges = () => Array.from(n('overallSteps').children, row => row.children[2].textContent);
  assert.deepEqual(badges(), ['已授权待前置', '待用户授权', '阻塞', '待开始']);
  assert.equal(n('overallSteps').children[3].children[1].textContent, '(custom) Run');
  assert.equal(n('overallCount').textContent, '已完成 0 / 4');
  host.selectLanguage('en');
  assert.deepEqual(badges(), ['Authorized, awaiting prerequisites', 'Awaiting user authorization', 'Blocked', 'Pending']);
  assert.equal(host.sent.length, 3);
});

test('overall progress keeps reported stages separate from native waiting, actions and acceptance', async t => {
  const task = { projectId: 'demo', taskKey: 'layout', bindingRevision: 7 };
  const overall = { revision: 2, goal: '检查布局', status: 'blocked', waitingFor: '复核', needsReconciliation: true,
    steps: [{ name: '读取', status: 'done' }, { name: '检查'.repeat(90), status: 'active' },
      { name: 'Review', status: 'active' }, { name: '核对', status: 'blocked' }, { name: '验证', status: 'pending' }],
    todo: ['核对结果'], groups: [1, 2].map(session => ({ session, role: 'reviewer', scope: 'Layout', kinds: ['received', 'accepted'] })) };
  const data = { deviceId: 'a'.repeat(64), admissionGeneration: 'first', task, overall, plan: progressIntentPlan,
    waiting: 'approval', components: ['status', 'waiting', 'plan'] };
  const host = await openProgress(t, undefined, progressResult(data), chatCapabilities);
  const n = id => host.nodes.get(id);
  assert.equal(n('overall').hidden, true);
  assert.equal(n('views').hidden, false);
  assert.equal(n('plan').children.length, 3);
  await host.click('overallTask');
  assert.equal(host.sent.length, 3);
  assert.equal(n('components').hidden, true);
  assert.equal(n('waitHint').hidden, false);
  assert.equal(n('handlePending').hidden, false);
  assert.equal(n('overallTask').getAttribute('aria-pressed'), 'true');
  assert.match(n('overallGoal').textContent, /宿主上报.*检查布局/);
  assert.match(n('overallNote').textContent, /^卡片操作仅针对本轮。$/);
  assert.match(n('overallState').textContent, /阻塞.*复核.*待对账/);
  assert.equal(n('overallCount').textContent, '已完成 1 / 5');
  assert.equal(n('overallSteps').children[1].children[1].textContent.length, 180);
  assert.equal(n('overallSteps').children[1].children[2].textContent, '当前项');
  assert.deepEqual(n('overallSegments').children.map(s => s.getAttribute('data-step')),
    ['completed', 'inProgress', 'inProgress', 'blocked', 'pending']);
  assert.match(n('overallGroups').textContent, /会话 1.*复审.*验收声明.*会话 2/);
  assert.match(n('overallTodo').textContent, /核对结果/);
  host.selectLanguage('en');
  assert.match(n('overallGoal').textContent, /Host report/);
  await host.click('currentTask');
  assert.equal(n('components').hidden, false);
  assert.equal(n('plan').children.length, 3);
  await host.click('overallTask');
  const send = host.click('handlePending');
  const message = latestRequest(host);
  assertChatMessage(message, 'Please check what needs my attention.', { version: 1, action: 'handlePending',
    scope: { ...progressScope, expectedDeviceId: data.deviceId, expectedAdmissionGeneration: 'first' }, task });
  host.receive({ id: message.id, result: {} });
  await send;
  const done = host.click('refresh');
  host.receive({ id: host.sent.at(-1).message.id, result: progressResult({ deviceId: data.deviceId,
    admissionGeneration: data.admissionGeneration, task, status: 'completed', pendingApprovals: 0,
    plan: [], overall: { ...overall, revision: 3, status: 'waiting' } }) });
  await done;
  assert.equal(n('overall').hidden, false);
  assert.match(n('overallState').textContent, /Waiting/);
  assert.equal(n('status').textContent, 'Turn ended');
  assert.equal(n('nextStep').hidden, true);
  assert.equal(n('interrupt').hidden, true);
});

test('overall progress freezes the task through signed and expired reads and clears stale projections', async t => {
  const task = { projectId: 'demo', taskKey: 'one', bindingRevision: 1 };
  const overall = { revision: 2, goal: 'First', status: 'pending', needsReconciliation: false,
    steps: [{ name: 'Check', status: 'active' }], groups: [], todo: [] };
  const data = { deviceId: 'a'.repeat(64), admissionGeneration: 'first', task, overall, reportedSteps: progressIntentPlan };
  const host = await openProgress(t, undefined, progressResult(data));
  const n = id => host.nodes.get(id);
  const latest = () => host.sent.at(-1).message;
  const refresh = async patch => {
    const done = host.click('refresh');
    assert.deepEqual({ ...latest().params.arguments.task }, task);
    host.receive({ id: latest().id, result: progressResult(JSON.parse(JSON.stringify({ ...data, ...patch }))) });
    await done;
  };
  await host.click('overallTask');
  host.advanceTime(60000);
  host.expireTimer(60000);
  const first = latest();
  assert.equal(first.params.arguments.continuation, fixtureContinuation);
  assert.deepEqual({ ...first.params.arguments.task }, task);
  host.receive({ id: first.id, result: { isError: true, ...progressText({ state: 'error',
    error: { code: 'scopeRejected', message: 'Progress continuation expired' } }) } });
  await uiTick();
  assert.equal(n('overallGoal').textContent, '');
  const retry = latest();
  assert.notEqual(retry.id, first.id);
  assert.equal(retry.params.arguments.continuation, undefined);
  assert.deepEqual({ ...retry.params.arguments.task }, task);
  host.receive({ id: retry.id, result: progressResult({ ...data, overall: { ...overall, revision: 3, goal: 'New' } }) });
  await uiTick();
  host.receive({ id: first.id, result: progressResult(data) });
  assert.match(n('overallGoal').textContent, /New/);
  assert.equal(n('overall').hidden, false);
  for (const patch of [{ overall }, { task: { ...task, taskKey: 'two' }, overall: { ...overall, revision: 4 } },
    { overall: { revision: 5 } }, { overall: { ...overall, revision: 4 } }, { overall: undefined }]) {
    await refresh(patch);
    assert.equal(n('status').textContent, '执行中');
    assert.equal(n('views').hidden, true);
    assert.equal(n('overallGoal').textContent, '');
    assert.equal(n('overallSteps').children.length, 0);
    assert.equal(n('components').hidden, false);
    assert.match(n('planLabel').textContent, /执行方上报/);
  }
  await refresh({ overall: { ...overall, revision: 6, steps: [] } });
  assert.equal(n('overall').hidden, false);
  assert.equal(n('overallCount').hidden, true);
  await refresh({ admissionGeneration: 'second' });
  assert.equal(n('overall').hidden, true);
  assert.equal(n('refresh').disabled, true);
  assert.ok(host.sent.filter(r => r.message.method === 'tools/call').every(r => r.message.params.name === 'codex_progress_read'));
  assert.equal(host.sent.filter(r => r.message.method === 'ui/message').length, 0);
});

test('overall progress fences a lost association across cursor-free reads but accepts a verified unchanged retry', async t => {
  for (const mode of ['expired', 'absent', 'dropped']) await t.test(mode, async t => {
    const task = { projectId: 'demo', taskKey: 'one', bindingRevision: 1 };
    const native = { deviceId: 'a'.repeat(64), admissionGeneration: 'first', plan: progressIntentPlan };
    const report = revision => ({ task, overall: { revision, goal: 'Layout ' + revision, status: 'pending',
      needsReconciliation: false, steps: [], groups: [], todo: [] } });
    const result = (fields, signed = true) => {
      const data = progressResult({ ...native, ...fields });
      if (!signed) {
        delete data.structuredContent.cursor;
        delete data.structuredContent.continuation;
      }
      return data;
    };
    const host = await openProgress(t, undefined, result(report(5), mode !== 'absent'), chatCapabilities);
    const n = id => host.nodes.get(id);
    await host.click('overallTask');
    const refresh = async (fields, expire = false, signed = true) => {
      const done = host.click('refresh');
      let request = host.sent.at(-1).message;
      if (expire) {
        assert.ok(request.params.arguments.continuation);
        host.receive({ id: request.id, result: { isError: true, ...progressText({ state: 'error',
          error: { code: 'scopeRejected', message: 'Progress continuation expired' } }) } });
        await uiTick();
        request = host.sent.at(-1).message;
      }
      assert.deepEqual({ ...request.params.arguments.task }, task);
      if (!fields.task || expire) assert.equal(request.params.arguments.continuation, undefined);
      host.receive({ id: request.id, result: result(fields, signed) });
      await done;
      assert.equal(n('status').textContent, '执行中');
      assert.equal(n('supplement').disabled, false);
    };
    await refresh(report(5), mode === 'expired', mode === 'expired');
    assert.match(n('overallGoal').textContent, /Layout 5/);
    // The missing association discloses no revision, even if the store advanced to 6.
    await refresh({}, mode === 'expired', mode !== 'absent');
    assert.equal(n('views').hidden, true);
    assert.equal(n('components').hidden, false);
    await refresh(report(5));
    assert.equal(n('overallGoal').textContent, '');
    await refresh(report(7));
    assert.match(n('overallGoal').textContent, /Layout 7/);
    await refresh(report(7));
    assert.match(n('overallGoal').textContent, /Layout 7/);
    assert.ok(host.sent.slice(2).every(r => r.message.params.name === 'codex_progress_read'));
  });
});
