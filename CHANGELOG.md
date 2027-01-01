# Changelog

## Unreleased

## 1.3.3

- Put local execution, progress tracking and recovery guidance beside the Turn input. For authorized automatic edits, diagnose the failure, make the smallest authorized repair and retest the failure and affected paths. Existing role limits and approval requirements still apply.
- Clarify when the host can continue unfinished work under the original authorization. It must have an execution opportunity and recheck the task and scope. Progress reads, result notices and reconciliation of unknown writes remain read-only.
- Preserve the read-only result hint when an eligible progress card opens on a completed Turn and the only gap is verified eviction of older events. Existing automatic send checks still apply.
- Preserve Chinese corner quotes (`「」`) in executor step names on live and historical progress cards.

## 1.3.2

- Include skill descriptions by default when Bridge starts a supported Codex App Server. This overrides the native omission setting for that process. Descriptions use model context, so Codex can shorten them to fit its budget. Set `includeSkillDescriptions` to `false` to inherit the native setting. Remove the field before rolling back to a Bridge build that predates it.
- Let the host report a verified result in the same reply when a short Turn finishes during a single automatic progress-card opening. The host uses the original scoped, bounded read-only checks, and the card keeps its manual result action.
- Advertise the exact Thread lifecycle parameters and give a clear rejection when a remote caller supplies `sandbox`. Keep read-only work instructions in the Turn and verify that the local sandbox satisfies any requirement for operating-system-enforced read-only access.

## 1.3.1

- Open overall task progress cards for native UUID v7 Thread IDs. The card shows execution steps for verified Turns separately from stage acceptance and keeps the last verified snapshot visible during a refresh.
- Show a separately labeled native activity observation when a Goal continues after its original verified Turn. Bridge keeps unverified successor steps and controls out of the task card. Native Goal completion leaves task acceptance independent.
- Add scoped pause and resume for a Goal witnessed on the original tracked Turn. Pausing prevents future Goal continuation. A separately verified and explicitly selected original Turn can be interrupted. Report an active or unverified Turn and unverified child activity separately.
- Let the task card request Goal control in the original conversation. Show automatic continuation, current Thread activity and observed direct Agent activity separately while retaining read-only refresh.
- Record bounded shutdown diagnostics for child exits, process identity and port release. Allow a short settling interval while preserving abnormal exit and unconfirmed shutdown results.
- Run Apple Silicon regression through a separate manual workflow. Main-push release evidence still covers Ubuntu, Windows, and macOS Intel.
- Ubuntu-Test's fixed browser takeover entry received a separate gateway update with a manual fallback when automatic entry is unavailable. The gateway is deployed independently of the npm package.

## 1.3.0

- Add an opt-in, read-only Linux browser takeover status tool. It returns the fixed HTTPS entry and session status for a verified device and Bridge instance that have a matching local gateway. The owner opens the link and authenticates if prompted. Bridge does not start or control the browser.
- Keep local Test browser prototypes and gateway deployment files outside the npm package. An ordinary source checkout starts without those files. General remote control and automated sign-in handoff remain outside this release.

## 1.2.14

- Give npm version metadata and the tarball a shared, bounded visibility window after a confirmed npm write. GitHub publication still requires the exact frozen bytes.
- Include the collaboration improvements from npm 1.2.13 for preserving native final answers, tracing acceptance evidence, and reopening disproved requirements.

## 1.2.13

### Collaboration guidance

- Clarify how hosts verify the original native final answer, preserve technical conditions and two-way acceptance links, and resume pending file delivery on an authorized request.
- Reopen a requirement when evidence disproves it, and explain the concrete user impact before presenting choices.

### Release verification

- Resolve one stable Codex CLI version per regression matrix. Stable publication checks the candidate's CI evidence and verifies one frozen package for npm and GitHub.

## 1.2.12

### Collaboration guidance

- Clarify how the host collects and binds submitted choices, delivers scoped progress updates, and verifies the scope and result of an authorized action.
- Validate the Revision 62 source candidate in desktop ChatGPT Web on Ubuntu-Test. The checks observed two completed native Turns, an asynchronous progress card and automatic reporting, and single-action, single-choice, and multiple-selection controls. One earlier single-choice host anomaly remains recorded. Mobile Web and Android were outside this check.

### Progress cards

- Refresh the original task when returning to a current progress card after a long absence. Unread pages can continue from the refreshed position. An expired reporting offer still allows a check of the original task.

### Release verification

