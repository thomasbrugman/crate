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
Status: done. Storage, session injection, the settings screen (Settings, Cloud box, T24) and the snapshot scan (T5) all merged (design/T4-credentials.md).

## T5. Environment snapshot

"Set up repo" clones, installs, runs the `t3.json` setup script, snapshots. Sessions start from the snapshot.
Blocked by: T3. Done when: second session on the same repo starts without clone or install, and timing is shown.
Status: PRs 1-2 merged (seam, EnvironmentSetup); PR 3 (SessionStart) in review (design/T5-snapshot.md). Open: real-Box scan test, wiring into session creation.

## T6. Snapshot refresh and Box lifetime

Snapshot key (repo, branch, lockfile hash). Rebuild on key change or manual refresh. Delete stale snapshots per provider expiry. Idle auto-stop (30 min default, configurable), running-Box list with stop button.
Status: done. Refresh on key change and the running-Box list with the stop button are merged (T5, T26). The idle auto-stop option is documented as inert until a busy probe exists (T26f, SPEC addendum 9); the hard age cap runs (T26d) and checkpoints first (T26g).
Blocked by: T5.

## T7. Codex harness in Box

Same as T3 for Codex with an API key.
Blocked by: T4.
Status: done at the module level (sandbox/HarnessLogin.ts). Checked on a real Box: codex-cli is preinstalled, but Codex ignores OPENAI_API_KEY on its own; `printenv OPENAI_API_KEY | codex login --with-api-key` signs it in (account type apiKey). Session start now runs that login. Not tested: a real Codex turn (no OpenAI key available), and the full in-Box crate server (T3 step 4).

## T8. Upstream sync script

Script that finds the newest stable t3code tag, merges to a sync branch, opens a PR.
Blocked by: T1. Done when: a dry run reports the next merge and opens a PR.

## T9. Self-hosting docs

Docs for `crate` and `crate serve` on a laptop or a server, env vars, provider keys.
Status: done (docs/crate/SELF-HOSTING.md).
Blocked by: none.

## T10. Branding

Apply the crate name, mascot, and logo from supplied assets.
Blocked by: owner supplies assets.

## T11. Disable update and install pointing at upstream T3

`crate update` and the installer (apps/server/src/cli/install.ts, t3.codes) must not replace crate with stock T3. Disable or redirect to crate's own releases.
Blocked by: T1 (merged). Must land before any release.

## T12. Remaining T3 user-facing strings

Leftover "t3"/"T3" text in CLI output (pair.ts around line 587, connect.ts, connect.test.ts). Keep feedback subject names (API contract) unchanged.
Blocked by: T1 (merged).

## T13. Redact secrets from Box process logs (done)

Done in the secrets PR: BoxEnvironment passes secrets through the SDK `secrets` option, which redacts their values from run output and process logs. Test: memory provider output shows [REDACTED].

## T14. Verify how env reaches the Box (done, evidence in design doc)

Measured on a real Upstash Box with a dummy secret, see docs/crate/design/T3-secrets-in-box.md. Decision: secrets go through the SDK `secrets` option only, never `start({ env })`.

## T15. Test gaps in BoxEnvironment (done)

Added: stop() rejecting, preview() failing after the server started, destroy() rejecting in the failure path. Still open: a real-provider smoke test behind an env flag (skipped in CI).

## T16. Host gateway for Box environments (T3 step 3)

See docs/crate/design/T3-gateway.md. Blocked by: T3 step 1 (merged).
Status: done. The gateway module is mounted in the host server's HTTP and upgrade handlers with the real session check, CSRF and origin checks (T25a PR 3), and started Boxes register with it (T25a); sweep-destroyed Boxes drop their entry (T26e).

## T17. Guard against secrets in start({ env })

Make CrateBox.start() reject or warn when env contains values that were passed as secrets, so a secret cannot leak into spec.json, restart.json or out.log by mistake.
Blocked by: none.

## T18. Check short-secret redaction in the SDK

Measure how the SDK redacts very short secrets (a few characters) on a real Box. Short values may be missed or may mangle unrelated output. Document the minimum safe length.
Blocked by: none.

## T19. Note: redaction is exact-string only

The SDK redacts the exact secret value only. Encoded, split or transformed values (base64, URL-encoded, line-wrapped) are not redacted. Add this to design/T3-secrets-in-box.md and the self-hosting docs (T9).
Blocked by: none.

## T20. Gateway hardening before T4 mounts it

From the T16 review. Must land with or before the host mount:

- CSRF: apply the Origin/Sec-Fetch-Site check to unsafe methods (POST, PUT, PATCH, DELETE) on /box/, not only to WebSocket upgrades.
- Origin must equal Host breaks behind a reverse proxy that rewrites Host. Make the allowed origin configurable (explicit host origin from config).
- Enforce that GatewayBox.headers cannot use `authorization` or cookie names (reject at registration).
- Decide same-origin isolation (subdomain per box vs one origin), see design/T3-gateway.md.
  Status: first three items done in BoxGateway.ts (unsafe-method CSRF check, `allowedOrigins` option, credential-header rejection). Same-origin isolation stays an owner decision; the default is one origin (option b in design/T3-gateway.md).
  Blocked by: T16 (merged).

