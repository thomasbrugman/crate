# T25: start a thread in a cloud box (design)

Status: proposal for review. T25 is split in three, like T24 (SPEC addendum 5 to 7, 11, 12):

- **T25a, server.** PR 1: `CloudSessionStart.ts` (this note, with tests on the in-memory provider, nothing wired). PR 2: wiring (service in the server layer, `cloudSession.start` RPC, gateway mount, Box-server credential header).
- **T25b, web.** "Cloud box" choice on the new-thread screen, the missing-key and no-snapshot messages, and connecting to `/box/<id>` as an environment.
- **T25c, setup button.** Runs the setup prompt in a large Box and hands back the `t3.json` change uncommitted (SPEC addendum 7). Kept apart because the ticket allows it and the copy-back step is its own risk.

## What exists already, and what does not

Modules exist for each step (SessionStart, SnapshotRegistry, BoxLifecycle, BoxGateway, CredentialStore). None of them is called when a user starts a thread: the server only runs the start-up cleanup. The gateway is mounted nowhere. Nothing reads the `X-Crate-Box-Credential` header in the Box, and nothing puts a crate server into the Box image (T5 only says "installed"). T25 connects these; it does not add a new way of doing any of them.

## Start flow (T25a PR 1)

`startCloudSession(deps, {repo, branch, harness, repoVisibility?})`, in this order, each step stopping with an answer the UI can show:

1. Harness is Claude Code or Codex, else `harnessUnavailable` (SPEC 5). Claude uses the Anthropic key, Codex the OpenAI key.
2. `CredentialStore.sessionSecrets` gives the provider key and the best-matching repo token (T24 scope rules). A missing provider key is `missingKey` with the key name (SPEC 6: blocked, link to Settings, no fallback to the Host).
3. No crate server command configured is `notConfigured` (see "Open: where the crate server comes from").
4. The branch must have a ready snapshot that the provider still holds, else `noSnapshot` (SPEC 7: the UI shows the setup button). A session start never builds a snapshot. If the snapshot disappears during the start, the answer is also `noSnapshot`.
5. The key parts for the branch head come from the caller (`resolveKeyParts`), with the setup script string when the repo has one, because the registry key is derived from both.
6. `startSession` creates the Box from the snapshot with the secrets plus a random 256-bit per-Box credential (`CRATE_BOX_CREDENTIAL`, an SDK secret like the provider key), checks out the branch, logs Codex in, starts the crate server.
7. The Box id is recorded in `BoxLifecycle` under a new session id `cs_<24 hex>`, and the Box is added to the gateway's registry with the header `X-Crate-Box-Credential: <credential>`. If either step fails, the Box is destroyed through the handle just created, its record and gateway entry are removed, and the original error is rethrown, so a Box that crate cannot track never keeps running. A cleanup step that itself fails is logged with the Box id and an error name only (never a message), so the owner can delete the Box by id.

The result `started` carries the session id and the provider Box id. The Box is reached at `/box/<sessionId>/` (T3 gateway design). The credential never leaves the host process (not in the result, not in logs) except into the Box: it is readable by anything running inside that Box, including the agent and the project's scripts. That is the same trust as the provider key the Box already holds, and it opens only that one Box's crate server through the host gateway.

## Host to Box authentication (T25a PR 2, not in PR 1)

The preview transport uses `Authorization` for the Upstash bearer, so the host cannot use it for the Box's own login. The Box's crate server will accept the credential in `X-Crate-Box-Credential` only when `CRATE_BOX_CREDENTIAL` is set in its environment, compare it in constant time, and treat a match as the owner's session. Without that variable, the header does nothing, so a normal crate server is unchanged. This is the "small server change" the gateway design already names.

## Open: where the crate server comes from

A Box needs a crate server build before a session can run. Options:

1. Build crate from its public repo inside the build Box, as part of the snapshot build. Works without a release, slow once per snapshot, and the build is cached with the snapshot (`crateBuild` is already part of the snapshot key).
2. Install a published npm package. Needs a release, which is out of scope for this round.

Recommended: option 1. PR 1 takes the server command as configuration, so nothing here depends on the choice. Until a command is configured the start answers `notConfigured`. The install step for option 1 is not part of T25a. It must be proven on a real Box, so it belongs with the smoke test and is raised with the owner before that test.

## What PR 2 adds (RPC and service, still no gateway mount)