- Reuse verified platform results across attempts of the same candidate run. A release-specific Apple Silicon exception requires two GitHub-confirmed runner allocation failures and passing results on the other three platforms.
- Resume interrupted publication from the applicable job using the original tag, frozen artifact and write receipts. Preserve release conflicts found during an incomplete scan, and require reconciliation when earlier write or retry scope is uncertain.

## 1.2.11

### Turn input

- Send larger text inputs intact when starting or steering a Turn. Bridge validates the input structure and bounds HTTP, RPC and native transport resources. The installed Codex App Server enforces its own character limit and reports when the input exceeds it.

## 1.2.10

### Windows launcher

- Verify the Windows login task principal and trigger against the current user's SID. The launcher can recognize a verified local account when Task Scheduler returns its short name. A conflicting or unresolved identity still blocks login-task changes and the upgrade preflight.

## 1.2.9

### Collaboration and execution

- Develop an executable plan jointly in ChatGPT and Codex, then review the exact plan before dispatch. Keep plan review, permission to implement, execution evidence, and final acceptance separate.
- For automatic execution within a clear approved scope, keep implementation, tests, fixes, and retests in one native Turn. An optional progress card can display this execution without driving the Turn. Native approvals and blockers keep their existing controls.

### Verification

- On desktop ChatGPT Web, Ubuntu-Test completed a three-step diagnostic in one native Turn without a progress card. A user request in the same conversation retrieved the result. Separate checks observed default card opening and manual refresh. Android and mobile Web were outside this verification.

### Release verification

- Reuse successful hosted regression evidence for the exact release commit and run supplemental checks for platforms without a valid pass. All four platform gates continue to apply.

## 1.2.8

### Task progress and handoffs

- Add a read-only task progress card for an approved tracked plan. The same card follows the plan across Turns within its verified task binding. Stage evidence and outstanding work determine the reported status.
- Scope final-report reservations and delivery records to the approved plan and candidate. Preserve the original reservation for read-only reconciliation when delivery is uncertain.
- Add an optional `/mcp/plan` connection for compatible clients that can present server-initiated confirmation and retain an MCP session. A confirmed plan binds implementation, independent review, and verification to the approved inputs and candidate. Each stage checks its native result and command receipt before advancing. Final acceptance stays with the user.

### Progress cards and verification

- Open new progress cards with v19. On hosts with per-card widget state, the card restores its selected language and closed panels for scoped manual reads. Earlier card resources remain available.
- The Ubuntu Test source candidate passed 34 targeted engineering checks. After the Test restart and ChatGPT tool refresh, the connector reported Ready and the expected revision 60 rules digest. This check covered connector tool refresh and status. The optional plan flow still requires separate host verification.

## 1.2.7

### Connector tools and migration

- Replace the retired `codex_query`, `codex_call` and `codex_receive` tools with dedicated tools for runtime and Thread queries, Turn actions, Thread events and RPC receipts. Rediscover tools on the updated Connector. Clients with hard-coded legacy names must select the new tool for each operation and use its declared input schema.
- Verify upgrade and first connection through the original launcher before replacing the package, then through the newly discovered status tool after starting the updated instance.

### Progress cards and collaboration

- Check eligible visible cards every 30 seconds. Keep scoped manual history available when the live card has an expired epoch, and preserve the existing terminal report, recovery and retry controls.
- Combine eligible same-batch reports for up to four v18 panels into one conversation request. Verify each original panel and its claim separately. A host acknowledgement confirms receipt of the request. Check the original conversation for the answer.
- Accept natural multilingual checklist labels such as “Inspect disk I/O”. For a completed Turn with no observed checklist, distinguish verified loss of its own early progress records from an uncertain checklist or the loss of an earlier Turn's events.
- Clarify direct local execution for each assigned Codex executor, verbatim handoff of approved source text, and the evidence needed for independent review and acceptance.

### Host verification and limits

- For v1.2.7 only, the maintainer approved a macOS Apple Silicon CI exception. GitHub did not allocate a hosted runner, so Apple Silicon tests did not run and the platform remains unverified for this release.
- Desktop Web checks observed a combined four-task report. Across two desktop Web checks of old cards after an epoch change, one attempt failed for an undetermined reason. The successful result became visible after a page refresh. Host delivery, association and page updates can still need separate verification.
- A card interruption can still require a second confirmation. A native recoverable process may continue after the Turn is interrupted. Check the original process before retrying work.
- Mobile Web and native Android were outside the independent acceptance for this release. Actual host token usage was unmeasured.

## 1.2.6

### Progress cards

