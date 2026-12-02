# Changelog

## Unreleased

- Prepare the `1.0.0` candidate metadata and document installation from a verified Git checkout.

- Add an optional read-only Chat progress card for a verified Codex Turn, with manual refresh, scoped native events and plans, and terminal state.
- Give the progress and approval cards a shared bilingual design with light and dark themes, and show verified blocking questions separately from approvals.

- Present Bridge as the development collaboration link between ChatGPT Chat and local Codex. The first formal release target is `v1.0.0`.
- Discover native models and reasoning efforts, set them on `turn/start`, and use Plan or Default when the installed schema supports native collaboration presets.
- Forward scoped native Plan questions and validated user answers through the existing receive and respond tools, separately from approvals.
- Keep verified blocking questions open without the approval deadline, reserve queue slots for approvals, and report scoped reasons when questions cannot be forwarded.
- Declare the Codex Bridge source code under the MIT License.
- Add English and Simplified Chinese approval card labels, with in-place language switching that preserves native previews and form input.
- Run all maintained Node suites once through `npm test` in local development and CI. Keep the Windows launcher and native smoke as separate checks.

- Document the Bridge and native Codex responsibilities, installation and Windows operations, supported environments, recovery, and approval behavior in English and Simplified Chinese.
- Move the G01 marker-only procedure to maintainer documentation. Replace native correlation IDs and host paths in the current historical evidence with placeholders.
- Add contribution and private vulnerability reporting guidance and clarify the private development package description.