## T22. Server git auth wiring in the session Box

Session start writes the github.com-pinned credential helper in the session Box for its own fetch/checkout, but the crate server's later fetch/push child processes do not inherit the `-c credential.helper=` flags (they are per-invocation, not persistent). Wire the server's git invocations to the same helper and flags.
Status: done. Also fixed: the session helper used to read a token file that is never written in a session Box; it now reads $GITHUB_TOKEN. Verified on a real Box.
Blocked by: T5.

## T21. Flaky upstream tests (low priority)

Two upstream tests failed once each under CI runner load and passed on re-run: ThreadLaunchService.test "cancels task folder setup with side chat without a run" and AcpAdapterV2.test "fails the turn on an ACP v2 idle error with details, settles its open tool, and accepts the next prompt". Add a retry (vitest `retry: 2`) for those files or quarantine them. Do not change behavior.
Status: done. Per-test `{ retry: 2 }` on those two tests only (behavior unchanged).
Blocked by: none.

## T23. Remaining T3 strings outside pair/connect CLI

Follow-up to T12 (which covered pair.ts, connect.ts and their tests). Still printing t3/T3 to users: apps/server/src/cli/up.ts (~22 hits), service.ts (~33), doctor.ts, environment.ts:221, server.ts:81, startupAccess.ts:307, peerLink.ts, the apps/web and apps/mobile UIs, and docs/user/_. Same rules as T12: crate for self-references, keep "T3 Connect"/T3 account wording for the hosted upstream relay, keep feedback subject names (FeedbackReport.ts is the API contract), T3CODE\__ env vars, .t3 paths, t3.json, and the npm channel string in invocation.ts.
Blocked by: T12.

## T24. Cloud box settings: keys screen

New Settings category "Cloud box" with the keys screen (SPEC addendum 1 to 4). Add, replace and remove the Anthropic key and OpenAI key. Add, replace and remove GitHub tokens, each with a scope (private only, public only, all, specific repos). Server RPC on top of `CredentialStore`; token scope extends the store and the session lookup (the saved token whose scope matches the repo wins). Saved keys show "saved" and the last 4 characters only, never the value. Contracts in `packages/contracts`, translations for new copy, web client only.
Status: PR 1 of 2 (server: scoped token store, RPC) merged; PR 2 of 2 (web: Cloud box settings category and keys panel) in review. Design: design/T24-keys-screen.md.
Blocked by: T4 (module done). Done when: keys can be added and removed in the UI, the file store shows them with mode 0600, and no response, log or test snapshot contains a key value.

## T25. Start a thread in a cloud box