- Recover scoped progress after transient read failures or stale offline hints. Keep grouped panels independent and preserve a read-only conversation check when the original scope can be verified.
- Recover an eligible automatic report after a transient foreground timeout. A verified terminal remount can recheck when the previous hold expires, within the original offer deadline and existing single-send rules.
- Show explicit executor-reported blockers and distinguish unverified checklist completion from recorded unfinished steps. When the event window rolls over, show the last verified executor report as history when the original Turn and native evidence still support it.

### Collaboration guidance

- Recover a numbered automatic report when the trusted opening receipt is unavailable or incomplete. Require verified message provenance, matching scoped evidence and a matching claim on the original Connector before reading results.
- Require complete stage updates and a truthful final checklist. Allow one explicit blocker in the commentary checklist when native plan updates are unavailable.

### Verification

- Isolated tests passed for numbered report recovery. Normal Web reload and automatic message delivery on Android were observed. Missing or partial opening receipts were not exercised on a live host, and the Android host identity was not independently verified.

## 1.2.5

### Progress cards

- Open new progress cards with the v16 resource. Keep earlier resource addresses available for existing cards.
- Show conversation reporting separately from execution steps. Distinguish a request and host acknowledgement from a result delivered in chat.
- Check for native completion up to three times at short intervals when an eligible visible card has recorded all steps complete. Keep the regular 60-second interval and the existing send permission.
- Show when a Turn ended with unfinished recorded steps. Distinguish interaction submissions in progress from requests that still need an answer.
- Preserve scoped read-only checks after refresh failures. Verify tracked task bindings and keep uncertain delivery and occupied result permissions protected.

### Collaboration guidance

- Treat every verified native Turn start as asynchronous. Give verified terminal results directly, prioritize blocking native requests, and end the initial reply after opening any eligible progress card.
- Give automatic reports a self-contained final answer with verified results, evidence and the actual stopping point. Collect result-dependent decisions on a later applicable user turn.

## 1.2.4

### Progress card reporting

- Recover the original reporting scope from a public `CB-` number when the opening receipt and private message block are unavailable. The host must verify the widget origin in the same conversation and on the original Connector, and Bridge must verify the original claim.
- Follow signed event pages when checking a numbered report, so a claim beyond the first page can be verified within the retained event window.

### Collaboration guidance

- Check every reply, including follow-ups and result reports, for decisions and blockers that need user input. Offer working controls when available and equivalent short text choices when needed.

## 1.2.3

Released on 2026-12-18.

### Progress card reporting

- Include a short reference in the visible automatic result request. When the host omits the separate card context, it can still correlate the request with the original card and turn in the same conversation if it can verify where the message came from. An Android host check confirmed automatic report delivery.
- Preserve reporting eligibility when complete command output or input is clipped for display. Let a verified card wait for pending native history checks before requesting its one automatic report.
- Improve the manual result check when the host reports that messaging is unavailable. Keep the original turn available for a read-only check.

### Collaboration guidance and documentation

- Clarify when to read the full collaboration rules, check native Plan or model settings, look up tracked tasks, and offer controls for decisions and approvals.
- Add a comparison with Codex Cloud to the English and Chinese guides.

### Release verification

- Recheck the newly created GitHub release draft against the verified tag and frozen assets before publishing it.

## 1.2.2

### Progress card reporting

- Keep the original signed automatic reporting offer when a verified running turn first opens with unread events. The v14 progress card reads up to eight distinct unread positions and requires a fresh signed position at the end of the events before registering. If a gap was observed, Bridge must verify the event prefix.
- Let the original card offer a manual retry after an explicit host refusal tied to its send attempt. Before obtaining a new send permission, the card rechecks the same terminal turn and original permission, including when Bridge can verify display clipping or event-window eviction.
- Distinguish host refusal, unavailable messaging, rejected message parameters, acknowledgement, and unknown delivery. Direct users to the original conversation to check for a reply.
- In the Ubuntu web host check, a card that opened with unread events requested a final report. The report appeared in the original conversation without a manual refresh or reopening the card.

## 1.2.1

### Progress card recovery

- Recover an eligible automatic report after the original card remounts. A new mount can take over after the prior hold expires, within the original signed deadline.
- Use the Bridge's remaining hold and offer durations to schedule renewal on the card's monotonic clock. A different browser clock no longer prevents a valid registration.
- Continue through signed event pages after an expired continuation. Require independent proof of event eviction before registering or claiming.
- Recheck the same unused send permission after an interruption when complete command output was clipped for display. Keep a single send attempt and use read-only reconciliation for unknown outcomes.
- In Ubuntu host checks, the foreground and two-page scenarios passed. The first remount check failed. Remount and two-page checks passed after refreshing the host's MCP tools. Forced disconnection was outside those checks. Delivery depends on the host.

