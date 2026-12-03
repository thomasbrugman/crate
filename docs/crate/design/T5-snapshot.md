# T5: environment snapshot (design)

Status: PR 1 (seam) and PR 2 (EnvironmentSetup) merged; PR 3 (SessionStart) in review; PR 4 (real-Box scan test) open.

## What T5 adds

"Set up repo" builds a cached environment once per Snapshot key; every session starts from it. The build uses two Boxes so that install and the project's setup script never run near a secret:

1. **Clone Box (token only).** Host creates a Box with NO SDK secrets (see Safety: Box snapshots persist creation-time env into every restore). The repo's fine-grained GitHub token (read-only contents scope is enough for setup) is written to a chmod-600 file under `/tmp` (pre-created under umask 077, deleted right after the clone, and covered by the pre-snapshot scan), read by the git credential helper. `/dev/shm` is unusable for this: each `run` on a Box gets a fresh /dev/shm, so a file written through the agent is gone by the next command. It clones the repo, deletes the token file and helper, then stops.
2. **Snapshot S1** (checkout only, after cleanup and scan, see Safety).
3. **Build Box (no secrets).** A new Box from S1, created with no secrets at all. It installs the crate server build and dependencies and runs the project's existing setup script from `t3.json` (the same script T3 Code runs for new worktrees, selected with `runOnWorktreeCreate`, see docs/user/t3-json.md; `runOnSettle` scripts belong to sessions and do not run here). It stops. Projects whose install needs a private registry token are unsupported for now: the build Box has no secrets by design.
4. **Snapshot S2 (final).** Sessions start from S2.

The crate server is installed in the build Box but never started there or in the clone Box. A started server would write its database, logs and pairing state into the snapshot.

## Clone and session git auth

- The token never appears in box env, a remote URL, `.git/config`, or process argv. It lives only in a chmod-600 file under `/tmp` between creation and the post-clone cleanup; the scan over `/tmp` catches any leftover. Git runs with `credential.helper=` cleared and a credential helper pinned to `https://github.com` on the command line (`git -c credential.helper= -c credential.https://github.com.helper='!<script>'`): a 0700 script under `/tmp` that prints the contents of the token file (the script itself holds nothing). `GIT_TERMINAL_PROMPT=0` makes git fail rather than prompt. The remote stays `https://github.com/<owner>/<repo>.git`, built from the validated owner/name. The token file and the script are deleted right after the setup clone.
- Sessions get the same per-repo token through `sessionSecrets` (T4). Session start writes the same credential helper in the session Box and runs fetch/checkout with the same pinned `-c` flags; the helper file stays for the server's own fetch/push. T22: the session helper reads the token from the Box's secret environment (`GITHUB_TOKEN`), never a file, and the server is started with git's env config (`GIT_CONFIG_COUNT`/`KEY`/`VALUE`, git 2.31+) that clears other helpers and pins the same helper to github.com, so every git child the server spawns authenticates the same way. None of those env values is secret. Verified on a real Upstash Box (git 2.39.5, Dec 3 2026): the SDK secret is visible to `run` and to a process started with `start({env})`, and the helper gave github.com the token through the env config. Push needs a token with contents write scope; setup works with read-only, so a read-only token fully covers T5 and push remains a token-scope choice at key entry (T4 settings UI).

## Safety rules (before every snapshot)

1. **No process running.** Stop every process started in the Box and verify at OS level (`ps` shows no leftover user processes). A running secret process leaves the key in `/tmp/.sandbox-sdk/procs/<name>/redact.sed` (see T3-secrets-in-box.md); stopping removes it.
2. **Clean.** Remove `/tmp/.sandbox-sdk/procs`, the credential helper script, shell history files, and package-manager caches and rc files written during install (`~/.npmrc`, `~/.config`, cache directories). Nothing in a snapshot should carry state from the build.
3. **Scan for real secret values.** Before snapshotting, search the Box filesystem (default roots `/tmp`, `/home`, `/workspace`, plus `/root`, `/etc`, `/var` only when the Box user is root, plus the checkout workdir) for every secret value that Box ever held, in four encodings: plain, base64, URL-encoded and base64(`x-access-token:<value>`) (git basic-auth alignment). The patterns are built on the host and uploaded to `/tmp/crate-scan-patterns` (excluded from the grep by file name; deleted after the scan): the scan never reads secret values from the box env, because a box that gets snapshotted must not hold any (see the note below). The scan fails closed: a missing or empty patterns file, an empty value, an unreadable root or a real grep error refuses the snapshot. Permission-denied files owned by OTHER users (the box image ships root-owned caches) are skipped; an unreadable file owned by the box user itself refuses the snapshot. Any hit refuses the snapshot and fails the build loudly, printing paths, never values. The clone Box scans for the GitHub token; the build Box holds no secrets and scans clean by construction.
4. **Snapshot-scan test.** Build a snapshot with a dummy secret in play, restore a Box from it, grep the filesystem for the value in the same four encodings. The test fails if the value appears anywhere.

## Staleness and the snapshot registry

