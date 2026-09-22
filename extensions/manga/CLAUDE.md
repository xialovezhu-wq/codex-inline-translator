# Local project guidance

This is the personal macOS Codex inline-translation fork. Reply and write plans in Chinese. Preserve the project's subscription-only connection, original-position translation, shared automatic switch, T9 final-image storage, cancellation isolation, retry tombstones, strict region IDs, and image-memory admission. Source code and the user's current task define the product contract.

## Work within the task

Use relevant source, tests, and existing decisions. State assumptions when they matter; ask only when missing information would materially change the result. Continue already approved implementation and verification without repeating settled confirmations. A read-only stage produces its requested proposal and stops.

Make the smallest useful change. Match local style, preserve other contributors' uncommitted work, and avoid unrelated cleanup or speculative abstractions. Remove code made obsolete by the approved change only after checking direct and dynamic consumers.

Define completion through the requested behavior and sufficient evidence. Use affected checks with isolated fixtures first; tests must not read production credentials, start translation work, or touch real T9 data. Expand testing only for a new failure or unresolved risk, and stop when the required checks pass. Do not create subjective scoring loops or routine post-mortems.

## Build and deployment

This Mac does not use the upstream Windows installation path. Verify the current installed location from the project's installation metadata when deployment is in scope. Source changes, a successful build, native-host installation, daemon restart, and Chrome reload are separate states. Prepare reviewable artifacts before a deployment decision; coordinate installation/restart so active translation and user tabs are preserved.

A Trellis task does not itself require a worktree. Use an isolated checkout only when needed by the task, and preserve its existing ownership.

## Project resources

- The current task's agreed plan is the default place for local implementation decisions.
- For explicitly authorized remote issue work, read `docs/agents/issue-tracker.md` and its configured labels. A clone's upstream remote is not permission to publish there.
- Read only domain glossary or ADR material relevant to the affected area, following `docs/agents/domain.md`.
- `.agents/skills` and the corresponding `.claude/skills` files are local maintenance copies. Keep paired bodies aligned; preserve symlinks and attribution. These instructions do not modify global or vendor-managed Skills.
