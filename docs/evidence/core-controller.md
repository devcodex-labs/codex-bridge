# Core increment — native schema, approval correlation and four MCP tools

Parent: `f303efa21be7e890c5e936776810b810cc7d67e6`. R2 design and G01 evidence unchanged.

## Implemented source

- `protocol.mjs`: allowlisted generated native schema selection, Ajv-backed validation for parameters/results/notifications/server requests/replies. No generated schema or installed Codex binary is bundled. Schema fixture selection tested with an injected compiler; actual Ajv compilation is NOT VERIFIED.
- `approvals.mjs`: bounded per-epoch native request association; 16 active requests, 120-second expiry, 128 short-lived response records; original native ID preserved. Reply requires correct Thread and active Turn, no persistent approval, no permission elevation; positive command/file/elicitation decisions require an independent local confirmation callback. Missing turnId can bind only to an observed owned active Turn. Unknown requests and over-capacity requests receive native errors. No automatic acceptance.
- `bridge.mjs`: four-tool controller; scoped metadata preflight, account-scoped discovery for unknown saved Threads, native policy checks, active Turn tracking, duplicate reservation, early/late response routing and uncertain-state rejection. Sanitization filters known secrets and credential-like fields, not a guarantee that arbitrary agent-produced text contains no secrets. Actual native multi-project concurrency not tested.
- `mcp.mjs`: official SDK stateless Streamable HTTP registration of exactly four tools, correct read/write annotations, loopback token check, bounded input and concurrent exchanges. Individual HTTP exchanges do not own the native connection. Source syntax only; actual SDK integration NOT VERIFIED.

## Executed evidence

Node v22.16.0, Linux Chat environment:
- `node --test tests/bridge.test.mjs tests/boundary-messages.test.mjs`: 27 pass / 0 fail (14 new, 13 rerun). Controller tests use in-process native fixture; approval ID exact serialization, wrong scope, local-confirm callback, resolved/complete/expiry race, failed send, active Turn guards, duplicate call, saved history scope and secret filtering are covered. Prior app-server process tests and G01 marker tests were not rerun in this increment.
- `node --check` all four new sources, existing local boundary/messages sources and test files: passed.
- `npm view @modelcontextprotocol/sdk@1.32.2 version --fetch-retries=0 --fetch-timeout=3000`: EAI_AGAIN for registry.npmjs.org. `node --test tests/mcp-core.test.mjs` failed at module import with ERR_MODULE_NOT_FOUND; neither the real SDK nor actual Ajv tests executed. Do not treat this as successful integration. Added direct pinned Ajv 8.17.1; lockfile still missing.
- Tested source and test blobs: protocol 9ac786131e3b4a8ca77002ae8c55c7c4296f21c1; approvals 840ca1290427280766277cfa6c55a29e03212cca; bridge c183db61faa2098f6664581cd3e02ada7c12e201; mcp e71aa00912d682f64995d52e02660d1d31258d65 (syntax only); bridge tests ee205136f97ac36dd3d53e7e7b32a25c3ef4f8cc; MCP/Ajv tests ef2e22fdc47410e65a73d45dd28829a8b6fccf0f (syntax only, import blocked).

## Remaining before handoff

Production startup using the exact locally configured native executable and generated schema; local operator confirmation with bounded waiting and fail-closed behavior; review capability reporting against actually enabled fields; output byte budget including pending requests; dependency install/lockfile and real SDK/Ajv fixture tests; Windows launch, actual native RPC, real G03–G09 acceptance, restart and tunnel rebind; final independent source review. Neither actual native Codex execution nor a complete deployable Bridge is claimed. No automatic retry or merge. Codex remains final independent verifier only.