- **Snapshot key:** provider + Box image + provider account + host user + repo + branch + commit SHA + hash of every lockfile + hash of the repo's `t3.json` + crate build version + the exact install commands + the checkout workdir. When a setup script runs, the registry key additionally mixes in a hash of the exact setup script string. Snapshots are never reused across keys, and never across crate users. After the clone, the checked-out commit's lockfiles and `t3.json` are re-hashed and compared with the key, so a key that does not match the commit fails the build.
- **Registry:** the host keeps a small key-to-snapshot-id registry in its config directory. **Atomic swap:** a rebuild writes the new snapshot first and updates the registry only when it is ready; the old snapshot is deleted afterwards (T6). A session never sees a half-built snapshot.
- **Session start:** create a Box from S2 via `fromSnapshot(id, { secrets: sessionSecrets })`, `git fetch origin`, then `git checkout -B <branch> origin/<branch>` (or a detached `git checkout --detach <40-hex sha>` when the thread pins a commit), all through the pinned credential helper. This survives force-pushes and moved branches. A deleted branch fails the fetch/checkout and is reported as "branch gone". Setup clones are full (not shallow) so fetch works; submodules follow the repo's `t3.json` worktree settings; LFS objects are pulled during setup so the snapshot carries them.
- **Key compare:** after checkout, re-hash the lockfiles and `t3.json` and compare with the snapshot key, and list tracked lockfiles so a lockfile newly added on the branch counts as a mismatch. On mismatch the session runs install and the setup scripts from the CHECKED-OUT `t3.json` in its own Box (slow path) and the snapshot is marked stale for T6 to refresh. The slow path runs the repo's own scripts with the session's secrets present in the Box: same trust as running them locally on the host.
- **Fallback:** a registry entry the provider no longer holds is dropped and rebuilt through the full setup; a restore failure retries once with a fresh build. Session start never depends on a snapshot existing.
- Refresh, expiry and deletion of stale snapshots are T6, not T5.

## Seam changes (SandboxProvider.ts)

- `CrateBox.snapshot(name)` -> snapshot id; `CrateSandboxProvider.fromSnapshot(id)` -> a new `CrateBox`.
- The Upstash wrapper maps these to the sandbox-sdk snapshot capability: `sandbox.snapshot()` (the capability takes no name; the registry maps snapshot keys to the returned ids) and `createSandbox(provider, { from: id })` (capabilities of the Upstash provider in @opencoredev/sandbox-sdk 1.4.0, backed by `Box.snapshot`/`Box.fromSnapshot` in @upstash/box 0.7.9). Verified in code: the sandbox-sdk memory provider has no snapshot capability, so the test provider implements snapshots at the seam.
- The test provider's seam-level snapshot copies the box's files into a named slot and seeds new Boxes from a copy. Every service test stays in-process.

## PRs

1. Seam + test provider: `snapshot` and `fromSnapshot`, unit tests. (Merged, PR #10.)
2. `EnvironmentSetup` service (host): the two-Box pipeline, stop/clean/scan, registry with atomic swap. Tested against the test provider with a fake repo, plus real execution of the helper and scan scripts in temp dirs. (Merged, PR #11.)
3. Session start from a snapshot: fetch + checkout, key compare with slow path, dead-snapshot fallback, timing returned so the UI can show it. Measured once against a real Upstash Box (cold start from snapshot versus from scratch, snapshot size and cost). (PR #12.)
4. Snapshot-scan test on a real Upstash Box, small Box, manual run (exists as `CRATE_UPSTASH_E2E=1`-gated test; run before T5 is called done).

## Blocker

Verified on a real Upstash Box (PR 4, December 3, 2026): **a Box snapshot persists the box's creation-time environment, including SDK `secrets`, and every box restored from it inherits those values.** A box created with `secrets: { SCAN_ME: ... }`, snapshotted and restored, still had `SCAN_ME` in `printenv`. Also verified on real Boxes: the Box user is uid 1002 (boxuser), not root (so `/root`, `/etc`, `/var` are unreadable and unwritable to it, and the box image ships root-owned unreadable cache files the scan must skip), and each `run` gets a fresh `/dev/shm`. Consequences baked into the design above: no Box that gets snapshotted is ever created with SDK secrets; the clone Box receives the GitHub token as a chmod-600 `/tmp` file instead; session Boxes (created from the clean final snapshot, never snapshotted themselves) are the only ones that receive SDK secrets. PR 4's real-Box end-to-end test mirrors this flow: a box created without secrets is snapshotted and restored, and the restore has the marker neither in `printenv` nor anywhere in the scanned filesystem.

## Open questions (real Upstash key needed, PR 3/4)

- Cold start time of a Box from snapshot versus from scratch.
- T6 (snapshot refresh): refresh rebuilds must follow the same rule — never snapshot a session Box. A session Box's creation env holds session secrets (repo token, provider key), and snapshots persist creation env, so a session snapshot would store them server-side. Only the clone Box (token in a /tmp file, scanned) and the build Box (no secrets) may be snapshotted.
- Snapshot size of a typical repo install and what it costs (SPEC open question).
- How the crate server build gets into the build Box before a release exists: clone this repo and build there, or upload a tarball. Same unknown as T3 step 1.

## Decisions

None needed from the owner now.
