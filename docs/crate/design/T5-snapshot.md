# T5: environment snapshot (design)

Status: revised after review. No code yet.

## What T5 adds
"Set up repo" builds a cached environment once per Snapshot key; every session starts from it. The build uses two Boxes so that install and the project's setup script never run near a secret:

1. **Clone Box (token only).** Host creates a Box with exactly one SDK secret: the repo's fine-grained GitHub token (read-only contents scope is enough for setup). It clones the repo, then stops.
2. **Snapshot S1** (checkout only, after cleanup and scan, see Safety).
3. **Build Box (no secrets).** A new Box from S1, created with no secrets at all. It installs the crate server build and dependencies and runs the project's existing setup script from `t3.json` (the same script T3 Code runs for new worktrees, selected with `runOnWorktreeCreate`, see docs/user/t3-json.md; `runOnSettle` scripts belong to sessions and do not run here). It stops. Projects whose install needs a private registry token are unsupported for now: the build Box has no secrets by design.
4. **Snapshot S2 (final).** Sessions start from S2.

The crate server is installed in the build Box but never started there or in the clone Box. A started server would write its database, logs and pairing state into the snapshot.

## Clone and session git auth
- The token never appears in a remote URL, in `.git/config`, or in process argv. Clone runs with `GIT_ASKPASS`: a 0700 script under `/tmp` that prints `$GITHUB_TOKEN` (the value stays in the SDK secret, the script holds nothing), the remote stays `https://github.com/<owner>/<repo>.git`, and the script is deleted right after clone.
- Sessions get the same per-repo token through `sessionSecrets` (T4). Before the crate server starts in the session Box, the host writes the same askpass wrapper there; the server sets `GIT_ASKPASS` for its git child processes, so fetch, checkout and push authenticate the same way. Push needs a token with contents write scope; setup works with read-only, so a read-only token fully covers T5 and push remains a token-scope choice at key entry (T4 settings UI).

## Safety rules (before every snapshot)
1. **No process running.** Stop every process started in the Box and verify at OS level (`ps` shows no leftover user processes). A running secret process leaves the key in `/tmp/.sandbox-sdk/procs/<name>/redact.sed` (see T3-secrets-in-box.md); stopping removes it.
2. **Clean.** Remove `/tmp/.sandbox-sdk/procs`, the askpass script, shell history files, and package-manager caches and rc files written during install (`~/.npmrc`, `~/.config`, cache directories). Nothing in a snapshot should carry state from the build.
3. **Scan for real secret values.** Before snapshotting, search the Box filesystem (`/tmp`, `/home`, `/workspace`, the repo checkout; skip `/proc`, `/sys`) for every secret value that Box ever held, in three encodings: plain, base64 and URL-encoded. Any hit refuses the snapshot and fails the build loudly. The clone Box scans for the GitHub token; the build Box holds no secrets and scans clean by construction.
4. **Snapshot-scan test.** Build a snapshot with a dummy secret in play, restore a Box from it, grep the filesystem for the value in the same three encodings. The test fails if the value appears anywhere.

## Staleness and the snapshot registry
- **Snapshot key:** provider + Box image + provider account + host user + repo + branch + commit SHA + hash of every lockfile + hash of the setup script + crate build version. Snapshots are never reused across keys, and never across crate users.
- **Registry:** the host keeps a small key-to-snapshot-id registry in its config directory. **Atomic swap:** a rebuild writes the new snapshot first and updates the registry only when it is ready; the old snapshot is deleted afterwards (T6). A session never sees a half-built snapshot.
- **Session start:** create a Box from S2 with `sessionSecrets`, `git fetch origin`, then `git checkout -B <branch> origin/<branch>` (or a detached `git checkout <sha>` when the thread pins a commit). This survives force-pushes and moved branches. A deleted branch fails the fetch/checkout and is reported as "branch gone". Setup clones are full (not shallow) so fetch works; submodules follow the repo's `t3.json` worktree settings; LFS objects are pulled during setup so the snapshot carries them.
- **Lockfile compare:** after checkout, hash the lockfiles and compare with the snapshot key. On mismatch the session runs install and the setup script in its own Box (slow path) and the snapshot is marked stale for T6 to refresh.
- **Fallback:** a missing, expired or provider-deleted snapshot takes the full setup path again; session start never depends on a snapshot existing.
- Refresh, expiry and deletion of stale snapshots are T6, not T5.

## Seam changes (SandboxProvider.ts)
- `CrateBox.snapshot(name)` -> snapshot id; `CrateSandboxProvider.fromSnapshot(id)` -> a new `CrateBox`.
- The Upstash wrapper maps these to the sandbox-sdk snapshot capability: `sandbox.snapshot()` (the capability takes no name; the registry maps snapshot keys to the returned ids) and `createSandbox(provider, { from: id })` (capabilities of the Upstash provider in @opencoredev/sandbox-sdk 1.4.0, backed by `Box.snapshot`/`Box.fromSnapshot` in @upstash/box 0.7.9). Verified in code: the sandbox-sdk memory provider has no snapshot capability, so the test provider implements snapshots at the seam.
- The test provider's seam-level snapshot copies the box's files into a named slot and seeds new Boxes from a copy. Every service test stays in-process.

## PRs
1. Seam + test provider: `snapshot` and `fromSnapshot`, unit tests.
2. `EnvironmentSetup` service (host): the two-Box pipeline, stop/clean/scan, registry with atomic swap. Tested against the test provider with a fake repo.
3. Session start from a snapshot: fetch + checkout, lockfile compare with slow path, registry fallback, timing returned so the UI can show it. Measured once against a real Upstash Box (cold start from snapshot versus from scratch, snapshot size and cost).
4. Snapshot-scan test on a real Upstash Box, small Box, manual run.

## Blocker
Whether Upstash itself persists SDK secrets into a snapshot server-side is not verifiable from inside the Box. T5 is not done until PR 4's scan test passes on a real Box: a snapshot built with a dummy secret restores without the value anywhere in its filesystem. If it fails, sessions do not start from snapshots until this is resolved with Upstash.

## Open questions (real Upstash key needed, PR 3/4)
- Cold start time of a Box from snapshot versus from scratch.
- Snapshot size of a typical repo install and what it costs (SPEC open question).
- How the crate server build gets into the build Box before a release exists: clone this repo and build there, or upload a tarball. Same unknown as T3 step 1.

## Decisions
None needed from the owner now.
