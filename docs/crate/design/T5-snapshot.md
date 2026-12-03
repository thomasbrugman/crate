# T5: environment snapshot (design)

Status: proposal for review. No code yet.

## What T5 adds
"Set up repo" builds a cached environment once per Snapshot key; every session starts from it.

1. Host creates a setup Box through `CrateSandboxProvider`.
2. In the Box: clone the repo (per-repo GitHub token for private repos, passed as an SDK secret, never written to a file), install the crate server build and dependencies, run the project's existing setup script from `t3.json` (the same script T3 Code runs for new worktrees, selected with `runOnWorktreeCreate`, see docs/user/t3-json.md). `runOnSettle` scripts do not run: they belong to sessions, not setup.
3. Stop every process in the Box, then snapshot it.
4. A session starts a new Box from the snapshot, runs `git fetch` and checks out the session's branch, then starts the crate server with `sessionSecrets` (T4). No clone, no install, no setup script per session.

Done when: the second session on the same repo starts without clone or install, and the timing is shown next to the usual cold start.

## Snapshot key
`repo + branch + lockfile hash` (TICKETS T6). T5 records the key in the snapshot name so T6 can match and refresh. Refresh, expiry and deletion of stale snapshots are T6, not T5.

## Seam changes (SandboxProvider.ts)
- `CrateBox.snapshot(name)` -> snapshot id.
- `CrateSandboxProvider.fromSnapshot(id)` -> a new `CrateBox`.
- The memory provider keeps snapshots in memory so every service test stays in-process.
- The Upstash provider maps these to `box.snapshot({ name })` and `Box.fromSnapshot(id)` (SDK 0.7.9 has both; `snapshot()` polls until the snapshot is ready).

## Safety rules
- A snapshot is taken only after every process in the Box has stopped. A running secret process leaves the key in `/tmp/.sandbox-sdk/procs/<name>/redact.sed` (see T3-secrets-in-box.md); stopping removes it.
- The setup Box gets the GitHub token only as an SDK secret. Setup never writes it to a file, a git config or the remote URL on disk (clone over `https://x-access-token:$GITHUB_TOKEN@...` passes it in the process environment; the on-disk remote is rewritten to the plain URL right after clone, before the snapshot).
- Snapshot-scan test: build a snapshot with a dummy secret in play, restore a Box from it, grep the filesystem for the value. The test fails if the value appears anywhere.

## PRs
1. Seam + memory provider: `snapshot` and `fromSnapshot`, unit tests.
2. `EnvironmentSetup` service (host): clone, install, setup script, stop all, snapshot. Tested against the memory provider with a fake repo.
3. Session start from a snapshot: fetch + checkout + `startBoxEnvironment`, with timing returned so the UI can show it. Measured once against a real Upstash Box.
4. Snapshot-scan test (real Upstash Box, manual run, small Box).

## Open questions (real Upstash key needed, PR 3/4)
- Cold start time of a Box from snapshot versus from scratch.
- Snapshot size of a typical repo install and what it costs (SPEC open question).
- Whether Upstash persists SDK secrets into a snapshot on its side; the scan test covers what we can see from inside the Box.
- How the crate server build gets into the setup Box before a release exists: clone this repo and build there, or upload a tarball. Same unknown as T3 step 1.

## Decisions
None needed from the owner now.