- Contract `cloudSessions.start` (`packages/contracts/src/cloudSessions.ts`): input repo, branch, harness, optional repo visibility. Result is one of `started`, `harnessUnavailable`, `missingKey`, `noSnapshot`, `notConfigured` (`box-key` or `server-command`). A real failure is `CloudSessionError` with a fixed message (`invalid-request` or `start-failed`); the detail goes to the host log as an error name only. Scope: settings-write, the same grant as the keys screen, because starting a Box spends the saved keys and the Box account.
- `CloudSessions` service (`sandbox/CloudSessions.ts`) in the server layer. It builds the sandbox runtime from the same environment as the start-up cleanup (`UPSTASH_BOX_API_KEY`), reads the Box-server command from `CRATE_BOX_SERVER_COMMAND`, and builds that runtime once per state directory (`sharedSandboxRuntime`), shared with the start-up cleanup so both use one lifecycle, registry and journal and their locks cover every write; `CRATE_BOX_SERVER_COMMAND` is operator environment and is run as-is inside the Box, never built from user input. It keeps the in-memory registry of started Boxes that the gateway will resolve (`resolveBox`). Without the Box key it answers `notConfigured` and touches no network.
- The credential store's `missing` failure is unwrapped into a plain rejection before it reaches the start module, so a missing key is an answer, not an error. Tested against the real store.
- Key parts: nothing creates snapshots yet (the setup button is T25c), so the registry is empty and the start answers `noSnapshot` before key parts are needed. T25c records what the key parts need next to each snapshot. Until then the resolver rejects, which would surface as `start-failed`, for a registry entry this build cannot use.

## Not in PR 2

Mounting the gateway (next PR), the credential header in the Box server (after that), resolving key parts from the branch head (T25c), removing a gateway entry when a Box is stopped (T26), the running-Boxes cap (T26), and any web change.

## Tests (PR 1)

In-memory provider only: started (secrets, recorded id, gateway entry, preview), Codex key choice, unsupported harness, missing key, other store failures pass through, no snapshot, dead snapshot, no server command, invalid repo, a Box without an id is destroyed with nothing registered, a failing register or gateway add leaves no Box, record or entry, and a failing cleanup warns with the Box id only and still rethrows the original error.

## What PR 3 adds (gateway mount)

- `sandbox/BoxGatewayMount.ts`. The gateway speaks Node `http`, so `routeBoxGateway` wraps the Node server's `emit` (in `server.ts`, where the server is created) and gives `/box/...` requests and upgrades to the gateway when one is installed. Every other path, and `/box/` while no gateway is installed (start-up), reaches the normal router unchanged.
- The session check is the host's own `authenticateHttpRequest` (cookie or bearer, with its own origin rule for cookies) and the operate scope. A session without the scope, or with no session, gets 401 before any lookup, and the Box is never contacted. Any signed-in operate session can reach a Box whose id it knows; ids are random (`cs_` plus 24 hex) and only come back to the session that started the Box. One user per server is the current model.
- The T20 rules run inside the gateway: unsafe methods need a same-origin Origin and Sec-Fetch-Site, WebSocket upgrades need an allowed Origin, and the browser's cookie and Authorization are never forwarded. The Box's own credential header is added by the gateway.
- The layer installs the gateway after `CloudSessions` and `EnvironmentAuth` exist and removes it when the server scope closes.

Tests (`BoxGatewayMount.test.ts`, real Node servers): other paths untouched, no session, bad session, missing scope, unknown box id after the session check, proxied request carries the Box credential and not the cookie, cross-site POST refused, upgrade without a session refused, and no gateway installed falls through.

Still to come in T25a: the Box-server credential header (PR 4). Nothing can start a Box from the UI yet, so the mount has nothing to proxy until T25b and T25c.

## What PR 4 adds (Box-server credential header)

- `auth/BoxCredentialAuth.ts`. When `CRATE_BOX_CREDENTIAL` is set in a crate server's environment (only a session Box sets it) and is at least 32 characters, a request carrying `X-Crate-Box-Credential` with the same value is the owner's session (administrative scopes, method `bearer-access-token`). The compare is constant time over SHA-256 digests. A wrong or missing header falls through to the normal checks; with the variable unset or too short, the header does nothing and a normal server is unchanged.
- `SessionStore` keeps one database session for it (`box-credential-<hash prefix>`, no expiry, label "Host gateway"), as it does for the reusable dev token, so WebSocket tickets and the sessions list work for it. The credential itself is never stored.
- The gateway already adds the header on HTTP and WebSocket upgrades (T16), so the browser needs no login to the Box.

Tests (`BoxCredentialAuth.test.ts`, real auth layers): off when unset or short, match and mismatch, owner session plus a WebSocket ticket that authenticates, wrong or missing header refused, header ignored when the variable is unset.

With PR 4, T25a is done on the server. The Box image still has no crate server installed; that is T25c.
