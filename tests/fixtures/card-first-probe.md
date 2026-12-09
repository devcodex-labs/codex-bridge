# Card First R3-00 host checklist

For a later authorized host test, run `node tests/fixtures/card-first-probe.mjs --serve` from the checkout. The disposable Streamable HTTP endpoint is `http://127.0.0.1:18737/mcp`. Use a host that can reach that loopback endpoint via an isolated test connection. If the host cannot reach loopback, record the gate as blocked. Keep the production connector and configuration out of this test. Stop the fixture with Ctrl+C.

Call `r3_probe_open` from the host. Record the host, client version, observed handshake, and each result below. All values are synthetic. Use actual clicks in an otherwise empty test conversation.

| Action | Evidence to capture |
| --- | --- |
| Send test message | Whether consent appears, whether the fixed marker appears as a user message, and whether the host follows up. Acknowledge the marker only. |
| Echo here | `ECHO` appears in the current iframe after the read-only tool result. |
| Set test context | Check whether the host accepts the update without starting a turn. On a later manual message, ask the host which synthetic option it received. |
| Call second renderer | Record the `SECOND` tool reply and whether a separate iframe visibly shows **R3 second iframe**. Record these results separately. |
| Reject, double-click, timeout | Try denying host consent where offered and click **Reject test call** for a fixed tool rejection. Rapidly click **Wait for timeout** twice and observe one outgoing request, disabled buttons, and unknown after 25 seconds. Ignore the late reply and verify no automatic retry or alternate request. |
| Teardown | Close the card while waiting. Where the host exposes protocol traces, verify teardown acknowledgement, no late update and no retry. |

Mark missing evidence as unverified. Acknowledgement, tool reply, rendering and execution are separate observations. This probe has no Codex connection and cannot demonstrate task execution or acceptance. Keep R3-02 disabled until the relevant real-host paths pass.

Wire reference for the `2026-01-26` handshake and the UI requests is the [MCP Apps specification](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx). The [upstream wire types](https://github.com/modelcontextprotocol/ext-apps/blob/main/src/spec.types.ts) define the `ui/message` content array and optional `isError` result.