"Cloud box" choice on the new-thread screen (SPEC addendum 5 to 7). Claude Code and Codex only. Missing key blocks the start with a link to Settings. No Environment snapshot: show the setup-prompt button. Server creates the session Box with injected secrets, registers it with the gateway (mount with the real session check, CSRF and origin checks from T20), records the Box id, and the UI connects as a remote environment.
Status: split into T25a (server, 2 PRs), T25b (web) and T25c (setup button), see design/T25-cloud-thread.md. T25a PR 1 (start module, tests) merged; PR 2 (RPC and service) merged; PR 3 (gateway mount) merged. PR 4 (Box-server credential header) merged. T25b design note (design/T25b-web-cloud-box.md) and code merged. T25c design note (design/T25c-setup-button.md), server and web all merged. What remains in T25: the real-Box smoke test (SPEC addendum 13).
Blocked by: T24, T16, T5. Done when: with the in-memory provider, a thread starts in a Box, runs a prompt and shows the result, and a missing key or missing snapshot shows the right message. The setup-prompt button runs the agent in a large Box and returns the t3.json Setup script change uncommitted (SPEC addendum 7); if the copy-back step grows, split it into its own ticket. The real-Box smoke test (SPEC addendum 13, Codex via the owner's ChatGPT device login, throwaway Box) runs once after T25 is merged, under the retro rules.

## T26. Running Boxes list, stop button and cap

Running-Boxes list in the Cloud box category (SPEC addendum 8, 9). Lists only recorded Boxes. Stop asks first and deletes the Box by id, then verifies it is gone. Configurable cap on running Boxes (default 5), checked at session start with a clear message. Configurable warning at 4 or more running Boxes, at most once per hour. List survives a crate restart (recorded ids, "unknown status" if the provider is unreachable). Also wire the reopen path from SPEC addendum 11: health check and restart of the Box's crate server with secrets re-injected.
Status: split into T26a (server list, stop, cap, warning), T26b (web list and stop button) and T26c (reopen path), see design/T26-running-boxes.md. T26a (server) merged; T26b (web list and stop button) merged; T26c (reopen) merged.
Blocked by: T25. Done when: the list matches the registry, stop removes a Box and its record, and a start over the cap is refused with a message.

## T26d. Schedule the Box age-cap sweep

`BoxLifecycle.idleSweep` (hard age cap, default 6 h, and opt-in idle destroy) is never called, so no Box stops on its own. Call it from the server layer on a timer (every few minutes), destroying only recorded ids, logging failures and retrying, with the hard age cap on by default. Must land before T25c makes starts live.
Status: merged (serverRuntimeStartup forks `boxIdleSweepLoop`, 5-minute interval).
Blocked by: T26a. Done when: a recorded Box older than the cap is destroyed and unrecorded by the sweep in a test with a fake clock, a failed destroy is retried on the next run, and a Box inside the cap is untouched.

## T26e. Drop the gateway entry when the sweep destroys a Box

The T26d sweep destroys an aged Box by recorded id, but the Box's gateway entry (`/box/<sessionId>/`) stays registered until the Host restarts. Remove the gateway entry in the same destroy path so a swept Box stops answering. Small; must land before T25c makes starts live.
Status: merged (sweep loop takes an onDestroyed callback; serverRuntimeStartup wires it to CloudSessions.dropGatewayEntry).
Blocked by: T26d. Done when: a sweep destroy also drops the gateway entry in a test, and a refused destroy leaves the entry in place.

## T26f. Wire isBusy for the idle destroy, or document it as inert

`BoxLifecycle.idleSweep` takes an opt-in idle destroy (`CRATE_IDLE_STOP_MINUTES`), but nothing reports whether a Box is busy, so the option cannot work as named. Either wire a busy probe (a turn running in the Box) or document the option as inert until one exists. Small; decide before T25c makes starts live.
Status: merged (decision: documented inert per SPEC addendum 9 - SELF-HOSTING and design/T6-refresh-lifetime say so, and the server logs once at start when the option is set without a probe; the sweep's onDestroyed callback can no longer kill the loop).
Blocked by: T26d. Done when: the idle destroy skips a busy Box in a test, or the option is documented as inert wherever it is named.

## T26g. Checkpoint a busy Box before the hard cap destroys it

The hard age cap (T26d, `CRATE_IDLE_STOP_MAX_HOURS`, default 6 h) destroys a Box at the cap even while a turn is running, losing uncommitted work in it. Add a beforeDestroy checkpoint (commit or snapshot the working state, per design/T26-running-boxes.md's checkpoint hooks) or make the cap skip a Box with a running turn. Small; track before T25c makes starts live.
Status: merged (decision: beforeDestroy checkpoint - commit+push the working tree through the session credential helper to a crate-checkpoint/<box id> side branch, never a provider snapshot; secret paths excluded; the stop button skips it; the skip-a-busy-Box alternative needs the busy probe T26f deferred). Checkpoint branches are never deleted automatically; SELF-HOSTING says how to delete them by hand.
Blocked by: T26d. Done when: a Box destroyed at the cap has its working state checkpointed first, or a Box with a running turn is not destroyed.

## T27. Docs refresh for UI wiring

Update SELF-HOSTING.md (status, provider keys screen, Box list, cap, cost note) and mark T4, T6 and T16 open items done in this file. Add the per-Box subdomain isolation launch blocker to the known gaps. Add one line to the provider keys section: until T29, Claude Code and Codex in a Box both need an API key, and subscription logins are not used.
Status: in review (SELF-HOSTING matches the wired UI; T4, T6, T16 marked done; the subdomain launch blocker and the T29 API-key line added).
Blocked by: T26. Done when: the docs match what works.

## T29. Subscription (OAuth) login for harnesses in Boxes

Next priority after T24 to T27, before T28. Let the owner use his ChatGPT (Codex) subscription, and later Claude, from cloud sessions (SPEC addendum 14). Starts with a design and a terms check, not code: confirm what OpenAI and Anthropic allow for a self-hosted tool that signs a Box in on the owner's own account, then choose where the login lives (Host or Box), how refresh-token rotation is handled, and how the owner revokes it. Rules that hold already: never snapshot a Box that holds a login, never read or log the auth file, destroy the Box by recorded id after use. The Codex route to check first is `codex login --device-auth` (needs device-code sign-in enabled in the owner's ChatGPT security settings).
Status: Codex ChatGPT device login implemented and merged (login method setting and flags, device-login server with pending-login expiry sweep, web sign-in dialog with running-Box labels and the disconnect stop text, docs in SELF-HOSTING). Claude stays API-key only this round. Before a release: the smoke test against a real Upstash Box, which must also prove the crate-server install into a Box (CRATE_SERVER_INSTALL_COMMAND clones the public repo at the moving `main` ref with no credential helper; pin a ref and wire the helper before this serves a private or released install).
Blocked by: T24, T25. Done when: a Codex session in a real Box runs on the subscription login and a scan finds no auth file in any snapshot.

## T28. Box usage and cost next to token usage (optional)

Show Box usage and a dollar value next to the existing token usage display, if the provider data is available. Display currency configurable with a manual rate. Separate small piece; does not block T24 to T27. Verify first what usage data Upstash exposes.
Blocked by: T26.

## T30. Token scope helpers (optional)

On the owner's click only: pre-fill a classic token's scope from the `X-OAuth-Scopes` header (`repo` means all, `public_repo` means public) and a "check this token against this repo" button (one read on that repo). Both call GitHub with the owner's token, which is why they are not part of T24.
Blocked by: T24.