## 1.2.0

### Session handoff and progress

- Resume work on the original device and thread with a handoff summary, a checklist and optional progress updates from the host. Revision checks protect newer handoffs from stale writes.
- Show verified command activity and exit codes on progress cards when a task has no plan.
- Let eligible progress cards request one read-only report when a scheduled check confirms that a turn completed, failed or was interrupted. Delivery depends on the host.

### Questions and replies

- Keep asynchronous questions separate from final results. Hosts can return multiple answers from one submission to the original turn in a single request.
- Recheck native question cards when they reopen or regain visibility. Disable submission for requests that have expired or already received a reply.

### Installation and maintenance

- Keep read-only defaults when creating a configuration file. Check instance ownership before restarting.
- Check for updates with `codex-bridge update --check` and update eligible global npm installations with `codex-bridge update`. See the [upgrade and recovery guide](https://github.com/devcodex-labs/codex-bridge/blob/v1.2.0/docs/support-matrix.md#maintenance) for prerequisites and rollback instructions.
- Preview the macOS launcher on Apple silicon and Intel. End-to-end verification with a live ChatGPT host is still pending on macOS.
- Browser takeover, sign-in handoff and mobile takeover remain disabled in this release.

## 1.1.2

- Scope MCP App progress to the original Connector, admission and Turn. Distinguish current native activity, prior evidence and unknown states. Show only verified native plans and clear prior steps when the native plan is explicitly empty.
- Use text for verified terminal results and support read-only follow-up without dispatching work. The progress card distinguishes its last verified read from the next scheduled check. Its conversation refresh asks for a concise, evidence-based report in the user's language. Document how hosts, Codex and Bridge share responsibility for review and acceptance.
- Align the bilingual progress, approval and resource cards with the shared design. Honor supported host theme and typography settings, with local font fallbacks and consistent control spacing and focus.
- Show short native question choices directly and longer lists in a compact selector. Let users explicitly include optional form fields. Distinguish unsent answers, unknown submission outcomes and retained receipts. A verified forwarded reply can request one scoped read-only status update when the host supports it. Allow decisions still require independent local confirmation.
- Improve Thread resource browsing and filtering. Require all pages of the exact fixed selection to be read before enabling release confirmation. Show the effect on other chats and distinguish each release outcome, including unknown and unsent operations.
- Clarify the allowed fields for each Task Registry action, including the optional device check. Invalid action parameters return fixed guidance without echoing input values.
- Improve recovery for opt-in managed Dedicated Chrome after cancellation, browser close and MCP reconnection. Add opt-in test diagnostics for the Windows loopback listener probe and retain its existing 15-second timeout.
- Windows and Ubuntu regression and isolated native App Server smoke passed on the pre-release source baseline. The historical listener failure did not recur in that run and its cause remains unverified. Real-host message delivery, Android refresh, real approval and form flows, and Ubuntu end-to-end acceptance remain pending.

## 1.1.1

- Allow an explicitly new task to use its selected, verified device when another connector is offline or its task ownership is unknown. Existing bindings and unresolved native writes keep their original device and Thread.
- Add opt-in managed Dedicated Chrome for Windows. A demand-start Windows task keeps a dedicated profile available across MCP sessions. The feature is off until configured. Independent review and live acceptance are pending.
- Retry transient npm registry reads in the release workflow after publishing. Keep the frozen tarball size and digest checks.

## 1.1.0

- Show actionable Codex errors in progress, events and history, including how to sign in again when authentication fails.
- Preserve the original device and Thread when resuming work. Block new-task routing when an anonymous connector might own the task and retain known ownership when its directory is unavailable.
- Report Codex CLI authentication status in Doctor without exposing CLI output. On Windows, Doctor can make one bounded read from a configured Chrome IPv4 loopback CDP endpoint. A response does not establish profile identity or native MCP operation.
- Keep progress errors through pagination, event loss and Thread isolation. Preserve the event order and Turn scope during recovery. Progress continuations renew for 30 minutes on refresh. When current status becomes unknown, show prior verified terminal evidence as history.
- Prefer host choices and existing native request cards, with text fallback. The bilingual progress card sends scoped action intents when the host advertises message support. Acknowledgement does not establish native execution or approval.
- The progress card's bottom refresh button can request a new read-only report in the conversation when the host supports text messages. The top button and the 60-second timer still refresh the card in place.
- Replace the admitted-Thread cap with a configurable release suggestion at 32 by default. Keep a separate 32-slot budget for pending or unconfirmed admissions and a 32 MiB event-content budget.
- Fix Bridge startup so it uses the configured Thread release threshold. The Ubuntu CI job now also exercises isolated native App Server startup, alongside the existing Windows smoke check.
- Inspect paged Thread resources and confirm fixed release previews for up to 1000 targets. Release uses independent bounded receipts, checks admission generations, and lets users close terminal results. Scoped pending and terminal receipts retain their original generation.
- Real-host message delivery, cross-card rendering, native approval and Ubuntu end-to-end operation still need acceptance on this version. Earlier evidence applies to its recorded builds.

## 1.0.6

- Route work across devices with dedicated Tunnels. Select an eligible device automatically when the choice is clear, and preserve the original device and Thread when resuming a task.
- Allow Thread working directories beneath configured roots after resolving their real paths.
- Use the installed Codex Bridge CLI in the English and Chinese READMEs and platform guides.

## 1.0.5

- Forward credential-free proxies to Codex task shells by default when the sandbox allows networking. Preserve `NODE_EXTRA_CA_CERTS` for Node.js HTTPS clients and keep authenticated proxies scoped to the opted-in App Server.
- Document Chrome DevTools MCP setup and the verified headless browser task in the README.

## 1.0.4

- Add an opt-in proxy for the native Codex App Server and exclude forwarded proxy variables from newly started and resumed Thread shells.

## 1.0.3

- Use the same npm launcher on Windows and Ubuntu. First-time startup and explicit configure verify and save Tunnel credentials, with a masked Runtime Key prompt, then continue into startup. Windows keeps current-user background mode; Ubuntu uses systemd user services or an explicit foreground choice.
- Diagnose invalid workspace paths and native Codex separately. On Linux, skip Windows shims and broken PATH candidates, verify the actual Volta target, and offer a verified Linux Codex download from an interactive terminal.
- Keep task-to-Thread bindings across Bridge restarts with create-only binding, revision-checked updates and archive. Hosts look up the task before dispatch and preserve its existing Thread.
- Require the standard progress card for long asynchronous tasks. Refresh Progress reads the original Turn, including available plan, timing and verified execution evidence.
- Document npm commands for source checkouts and the ChatGPT Plugins flow for Secure MCP Tunnel.

## 1.0.2

- Clarify installation, first-time setup and troubleshooting in the English and Chinese user guides.

## 1.0.1

- Prepare public npm distribution as `@devcodex/codex-bridge`, with the `codex-bridge` Windows CLI. Document manual source startup for the cross-platform Node.js core.
- Verify one immutable tarball before tag-driven npm and GitHub publishing. npm uses Trusted Publishing, with no long-lived token.

## 1.0.0

- Document the approved fixed-source and offline Windows installation paths. That release was distributed on GitHub.
- Add the Windows launcher and installed CLI configuration workflow, including the advanced-template editor, bundled lock and package identity checks.
- Check the pinned Tunnel Runtime identity and local health before reusing its readiness or saving credentials.
- Keep native terminal durations stable, retain verified plan steps, and refresh scoped progress without resubmitting work. Document the measured H03 and H04 host results separately from deferred acceptance.
- Show bounded approval previews and require independent local confirmation before forwarding supported accept decisions.

- Ship the `1.0.0` package metadata and document installation from a verified Git checkout.

- Add an optional read-only Chat progress card for a verified Codex Turn, with manual refresh, scoped native events and plans, and terminal state.
- Give the progress and approval cards a shared bilingual design with light and dark themes, and show verified blocking questions separately from approvals.

- Present Bridge as the development collaboration link between ChatGPT Chat and local Codex. The first release was `v1.0.0`.
- Discover native models and reasoning efforts, set them on `turn/start`, and use Plan or Default when the installed schema supports native collaboration presets.
- Forward scoped native Plan questions and validated user answers through the existing receive and respond tools, separately from approvals.
- Keep verified blocking questions open without the approval deadline, reserve queue slots for approvals, and report scoped reasons when questions cannot be forwarded.
- Declare the Codex Bridge source code under the MIT License.
- Add English and Simplified Chinese approval card labels, with in-place language switching that preserves native previews and form input.
- Run all maintained Node suites once through `npm test` in local development and CI. Keep the Windows launcher and native smoke as separate checks.

- Document the Bridge and native Codex responsibilities, installation and Windows operations, supported environments, recovery, and approval behavior in English and Simplified Chinese.
- Move the G01 marker-only procedure to maintainer documentation. Replace native correlation IDs and host paths in the current historical evidence with placeholders.
- Add contribution and private vulnerability reporting guidance and clarify the private development package description.
