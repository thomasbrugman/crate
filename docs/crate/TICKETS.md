# Tickets (tracer bullets, in order)

Each ticket ends with something runnable. "Blocked by" lists prerequisites.

## T1. Rename and run
Rename CLI and package to crate, keep behaviour. `crate` starts the web UI locally. No branding yet.
Blocked by: none. Done when: `crate` boots and a local session still works.

## T2. Provider seam
Add a `SandboxProvider` module backed by @opencoredev/sandbox-sdk, with an in-memory provider for tests.
Blocked by: T1. Done when: tests create a sandbox, run a command, read a file through the seam.

## T3. Session in a Box
Run one agent session (Claude Code, API key) inside an Upstash Box instead of on the Host. The Box runs its own crate server; the UI connects to it as a remote environment through a host gateway (design: docs/crate/design/T3-session-in-box.md).
Blocked by: T2. Done when: a thread in the UI runs a prompt in a Box and shows the result.

## T4. Credential store
Host-side API key and per-repo GitHub token storage and per-session injection. No cloud storage. Keys never written to snapshots or logs.
Blocked by: T3. Done when: a session uses an injected key and a snapshot scan finds no key.

## T5. Environment snapshot
"Set up repo" clones, installs, runs the `t3.json` setup script, snapshots. Sessions start from the snapshot.
Blocked by: T3. Done when: second session on the same repo starts without clone or install, and timing is shown.

## T6. Snapshot refresh and Box lifetime
Snapshot key (repo, branch, lockfile hash). Rebuild on key change or manual refresh. Delete stale snapshots per provider expiry. Idle auto-stop (30 min default, configurable), running-Box list with stop button.
Blocked by: T5.

## T7. Codex harness in Box
Same as T3 for Codex with an API key.
Blocked by: T4.

## T8. Upstream sync script
Script that finds the newest stable t3code tag, merges to a sync branch, opens a PR.
Blocked by: T1. Done when: a dry run reports the next merge and opens a PR.

## T9. Self-hosting docs
Docs for `crate` and `crate serve` on a laptop or a server, env vars, provider keys.
Blocked by: T5.

## T10. Branding
Apply the crate name, mascot, and logo from supplied assets.
Blocked by: owner supplies assets.

## T11. Disable update and install pointing at upstream T3
`crate update` and the installer (apps/server/src/cli/install.ts, t3.codes) must not replace crate with stock T3. Disable or redirect to crate's own releases.
Blocked by: T1 (merged). Must land before any release.

## T12. Remaining T3 user-facing strings
Leftover "t3"/"T3" text in CLI output (pair.ts around line 587, connect.ts, connect.test.ts). Keep feedback subject names (API contract) unchanged.
Blocked by: T1 (merged).
