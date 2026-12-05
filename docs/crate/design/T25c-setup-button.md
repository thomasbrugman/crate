# T25c: the setup button (design, before code)

Status: proposal for review, docs only. Follows design/T25-cloud-thread.md, T25b (web), and SPEC addendum 7. When a start answers `noSnapshot`, the UI shows the setup button. The button runs a standardized setup prompt in a large Box; the agent writes or fixes the repo's `t3.json` Setup script; the change comes back uncommitted; crate then builds the environment snapshot from a separate, secret-free Box. After the build, starts go live.

Split (the ticket allows it): PR 1 is the server (setup run, key-parts resolver, snapshot build wiring, RPC). PR 2 is the web button and copy-back. If copy-back grows, it becomes its own ticket.

## The setup run (server, PR 1)

`runSetupForProject(deps, {repo, branch, harness})`:

1. Same gates as a start: harness is Claude Code or Codex (`harnessUnavailable`), the provider key must be saved (`missingKey`), the Box key and server command must be configured (`notConfigured`). The repo token comes from the same T24 scope rules as a start.
2. One setup at a time per repo+branch (single-flight; a second click joins the first). A setup counts against the running-Box cap: the agent Box is recorded in `BoxLifecycle` under a `setup_<24 hex>` id the moment it exists, so the sweep and the cap see it, and a host crash leaves no untracked Box. Cap reached is `capReached`.
3. Agent Box: size **large** (the provider's largest: 8 cores / 16 GB, $0.40 per active CPU hour pay-as-you-go; a setup run is minutes of active CPU, so cents per run; confirmed against upstash.com/pricing/box, Dec 5 2026). Created WITH SDK secrets (provider key, repo token): it is never snapshotted and is destroyed in `finally`, by recorded id, so the snapshot-persists-env rule does not apply. The clone uses the env-reading pinned credential helper (the session helper), the token never in the URL, argv or a file.
4. The agent: the harness CLI is preinstalled in the Box image (HarnessLogin). Codex logs in with the API key on stdin first; Claude uses its env key directly. The prompt is fixed (below), runs non-interactively, wall-clock-capped inside the Box (coreutils `timeout`, 20 min) and on the host (a race like BoxCheckpoint's); on timeout the Box is destroyed and the answer is `setup-failed`.
5. Read back: the agent may touch only `t3.json`. The server reads the final `t3.json` from the Box (and the head's version, to compute `changed`). Any other modification is ignored: only the `t3.json` content is handed back.
6. Snapshot build, secret-free: the existing `setupEnvironment` (T5) runs with key parts resolved from the branch head and `setupScript` set to the NEW script. Because the script is not committed yet, the build gets a `t3JsonOverlay`: the new content is written into the clone Box after checkout, before the key check, so the checkout matches the key and the snapshot holds the script that will be committed. When the owner commits the file unchanged, the committed hash equals the recorded one and the key stays valid.
7. Result: `{ kind: "setup-complete", t3Json, changed }`, or one of the gate answers, or `setup-failed` (fixed message; detail to the host log as an error name only).

## The standardized setup prompt (fixed text)

Roughly: "Write (or fix) the `t3.json` file in this repository root so its Setup script installs everything a fresh clone needs to run and test this project (dependencies, generated code, caches). Use the existing `t3.json` schema: a `scripts` entry named `Setup` with `runOnWorktreeCreate: true`. Keep any existing scripts and settings. Change no other file." The exact text is in the PR; it carries no secrets and no per-user input beyond the repo the Box already holds.

## Key parts, resolved for real (also wires starts)

`resolveKeyParts(repo, branch)` becomes real and is shared by start and setup. From the branch head, on the host, with the repo token when one matches (public repos need none): head commit sha, the hash of every known lockfile that exists (the T5 name list), the t3.json content hash when present, and the install commands detected from those lockfiles (pnpm-lock.yaml -> `pnpm install --frozen-lockfile`, package-lock.json -> `npm ci`, yarn.lock, bun.lock, Cargo.lock, etc.; the exact table is in the PR). `workdir` is the T5 default, `crateBuild` the server's own version plus the pinned crate source ref, `install` the detected commands plus the crate server install (option 1 from design/T25-cloud-thread.md: build crate from its public repo inside the build Box; the exact command lands with the smoke-test setup, flagged for the owner before that test). `providerAccount` and `hostUser` pin to the Box account and the host's state-dir id so snapshots are never shared across either.

## RPC and web (PR 2)

- Contract `cloudSessions.setup` (`{repo, branch, harness}` -> the answers above), settings-write scope, same grant as start. A long call (minutes); the client shows progress text, no streaming in this round.
- The `noSnapshot` message gets the button: "Set up this project". Clicking starts the setup and disables the button with a "Setting up..." state; the result toast says the snapshot is ready and the next send will start a Box.
- Copy-back: on `setup-complete` with `changed`, the client writes the new `t3.json` into the project's working root, uncommitted, never committed, no follow-up nagging (SPEC 7) - but only when the local file still matches the version the agent saw (or both are absent). A local edit made in the meantime wins: the client then leaves the file alone and shows the new content to copy by hand. If this write path grows, it splits into its own ticket and the RPC result stands alone.

## Money and stuck-Box posture

- The agent Box is the only Box that ever holds a provider key outside a session; it is large, never snapshotted, wall-clock-capped, recorded in the lifecycle, and destroyed in `finally` by recorded id (verified gone). The snapshot build's Boxes are the T5 secret-free pair, unchanged.
- A failed or timed-out setup builds nothing and leaves no Box; a half-built snapshot cannot be registered (T5's atomic swap) and journaled ids are swept by T6.
- Cost: cents per setup run (large Box, active-CPU billing); session Boxes stay small. The cap and warning cover Boxes the run leaves visible.

## Tests (in-memory provider, no real Box)

Gates (harness, missing key, not configured, cap), single-flight, the agent Box's size/secrets/helper shape (token never in argv), codex login before the run, timeout destroys the Box and fails, destroy-in-finally on every failure, only-`t3.json` read-back, the overlay makes the key check pass with an uncommitted script, the registry entry carries group and keyHashes, resolver unit tests (sha, lockfile table, t3.json hash, public repo without token) against a fake fetch, and the RPC/service wiring against the real credential store.

Not tested here: a real large Box, the real agent run, and the crate install command - the smoke test (SPEC addendum 13), flagged to the owner first.

## Not in this ticket

Copy-back if it grows (own ticket), snapshot refresh on lockfile change (T6 exists), per-Box subdomains (addendum 12), idle destroy (T26f, inert), subscription logins (T29).
